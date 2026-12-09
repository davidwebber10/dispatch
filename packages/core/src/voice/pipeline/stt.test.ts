import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { createStt, type SttEvent } from './stt.js';

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent: any[] = [];
  closed = 0;
  send(d: any) { this.sent.push(typeof d === 'string' ? JSON.parse(d) : d); }
  close() { this.closed += 1; }
  feed(o: unknown) { this.emit('message', Buffer.from(JSON.stringify(o))); }
}

function open(vendor: 'openai' | 'deepgram') {
  const sockets: { url: string; headers: Record<string, string>; ws: FakeSocket }[] = [];
  const stt = createStt(vendor, 'key-1', { socket: (url, headers) => { const ws = new FakeSocket(); sockets.push({ url, headers, ws }); return ws as any; } });
  const got: SttEvent[] = [];
  stt.on((e) => got.push(e));
  return { stt, got, s: sockets[0] };
}

describe('OpenAI speech-to-text (Realtime transcription)', () => {
  it('opens a transcription session with server VAD 300 ms and the key in a header', () => {
    const { s } = open('openai');
    expect(s.url).toBe('wss://api.openai.com/v1/realtime?intent=transcription');
    expect(s.headers.Authorization).toBe('Bearer key-1');
    s.ws.emit('open');
    expect(s.ws.sent[0]).toMatchObject({ type: 'session.update', session: { type: 'transcription', audio: { input: { format: { type: 'audio/pcm', rate: 24000 }, turn_detection: { type: 'server_vad', silence_duration_ms: 300 }, transcription: { model: 'gpt-4o-transcribe' } } } } });
  });
  it('appends audio as base64, and turns the events into speech edges and finals', async () => {
    const { stt, got, s } = open('openai');
    s.ws.emit('open');
    stt.write(Buffer.from([1, 0, 2, 0]));
    expect(s.ws.sent[1]).toEqual({ type: 'input_audio_buffer.append', audio: Buffer.from([1, 0, 2, 0]).toString('base64') });
    s.ws.feed({ type: 'input_audio_buffer.speech_started' });
    s.ws.feed({ type: 'input_audio_buffer.speech_stopped' });
    s.ws.feed({ type: 'input_audio_buffer.committed', item_id: 'i1' });
    expect(stt.pending).toBe(true);
    s.ws.feed({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'i1', transcript: ' Add a retry. ' });
    expect(stt.pending).toBe(false);
    expect(got).toEqual([{ type: 'speech', on: true }, { type: 'speech', on: false }, { type: 'final', text: 'Add a retry.' }]);
  });
  it('audio before the socket opens waits, then goes', () => {
    const { stt, s } = open('openai');
    stt.write(Buffer.from([1, 0]));
    expect(s.ws.sent).toEqual([]);
    s.ws.emit('open');
    expect(s.ws.sent.map((x) => x.type)).toEqual(['session.update', 'input_audio_buffer.append']);
  });
});

describe('Deepgram speech-to-text (nova-3 streaming)', () => {
  it('opens with linear16 24 kHz, endpointing 300 ms, VAD events, the key as a Token header', () => {
    const { s } = open('deepgram');
    expect(s.url).toContain('wss://api.deepgram.com/v1/listen?');
    expect(s.url).toContain('encoding=linear16');
    expect(s.url).toContain('sample_rate=24000');
    expect(s.url).toContain('endpointing=300');
    expect(s.url).toContain('vad_events=true');
    expect(s.url).not.toContain('key-1');
    expect(s.headers.Authorization).toBe('Token key-1');
  });
  it('sends raw audio, joins the final parts of an utterance, and ends it at speech_final', () => {
    const { stt, got, s } = open('deepgram');
    s.ws.emit('open');
    stt.write(Buffer.from([5, 0]));
    expect(Buffer.isBuffer(s.ws.sent[0])).toBe(true);
    s.ws.feed({ type: 'SpeechStarted' });
    s.ws.feed({ type: 'Results', is_final: false, channel: { alternatives: [{ transcript: 'add a' }] } });
    expect(stt.pending).toBe(true);
    s.ws.feed({ type: 'Results', is_final: true, speech_final: false, channel: { alternatives: [{ transcript: 'Add a retry' }] } });
    s.ws.feed({ type: 'Results', is_final: true, speech_final: true, channel: { alternatives: [{ transcript: 'to the upload.' }] } });
    expect(got).toEqual([{ type: 'speech', on: true }, { type: 'speech', on: false }, { type: 'final', text: 'Add a retry to the upload.' }]);
    expect(stt.pending).toBe(false);
  });
  it('UtteranceEnd ends an utterance that had no speech_final', () => {
    const { got, s } = open('deepgram');
    s.ws.emit('open');
    s.ws.feed({ type: 'SpeechStarted' });
    s.ws.feed({ type: 'Results', is_final: true, speech_final: false, channel: { alternatives: [{ transcript: 'Yes.' }] } });
    s.ws.feed({ type: 'UtteranceEnd' });
    expect(got.slice(-1)).toEqual([{ type: 'final', text: 'Yes.' }]);
  });
  it('close says CloseStream and closes once', () => {
    const { stt, s } = open('deepgram');
    s.ws.emit('open');
    stt.close(); stt.close();
    expect(s.ws.sent.slice(-1)).toEqual([{ type: 'CloseStream' }]);
    expect(s.ws.closed).toBe(1);
  });
});
