/**
 * Voice provider: GPT-Live (gpt-live-1.1).
 *
 * The call: `POST /v1/live/sessions` with JSON `{ session, transport: { type: "webrtc", sdp } }`.
 * The answer holds the session id and the SDP answer. The control: a WebSocket to
 * `/v1/live/sessions/{id}/attach` (the "sideband"). The event shapes here were read from a live
 * session on 2026-11-28.
 *
 * GPT-Live differs from the Realtime API in three ways that matter here:
 *  - It has no tools of its own. It delegates each task to a backend ("Responses delegation"): a
 *    small text model that gets the three tools. The daemon runs each tool call the backend makes.
 *  - It gives no "speech started/stopped" events and no finished-utterance event, only transcript
 *    fragments. The speaking state and the utterances are made here from the fragments and their timing.
 *  - It bills by the second while the session is open (less on standby), not by tokens. The idle
 *    limit in session.ts is what stops a forgotten session.
 */
import WebSocket from 'ws';
import { emptyUsage, VoiceProviderError, type CreateCallInput, type VoiceControl, type VoiceEvent, type VoiceProvider, type VoiceUsage } from './types.js';
import { providerMessage } from './realtime.js';
import { backendInstructions, liveInstructions } from './prompt.js';

const API = 'https://api.openai.com/v1';
const WSS = 'wss://api.openai.com/v1';

/** The text model that runs the tools for GPT-Live. Small and fast: it only picks a tool and reports. */
export const LIVE_BACKEND_MODEL = 'gpt-5.6-luna';
const VOICE_NAME = 'marin';
/** No fragment for this long ends an utterance of the owner, or a sentence of the voice. */
const GAP_MS = 1200;
/** Inference pauses after this many silent seconds (the cheaper standby rate); speech wakes it. 60 is the provider's maximum. */
const STANDBY_AFTER_S = 60;

export function liveSessionConfig(input: Pick<CreateCallInput, 'model' | 'instructions' | 'tools'>, backendInstructions: string): Record<string, unknown> {
  return {
    model: input.model,
    instructions: input.instructions,
    audio: { output: { voice: VOICE_NAME } },
    wake_policy: { type: 'speech' },
    idle_timeout_s: STANDBY_AFTER_S,
    delegation: {
      type: 'responses',
      responses: { model: LIVE_BACKEND_MODEL, instructions: backendInstructions, tools: input.tools, tool_choice: 'auto', parallel_tool_calls: false },
    },
  };
}

interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  on(event: string, cb: (...args: any[]) => void): unknown;
}

export class LiveControl implements VoiceControl {
  private readonly listeners: ((e: VoiceEvent) => void)[] = [];
  private readonly usage: VoiceUsage = emptyUsage();
  private readonly seen = new Set<string>();
  /** Backend responses already counted (each is billed once). */
  private readonly counted = new Set<string>();
  private heard = '';
  /** What the voice says now, from its transcript fragments. One line of the talk when it stops. */
  private said = '';
  private hearTimer: NodeJS.Timeout | null = null;
  private userSpeaking = false;
  private speaking = false;
  private speakTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private n = 0;
  private onClosed: (() => void) | null = null;

  constructor(private readonly ws: SocketLike, private readonly gapMs: number = GAP_MS) {
    ws.on('message', (raw: unknown) => {
      let ev: any;
      try { ev = JSON.parse(String(raw)); } catch { return; }
      // The attach replays the last 3 seconds: an event seen twice must not run a tool twice.
      if (typeof ev?.event_id === 'string') {
        if (this.seen.has(ev.event_id)) return;
        this.seen.add(ev.event_id);
        if (this.seen.size > 4000) this.seen.delete(this.seen.values().next().value!);
      }
      try { this.handle(ev); } catch (err) { this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) }); }
    });
    ws.on('open', () => this.emit({ type: 'ready' }));
    ws.on('close', () => { this.onClosed?.(); if (!this.closed) { this.closed = true; this.emit({ type: 'closed', reason: 'the control connection closed' }); } });
    ws.on('error', (err: unknown) => this.emit({ type: 'error', message: err instanceof Error ? err.message : String(err) }));
  }

  on(listener: (e: VoiceEvent) => void): void { this.listeners.push(listener); }
  private emit(e: VoiceEvent): void { for (const l of this.listeners) l(e); }
  private send(o: Record<string, unknown>): void {
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ event_id: `dispatch_${++this.n}`, ...o }));
  }

  private endUtterance(): void {
    if (this.hearTimer) { clearTimeout(this.hearTimer); this.hearTimer = null; }
    const text = this.heard.replace(/\s+/g, ' ').trim();
    this.heard = '';
    if (this.userSpeaking) { this.userSpeaking = false; this.emit({ type: 'user_speech', speaking: false }); }
    if (text) this.emit({ type: 'user_transcript', text });
  }

  private setSpeaking(on: boolean): void {
    if (this.speakTimer) { clearTimeout(this.speakTimer); this.speakTimer = null; }
    if (on) this.speakTimer = setTimeout(() => this.setSpeaking(false), this.gapMs);
    if (!on) this.endSaid();
    if (this.speaking === on) return;
    this.speaking = on;
    this.emit({ type: 'assistant_speech', speaking: on });
  }

  private endSaid(): void {
    const text = this.said.replace(/\s+/g, ' ').trim();
    this.said = '';
    if (text) this.emit({ type: 'assistant_transcript', text });
  }

  private handle(ev: any): void {
    switch (ev?.type) {
      case 'session.input_transcript.delta':
        // The owner speaks: what the voice said before it is one line of the talk.
        if (this.said) this.endSaid();
        if (!this.userSpeaking) { this.userSpeaking = true; this.emit({ type: 'user_speech', speaking: true }); }
        this.heard += String(ev.delta ?? '');
        if (this.hearTimer) clearTimeout(this.hearTimer);
        this.hearTimer = setTimeout(() => this.endUtterance(), this.gapMs);
        break;
      case 'session.output_transcript.delta':
        // The voice answers: what the owner said before it is one utterance.
        if (this.heard) this.endUtterance();
        this.said += String(ev.delta ?? '');
        if (ev.delta) this.emit({ type: 'assistant_text', delta: String(ev.delta) });
        this.setSpeaking(true);
        break;
      case 'response.event': {
        const e = ev.event;
        if (e?.type === 'response.output_item.done' && e.item?.type === 'function_call') {
          // The owner's words that led here are complete: the gate reads them next.
          if (this.heard) this.endUtterance();
          let args: Record<string, unknown> = {};
          try { const p = JSON.parse(e.item.arguments || '{}'); if (p && typeof p === 'object') args = p; } catch { /* bad JSON: no arguments */ }
          this.emit({ type: 'tool_call', id: String(e.item.call_id), name: String(e.item.name), args });
        } else if (e?.type === 'response.completed') {
          const id = String(e.response?.id ?? '');
          const u = e.response?.usage;
          if (u && id && !this.counted.has(id)) {
            this.counted.add(id);
            const cached = u.input_tokens_details?.cached_tokens ?? 0;
            this.usage.backendIn += Math.max(0, (u.input_tokens ?? 0) - cached);
            this.usage.backendCachedIn += cached;
            this.usage.backendOut += u.output_tokens ?? 0;
            this.usage.responses += 1;
            this.emit({ type: 'usage', usage: { ...this.usage } });
          }
        }
        break;
      }
      case 'session.usage.updated':
        // A running total: it replaces the last figure, it is not added to it.
        this.usage.seconds = Number(ev.usage?.seconds ?? this.usage.seconds);
        this.emit({ type: 'usage', usage: { ...this.usage } });
        break;
      case 'session.closed':
        if (ev.usage?.seconds != null) this.usage.seconds = Number(ev.usage.seconds);
        this.onClosed?.();
        if (!this.closed) { this.closed = true; this.emit({ type: 'closed', reason: String(ev.reason ?? 'closed') }); }
        break;
      case 'error': {
        const message = String(ev.error?.message ?? 'the voice provider reported an error');
        this.emit({ type: 'error', message });
        break;
      }
      default:
    }
  }

  /** The fragments so far are the utterance: there is no later "final" event to wait for. */
  settle(_ms: number): Promise<void> {
    if (this.heard) this.endUtterance();
    return Promise.resolve();
  }

  toolResult(id: string, output: unknown): void {
    this.send({ type: 'response.item.create', item: { type: 'function_call_output', call_id: id, output: JSON.stringify(output) } });
    this.send({ type: 'response.create' });
  }

  say(text: string): void {
    this.send({ type: 'session.commentary.append', delegation_id: null, content: text });
  }

  /** A new target on the same call. Not verified live: GPT-Live's session.update shape is taken from its create body. */
  update(input: { instructions: string; tools: unknown[]; backend?: string }): void {
    this.send({ type: 'session.update', session: { instructions: input.instructions, delegation: { type: 'responses', responses: { model: LIVE_BACKEND_MODEL, ...(input.backend ? { instructions: input.backend } : {}), tools: input.tools, tool_choice: 'auto', parallel_tool_calls: false } } } });
  }

  /** GPT-Live has no "cancel speech" command: an instruction is how the application redirects it. The browser mutes the audio at once. */
  interrupt(): void {
    this.send({ type: 'session.instructions.append', delegation_id: null, content: 'Stop speaking now. Say nothing more about this. Wait for the user.' });
    this.setSpeaking(false);
  }

  async close(): Promise<VoiceUsage> {
    if (this.hearTimer) clearTimeout(this.hearTimer);
    if (this.speakTimer) clearTimeout(this.speakTimer);
    if (!this.closed && this.ws.readyState === WebSocket.OPEN) {
      // The final seconds come with `session.closed`: ask, then wait a short time for it.
      const done = new Promise<void>((resolve) => { this.onClosed = resolve; });
      this.send({ type: 'session.close' });
      this.closed = true;
      let timer!: NodeJS.Timeout;
      await Promise.race([done, new Promise<void>((resolve) => { timer = setTimeout(resolve, 5000); })]);
      clearTimeout(timer);
    }
    this.closed = true;
    try { this.ws.close(); } catch { /* closed already */ }
    return { ...this.usage };
  }
}

export interface LiveDeps {
  fetch?: typeof fetch;
  socket?: (url: string, key: string) => SocketLike;
  backendInstructions?: () => string;
}

export function createLiveProvider(deps: LiveDeps = {}): VoiceProvider {
  const doFetch = deps.fetch ?? fetch;
  const socket = deps.socket ?? ((url: string, key: string) => new WebSocket(url, { headers: { Authorization: `Bearer ${key}` } }) as unknown as SocketLike);
  return {
    id: 'live',
    label: 'GPT-Live',
    models: ['gpt-live-1.1'],
    instructions: liveInstructions,
    async createCall(input) {
      const r = await doFetch(`${API}/live/sessions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${input.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: liveSessionConfig(input, input.backend ?? (deps.backendInstructions ?? (() => backendInstructions()))()), transport: { type: 'webrtc', sdp: input.offerSdp } }),
      });
      const body = await r.text();
      if (!r.ok) throw new VoiceProviderError(providerMessage(body, r.status), r.status);
      let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      const callId = String(parsed?.session?.id ?? '');
      const answerSdp = String(parsed?.transport?.sdp ?? '');
      if (!callId || !answerSdp) throw new VoiceProviderError('The voice provider gave no session.', 502);
      const control = new LiveControl(socket(`${WSS}/live/sessions/${encodeURIComponent(callId)}/attach`, input.key));
      return { answerSdp, callId, control };
    },
  };
}
