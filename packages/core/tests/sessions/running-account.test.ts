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
import { RunningAccounts } from '../../src/sessions/running-account.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// Plan 2026-12-21, 2.6: the account a CLI (PTY) process runs on, from the answer its env was built from, cleared by
// its own exit only. And 2.8.4 step 3: the account a thread's process runs on now, for an account switch.

describe('RunningAccounts', () => {
  it('a late exit of the old pid after a switch does not clear the new entry; an exit with the matching pid does', () => {
    const m = new RunningAccounts();
    m.set('t', 'cli', 100);
    m.set('t', 'ultra', 101); // the switch: kill, then spawn
    m.exited('t', 100); // the old process ends late
    expect(m.get('t')).toEqual({ accountId: 'ultra', pid: 101 });
    m.exited('t', 101);
    expect(m.get('t')).toBeUndefined();
  });

  it('keeps a null account (no account) apart from no entry', () => {
    const m = new RunningAccounts();
    m.set('t', null, 5);
    expect(m.get('t')).toEqual({ accountId: null, pid: 5 });
    expect(m.get('other')).toBeUndefined();
  });
});

class FakePty extends EventEmitter {
  starts: { id: string; env: Record<string, string>; pid: number }[] = [];
  live = new Set<string>();
  private pid = 100;
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { this.live.delete(id); }
  spawn(id: string, _c: string, _a: string[], _d: string, env: Record<string, string> = {}) { const pid = this.pid++; this.starts.push({ id, env, pid }); this.live.add(id); return pid; }
  setDefaultEnv() {}
}
class FakeStructured extends EventEmitter {
  accounts = new Map<string, string | undefined>();
  setDefaultEnv() {}
  isAlive(id: string) { return this.accounts.has(id); }
  accountOf(id: string) { return this.accounts.has(id) ? this.accounts.get(id) ?? null : undefined; }
  spawn(id: string, o: { accountId?: string }) { this.accounts.set(id, o.accountId); return 200; }
  kill(id: string) { this.accounts.delete(id); }
  takeUnanswered() { return []; }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
}

describe('the account a thread runs on', () => {
  let sandbox: string;
  let accounts: AccountsStore;
  let db: Database.Database;
  let pty: FakePty;
  let codex: FakeStructured;
  let claude: FakeStructured;
  let svc: SessionService;
  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'running-account-'));
    fs.mkdirSync(path.join(sandbox, 'home'), { recursive: true });
    fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
    vi.stubEnv('HOME', path.join(sandbox, 'home'));
    vi.stubEnv('CODEX_HOME', path.join(sandbox, 'cli-codex'));
    accounts = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
    db = new Database(':memory:');
    initSchema(db);
    sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
    pty = new FakePty();
    codex = new FakeStructured();
    claude = new FakeStructured();
    svc = new SessionService(db, pty as never, path.join(sandbox, 'mcp.json'));
    svc.setStructuredManager(claude as unknown as IStructuredManager);
    svc.registerStructuredManager('codex', codex as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    svc.setAccountLogin((type, config) => accounts.threadLogin(type, config), (type, config) => accounts.threadAccountId(type, config));
    svc.setAccountDirectory(accounts.directory());
  });
  afterEach(() => { db.close(); vi.unstubAllEnvs(); fs.rmSync(sandbox, { recursive: true, force: true }); });

  it('the transport flag: a Codex CLI thread pinned to an added account puts that account in the map; a Codex Pretty thread runs on the CLI login', () => {
    const work = accounts.addCodex('Work');
    const cliT = svc.createTerminal('s1', 'codex', 'C', false, undefined, undefined, { accountId: work.id });
    expect(svc.ptyAccount(cliT.id)).toBe(work.id);
    expect(svc.runningAccount(cliT.id)).toBe(work.id);
    terminalsDb.create(db, { id: 'p1', sessionId: 's1', type: 'codex', label: 'p1', workingDir: path.join(sandbox, 'proj'), config: { transport: 'structured', accountId: work.id } });
    svc.relaunchTerminal('p1');
    // The structured spawn is synchronous: its session (and its account) is there when the start returns.
    expect(codex.accountOf('p1')).toBe('cli');
    expect(svc.runningAccount('p1')).toBe('cli');
  });

  it('the PTY exit of its own pid clears the entry; an exit of an older pid does not', () => {
    const t = svc.createTerminal('s1', 'claude-code', 'C', false);
    const pid = pty.starts[0].pid;
    expect(svc.ptyAccount(t.id)).toBe('cli');
    pty.emit('exit', t.id, 0, pid - 1);
    expect(svc.ptyAccount(t.id)).toBe('cli');
    pty.emit('exit', t.id, 0, pid);
    expect(svc.ptyAccount(t.id)).toBeUndefined();
  });

  it('a thread with no process: the account its next start would use, by the same rule, with nothing made on disk', () => {
    const team = accounts.addClaude({ token: 'tok-team', label: 'Team' }).id;
    terminalsDb.create(db, { id: 'q', sessionId: 's1', type: 'claude-code', label: 'q', workingDir: path.join(sandbox, 'proj'), config: { transport: 'structured', accountId: team } });
    terminalsDb.create(db, { id: 'co', sessionId: 's1', type: 'claude-code', label: 'co', workingDir: path.join(sandbox, 'proj'), config: { transport: 'structured', accountId: team, modelSource: 'company', model: 'claude-x' } });
    expect(svc.runningAccount('q')).toBe(team);
    expect(svc.runningAccount('co')).toBeNull();
    expect(svc.runningAccount('nope')).toBeUndefined();
  });
});
