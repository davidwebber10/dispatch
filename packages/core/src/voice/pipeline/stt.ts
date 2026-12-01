/**
 * Voice pipeline (4.18.0): speech-to-text. The owner's audio (PCM16 24 kHz from the browser) goes to
 * OpenAI (Realtime transcription, `gpt-4o-transcribe`) or Deepgram (`nova-3` streaming). Both find
 * the end of speech themselves (300 ms, DV-4) and give the engine three things: speech started,
 * speech stopped, and the final text of an utterance.
 *
 * The key goes in a header of the socket. It is never in a URL or a log line.
 */
import WebSocket from 'ws';
import { SAMPLE_RATE } from './speech.js';

export type SttVendor = 'openai' | 'deepgram';
export type SttEvent = { type: 'speech'; on: boolean } | { type: 'final'; text: string } | { type: 'error'; message: string } | { type: 'closed' };

interface SocketLike {
  readyState: number;
  send(data: string | Buffer): void;
  close(): void;
  on(event: string, cb: (...args: any[]) => void): unknown;
}

export interface SttDeps { socket?: (url: string, headers: Record<string, string>) => SocketLike }

export interface SttStream {
  on(listener: (e: SttEvent) => void): void;
  write(pcm: Buffer): void;
  /** An utterance was heard and its text has not come yet. */
  readonly pending: boolean;
  close(): void;
}

export const STT_TRANSCRIBE_MODEL = 'gpt-4o-transcribe';
export const DEEPGRAM_STT_MODEL = 'nova-3';
export const SILENCE_MS = 300;
const OPEN = 1;
/** Audio that waits for the socket to open: at most this many chunks (about 4 s). */
const MAX_WAITING = 100;

export function createStt(vendor: SttVendor, key: string, deps: SttDeps = {}): SttStream {
  const socket = deps.socket ?? ((url: string, headers: Record<string, string>) => new WebSocket(url, { headers }) as unknown as SocketLike);
  const listeners: ((e: SttEvent) => void)[] = [];
  const emit = (e: SttEvent) => { for (const l of listeners) { try { l(e); } catch { /* a listener's error is its own */ } } };
  const waiting: Buffer[] = [];
  let closed = false;
  let opened = false;
  const untranscribed = new Set<string>();
  // Deepgram: the final parts of the utterance so far, and whether it is in speech.
  let parts: string[] = [];
  let inSpeech = false;
  let interim = false;

  const url = vendor === 'openai'
    ? 'wss://api.openai.com/v1/realtime?intent=transcription'
    : `wss://api.deepgram.com/v1/listen?${new URLSearchParams({ model: DEEPGRAM_STT_MODEL, encoding: 'linear16', sample_rate: String(SAMPLE_RATE), channels: '1', interim_results: 'true', endpointing: String(SILENCE_MS), vad_events: 'true', utterance_end_ms: '1000', smart_format: 'true', punctuate: 'true' })}`;
  const headers = vendor === 'openai' ? { Authorization: `Bearer ${key}` } : { Authorization: `Token ${key}` };
  const ws = socket(url, headers);

  const sendAudio = (pcm: Buffer) => {
    if (vendor === 'openai') ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') }));
    else ws.send(pcm);
  };

  const finishUtterance = () => {
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    parts = [];
    interim = false;
    if (inSpeech) { inSpeech = false; emit({ type: 'speech', on: false }); }
    if (text) emit({ type: 'final', text });
  };

  ws.on('open', () => {
    opened = true;
    if (vendor === 'openai') {
      ws.send(JSON.stringify({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: SAMPLE_RATE },
              noise_reduction: { type: 'near_field' },
              transcription: { model: STT_TRANSCRIBE_MODEL },
              turn_detection: { type: 'server_vad', threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: SILENCE_MS },
            },
          },
        },
      }));
    }
    for (const b of waiting.splice(0)) sendAudio(b);
  });
  ws.on('message', (raw: unknown) => {
    let ev: any;
    try { ev = JSON.parse(String(raw)); } catch { return; }
    if (vendor === 'openai') {
      switch (ev?.type) {
        case 'input_audio_buffer.speech_started': emit({ type: 'speech', on: true }); break;
        case 'input_audio_buffer.speech_stopped': emit({ type: 'speech', on: false }); break;
        case 'input_audio_buffer.committed': if (typeof ev.item_id === 'string') untranscribed.add(ev.item_id); break;
        case 'conversation.item.input_audio_transcription.completed': {
          untranscribed.delete(ev.item_id);
          const text = String(ev.transcript ?? '').trim();
          if (text) emit({ type: 'final', text });
          break;
        }
        case 'conversation.item.input_audio_transcription.failed': untranscribed.delete(ev.item_id); break;
        case 'error': emit({ type: 'error', message: String(ev.error?.message ?? 'speech-to-text error').slice(0, 300) }); break;
        default:
      }
      return;
    }
    switch (ev?.type) {
      case 'SpeechStarted':
        if (!inSpeech) { inSpeech = true; emit({ type: 'speech', on: true }); }
        break;
      case 'Results': {
        const text = String(ev.channel?.alternatives?.[0]?.transcript ?? '').trim();
        if (text && !inSpeech) { inSpeech = true; emit({ type: 'speech', on: true }); }
        if (!ev.is_final) { interim = !!text || interim; break; }
        if (text) parts.push(text);
        interim = false;
        if (ev.speech_final) finishUtterance();
        break;
      }
      case 'UtteranceEnd': if (parts.length || inSpeech) finishUtterance(); break;
      case 'Error': emit({ type: 'error', message: String(ev.description ?? ev.message ?? 'speech-to-text error').slice(0, 300) }); break;
      default:
    }
  });
  ws.on('error', () => emit({ type: 'error', message: `${vendor === 'openai' ? 'OpenAI' : 'Deepgram'} speech-to-text could not be reached.` }));
  ws.on('close', () => { if (!closed) { closed = true; emit({ type: 'closed' }); } });

  return {
    on: (l) => { listeners.push(l); },
    write(pcm) {
      if (closed) return;
      if (!opened || ws.readyState !== OPEN) { if (waiting.length < MAX_WAITING) waiting.push(pcm); return; }
      sendAudio(pcm);
    },
    get pending() { return vendor === 'openai' ? untranscribed.size > 0 : parts.length > 0 || interim; },
    close() {
      if (closed) return;
      closed = true;
      try { if (vendor === 'deepgram' && ws.readyState === OPEN) ws.send(JSON.stringify({ type: 'CloseStream' })); } catch { /* gone */ }
      try { ws.close(); } catch { /* closed */ }
    },
  };
}
