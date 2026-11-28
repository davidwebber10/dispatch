// Chat's own turn on a signed-out login (owner, 2026-11-28): the record names Chat's account, the state
// route and an `endless:signed-out` broadcast carry it, a good turn or a sign-in clears it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessService, type EndlessServiceOptions } from '../../src/endless/service.js';
import { createEndlessRouter } from '../../src/routes/endless.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import { claudeLoginSources } from '../../src/auth/claude-login-sources.js';
import { FakeSummarizer, settle } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';

let root: string;
let db: Database.Database;
let accounts: AccountsStore;
let team: string;
let claude: FakeManager;
let codex: FakeManager;
let svc: EndlessService;
let app: express.Express;
let events: Record<string, unknown>[];

const EXPIRED = 'Failed to authenticate: this login reached its time limit and cannot be renewed';

function make(over: Partial<EndlessServiceOptions> = {}): EndlessService {
  const logins = claudeLoginSources(accounts, () => ({}));
  const s = new EndlessService({
    db, broadcaster: { broadcast: (e) => events.push(e) }, manager: claude.asManager(), codexManager: codex.asManager(),
    chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 },
    claudeLoginEnv: (id) => logins.overlay(id),
    claudeAccounts: { has: (id) => accounts.has('claude', id), defaultId: () => accounts.defaultId('claude') },
    ...over,
  });
  s.start(3999);
  return s;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-signed-out-'));
  db = new Database(':memory:');
  initSchema(db);
  accounts = new AccountsStore(path.join(root, 'data'));
  team = accounts.addClaude({ token: 'tok-team', label: 'Team' }).id;
  claude = new FakeManager();
  codex = new FakeManager();
  events = [];
  svc = make();
  app = express();
  app.use(express.json());
  app.use('/api/endless', createEndlessRouter(svc));
});
afterEach(() => { svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });

/** One Chat turn that ends with this `result`. */
const turn = async (result: Record<string, unknown>, m: FakeManager = claude) => {
  await request(app).post('/api/endless/send').send({ text: 'hello' }).expect(202);
  await settle();
  m.emitEvent(result);
  await svc.turns.whenIdle();
};
const failed = (text = EXPIRED) => ({ type: 'result', subtype: 'success', is_error: true, result: text });
const ok = { type: 'result', subtype: 'success', is_error: false, result: 'done' };
const state = async () => (await request(app).get('/api/endless/state').expect(200)).body;

describe('Chat\'s own turn on a signed-out login', () => {
  it('records the account that the turn ran on (the default: the CLI login), on the state route and as a broadcast', async () => {
    await turn(failed());
    const s = await state();
    expect(s.signedOut).toEqual([expect.objectContaining({ provider: 'claude', accountId: 'cli', signedOut: true, chat: true, threads: [] })]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'endless:signed-out', entries: s.signedOut }));
  });

  it('a turn on an account Chat is switched to names that account', async () => {
    svc.setChatSettings({ accountId: team });
    await turn(failed('OAuth token has expired. Please run /login'));
    expect((await state()).signedOut).toEqual([expect.objectContaining({ accountId: team, chat: true })]);
  });

  it('"Not logged in · Please run /login" counts', async () => {
    await turn(failed('Not logged in · Please run /login'));
    expect((await state()).signedOut).toHaveLength(1);
  });

  it('a failure that is not about the login records nothing', async () => {
    await turn(failed('API Error: 529 overloaded'));
    expect((await state()).signedOut).toEqual([]);
    expect(events.some((e) => e.type === 'endless:signed-out')).toBe(false);
  });

  it('a good turn on the same account clears it', async () => {
    await turn(failed());
    await turn(ok);
    expect((await state()).signedOut).toEqual([]);
    expect(events.filter((e) => e.type === 'endless:signed-out').at(-1)).toEqual({ type: 'endless:signed-out', entries: [] });
  });

  it('a Chat turn on Codex runs on the Codex CLI login: that is the account named', async () => {
    svc.setChatSettings({ harness: 'codex' });
    await turn(failed('unexpected status 401 Unauthorized'), codex);
    expect((await state()).signedOut).toEqual([expect.objectContaining({ provider: 'codex', accountId: 'cli', chat: true })]);
  });
});

describe('the sign-in and Dismiss routes', () => {
  it('POST /signed-out/signed-in marks the account signed in; with no stopped thread the entry goes', async () => {
    await turn(failed());
    await request(app).post('/api/endless/signed-out/signed-in').send({ provider: 'claude', accountId: 'cli' }).expect(200);
    expect((await state()).signedOut).toEqual([]);
  });

  it('keeps the stopped threads of the account after its sign-in', async () => {
    svc.signedOut.threadFailed({ id: 't1', label: 'A', sessionId: 'p1' }, 'claude', 'cli', 'x');
    const r = await request(app).post('/api/endless/signed-out/signed-in').send({ provider: 'claude', accountId: 'cli' }).expect(200);
    expect(r.body.signedOut).toEqual([expect.objectContaining({ accountId: 'cli', signedOut: false, threads: [expect.objectContaining({ id: 't1' })] })]);
  });

  it('POST /signed-out/dismiss removes the entry', async () => {
    await turn(failed());
    await request(app).post('/api/endless/signed-out/dismiss').send({ provider: 'claude', accountId: 'cli' }).expect(200);
    expect((await state()).signedOut).toEqual([]);
  });

  it('refuses a body without a provider and an account', async () => {
    await request(app).post('/api/endless/signed-out/signed-in').send({ provider: 'nope', accountId: 'cli' }).expect(400);
    await request(app).post('/api/endless/signed-out/dismiss').send({ provider: 'claude' }).expect(400);
  });
});
