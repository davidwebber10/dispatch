/**
 * Voice providers (4.18.0): Cartesia, ElevenLabs and Deepgram beside OpenAI, in the ONE voice service.
 * Each provider has its own key, picked by the NAME of a secret; a provider with no key cannot be
 * picked; a pipeline session needs no SDP and its audio goes through the daemon's socket.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { initSchema } from '../../src/db/schema.js';
import { VoiceService } from '../../src/voice/service.js';
import { createVoiceRouter } from '../../src/routes/voice.js';
import { voiceInstructions } from '../../src/voice/prompt.js';
import { emptyUsage, type VoiceControl, type VoiceEvent, type VoiceProvider, type VoiceUsage } from '../../src/voice/types.js';
import { NO_CAPS, type VoiceTarget } from '../../src/voice/target.js';

class FakeControl implements VoiceControl {
  l: (e: VoiceEvent) => void = () => {};
  audio: Buffer[] = []; playedN = 0; attached: any = null; detached = 0;
  usage: VoiceUsage = { ...emptyUsage(), sttSeconds: 60, ttsChars: 1000, mindIn: 10, mindOut: 5 };
  on(l: (e: VoiceEvent) => void) { this.l = l; }
  settle() { return Promise.resolve(); }
  toolResult() {} say() {} interrupt() {} update() {}
  close() { return Promise.resolve(this.usage); }
  attach(s: any) { this.attached = s; }
  detach() { this.detached += 1; }
  audioIn(b: Buffer) { this.audio.push(b); }
  played() { this.playedN += 1; }
}

const VAULT: Record<string, string> = { OPENAI_K: 'sk-o', DG_K: 'dg-secret', CART_K: 'ca-secret' };
let db: Database.Database; let calls: any[]; let controls: FakeControl[]; let events: any[];

const webrtc: VoiceProvider = { id: 'realtime', label: 'OpenAI Realtime', models: ['gpt-realtime-2.1'], instructions: voiceInstructions, async createCall(i) { calls.push(i); const c = new FakeControl(); controls.push(c); return { answerSdp: 'v=0\r\na', callId: 'x', control: c }; } };
const pipe = (id: 'cartesia' | 'elevenlabs' | 'deepgram'): VoiceProvider => ({
  id, label: id, kind: 'pipeline', keyName: id, models: ['m'], instructions: voiceInstructions,
  async createCall(i) { calls.push({ provider: id, ...i }); const c = new FakeControl(); controls.push(c); return { answerSdp: '', callId: 'p', control: c }; },
});

const thread: VoiceTarget = {
  kind: 'thread', id: 't1', caps: NO_CAPS, info: () => ({ label: 'Release', project: 'p', status: 'idle', activity: null, task: '', harness: 'claude' }),
  context: () => '', status: () => ({}), activity: () => [], pending: () => null, subscribe: () => () => {},
  send: () => 'started', answer: () => false, interrupt: () => false, record: () => {},
};

function make(fetchImpl?: typeof fetch) {
  return new VoiceService({
    db, secrets: { getSecret: async (n) => VAULT[n] ?? null }, broadcaster: { broadcast: (e: any) => events.push(e) },
    chat: () => undefined, thread: (id) => (id === 't1' ? thread : null), hub: null,
    providers: [webrtc, pipe('cartesia'), pipe('elevenlabs'), pipe('deepgram')],
    ...(fetchImpl ? { speech: { fetch: fetchImpl } } : {}),
  });
}
const app = (svc: VoiceService) => { const a = express(); a.use(express.json()); a.use('/api/voice', createVoiceRouter(svc)); return a; };

beforeEach(() => { db = new Database(':memory:'); initSchema(db); calls = []; controls = []; events = []; });
afterEach(() => { vi.restoreAllMocks(); });

describe('one key per provider, by the name of a secret', () => {
  it('status lists every provider with its kind and key state; no key value anywhere', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'OPENAI_K', keys: { cartesia: 'CART_K' } });
    const s: any = await svc.status();
    expect(s.providers.map((p: any) => [p.id, p.kind, p.keyState])).toEqual([
      ['realtime', 'webrtc', 'ok'], ['cartesia', 'pipeline', 'ok'], ['elevenlabs', 'pipeline', 'none'], ['deepgram', 'pipeline', 'none'],
    ]);
    expect(s.keyStates).toEqual({ openai: 'ok', cartesia: 'ok', elevenlabs: 'none', deepgram: 'none' });
    expect(s.settings).toMatchObject({ provider: 'realtime', secretName: 'OPENAI_K', keys: { openai: 'OPENAI_K', cartesia: 'CART_K', elevenlabs: '', deepgram: '' }, stt: 'openai', voices: {} });
    expect(JSON.stringify(s)).not.toMatch(/ca-secret|sk-o|dg-secret/);
  });

  it('a pipeline provider needs its speech key AND the speech-to-text key', async () => {
    const svc = make();
    svc.setSettings({ keys: { deepgram: 'DG_K' }, stt: 'openai' });
    expect(((await svc.status()) as any).providers.find((p: any) => p.id === 'deepgram').keyState).toBe('none');
    svc.setSettings({ stt: 'deepgram' });
    expect(((await svc.status()) as any).providers.find((p: any) => p.id === 'deepgram').keyState).toBe('ok');
  });

  it('a provider with no key can be picked; a call then says that it needs a key (409 no_key at the start)', async () => {
    const svc = make();
    const r = await request(app(svc)).put('/api/voice/settings').send({ provider: 'elevenlabs' });
    expect(r.status).toBe(200);
    expect(svc.settings().provider).toBe('elevenlabs');
    expect(((await svc.status()) as any).providers.find((p: any) => p.id === 'elevenlabs').keyState).not.toBe('ok');
    const s = await request(app(svc)).post('/api/voice/session').send({ target: { kind: 'thread', id: 't1' }, transport: 'ws' });
    expect(s.status).toBe(409);
    expect(s.body).toMatchObject({ code: 'no_key', provider: 'elevenlabs' });
    expect(s.body.error).toMatch(/ElevenLabs/);
  });

  it('a picked secret that has no value reads as missing; a bad name is refused', async () => {
    const svc = make();
    svc.setSettings({ keys: { elevenlabs: 'NOT_THERE' } });
    expect(((await svc.status()) as any).keyStates.elevenlabs).toBe('missing');
    expect(() => svc.setSettings({ keys: { elevenlabs: 'bad name!' } })).toThrow();
    expect(() => svc.setSettings({ keys: { nope: 'X' } as any })).toThrow();
  });

  it('the voice of each provider and the speech-to-text choice are saved', async () => {
    const svc = make();
    const r = await request(app(svc)).put('/api/voice/settings').send({ voice: { provider: 'deepgram', id: 'aura-2-luna-en' } });
    expect(r.body.settings.voices).toEqual({ deepgram: 'aura-2-luna-en' });
    expect(() => svc.setSettings({ voice: { provider: 'deepgram', id: '' } })).toThrow();
    expect(() => svc.setSettings({ stt: 'whisper' as any })).toThrow();
  });
});

describe('a pipeline session', () => {
  beforeEach(() => {});
  it('starts with no SDP, gives the socket transport, and the provider gets both keys, the voice and the stt', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'OPENAI_K', keys: { cartesia: 'CART_K' }, voice: { provider: 'cartesia', id: 'c-voice' } });
    svc.setSettings({ provider: 'cartesia' });
    const r = await request(app(svc)).post('/api/voice/session').send({ target: { kind: 'thread', id: 't1' }, transport: 'ws' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ transport: 'ws', audio: { sampleRate: 24000, format: 'pcm16' }, provider: 'cartesia', target: { kind: 'thread', id: 't1' } });
    expect(calls[0]).toMatchObject({ provider: 'cartesia', keys: { tts: 'ca-secret', stt: 'sk-o' }, voice: 'c-voice', stt: 'openai', offerSdp: '' });
    expect(JSON.stringify(r.body)).not.toMatch(/secret|sk-o/);
    await svc.shutdown();
  });

  it('a missing key at the start is 409 no_key with the provider', async () => {
    const svc = make();
    svc.setSettings({ keys: { cartesia: 'CART_K' } });
    svc.setSettings({ secretName: 'OPENAI_K' });
    svc.setSettings({ provider: 'cartesia' });
    svc.setSettings({ secretName: '' });
    const r = await request(app(svc)).post('/api/voice/session').send({ target: { kind: 'thread', id: 't1' }, transport: 'ws' });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'no_key', provider: 'cartesia' });
  });

  it('the audio socket: binary frames are mic audio, "played" ends the speech, a close ends the call; the voice goes back as binary', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'OPENAI_K', keys: { deepgram: 'DG_K' } });
    svc.setSettings({ provider: 'deepgram' });
    const started = await svc.start({ target: { kind: 'thread', id: 't1' }, transport: 'ws' });
    const ws = Object.assign(new EventEmitter(), { sent: [] as any[], closed: [] as any[], readyState: 1, send(d: any) { this.sent.push(d); }, close(c?: number) { this.closed.push(c); } });
    svc.attachAudio(started.id, ws as any);
    const c = controls[0];
    expect(c.attached).toBeTruthy();
    ws.emit('message', Buffer.alloc(1920), true);
    expect(c.audio).toHaveLength(1);
    ws.emit('message', Buffer.from(JSON.stringify({ type: 'played' })), false);
    expect(c.playedN).toBe(1);
    c.attached.send(Buffer.alloc(4));
    expect(ws.sent).toHaveLength(1);
    ws.emit('close');
    expect(c.detached).toBe(1);
    const other = Object.assign(new EventEmitter(), { closed: [] as any[], close(code?: number) { this.closed.push(code); }, send() {} });
    svc.attachAudio('nope', other as any);
    expect(other.closed).toEqual([4404]);
    await svc.shutdown();
  });

  it('a webrtc provider still needs its SDP offer', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'OPENAI_K' });
    await expect(svc.start({ target: { kind: 'thread', id: 't1' } })).rejects.toMatchObject({ status: 400, code: 'bad_offer' });
    const r = await svc.start({ sdp: 'v=0\r\n', target: { kind: 'thread', id: 't1' } });
    expect(r).toMatchObject({ sdp: 'v=0\r\na', provider: 'realtime' });
    expect(calls[0].voice).toBe('marin');
    await svc.shutdown();
  });

  it('a pipeline session is priced by its speech-to-text seconds and speech characters', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'OPENAI_K', keys: { deepgram: 'DG_K' }, stt: 'deepgram' });
    svc.setSettings({ provider: 'deepgram' });
    const s = await svc.start({ target: { kind: 'thread', id: 't1' }, transport: 'ws' });
    await svc.end(s.id);
    const row = db.prepare('SELECT cost_usd, model FROM voice_sessions').get() as { cost_usd: number; model: string };
    // Deepgram nova-3 60 s ($0.0077) + Aura-2 1,000 characters ($0.030); the Haiku mind runs on the owner's plan.
    expect(row.cost_usd).toBeCloseTo(0.0077 + 0.03, 4);
  });
});

describe('voices and the preview', () => {
  it('lists curated voices with no request, and API voices with the key; a provider with no key and no list is 409', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'c1', name: 'Katie' }] }) })) as any;
    const svc = make(f);
    const a = app(svc);
    expect((await request(a).get('/api/voice/voices?provider=deepgram')).body.source).toBe('curated');
    expect((await request(a).get('/api/voice/voices?provider=realtime')).body.voices.map((v: any) => v.id)).toContain('marin');
    expect((await request(a).get('/api/voice/voices?provider=cartesia')).status).toBe(409);
    svc.setSettings({ keys: { cartesia: 'CART_K' } });
    expect((await request(a).get('/api/voice/voices?provider=cartesia')).body).toEqual({ source: 'api', voices: [{ id: 'c1', name: 'Katie' }] });
    expect(f.mock.calls[0][1].headers['X-API-Key']).toBe('ca-secret');
    expect((await request(a).get('/api/voice/voices?provider=nope')).status).toBe(400);
  });

  it('the preview is a WAV file made by the provider with its key', async () => {
    const f = vi.fn(async () => ({ ok: true, status: 200, body: { async *[Symbol.asyncIterator]() { yield new Uint8Array(480); } } })) as any;
    const svc = make(f);
    svc.setSettings({ keys: { deepgram: 'DG_K' } });
    const r = await request(app(svc)).post('/api/voice/preview').send({ provider: 'deepgram', voice: 'aura-2-luna-en' }).buffer(true).parse((res, cb) => { const b: Buffer[] = []; res.on('data', (d: Buffer) => b.push(d)); res.on('end', () => cb(null, Buffer.concat(b))); });
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toMatch(/audio\/wav/);
    expect((r.body as Buffer).subarray(0, 4).toString()).toBe('RIFF');
    expect((await request(app(svc)).post('/api/voice/preview').send({ provider: 'elevenlabs', voice: 'x' })).status).toBe(409);
  });
});
