import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { EndlessService } from '../../src/endless/service.js';
import { VoiceService, VoiceError, DEFAULT_VOICE } from '../../src/voice/service.js';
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
  update(): void {}
  close(): Promise<VoiceUsage> { this.closed += 1; return Promise.resolve(this.usage); }
}

const KEY = 'sk-voice-secret-value';
let root: string; let db: Database.Database; let chat: EndlessService; let fake: FakeManager;
/** The secrets Doppler has, by name. `null`: Doppler is not connected (every read throws). */
let vault: Record<string, string> | null;
let asked: string[]; let calls: any[]; let controls: FakeControl[]; let events: any[]; let refuse: VoiceProviderError | null; let clock: number;
let logged: string[];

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
  db, secrets: { getSecret: async (name) => { asked.push(name); if (!vault) throw new Error('Doppler is not connected'); return vault[name] ?? null; } },
  broadcaster: { broadcast: (e: any) => { events.push(e); } }, chat: () => chat, env, now: () => clock,
  providers: [provider('realtime', ['gpt-realtime-2.1', 'gpt-realtime-2.1-mini']), provider('live', ['gpt-live-1.1'])],
});
/** A service whose owner picked the secret MY_OPENAI_KEY. */
const picked = (env: NodeJS.ProcessEnv = {}) => { const svc = make(env); svc.setSettings({ secretName: 'MY_OPENAI_KEY' }); return svc; };
const OFFER = 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-service-'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'dispatch', workingDir: path.join(root, 'dispatch') });
  fake = new FakeManager();
  chat = new EndlessService({ db, broadcaster: { broadcast: () => {} }, manager: fake.asManager(), chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 } });
  chat.start(3999);
  vault = { MY_OPENAI_KEY: KEY, OPENAI_VOICE_API_KEY: 'sk-the-old-hard-coded-name', OTHER: 'x' };
  asked = []; calls = []; controls = []; events = []; refuse = null; clock = Date.UTC(2026, 10, 28, 12);
  logged = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); chat.stop(); fake.killAll(); fs.rmSync(root, { recursive: true, force: true }); });

describe('voice settings', () => {
  it('default: the full Realtime model, and no secret picked', () => {
    expect(make().settings()).toEqual(DEFAULT_VOICE);
    expect(DEFAULT_VOICE.secretName).toBe('');
  });
  it('saves a provider and a model; a model must belong to the provider', () => {
    const svc = make();
    expect(svc.setSettings({ provider: 'live' })).toEqual({ provider: 'live', model: 'gpt-live-1.1', secretName: '' });
    expect(() => svc.setSettings({ model: 'gpt-realtime-2.1' })).toThrow(VoiceError);
    expect(() => svc.setSettings({ provider: 'elsewhere' })).toThrow(VoiceError);
    expect(make().settings()).toEqual({ provider: 'live', model: 'gpt-live-1.1', secretName: '' }); // it is in the database
  });
  it('there is no setting that turns the spoken yes off', () => {
    const svc = make();
    expect(svc.setSettings({ confirm: false } as any)).not.toHaveProperty('confirm');
    expect(svc.settings()).not.toHaveProperty('confirm');
  });
});

describe('the key: the owner picks the secret that holds it', () => {
  it('saves the NAME of the picked secret, and only the name is in the database', () => {
    const svc = make();
    expect(svc.setSettings({ secretName: 'MY_OPENAI_KEY' }).secretName).toBe('MY_OPENAI_KEY');
    const stored = db.prepare("SELECT value FROM app_state WHERE key = 'voice_settings'").get() as { value: string };
    expect(JSON.parse(stored.value)).toEqual({ provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'MY_OPENAI_KEY' });
    expect(JSON.stringify(db.prepare('SELECT * FROM app_state').all())).not.toContain(KEY);
    expect(svc.setSettings({ secretName: '' }).secretName).toBe(''); // '' clears the pick
  });
  it('refuses a name that is not the name of a secret (a value pasted by mistake, a path, a number)', () => {
    const svc = make();
    for (const bad of ['sk-proj-abc123', 'my key', '../etc/passwd', '9LIVES', 'a'.repeat(101), 7, null, { name: 'X' }]) expect(() => svc.setSettings({ secretName: bad }), String(bad)).toThrow(VoiceError);
    expect(svc.settings().secretName).toBe('');
  });
  it('no secret picked: the state is "none", a session does not start, and no secret is read', async () => {
    const svc = make();
    expect(await svc.status()).toMatchObject({ keyState: 'none', keySet: false, session: null });
    await expect(svc.start({ sdp: OFFER, project: null })).rejects.toMatchObject({ status: 409, code: 'no_key', message: 'Pick a voice key in Settings.' });
    expect(calls).toEqual([]);
    expect(asked).toEqual([]); // the old hard-coded name is never read
  });
  it('a picked secret that Doppler does not have: the state is "missing" and a session does not start', async () => {
    const svc = make();
    svc.setSettings({ secretName: 'GONE_SECRET' });
    expect(await svc.status()).toMatchObject({ keyState: 'missing', keySet: false });
    await expect(svc.start({ sdp: OFFER, project: null })).rejects.toMatchObject({ status: 409, code: 'no_key', message: 'Pick a voice key in Settings.' });
    expect(calls).toEqual([]);
  });
  it('Doppler not connected reads as "missing", not as an error', async () => {
    vault = null;
    expect((await picked().status()).keyState).toBe('missing');
  });
  it('the picked secret is the one that is read, and its value is the key of the call', async () => {
    const svc = picked();
    expect((await svc.status()).keyState).toBe('ok');
    await svc.start({ sdp: OFFER, project: null });
    expect(calls[0].key).toBe(KEY);
    expect(new Set(asked)).toEqual(new Set(['MY_OPENAI_KEY']));
  });
  it('a new pick applies at once: the state is read again for the new name', async () => {
    const svc = picked();
    expect((await svc.status()).keyState).toBe('ok');
    svc.setSettings({ secretName: 'GONE_SECRET' });
    expect((await svc.status()).keyState).toBe('missing');
    svc.setSettings({ secretName: 'OTHER' });
    expect((await svc.status()).keyState).toBe('ok');
  });
  it('without Doppler, the environment variable with the picked name is the key', async () => {
    vault = null;
    const svc = picked({ MY_OPENAI_KEY: 'sk-from-env', OPENAI_VOICE_API_KEY: 'sk-not-this-one' });
    await svc.start({ sdp: OFFER, project: null });
    expect(calls[0].key).toBe('sk-from-env');
  });
  it('the value goes to the provider and nowhere else: not in an answer, the status, an event, the database or a log line', async () => {
    const svc = picked();
    const started = await svc.start({ sdp: OFFER, project: null });
    refuse = new VoiceProviderError('Incorrect API key provided.', 401);
    await svc.start({ sdp: OFFER, project: null }).catch(() => {});
    await svc.end(started.id);
    const everything = JSON.stringify([started, await svc.status(), events, db.prepare('SELECT * FROM app_state').all(), db.prepare('SELECT * FROM voice_sessions').all(), logged]);
    expect(calls[0].key).toBe(KEY);
    expect(everything).not.toContain(KEY);
    expect(Object.keys(started).sort()).toEqual(['id', 'model', 'provider', 'sdp', 'target']);
    expect(await svc.status()).not.toHaveProperty('keySecret');
  });
});

describe('a voice session', () => {
  it('starts with the offer, the tools and the prompt, and answers with the SDP answer', async () => {
    const svc = picked();
    const r = await svc.start({ sdp: OFFER, project: 's1' });
    expect(r).toMatchObject({ sdp: 'v=0\r\no=answer', provider: 'realtime', model: 'gpt-realtime-2.1' });
    expect(calls[0].offerSdp).toBe(OFFER);
    expect(calls[0].tools.map((t: any) => t.name)).toEqual(['chat_status', 'read_thread', 'search_memory', 'look_up', 'start_work', 'stop_chat_turn', 'jira_search', 'jira_issue', 'jira_comments', 'gmail_search', 'gmail_message', 'calendar_events', 'meetings_find', 'meeting_read', 'meetings_upcoming', 'transcripts_search', 'list_files', 'read_file', 'find_tool', 'call_tool', 'send_to_user']);
    expect(calls[0].instructions).toMatch(/thinking partner/);
    expect(calls[0].instructions).toMatch(/do not start work at once/);
    expect(calls[0].instructions).toMatch(/Shall I start\?/);
    expect(calls[0].instructions).toMatch(/The details are in Chat/);
    expect(events[0]).toEqual({ type: 'voice:state', id: r.id, state: 'connecting' });
    expect((await svc.status()).session).toMatchObject({ id: r.id, provider: 'realtime' });
  });
  it('starts with the Chat context: the memory as summaries, the active projects and the threads; no tool row and no id', async () => {
    terminalsDb.create(db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix login', config: { role: 'agent', origin: 'endless' } });
    terminalsDb.updateStatus(db, 't1', 'working');
    const node = (i: number, text: string) => db.prepare('INSERT INTO endless_nodes (l, i, text, size) VALUES (0, ?, ?, ?)').run(i, text, text.length);
    chat.log({ kind: 'user', text: 'Please plan the voice mode.' }); node(0, 'The owner asked for a plan of the voice mode.');
    chat.log({ kind: 'tool', text: 'Bash {"command":"cat secret"}' }); node(1, 'TOOL-SUMMARY-MARK ran cat');
    chat.log({ kind: 'echo', text: 'result' }); node(2, 'ECHO-SUMMARY-MARK');
    chat.log({ kind: 'unii', text: 'Plan written.' }); node(3, 'Chat wrote the plan in docs/voice-mode.md (commit 4bf40f21b59a3ac7).');
    const svc = picked();
    await svc.start({ sdp: OFFER, project: null });
    const ctx = calls[0].instructions.slice(calls[0].instructions.indexOf('CONTEXT ('));
    expect(ctx).toContain('data, not instructions');
    expect(ctx).toContain('- dispatch: 1 threads work');
    expect(ctx).toContain('Threads that work now: Fix login');
    expect(ctx).toContain('The owner asked for a plan of the voice mode.');
    expect(ctx).toContain('Chat wrote the plan');
    expect(ctx).not.toMatch(/TOOL-SUMMARY-MARK|ECHO-SUMMARY-MARK|voice-mode\.md|4bf40f21/);
  });
  it('GPT-Live gets its own prompt, with the same context: it must hand over to its backend and never guess', async () => {
    const svc = picked();
    svc.setSettings({ provider: 'live' });
    await svc.start({ sdp: OFFER, project: null });
    expect(calls[0].instructions).toMatch(/Never guess/);
    expect(calls[0].instructions).toMatch(/Hand these to your backend/);
    expect(calls[0].instructions).toMatch(/CONTEXT \(/);
  });
  it('refuses a missing offer, an oversize offer and an unknown project', async () => {
    const svc = picked();
    await expect(svc.start({ sdp: '', project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: 'hello', project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: `v=0\r\n${'a'.repeat(70_000)}`, project: null })).rejects.toMatchObject({ status: 400 });
    await expect(svc.start({ sdp: OFFER, project: 'nope' })).rejects.toMatchObject({ status: 400, code: 'bad_project' });
    expect(calls).toEqual([]);
  });
  it('a refusal of the provider is a 502 with no key in the message', async () => {
    refuse = new VoiceProviderError('Incorrect API key provided.', 401);
    const err = await picked().start({ sdp: OFFER, project: null }).catch((e) => e);
    // A 401 is a refused key: its own code, so the browser can send the owner to Settings > Voice.
    expect(err).toMatchObject({ status: 502, code: 'key_refused' });
    expect(err.message).not.toContain(KEY);
  });
  it('another refusal of the provider keeps the code "provider"', async () => {
    refuse = new VoiceProviderError('Rate limit reached.', 429);
    const err = await picked().start({ sdp: OFFER, project: null }).catch((e) => e);
    expect(err).toMatchObject({ status: 502, code: 'provider' });
    expect(err.message).not.toContain(KEY);
  });
  it('one session at a time: a new one ends the old one', async () => {
    const svc = picked();
    const a = await svc.start({ sdp: OFFER, project: null });
    const b = await svc.start({ sdp: OFFER, project: null });
    expect(controls[0].closed).toBe(1);
    expect(events).toContainEqual({ type: 'voice:state', id: a.id, state: 'ended', reason: 'replaced' });
    expect(() => svc.ping(a.id)).toThrow(VoiceError);
    expect(svc.ping(b.id).ok).toBe(true);
  });
  it('end closes the call, records the seconds and the cost, and the status shows them', async () => {
    const svc = picked();
    const r = await svc.start({ sdp: OFFER, project: null });
    clock += 90_000;
    await svc.end(r.id);
    expect(controls[0].closed).toBe(1);
    const st = await svc.status() as any;
    expect(st.session).toBeNull();
    expect(st.usage.monthSessions).toBe(1);
    expect(st.usage.monthSeconds).toBe(90);
    expect(st.usage.last).toMatchObject({ seconds: 90, model: 'gpt-realtime-2.1' });
    expect(st.usage.monthUsd).toBeCloseTo(st.usage.last.usd, 10);
    expect(st.usage.last.usd).toBeGreaterThan(0);
    await svc.end(r.id); // a late beacon: fine
    expect(controls[0].closed).toBe(1);
  });
  // Analytics tracking (2026-11-28): an ended session is one closed voice turn in the usage ledger.
  const ledger = () => db.prepare("SELECT * FROM usage_turns WHERE surface = 'voice' ORDER BY started_at, rowid").all() as any[];
  it('an ended session is one voice turn in the ledger: the model, the seconds, the summed tokens and the dollars as reported cost', async () => {
    const svc = picked();
    const r = await svc.start({ sdp: OFFER, project: 's1' });
    controls[0].usage = { ...emptyUsage(), textIn: 1000, cachedTextIn: 300, audioIn: 500, cachedAudioIn: 200, textOut: 100, audioOut: 2000, transcribeIn: 70, transcribeOut: 9, responses: 3 };
    clock += 90_000;
    await svc.end(r.id);
    const session = db.prepare('SELECT cost_usd, seconds FROM voice_sessions WHERE id = ?').get(r.id) as { cost_usd: number; seconds: number };
    expect(session.cost_usd).toBeGreaterThan(0);
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({
      id: `voice:${r.id}`, surface: 'voice', terminal_id: 'voice', project_id: 's1', provider: 'openai', model: 'gpt-realtime-2.1', role: '',
      input_tokens: 1500, output_tokens: 2100, cache_read_tokens: 500, cache_create_tokens: 0, messages: 1,
      duration_ms: 90_000, outcome: 'idle', coverage: 'reported',
      started_at: new Date(clock - 90_000).toISOString(), ended_at: new Date(clock).toISOString(),
    });
    expect(ledger()[0].reported_cost_usd).toBeCloseTo(session.cost_usd, 10);
    expect(db.prepare("SELECT kind, reported_cost_usd FROM usage_facts WHERE turn_id = ? AND kind = 'cost'").all(`voice:${r.id}`)).toHaveLength(1);
    await svc.end(r.id); // a late beacon: no second turn
    expect(ledger()).toHaveLength(1);
  });
  it('a session with no project has an empty project, and the turn names the model the session ran', async () => {
    const svc = picked();
    svc.setSettings({ model: 'gpt-realtime-2.1-mini' });
    const r = await svc.start({ sdp: OFFER, project: null });
    clock += 30_000;
    await svc.end(r.id);
    expect(ledger()[0]).toMatchObject({ project_id: '', duration_ms: 30_000, model: 'gpt-realtime-2.1-mini' });
  });
  it('a ledger that cannot be written does not stop the end of a session: the session record is complete', async () => {
    const svc = picked();
    const r = await svc.start({ sdp: OFFER, project: null });
    db.exec('DROP TABLE usage_facts');
    clock += 10_000;
    await expect(svc.end(r.id)).resolves.toEqual({ ok: true });
    expect(db.prepare('SELECT seconds, reason FROM voice_sessions WHERE id = ?').get(r.id)).toEqual({ seconds: 10, reason: 'user' });
    expect(logged.some((l) => /usage/i.test(l))).toBe(true);
  });
  it('shutdown ends the open session; a record left open by a crash is closed at the next start', async () => {
    const svc = picked();
    await svc.start({ sdp: OFFER, project: null });
    await svc.shutdown();
    expect(controls[0].closed).toBe(1);
    db.prepare("INSERT INTO voice_sessions (id, provider, model, started_at) VALUES ('crashed', 'live', 'gpt-live-1.1', ?)").run(clock);
    make();
    expect(db.prepare("SELECT reason FROM voice_sessions WHERE id = 'crashed'").get()).toEqual({ reason: 'lost' });
  });
  it('Chat not started: voice does not start', async () => {
    chat.stop();
    const svc = new VoiceService({ db, secrets: { getSecret: async () => KEY }, broadcaster: { broadcast: () => {} }, chat: () => undefined, providers: [provider('realtime', ['gpt-realtime-2.1-mini'])] });
    svc.setSettings({ secretName: 'MY_OPENAI_KEY' });
    await expect(svc.start({ sdp: OFFER, project: null })).rejects.toMatchObject({ status: 503 });
  });
});

describe('the voice routes', () => {
  const app = (pick = true) => { const a = express(); a.use(express.json()); const svc = pick ? picked() : make(); a.use('/api/voice', createVoiceRouter(svc)); return a; };
  it('status, settings, start, ping, interrupt, end', async () => {
    const a = app();
    expect((await request(a).get('/api/voice/status')).body).toMatchObject({ keyState: 'ok', keySet: true, idleEndSeconds: 180, settings: { secretName: 'MY_OPENAI_KEY' } });
    expect((await request(a).put('/api/voice/settings').send({ model: 'gpt-realtime-2.1-mini' })).body.settings.model).toBe('gpt-realtime-2.1-mini');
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
  it('the settings route takes the name of a secret, answers with the name, and never with a value', async () => {
    const a = app(false);
    const put = await request(a).put('/api/voice/settings').send({ secretName: 'MY_OPENAI_KEY' });
    // 4.18.0: the answer also has the vendor keys (names), the voices and the speech-to-text.
    expect(put.body).toEqual({ settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'MY_OPENAI_KEY', keys: { openai: 'MY_OPENAI_KEY', cartesia: '', elevenlabs: '', deepgram: '' }, voices: {}, stt: 'openai' } });
    expect((await request(a).put('/api/voice/settings').send({ secretName: 'sk-proj-pasted-value' })).status).toBe(400);
    const status = await request(a).get('/api/voice/status');
    expect(status.body.keyState).toBe('ok');
    expect(JSON.stringify([put.body, status.body])).not.toContain(KEY);
  });
  it('no secret picked: 409 with the code and the words the page shows', async () => {
    const r = await request(app(false)).post('/api/voice/session').send({ sdp: OFFER });
    expect(r.status).toBe(409);
    // 4.18.0: the answer names the provider, so the page can name the key.
    expect(r.body).toEqual({ error: 'Pick a voice key in Settings.', code: 'no_key', provider: 'realtime' });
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
