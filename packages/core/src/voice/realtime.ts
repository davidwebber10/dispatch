/**
 * Voice provider: the OpenAI Realtime API (gpt-realtime-2.1 and its mini).
 *
 * The call: the browser's SDP offer goes to `POST /v1/realtime/calls` with the session
 * configuration, signed with the key (the "unified interface"). The answer SDP goes back to the
 * browser; the `Location` header names the call. The control: a WebSocket to
 * `/v1/realtime?call_id=...` on the same call (the "sideband"). The event shapes here were read
 * from a live session on 2026-11-28.
 *
 * This API bills tokens per response, and silence makes no response: an open, silent session
 * costs nothing. The idle limit in session.ts still ends it.
 */
import WebSocket from 'ws';
import { voiceInstructions } from './prompt.js';
import { emptyUsage, VoiceProviderError, type CreateCallInput, type VoiceControl, type VoiceEvent, type VoiceProvider, type VoiceUsage } from './types.js';

const API = 'https://api.openai.com/v1';
const WSS = 'wss://api.openai.com/v1';

/** The speech-to-text model that gives the daemon the owner's words (the text that goes to Chat). */
export const REALTIME_TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
const VOICE_NAME = 'marin';

export function realtimeSessionConfig(input: Pick<CreateCallInput, 'model' | 'instructions' | 'tools' | 'voice'>): Record<string, unknown> {
  return {
    type: 'realtime',
    model: input.model,
    instructions: input.instructions,
    output_modalities: ['audio'],
    audio: {
      input: {
        transcription: { model: REALTIME_TRANSCRIBE_MODEL },
        noise_reduction: { type: 'near_field' },
        // The server finds the end of speech and answers by itself; speech of the owner cuts the voice off.
        // DV-4 (4.18.0): 300 ms (was 500). Measured: first word 1.42 s median against 1.62 s.
        turn_detection: { type: 'server_vad', silence_duration_ms: 300, create_response: true, interrupt_response: true },
      },
      output: { voice: input.voice || VOICE_NAME },
    },
    tools: input.tools,
    tool_choice: 'auto',
  };
}

interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, cb: (...args: any[]) => void): unknown;
}

/** The control side of one Realtime call. Exported for the unit test, which drives it with a fake socket. */
export class RealtimeControl implements VoiceControl {
  private readonly listeners: ((e: VoiceEvent) => void)[] = [];
  private readonly usage: VoiceUsage = emptyUsage();
  private readonly startedAt = Date.now();
  /** Items the provider committed whose transcript has not come yet. */
  private readonly untranscribed = new Set<string>();
  private settleWaiters: (() => void)[] = [];
  /** What waits for the model to be free: tool results and things to say. */
  private queue: { items: unknown[] }[] = [];
  private responding = false;
  private userSpeaking = false;
  private speaking = false;
  private speakTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly ws: SocketLike, private readonly hangup: () => Promise<void>) {
    ws.on('message', (raw: unknown) => {
      let ev: any;
      try { ev = JSON.parse(String(raw)); } catch { return; }
      try { this.handle(ev); } catch (err) { this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) }); }
    });
    ws.on('open', () => this.emit({ type: 'ready' }));
    ws.on('close', () => { if (!this.closed) { this.closed = true; this.emit({ type: 'closed', reason: 'the control connection closed' }); } });
    ws.on('error', (err: unknown) => this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) }));
  }

  on(listener: (e: VoiceEvent) => void): void { this.listeners.push(listener); }
  private emit(e: VoiceEvent): void { for (const l of this.listeners) l(e); }
  private send(o: unknown): void { if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(o)); }

  private setSpeaking(on: boolean): void {
    if (this.speakTimer) { clearTimeout(this.speakTimer); this.speakTimer = null; }
    if (this.speaking === on) return;
    this.speaking = on;
    this.emit({ type: 'assistant_speech', speaking: on });
  }

  private handle(ev: any): void {
    switch (ev?.type) {
      case 'input_audio_buffer.speech_started':
        this.userSpeaking = true;
        this.setSpeaking(false); // the server cuts the voice off when the owner speaks
        this.emit({ type: 'user_speech', speaking: true });
        break;
      case 'input_audio_buffer.speech_stopped':
        this.userSpeaking = false;
        this.emit({ type: 'user_speech', speaking: false });
        this.flushSoon();
        break;
      case 'input_audio_buffer.committed':
        if (typeof ev.item_id === 'string') this.untranscribed.add(ev.item_id);
        break;
      case 'conversation.item.input_audio_transcription.completed': {
        this.untranscribed.delete(ev.item_id);
        const u = ev.usage;
        if (u?.type === 'tokens') { this.usage.transcribeIn += u.input_tokens ?? 0; this.usage.transcribeOut += u.output_tokens ?? 0; }
        else if (u?.type === 'duration') this.usage.transcribeSeconds += u.seconds ?? 0;
        const text = String(ev.transcript ?? '').trim();
        if (text) this.emit({ type: 'user_transcript', text });
        this.settled();
        break;
      }
      case 'conversation.item.input_audio_transcription.failed':
        this.untranscribed.delete(ev.item_id);
        this.settled();
        break;
      case 'response.created':
        this.responding = true;
        break;
      case 'response.output_audio_transcript.delta':
        if (typeof ev.delta === 'string' && ev.delta) this.emit({ type: 'assistant_text', delta: ev.delta });
        this.setSpeaking(true);
        break;
      case 'output_audio_buffer.started':
        this.setSpeaking(true);
        break;
      case 'response.output_audio_transcript.done': {
        const said = String(ev.transcript ?? '').trim();
        if (said) this.emit({ type: 'assistant_transcript', text: said });
        break;
      }
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        this.setSpeaking(false);
        break;
      case 'response.function_call_arguments.done': {
        let args: Record<string, unknown> = {};
        try { const p = JSON.parse(ev.arguments || '{}'); if (p && typeof p === 'object') args = p; } catch { /* the model wrote bad JSON: no arguments */ }
        this.emit({ type: 'tool_call', id: String(ev.call_id), name: String(ev.name), args });
        break;
      }
      case 'response.done': {
        this.responding = false;
        const u = ev.response?.usage;
        let audioOut = 0;
        if (u) {
          const i = u.input_token_details ?? {};
          const c = i.cached_tokens_details ?? {};
          const o = u.output_token_details ?? {};
          const cachedText = c.text_tokens ?? 0;
          const cachedAudio = c.audio_tokens ?? 0;
          this.usage.textIn += Math.max(0, (i.text_tokens ?? 0) - cachedText);
          this.usage.cachedTextIn += cachedText;
          this.usage.audioIn += Math.max(0, (i.audio_tokens ?? 0) - cachedAudio);
          this.usage.cachedAudioIn += cachedAudio;
          this.usage.textOut += o.text_tokens ?? 0;
          audioOut = o.audio_tokens ?? 0;
          this.usage.audioOut += audioOut;
          this.usage.responses += 1;
          this.emit({ type: 'usage', usage: this.snapshot() });
        }
        // The audio is made faster than it plays. With no playback event from the provider, the voice
        // is taken to speak for the length of the audio (one output token is 50 ms).
        if (this.speaking && !this.speakTimer) this.speakTimer = setTimeout(() => this.setSpeaking(false), Math.min(60_000, Math.max(300, audioOut * 50)));
        this.flush();
        break;
      }
      case 'error': {
        const message = String(ev.error?.message ?? 'the voice provider reported an error');
        // A response that could not start leaves the model free: what waits can go.
        this.responding = false;
        this.emit({ type: 'error', message });
        break;
      }
      default:
    }
  }

  private snapshot(): VoiceUsage { return { ...this.usage, seconds: Math.round((Date.now() - this.startedAt) / 1000) }; }

  private settled(): void {
    if (this.untranscribed.size) return;
    for (const w of this.settleWaiters.splice(0)) w();
  }

  settle(ms: number): Promise<void> {
    if (!this.untranscribed.size) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() { clearTimeout(timer); resolve(); }
      this.settleWaiters.push(done);
    });
  }

  /** After the owner stops, the server starts a response by itself. If none comes, what waits goes anyway. */
  private flushSoon(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 800);
  }

  /** Send what waits, when the model is free: one `response.create` for all of it. */
  private flush(): void {
    if (!this.queue.length || this.responding || this.userSpeaking || this.closed) return;
    for (const q of this.queue.splice(0)) for (const item of q.items) this.send({ type: 'conversation.item.create', item });
    this.responding = true;
    this.send({ type: 'response.create' });
  }

  toolResult(id: string, output: unknown): void {
    this.queue.push({ items: [{ type: 'function_call_output', call_id: id, output: JSON.stringify(output) }] });
    this.flush();
  }

  say(text: string): void {
    this.queue.push({ items: [{ type: 'message', role: 'system', content: [{ type: 'input_text', text }] }] });
    this.flush();
  }

  update(input: { instructions: string; tools: unknown[] }): void {
    this.send({ type: 'session.update', session: { type: 'realtime', instructions: input.instructions, tools: input.tools, tool_choice: 'auto' } });
  }

  interrupt(): void {
    if (this.responding) this.send({ type: 'response.cancel' });
    this.send({ type: 'output_audio_buffer.clear' });
    this.setSpeaking(false);
  }

  async close(): Promise<VoiceUsage> {
    if (this.speakTimer) clearTimeout(this.speakTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const w of this.settleWaiters.splice(0)) w();
    const usage = this.snapshot();
    if (this.closed) return usage;
    this.closed = true;
    try { await this.hangup(); } catch { /* the call is gone already, or the provider is unreachable: the socket close below ends our side */ }
    try { this.ws.close(); } catch { /* closed already */ }
    return usage;
  }
}

export interface RealtimeDeps {
  fetch?: typeof fetch;
  socket?: (url: string, key: string) => SocketLike;
}

export function createRealtimeProvider(deps: RealtimeDeps = {}): VoiceProvider {
  const doFetch = deps.fetch ?? fetch;
  const socket = deps.socket ?? ((url: string, key: string) => new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } }) as unknown as SocketLike);
  return {
    id: 'realtime',
    label: 'OpenAI Realtime',
    models: ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'],
    instructions: voiceInstructions,
    async createCall(input) {
      const form = new FormData();
      form.set('sdp', input.offerSdp);
      form.set('session', JSON.stringify(realtimeSessionConfig(input)));
      const r = await doFetch(`${API}/realtime/calls`, { method: 'POST', headers: { Authorization: `Bearer ${input.key}` }, body: form });
      const body = await r.text();
      if (!r.ok) throw new VoiceProviderError(providerMessage(body, r.status), r.status);
      const callId = (r.headers.get('Location') ?? '').split('/').pop() ?? '';
      if (!callId) throw new VoiceProviderError('The voice provider gave no call id.', 502);
      const control = new RealtimeControl(
        socket(`${WSS}/realtime?call_id=${encodeURIComponent(callId)}`, input.key),
        async () => { await doFetch(`${API}/realtime/calls/${encodeURIComponent(callId)}/hangup`, { method: 'POST', headers: { Authorization: `Bearer ${input.key}` } }); },
      );
      return { answerSdp: body, callId, control };
    },
  };
}

/** The provider's own error message, short, with no key in it (the provider never echoes the key). */
export function providerMessage(body: string, status: number): string {
  try {
    const m = JSON.parse(body)?.error?.message;
    if (typeof m === 'string' && m) return m.slice(0, 300);
  } catch { /* not JSON */ }
  return `The voice provider answered ${status}.`;
}
