import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import { ClaudeLoginService } from '../../src/auth/claude-login.js';
import { createAccountsRouter, type PinnedThread } from '../../src/routes/accounts.js';
import type { CodexLoginSession } from '../../src/auth/codex-login.js';
import { setPrivsepForTest } from '../../src/privsep/config.js';
import { setProfileSource, fallbackProfile } from '../../src/os/profile.js';
import { BUSINESS_ROUTES } from '../../src/profile/business-routes.js';
import { businessVerdict } from '../../src/profile/business-gate.js';

/** The accounts routes (multi-account): names, identities and the delete notice's thread list. */
describe('accounts routes', () => {
  let dir: string;
  let store: AccountsStore;
  let app: express.Express;
  let pinned: Record<string, PinnedThread[]>;
  let unpinned: string[];
  let profileCalls: string[];
  let clock: number | null;
  let logins: { label: string; accountId?: string }[];
  let forgot: number;

  beforeEach(() => {
    forgot = 0;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-routes-'));
    store = new AccountsStore(dir);
    pinned = {};
    unpinned = [];
    profileCalls = [];
    clock = null;
    logins = [];
    app = express();
    app.use(express.json());
    app.use('/api/accounts', createAccountsRouter(store, { forgetSavedToken: () => { forgot += 1; }, startForAccount: async (label: string, accountId?: string) => { logins.push({ label, ...(accountId ? { accountId } : {}) }); return { status: 'awaiting_code', url: 'https://claude.ai/x', error: null }; } } as any, {
      now: () => clock ?? Date.now(),
      claudeProfile: async (id) => { profileCalls.push(id); return id === 'cli' ? { email: 'cli@x.y', plan: 'Max' } : null; },
      threads: {
        pinnedTo: (provider, id) => pinned[`${provider}:${id}`] ?? [],
        unpin: (provider, id) => { unpinned.push(`${provider}:${id}`); return (pinned[`${provider}:${id}`] ?? []).length; },
      },
    }));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('names the thread types whose Pretty threads run on the CLI login only; none with Codex Pretty off', async () => {
    expect((await request(app).get('/api/accounts').expect(200)).body.prettyOnCliLogin).toEqual(['codex']);
    vi.stubEnv('DISPATCH_CODEX_PRETTY', '0');
    try {
      expect((await request(app).get('/api/accounts').expect(200)).body.prettyOnCliLogin).toEqual([]);
    } finally { vi.unstubAllEnvs(); }
  });

  it('lists accounts with the Claude profile email/plan (cached) and the pinned-thread count', async () => {
    const w = store.addClaude({ token: 'tok-w', label: 'Work' });
    pinned[`claude:${w.id}`] = [{ id: 't1', label: 'Fix login', sessionId: 's1' }];
    const r = await request(app).get('/api/accounts').expect(200);
    const cli = r.body.claude.find((a: any) => a.id === 'cli');
    expect(cli).toMatchObject({ email: 'cli@x.y', plan: 'Max', threadCount: 0 });
    expect(r.body.claude.find((a: any) => a.id === w.id)).toMatchObject({ label: 'Work', threadCount: 1 });
    expect(JSON.stringify(r.body)).not.toContain('tok-w');
    await request(app).get('/api/accounts').expect(200);
    expect(profileCalls.filter((x) => x === 'cli')).toHaveLength(1); // cached
  });

  it('lists four providers and says which take a new account', async () => {
    const r = await request(app).get('/api/accounts').expect(200);
    expect(r.body.grok.map((a: any) => a.id)).toEqual(['cli']);
    expect(r.body.agy.map((a: any) => a.id)).toEqual(['cli']);
    expect(r.body.defaults).toEqual({ claude: 'cli', codex: 'cli', grok: 'cli', agy: 'cli' });
    expect(r.body.addable).toEqual(['claude', 'codex', 'grok', 'agy']);
    expect(r.body.grok[0]).toMatchObject({ threadCount: 0 });
    expect(r.body.grok[0].signedIn).toBeUndefined();
    expect(r.body.agy[0]).toMatchObject({ threadCount: 0 });
  });

  it('the shared routes take grok and agy', async () => {
    await request(app).put('/api/accounts/grok/default').send({ id: 'cli' }).expect(200);
    const renamed = await request(app).patch('/api/accounts/agy/cli').send({ label: 'Google main' }).expect(200);
    expect(renamed.body.agy[0].label).toBe('Google main');
    expect((await request(app).get('/api/accounts/grok/cli/threads').expect(200)).body).toEqual([]);
    await request(app).delete('/api/accounts/agy/cli').expect(400);
    await request(app).put('/api/accounts/opencode/default').send({ id: 'cli' }).expect(404);
  });

  // Plan 2026-12-08 Task 9: `POST /codex` became `POST /:provider` for every addable folder provider.
  it('adds a Grok account, lists it as not signed in, and removes it', async () => {
    const add = await request(app).post('/api/accounts/grok').send({ label: 'Second' }).expect(201);
    expect(add.body).toEqual({ id: expect.any(String), label: 'Second' });
    const r = await request(app).get('/api/accounts').expect(200);
    expect(r.body.addable).toContain('grok');
    expect(r.body.grok[1]).toMatchObject({ id: add.body.id, label: 'Second', kind: 'folder', signedIn: false, threadCount: 0 });
    expect(JSON.stringify(r.body)).not.toContain(dir); // the folder path never goes to the web
    const folder = store.accountDir('grok', add.body.id)!;
    fs.writeFileSync(path.join(folder, 'auth.json'), '{}');
    expect((await request(app).get('/api/accounts').expect(200)).body.grok[1].signedIn).toBe(true);
    await request(app).delete(`/api/accounts/grok/${add.body.id}`).expect(200);
    expect(fs.existsSync(folder)).toBe(false);
    expect(store.view().grok.map((a) => a.id)).toEqual(['cli']);
    // Claude adds through its login; a stranger is unknown.
    await request(app).post('/api/accounts/claude').send({ label: 'x' }).expect(404);
    await request(app).post('/api/accounts/opencode').send({ label: 'x' }).expect(404);
  });

  // Plan 2026-12-08 Task 13: under privilege separation the daemon writes no links (as writeGrokHome),
  // so no new Antigravity account is offered there.
  it('under privilege separation Antigravity takes no new account', async () => {
    setPrivsepForTest({ agentUid: 1000, agentGid: 1000, stateDir: path.join(dir, 'state'), agentRunDir: path.join(dir, 'run'), agentDataDir: path.join(dir, 'agent'), agentHome: dir });
    try {
      const r = await request(app).get('/api/accounts').expect(200);
      expect(r.body.addable).toEqual(['claude', 'codex', 'grok']);
      await request(app).post('/api/accounts/agy').send({ label: 'x' }).expect(404);
      expect(store.view().agy.map((a) => a.id)).toEqual(['cli']);
    } finally { setPrivsepForTest(undefined); }
  });

  // Review A4: the answer of a removal names the folder that holds what threads wrote in the account's home.
  it('removing an Antigravity account answers where the files that threads wrote went', async () => {
    const add = await request(app).post('/api/accounts/agy').send({ label: 'Second' }).expect(201);
    const folder = store.accountDir('agy', add.body.id)!;
    fs.writeFileSync(path.join(folder, 'report.md'), 'important');
    const del = await request(app).delete(`/api/accounts/agy/${add.body.id}`).expect(200);
    expect(del.body).toEqual({ unpinned: 0, kept: { dir: expect.stringContaining(path.join(dir, 'removed-accounts', `agy-${add.body.id}-`)), count: 1 } });
    expect(fs.readFileSync(path.join(del.body.kept.dir, 'report.md'), 'utf8')).toBe('important');
    // An account with nothing to keep: no `kept`.
    const g = await request(app).post('/api/accounts/grok').send({ label: 'G' }).expect(201);
    expect((await request(app).delete(`/api/accounts/grok/${g.body.id}`).expect(200)).body).toEqual({ unpinned: 0 });
  });

  // Review A11b (4.22.0): the business profile refuses the Antigravity sign-in routes, so it offers no
  // Antigravity account and refuses the add, as privilege separation does.
  it('under the business profile Antigravity takes no new account', async () => {
    setProfileSource(() => 'business');
    try {
      const r = await request(app).get('/api/accounts').expect(200);
      expect(r.body.addable).toEqual(['claude', 'codex', 'grok']);
      await request(app).post('/api/accounts/agy').send({ label: 'x' }).expect(404);
      expect(store.view().agy.map((a) => a.id)).toEqual(['cli']);
      await request(app).post('/api/accounts/grok').send({ label: 'G' }).expect(201);
    } finally { setProfileSource(() => fallbackProfile(process.env)); }
  });

  it('the business gate refuses POST /api/accounts/agy and allows the other providers', () => {
    const state = { profile: 'business' as const, table: BUSINESS_ROUTES, ids: new WeakMap(), facts: {} as never, keyKind: () => null };
    const req = (provider: string) => ({ params: { provider }, body: {} }) as never;
    expect(businessVerdict(state, 'POST', '/api/accounts/:provider', req('agy'))).not.toBeNull();
    expect(businessVerdict(state, 'POST', '/api/accounts/:provider', req('grok'))).toBeNull();
    expect(businessVerdict(state, 'POST', '/api/accounts/:provider', req('codex'))).toBeNull();
  });

  it('a Codex account is still added at POST /codex', async () => {
    const add = await request(app).post('/api/accounts/codex').send({ label: 'Work' }).expect(201);
    expect(store.view().codex[1]).toMatchObject({ id: add.body.id, label: 'Work' });
  });

  it('renames an account, lists its threads, and removing it unpins them', async () => {
    const w = store.addClaude({ token: 'tok-w', label: 'Work' });
    await request(app).patch(`/api/accounts/claude/${w.id}`).send({ label: 'Side' }).expect(200);
    await request(app).patch('/api/accounts/claude/cli').send({ label: 'Laptop' }).expect(200);
    expect(store.view().claude.map((a) => a.label)).toEqual(['Laptop', 'Side']);
    await request(app).patch('/api/accounts/claude/nope').send({ label: 'x' }).expect(404);
    await request(app).patch(`/api/accounts/claude/${w.id}`).send({ label: '' }).expect(400);
    pinned[`claude:${w.id}`] = [{ id: 't1', label: 'Fix login', sessionId: 's1' }, { id: 't2', label: 'Docs', sessionId: 's1' }];
    const list = await request(app).get(`/api/accounts/claude/${w.id}/threads`).expect(200);
    expect(list.body.map((t: any) => t.label)).toEqual(['Fix login', 'Docs']);
    const del = await request(app).delete(`/api/accounts/claude/${w.id}`).expect(200);
    expect(del.body).toEqual({ unpinned: 2 });
    expect(unpinned).toEqual([`claude:${w.id}`]);
    expect(store.has('claude', w.id)).toBe(false);
  });

  // Issue #185: the saved login is an account made from the old single-login file. Removing the
  // account must forget that file too, or the next start makes the account again.
  it('removing the saved login forgets its token file; removing another account does not', async () => {
    const w = store.addClaude({ token: 'tok-w', label: 'Work' });
    await request(app).delete(`/api/accounts/claude/${w.id}`).expect(200);
    expect(forgot).toBe(0);
    store.migrateSavedClaudeToken('tok-saved');
    expect(store.has('claude', 'saved')).toBe(true);
    await request(app).delete('/api/accounts/claude/saved').expect(200);
    expect(store.has('claude', 'saved')).toBe(false);
    expect(forgot).toBe(1);
  });

  // The same with the real sign-in service and a real token file (review of #186): a mock of the
  // service cannot show that the file is gone, or what a failed delete does.
  it('a saved login whose token file cannot be deleted stays, with an error; once deleted it does not return at the next start', async () => {
    const file = path.join(dir, 'claude-oauth-token');
    fs.writeFileSync(file, 'sk-ant-oat01-SAVED', { mode: 0o600 });
    const login = new ClaudeLoginService(dir, (() => { throw new Error('no pty in this test'); }) as any);
    store.migrateSavedClaudeToken(login.getToken());
    const real = express();
    real.use(express.json());
    real.use('/api/accounts', createAccountsRouter(store, login, { threads: { pinnedTo: () => [], unpin: () => 0 } }));

    const rm = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
      if (String(target) === file) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return rm(target, options);
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const refused = await request(real).delete('/api/accounts/claude/saved').expect(500);
      expect(refused.body.error).toMatch(/token file could not be deleted/);
      expect(JSON.stringify(refused.body)).not.toContain('sk-ant');
      expect(quiet.mock.calls.flat().join(' ')).not.toContain('sk-ant');
      expect(store.has('claude', 'saved')).toBe(true); // nothing half done: the account is still there
      expect(fs.existsSync(file)).toBe(true);
    } finally { spy.mockRestore(); quiet.mockRestore(); }

    await request(real).delete('/api/accounts/claude/saved').expect(200);
    expect(fs.existsSync(file)).toBe(false);
    expect(store.has('claude', 'saved')).toBe(false);
    // The next start: the same folder, a new store and a new service.
    const again = new AccountsStore(dir);
    again.migrateSavedClaudeToken(new ClaudeLoginService(dir, (() => { throw new Error('no pty in this test'); }) as any).getToken());
    expect(again.has('claude', 'saved')).toBe(false);
    expect(again.defaultId('claude')).toBe('cli');
    await request(real).delete('/api/accounts/claude/saved').expect(404); // already gone
  });

  // W1-H (2026-11-09): a `claude setup-token` token is refused by the profile endpoint (403), every time.
  describe('a refused profile (W1-H)', () => {
    const MIN = 60_000;
    const calls = (id: string) => profileCalls.filter((x) => x === id).length;

    it('a refused profile is not asked again within the back-off', async () => {
      const w = store.addClaude({ token: 'tok-w', label: 'Work' });
      store.setUsageAccessSource((id) => (id === w.id ? { state: 'not-available', lastOkAt: null } : null));
      clock = 1_000_000_000;
      await request(app).get('/api/accounts').expect(200);
      expect(calls(w.id)).toBe(1);
      // Before W1-H: asked again every 2 minutes. Now: the wait of a refused sign-in, 6 hours.
      for (const m of [2, 5, 60, 359]) { clock = 1_000_000_000 + m * MIN; await request(app).get('/api/accounts').expect(200); }
      expect(calls(w.id)).toBe(1);
      clock = 1_000_000_000 + 361 * MIN;
      await request(app).get('/api/accounts').expect(200);
      expect(calls(w.id)).toBe(2);
    });

    it('a profile that failed for no known reason is asked again after 4, 8, 16 and at most 30 minutes', async () => {
      const w = store.addClaude({ token: 'tok-w', label: 'Work' });
      const asked: number[] = [];
      for (let m = 0; m <= 100; m++) {
        clock = 1_000_000_000 + m * MIN;
        const before = calls(w.id);
        await request(app).get('/api/accounts').expect(200);
        if (calls(w.id) > before) asked.push(m);
      }
      expect(asked).toEqual([0, 4, 12, 28, 58, 88]);
    });

    it('a new token for the account, or "Check again", asks at once', async () => {
      const w = store.addClaude({ token: 'tok-w', label: 'Work' });
      store.setUsageAccessSource(() => ({ state: 'sign-in-needed', lastOkAt: null }));
      const checked: string[] = [];
      store.onCheckUsage((id) => checked.push(id));
      clock = 1_000_000_000;
      await request(app).get('/api/accounts').expect(200);
      clock += MIN;
      await request(app).get('/api/accounts').expect(200);
      expect(calls(w.id)).toBe(1);
      const { adoptClaudeLoginToken } = await import('../../src/auth/accounts.js');
      await adoptClaudeLoginToken(store, 'tok-w2', '', async () => null, w.id); // signed in again
      await request(app).get('/api/accounts').expect(200);
      expect(calls(w.id)).toBe(2);
      clock += MIN;
      await request(app).post(`/api/accounts/claude/${w.id}/check`).expect(202);
      expect(checked).toEqual([w.id]);
      await request(app).get('/api/accounts').expect(200);
      expect(calls(w.id)).toBe(3);
      await request(app).post('/api/accounts/claude/nope/check').expect(404);
      await request(app).post('/api/accounts/claude/cli/check').expect(202);
      expect(checked).toEqual([w.id, 'cli']);
    });

    it('the list carries usageAccess, and never a token', async () => {
      const w = store.addClaude({ token: 'tok-w', label: 'Work' });
      store.setUsageAccessSource((id) => (id === w.id ? { state: 'sign-in-needed', lastOkAt: 5 } : null));
      const r = await request(app).get('/api/accounts').expect(200);
      expect(r.body.claude.find((a: any) => a.id === w.id).usageAccess).toEqual({ state: 'sign-in-needed', lastOkAt: 5 });
      expect(JSON.stringify(r.body)).not.toContain('tok-w');
    });

    it('"Sign in again" starts the login for that account id; an unknown id is refused', async () => {
      const w = store.addClaude({ token: 'tok-w', label: 'Work' });
      await request(app).post('/api/accounts/claude/login').send({ label: 'Work', accountId: w.id }).expect(200);
      await request(app).post('/api/accounts/claude/login').send({ label: 'New one' }).expect(200);
      expect(logins).toEqual([{ label: 'Work', accountId: w.id }, { label: 'New one' }]);
      await request(app).post('/api/accounts/claude/login').send({ label: 'x', accountId: 'nope' }).expect(404);
      await request(app).post('/api/accounts/claude/login').send({ label: 'x', accountId: 'cli' }).expect(400);
      expect(logins).toHaveLength(2);
    });
  });
});

/** Sign a Codex account in (again) with the device-code flow (2026-11-07). */
describe('codex account sign-in routes', () => {
  let dir: string;
  let store: AccountsStore;
  let app: express.Express;
  let starts: { id: string; home: string }[];
  let cancels: string[];
  let sessions: Record<string, CodexLoginSession>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-codex-login-'));
    store = new AccountsStore(dir);
    starts = []; cancels = []; sessions = {};
    const codexLogin = {
      start: async (id: string, home: string) => {
        starts.push({ id, home });
        sessions[id] = { accountId: id, status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345', error: null, createdAt: 'now' };
        return sessions[id];
      },
      status: (id: string) => sessions[id] ?? null,
      cancel: (id: string) => { cancels.push(id); delete sessions[id]; },
    };
    app = express();
    app.use(express.json());
    app.use('/api/accounts', createAccountsRouter(store, {} as any, { codexLogin: codexLogin as any }));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('starts the device-code login in the account folder and returns the link and code', async () => {
    const a = store.addCodex('Work');
    const r = await request(app).post(`/api/accounts/codex/${a.id}/login`).expect(200);
    expect(r.body).toMatchObject({ status: 'awaiting_user', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' });
    expect(starts).toEqual([{ id: a.id, home: a.dir }]);
  });

  it('reports the attempt, and with none: complete once auth.json exists, else idle', async () => {
    const a = store.addCodex('Work');
    expect((await request(app).get(`/api/accounts/codex/${a.id}/login`).expect(200)).body.status).toBe('idle');
    await request(app).post(`/api/accounts/codex/${a.id}/login`).expect(200);
    expect((await request(app).get(`/api/accounts/codex/${a.id}/login`).expect(200)).body.code).toBe('ABCD-12345');
    await request(app).delete(`/api/accounts/codex/${a.id}/login`).expect(204);
    expect(cancels).toEqual([a.id]);
    fs.writeFileSync(path.join(a.dir, 'auth.json'), '{}');
    expect((await request(app).get(`/api/accounts/codex/${a.id}/login`).expect(200)).body.status).toBe('complete');
  });

  it('refuses the CLI login and unknown accounts', async () => {
    await request(app).post('/api/accounts/codex/cli/login').expect(400);
    await request(app).post('/api/accounts/codex/nope/login').expect(404);
    expect(starts).toEqual([]);
  });
});

describe('terminalsDb.listPinnedToAccount', () => {
  it('finds the live threads of a type pinned to the account, not archived ones or other types', () => {
    const db = new Database(':memory:');
    initSchema(db);
    sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'p', workingDir: '/tmp', skipPermissions: false } as any);
    terminalsDb.create(db, { id: 'a', sessionId: 's1', type: 'claude-code', label: 'A', skipPermissions: true, config: { accountId: 'work' } });
    terminalsDb.create(db, { id: 'b', sessionId: 's1', type: 'claude-code', label: 'B', skipPermissions: true, config: { accountId: 'work' } });
    terminalsDb.create(db, { id: 'c', sessionId: 's1', type: 'codex', label: 'C', skipPermissions: true, config: { accountId: 'work' } });
    terminalsDb.create(db, { id: 'd', sessionId: 's1', type: 'claude-code', label: 'D', skipPermissions: true, config: {} });
    db.prepare(`UPDATE terminals SET archived_at = '2026-11-06' WHERE id = 'b'`).run();
    expect(terminalsDb.listPinnedToAccount(db, 'claude-code', 'work').map((t) => t.id)).toEqual(['a']);
    expect(terminalsDb.listPinnedToAccount(db, 'codex', 'work').map((t) => t.id)).toEqual(['c']);
  });
});

/** Sign an Antigravity account in with the in-app flow (plan 2026-12-08 Task 13). */
describe('agy account sign-in routes', () => {
  let dir: string;
  let store: AccountsStore;
  let app: express.Express;
  let session: any;
  let signedInCalls: string[];
  let agyLogin: { start: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; submit: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> };
  const same = { 'Sec-Fetch-Site': 'same-origin' };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'accounts-agy-login-'));
    store = new AccountsStore(dir, path.join(dir, 'home'));
    session = null;
    signedInCalls = [];
    agyLogin = {
      start: vi.fn(async (t: { accountId: string }) => { session = { id: 's1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/x', error: null, createdAt: 'now', accountId: t.accountId }; return session; }),
      status: vi.fn((accountId?: string) => (session && session.accountId === accountId ? session : null)),
      submit: vi.fn(async () => ({ ...session, status: 'complete' })),
      cancel: vi.fn(),
    };
    app = express();
    app.use(express.json());
    app.use('/api/accounts', createAccountsRouter(store, { offersFolderLogin: false } as any, {
      agyLogin: agyLogin as any,
      agyEnv: (id) => ({ HOME: `/h/${id}` }),
      agySignedIn: async (id) => { signedInCalls.push(id); return false; },
    }));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('adds an Antigravity account and signs it in with the code', async () => {
    const add = await request(app).post('/api/accounts/agy').set(same).send({ label: 'Google two' }).expect(201);
    const id = add.body.id as string;
    // The first list has no kept answer (review A10); the check runs after it, and the next list has it.
    expect((await request(app).get('/api/accounts').set(same).expect(200)).body.agy[1].signedIn).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    const list = await request(app).get('/api/accounts').set(same).expect(200);
    expect(list.body.agy[1]).toMatchObject({ id, label: 'Google two', kind: 'folder', signedIn: false });
    expect(list.body.agy[0].signedIn).toBeUndefined(); // the CLI login is not asked here
    const started = await request(app).post(`/api/accounts/agy/${id}/login`).set(same).expect(200);
    expect(started.body).toMatchObject({ status: 'awaiting_code', accountId: id });
    expect(agyLogin.start).toHaveBeenCalledWith({ accountId: id, env: { HOME: `/h/${id}` } });
    expect((await request(app).get(`/api/accounts/agy/${id}/login`).set(same).expect(200)).body.session.id).toBe('s1');
    const done = await request(app).post(`/api/accounts/agy/${id}/login/code`).set(same).send({ code: 'X', id: 's1' }).expect(200);
    expect(done.body.status).toBe('complete');
    expect(agyLogin.submit).toHaveBeenCalledWith('X', 's1');
    await request(app).delete(`/api/accounts/agy/${id}/login`).set(same).expect(204);
    expect(agyLogin.cancel).toHaveBeenCalledWith(id);
  });

  it('refuses the CLI login (400) and an unknown account (404), and starts nothing', async () => {
    await request(app).post('/api/accounts/agy/cli/login').set(same).expect(400);
    await request(app).post('/api/accounts/agy/nope/login').set(same).expect(404);
    await request(app).get('/api/accounts/agy/nope/login').set(same).expect(404);
    await request(app).post('/api/accounts/agy/nope/login/code').set(same).send({ code: 'X' }).expect(404);
    await request(app).delete('/api/accounts/agy/cli/login').set(same).expect(400);
    expect(agyLogin.start).not.toHaveBeenCalled();
    expect(agyLogin.cancel).not.toHaveBeenCalled();
  });

  it('a code for an account whose attempt is not running is refused, and reaches no other attempt', async () => {
    const a = store.addFolderAccount('agy', 'A');
    const b = store.addFolderAccount('agy', 'B');
    await request(app).post(`/api/accounts/agy/${a.id}/login`).set(same).expect(200);
    const r = await request(app).post(`/api/accounts/agy/${b.id}/login/code`).set(same).send({ code: 'X' }).expect(400);
    expect(r.body.error).toMatch(/ended/);
    expect(agyLogin.submit).not.toHaveBeenCalled();
    // With no id, the code goes to this account's own attempt.
    await request(app).post(`/api/accounts/agy/${a.id}/login/code`).set(same).send({ code: 'Y' }).expect(200);
    expect(agyLogin.submit).toHaveBeenCalledWith('Y', 's1');
  });

  // Review A10 (4.22.0): the list answers at once from the kept answer, and the check (`agy models`, a
  // process) runs after the answer. An account with no kept answer yet has no `signedIn`.
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('the list answers at once with no signedIn, then with the kept answer; it is asked again after 30 seconds', async () => {
    let now = 1_000_000;
    const a = express();
    a.use(express.json());
    a.use('/api/accounts', createAccountsRouter(store, { offersFolderLogin: false } as any, { now: () => now, agySignedIn: async (id) => { signedInCalls.push(id); return true; } }));
    const g = store.addFolderAccount('agy', 'G');
    expect((await request(a).get('/api/accounts').expect(200)).body.agy[1].signedIn).toBeUndefined();
    await flush();
    expect(signedInCalls).toEqual([g.id]);
    expect((await request(a).get('/api/accounts').expect(200)).body.agy[1].signedIn).toBe(true);
    now += 29_000;
    await request(a).get('/api/accounts').expect(200);
    await flush();
    expect(signedInCalls).toEqual([g.id]);
    now += 2_000;
    // Old: the kept answer still comes at once, and a new check starts.
    expect((await request(a).get('/api/accounts').expect(200)).body.agy[1].signedIn).toBe(true);
    await flush();
    expect(signedInCalls).toEqual([g.id, g.id]);
  });

  it('a slow sign-in check never holds the list, and one check runs at a time for an account', async () => {
    const a = express();
    a.use(express.json());
    let started = 0;
    a.use('/api/accounts', createAccountsRouter(store, { offersFolderLogin: false } as any, { agySignedIn: () => { started += 1; return new Promise(() => {}); } }));
    store.addFolderAccount('agy', 'G');
    const t0 = Date.now();
    const r = await request(a).get('/api/accounts').expect(200);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.body.agy[1].signedIn).toBeUndefined();
    await request(a).get('/api/accounts').expect(200);
    await flush();
    expect(started).toBe(1);
  });

  it('with no sign-in service the routes answer 501', async () => {
    const a = express();
    a.use(express.json());
    a.use('/api/accounts', createAccountsRouter(store, {} as any, {}));
    const g = store.addFolderAccount('agy', 'G');
    await request(a).post(`/api/accounts/agy/${g.id}/login`).set(same).expect(501);
  });

  it('removing an Antigravity account ends its sign-in attempt', async () => {
    const g = store.addFolderAccount('agy', 'G');
    await request(app).delete(`/api/accounts/agy/${g.id}`).set(same).expect(200);
    expect(agyLogin.cancel).toHaveBeenCalledWith(g.id);
  });
});
