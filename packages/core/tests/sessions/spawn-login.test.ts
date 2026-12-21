import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SessionService } from '../../src/sessions/service.js';
import { spawnLogin } from '../../src/sessions/thread-spawner.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// Plan 2026-12-21, 2.2: one resolver gives the account a process starts on and the env built for it, for the PTY
// start and the structured start alike. The structured start hands that account to the manager, whose events carry it.

let sandbox: string;
let accounts: AccountsStore;
const relay = { daemonApi: 'http://127.0.0.1:41999', key: 'k-1' };
const login = (type: string, config: Record<string, unknown>) => accounts.threadLogin(type, config);

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-login-'));
  fs.mkdirSync(path.join(sandbox, 'home'), { recursive: true });
  vi.stubEnv('HOME', path.join(sandbox, 'home'));
  vi.stubEnv('CODEX_HOME', path.join(sandbox, 'cli-codex'));
  accounts = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(sandbox, { recursive: true, force: true }); });

describe('spawnLogin', () => {
  it('a Codex CLI (PTY) thread on an added account keeps that account; a Codex Pretty thread runs on the CLI login', () => {
    const work = accounts.addCodex('Work');
    expect(spawnLogin('codex', { accountId: work.id }, false, login, relay)).toEqual({ accountId: work.id, env: { CODEX_HOME: work.dir } });
    // The shared app-server has one login, the CLI's: no env of the thread's own.
    expect(spawnLogin('codex', { accountId: work.id }, true, login, relay)).toEqual({ accountId: 'cli', env: {} });
  });

  it('a company-model thread has no account and never an account login folder', () => {
    const dir = path.join(sandbox, 'ultra');
    accounts.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir: dir });
    const company = { accountId: 'u1', modelSource: 'company', model: 'claude-opus-5-5' };
    for (const pretty of [false, true]) {
      const l = spawnLogin('claude-code', company, pretty, login, relay);
      expect(l.accountId).toBeNull();
      expect(l.env.CLAUDE_CONFIG_DIR).toBeUndefined();
    }
  });

  it('a Claude thread pinned to a removed account names the default its env was built for', () => {
    const team = accounts.addClaude({ token: 'tok-team', label: 'Team' }).id;
    const gone = accounts.addClaude({ token: 'tok-gone', label: 'Gone' }).id;
    accounts.remove('claude', gone);
    accounts.setDefault('claude', team);
    expect(spawnLogin('claude-code', { accountId: gone }, true, login, relay)).toEqual({ accountId: team, env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok-team' } });
  });

  it('no wiring, or a type with no accounts: no account', () => {
    expect(spawnLogin('claude-code', {}, true, undefined, relay)).toEqual({ accountId: null, env: {} });
    expect(spawnLogin('opencode', {}, true, login, relay)).toEqual({ accountId: null, env: {} });
  });
});

class FakePty extends EventEmitter {
  starts: { id: string; env: Record<string, string> }[] = [];
  live = new Set<string>();
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { this.live.delete(id); }
  spawn(id: string, _c: string, _a: string[], _d: string, env: Record<string, string> = {}) { this.starts.push({ id, env }); this.live.add(id); return 100; }
  setDefaultEnv() {}
}
class FakeStructured extends EventEmitter {
  starts: { id: string; env: Record<string, string>; accountId?: string }[] = [];
  live = new Set<string>();
  setDefaultEnv() {}
  isAlive(id: string) { return this.live.has(id); }
  spawn(id: string, o: { env?: Record<string, string>; accountId?: string }) { this.starts.push({ id, env: o.env ?? {}, accountId: o.accountId }); this.live.add(id); return 200; }
  kill(id: string) { this.live.delete(id); }
  takeUnanswered() { return []; }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
}

describe('the start of a thread passes the account of its env', () => {
  let db: Database.Database;
  let pty: FakePty;
  let claude: FakeStructured;
  let svc: SessionService;
  beforeEach(() => {
    fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
    db = new Database(':memory:');
    initSchema(db);
    sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
    pty = new FakePty();
    claude = new FakeStructured();
    svc = new SessionService(db, pty as never, path.join(sandbox, 'mcp.json'));
    svc.setStructuredManager(claude as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    svc.setAccountLogin(login);
    svc.setAccountDirectory(accounts.directory());
  });
  afterEach(() => db.close());

  it('an older Pretty Claude thread pinned to a removed account starts on the default, and names the default', () => {
    const team = accounts.addClaude({ token: 'tok-team', label: 'Team' }).id;
    const gone = accounts.addClaude({ token: 'tok-gone', label: 'Gone' }).id;
    accounts.remove('claude', gone);
    accounts.setDefault('claude', team);
    terminalsDb.create(db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 't1', workingDir: path.join(sandbox, 'proj'), externalId: 'conv-t1', config: { transport: 'structured', accountId: gone } });
    svc.relaunchTerminal('t1');
    expect(claude.starts).toHaveLength(1);
    // Before: the removed id (config.accountId) was named while the env ran on the default.
    expect(claude.starts[0].accountId).toBe(team);
    expect(claude.starts[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-team');
  });

  it('an older Pretty Claude thread with no saved account names the account it starts on', () => {
    terminalsDb.create(db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 't1', workingDir: path.join(sandbox, 'proj'), externalId: 'conv-t1', config: { transport: 'structured' } });
    svc.relaunchTerminal('t1');
    expect(claude.starts[0].accountId).toBe('cli');
    expect(claude.starts[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe('');
  });

  it('a Codex CLI thread on an added account starts with that account\'s home', () => {
    const work = accounts.addCodex('Work');
    svc.createTerminal('s1', 'codex', 'C', false, undefined, undefined, { accountId: work.id });
    expect(pty.starts).toHaveLength(1);
    expect(pty.starts[0].env.CODEX_HOME).toBe(work.dir);
  });
});
