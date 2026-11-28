import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { EndlessService } from '../../src/endless/service.js';
import { VoiceService, VoiceError, VOICE_KEY_SECRET, DEFAULT_VOICE } from '../../src/voice/service.js';
import { createVoiceRouter } from '../../src/routes/voice.js';
import { emptyUsage, VoiceProviderError, type VoiceControl, type VoiceEvent, type VoiceProvider, type VoiceUsage } from '../../src/voice/types.js';
import { voiceCostUsd } from '../../src/analytics/pricing.js';
import { liveInstructions, voiceInstructions } from '../../src/voice/prompt.js';
import { FakeSummarizer } from '../endless/fake-summarizer.js';
import { FakeManager } from '../endless/fake-manager.js';

class FakeControl implements VoiceControl {
  listener: (e: VoiceEvent) => void = () => {};
  closed = 0;
  usage: VoiceUsage = { ...emptyUsage(), textIn: 1000, audioIn: 500, audioOut: 2000, textOut: 100, responses: 3 };
  on(l: (e: VoiceEvent) => void): void { this.listener = l; }
  settle(): Promise<void> { return Promise.resolve(); }
  toolResult(): void {}
  say(): void {}
  interrupt(): void {}
  close(): Promise<VoiceUsage> { this.closed += 1; return Promise.resolve(this.usage); }
}

let root: string; let db: Database.Database; let chat: EndlessService; let fake: FakeManager;
let secret: string | null; let calls: any[]; let controls: FakeControl[]; let events: any[]; let refuse: VoiceProviderError | null; let clock: number;

const provider = (id: 'realtime' | 'live', models: string[]): VoiceProvider => ({
  id, label: id, models,
  instructions: id === 'live' ? liveInstructions : voiceInstructions,
  async createCall(input) {
    if (refuse) throw refuse;
    calls.push({ provider: id, ...input });
    const control = new FakeControl();
    controls.push(control);
    return { answerSdp: 'v=0\r\no=answer', callId: `call_${calls.length}`, control };
  },
});
const make = (env: NodeJS.ProcessEnv = {}) => new VoiceService({
  db, secrets: { getSecret: async (name) => { if (secret === 'throw') throw new Error('Doppler is not connected'); return name === VOICE_KEY_SECRET ? secret : null; } },
  broadcaster: { broadcast: (e: any) => { events.push(e); } }, chat: () => chat, env, now: () => clock,
  providers: [provider('realtime', ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']), provider('live', ['gpt-live-1.1'])],
});
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-service-'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'dispatch', workingDir: path.join(root, 'dispatch') });
  fake = new FakeManager();
  chat = new EndlessService({ db, broadcaster: { broadcast: () => {} }, manager: fake.asManager(), chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 } });
  chat.start(3999);
  secret = 'sk-voice-secret-value'; calls = []; controls = []; events = []; refuse = null; clock = Date.UTC(2026, 10, 28, 12);
});
afterEach(() => { chat.stop(); fake.killAll(); fs.rmSync(root, { recursive: true, force: true }); });

describe('voice settings', () => {
  it('default: the Realtime mini model, confirmation on', () => {
    expect(make().settings()).toEqual(DEFAULT_VOICE);
    expect(DEFAULT_VOICE.confirm).toBe(true);
  });
  it('saves a provider, a model and the confirmation switch; a model must belong to the provider', () => {
    const svc = make();
    expect(svc.setSettings({ provider: 'live' })).toEqual({ provider: 'live', model: 'gpt-live-1.1', confirm: true });
    expect(svc.setSettings({ confirm: false }).confirm).toBe(false);
    expect(() => svc.setSettings({ model: 'gpt-realtime-2.1' })).toThrow(VoiceError);
    expect(() => svc.setSettings({ provider: 'elsewhere' })).toThrow(VoiceError);
    expect(() => svc.setSettings({ confirm: 'yes' })).toThrow(VoiceError);
    expect(make().settings()).toEqual({ provider: 'live', model: 'gpt-live-1.1', confirm: false }); // it is in the database
  });
});

describe('the voice key', () => {
  it('no key: the status says so and a session does not start', async () => {
    secret = null;
    const svc = make();
    expect(await svc.status()).toMatchObject({ keySet: false, keySecret: 'OPENAI_VOICE_API_KEY', session: null });
    await expect(svc.start({ sdp: OFFER, project: null })).rejects.toMatchObject({ status: 409, code: 'no_key', message: 'The voice key is not set.' });
    expect(calls).toEqual([]);
  });
  it('Doppler not connected reads as no key, not as an error', async () => {
    secret = 'throw';
    expect((await make().status()).keySet).toBe(false);
  });
  it('without Doppler, the environment variable of the same name is the key', async () => {
    secret = null;
    const svc = make({ OPENAI_VOICE_API_KEY: 'sk-from-env' });
    await svc.start({ sdp: OFFER, project: null });
    expect(calls[0].key).toBe('sk-from-env');
  });
  it('the key goes to the provider and nowhere else: not in the answer, the status or an event', async () => {
    const svc = make();
    const started = await svc.start({ sdp: OFFER, project: null });
    const everything = JSON.stringify([started, await svc.status(), events]);
    expect(calls[0].key).toBe('sk-voice-secret-value');
    expect(everything).not.toContain('sk-voice-secret-value');
    expect(Object.keys(started).sort()).toEqual(['id', 'model', 'provider', 'sdp']);
  });
});

describe('a voice session', () => {
  it('starts with the offer, the three tools and the prompt, and answers with the SDP answer', async () => {
    const svc = make();
    const r = await svc.start({ sdp: OFFER, project: 's1' });
    expect(r).toMatchObject({ sdp: 'v=0\r\no=answer', provider: 'realtime', model: 'gpt-realtime-2.1-mini' });
    expect(calls[0].offerSdp).toBe(OFFER);
    expect(calls[0].tools.map((t: any) => t.name)).toEqual(['chat_status', 'send_to_chat', 'stop_chat_turn']);
    expect(calls[0].instructions).toMatch(/at most two short sentences/);
    expect(calls[0].instructions).toMatch(/The details are in Chat/);
    expect(events[0]).toEqual({ type: 'voice:state', id: r.id, state: 'connecting' });
    expect((await svc.status()).session).toMatchObject({ id: r.id, provider: 'realtime' });
  });
  it('GPT-Live gets its own prompt: it must hand over to its backend and never guess', async () => {
    const svc = make();
    svc.setSettings({ provider: 'live' });
    await svc.start({ sdp: OFFER, project: null });
    expect(calls[0].instructions).toMatch(/Never guess/);
    expect(calls[0].instructions).toMatch(/Hand these to your backend/);
    expect(calls[0].instructions).not.toMatch(/call chat_status/i);
  });
  it('refuses a missing offer, an oversize offer and an unknown project', async () => {
    const svc = make();
    await expect(svc.start({ sdp: '', project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: 'hello', project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: `v=0\r\n${'a'.repeat(70_000)}`, project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: OFFER, project: 'nope' })).rejects.toMatchObject({ status: 400, code: 'bad_project' });
    expect(calls).toEqual([]);
  });
  it('a refusal of the provider is a 502 with no key in the message', async () => {
    refuse = new VoiceProviderError('Incorrect API key provided.', 401);
    const err = await make().start({ sdp: OFFER, project: null }).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: 'provider' });
    expect(err.message).not.toContain('sk-voice-secret-value');
  });
  it('one session at a time: a new one ends the old one', async () => {
    const svc = make();
    const a = await svc.start({ sdp: OFFER, project: null });
    const b = await svc.start({ sdp: OFFER, project: null });
    expect(controls[0].closed).toBe(1);
    expect(events).toContainEqual({ type: 'voice:state', id: a.id, state: 'ended', reason: 'replaced' });
    expect(() => svc.ping(a.id)).toThrow(VoiceError);
    expect(svc.ping(b.id).ok).toBe(true);
  });
  it('end closes the call, records the seconds and the cost, and the status shows them', async () => {
    const svc = make();
    const r = await svc.start({ sdp: OFFER, project: null });
    clock += 90_000;
    await svc.end(r.id);
    expect(controls[0].closed).toBe(1);
    const st = await svc.status() as any;
    expect(st.session).toBeNull();
    expect(st.usage.monthSessions).toBe(1);
    expect(st.usage.monthSeconds).toBe(90);
    expect(st.usage.last).toMatchObject({ seconds: 90, model: 'gpt-realtime-2.1-mini' });
    expect(st.usage.monthUsd).toBeCloseTo(st.usage.last.usd, 10);
    expect(st.usage.last.usd).toBeGreaterThan(0);
    await svc.end(r.id); // a late beacon: fine
    expect(controls[0].closed).toBe(1);
  });
  it('shutdown ends the open session; a record left open by a crash is closed at the next start', async () => {
    const svc = make();
    await svc.start({ sdp: OFFER, project: null });
    await svc.shutdown();
    expect(controls[0].closed).toBe(1);
    db.prepare("INSERT INTO voice_sessions (id, provider, model, started_at) VALUES ('crashed', 'live', 'gpt-live-1.1', ?)").run(clock);
    make();
    expect(db.prepare("SELECT reason FROM voice_sessions WHERE id = 'crashed'").get()).toEqual({ reason: 'lost' });
  });
  it('Chat not started: voice does not start', async () => {
    chat.stop();
    const svc = new VoiceService({ db, secrets: { getSecret: async () => secret }, broadcaster: { broadcast: () => {} }, chat: () => undefined, providers: [provider('realtime', ['gpt-realtime-2.1-mini'])] });
    await expect(svc.start({ sdp: OFFER, project: null })).rejects.toMatchObject({ status: 503 });
  });
});

describe('the voice routes', () => {
  const app = () => { const a = express(); a.use(express.json()); const svc = make(); a.use('/api/voice', createVoiceRouter(svc)); return a; };
  it('status, settings, start, ping, interrupt, end', async () => {
    const a = app();
    expect((await request(a).get('/api/voice/status')).body).toMatchObject({ keySet: true, idleEndSeconds: 180 });
    expect((await request(a).put('/api/voice/settings').send({ confirm: false })).body.settings.confirm).toBe(false);
    expect((await request(a).put('/api/voice/settings').send({ model: 'nope' })).status).toBe(400);
    const started = await request(a).post('/api/voice/session').send({ sdp: OFFER, project: null });
    expect(started.status).toBe(201);
    expect(started.body.sdp).toBe('v=0\r\no=answer');
    const id = started.body.id;
    expect((await request(a).post(`/api/voice/session/${id}/ping`)).body.ok).toBe(true);
    expect((await request(a).post(`/api/voice/session/${id}/interrupt`)).body.ok).toBe(true);
    expect((await request(a).post(`/api/voice/session/${id}/end`)).body.ok).toBe(true);
    expect((await request(a).post(`/api/voice/session/${id}/ping`)).status).toBe(404);
    expect((await request(a).post(`/api/voice/session/${id}/end`)).status).toBe(200);
  });
  it('no key: 409 with the code the page shows as "Voice key not set"', async () => {
    secret = null;
    const r = await request(app()).post('/api/voice/session').send({ sdp: OFFER });
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'The voice key is not set.', code: 'no_key' });
  });
});

describe('the cost estimate', () => {
  const u = (o: Partial<VoiceUsage>): VoiceUsage => ({ ...emptyUsage(), ...o });
  it('Realtime: tokens at the text and audio rates, cached input at its own rate', () => {
    // 1M of each at the full model: 4 + 0.4 + 32 + 0.4 + 24 + 64
    expect(voiceCostUsd({ model: 'gpt-realtime-2.1', usage: u({ textIn: 1e6, cachedTextIn: 1e6, audioIn: 1e6, cachedAudioIn: 1e6, textOut: 1e6, audioOut: 1e6 }) })).toBeCloseTo(124.8, 6);
  });
  it('the mini model has its own rates and is not priced as the full model', () => {
    expect(voiceCostUsd({ model: 'gpt-realtime-2.1-mini', usage: u({ audioOut: 1e6 }) })).toBeCloseTo(20, 6);
    expect(voiceCostUsd({ model: 'gpt-realtime-2.1', usage: u({ audioOut: 1e6 }) })).toBeCloseTo(64, 6);
  });
  it('the speech-to-text pass is added', () => {
    expect(voiceCostUsd({ model: 'gpt-realtime-2.1-mini', usage: u({ transcribeIn: 1e6, transcribeOut: 1e6 }), transcribeModel: 'gpt-4o-transcribe' })).toBeCloseTo(12.5, 6);
  });
  it('GPT-Live: the seconds at the active rate, plus the backend tokens', () => {
    expect(voiceCostUsd({ model: 'gpt-live-1.1', usage: u({ seconds: 3600 }) })).toBeCloseTo(3, 6);
    expect(voiceCostUsd({ model: 'gpt-live-1.1', usage: u({ seconds: 60, backendIn: 1e6, backendCachedIn: 1e6, backendOut: 1e6 }), backendModel: 'gpt-5.6-luna' })).toBeCloseTo(0.05 + 0.2 + 0.02 + 1.2, 6);
  });
  it('an unknown model has no price: null, not zero', () => {
    expect(voiceCostUsd({ model: 'some-other-voice', usage: u({ seconds: 60 }) })).toBeNull();
  });
});
