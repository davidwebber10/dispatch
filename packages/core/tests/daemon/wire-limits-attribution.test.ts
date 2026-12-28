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
import { AccountsStore } from '../../src/auth/accounts.js';
import { wireLimits, type LimitInputs, type LimitServices } from '../../src/daemon/wire-limits.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// Plan 2026-12-21, 1.2 and 2.3: a usage figure belongs to the account the process was spawned on. The real
// SessionService starts the thread, the real wireLimits files the figure, the DB is real. The structured manager
// is a fake that carries the account it was spawned with on its events, as structured/manager.ts does with
// session.accountId (tests/structured/manager.test.ts checks that half).

class FakeStructured extends EventEmitter {
  starts: { id: string; accountId?: string }[] = [];
  live = new Set<string>();
  setDefaultEnv() {}
  isAlive(id: string) { return this.live.has(id); }
  spawn(id: string, o: { accountId?: string }) { this.starts.push({ id, accountId: o.accountId }); this.live.add(id); return 200; }
  kill(id: string) { this.live.delete(id); }
  takeUnanswered() { return []; }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
  /** A rate_limit_event of the live process: its account is the one it was spawned with. */
  report(id: string, info: unknown) {
    const s = [...this.starts].reverse().find((x) => x.id === id)!;
    this.emit('rate-limit', id, info, s.accountId ?? null);
  }
}

let sandbox: string;
let db: Database.Database;
let accounts: AccountsStore;
let claude: FakeStructured;
let chat: EventEmitter;
let svc: SessionService;
let limits: LimitServices;
let chatProcesses: Map<string, string>;
const resetsAt = Math.floor(Date.now() / 1000) + 3600;
const TEAM_FIGURE = { status: 'rejected', rateLimitType: 'five_hour', utilization: 1, resetsAt, unifiedWindows: { five_hour: { utilization: 1, resetsAt }, seven_day: { utilization: 0.11, resetsAt: resetsAt + 86_400 } } };
const snapshotOf = (accountId: string) => limits.limitSnapshots.get('claude-code', limits.limitAccount('claude-code', accountId), accountId);
const older = (id: string, config: Record<string, unknown>) =>
  terminalsDb.create(db, { id, sessionId: 's1', type: 'claude-code', label: id, workingDir: path.join(sandbox, 'proj'), externalId: `conv-${id}`, config: { transport: 'structured', ...config } });

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-attribution-'));
  fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'home'), { recursive: true });
  vi.stubEnv('HOME', path.join(sandbox, 'home'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  accounts = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
  accounts.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir: path.join(sandbox, 'ultra') });
  claude = new FakeStructured();
  chat = new EventEmitter();
  chatProcesses = new Map();
  svc = new SessionService(db, { isAlive: () => false, kill: () => {}, spawn: () => 1, setDefaultEnv: () => {}, on: () => {} } as never, path.join(sandbox, 'mcp.json'));
  svc.setStructuredManager(claude as unknown as IStructuredManager);
  svc.setStructuredCommandOverride({ command: 'true', args: [] });
  svc.setAccountLogin((type, config) => accounts.threadLogin(type, config));
  svc.setAccountDirectory(accounts.directory());
  limits = wireLimits({
    db, env: {}, accounts, network: false, spawnEnv: () => ({}),
    sessionService: {} as never, claudeLogin: {} as never, pushService: { notifyAccount: async () => {} } as never,
    statusService: { addThreadSettledListener: () => {}, onStatus: () => () => {} } as never,
    endless: { accountOfProcess: (id: string) => chatProcesses.get(id) ?? null, turns: { status: 'idle' } } as never,
    endlessManager: chat as never, claudeManager: claude as never,
    broadcaster: { broadcast: () => {} } as never,
  } satisfies Record<keyof Omit<LimitInputs, 'clock'>, unknown> as never);
});
afterEach(() => {
  limits.usageGauge.stop();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('a usage figure is filed under the account the process ran on', () => {
  it('the regression of 2026-12-21: the default moves to an added account, and the old process still reports the CLI login', () => {
    older('t1', {}); // no saved account: it starts on today's default, the CLI login (a Team seat)
    svc.relaunchTerminal('t1');
    expect(claude.starts[0].accountId).toBe('cli');
    accounts.setDefault('claude', 'u1'); // the owner makes Personal Ultra the default
    claude.report('t1', TEAM_FIGURE); // the Team login hits its 5-hour limit
    expect(snapshotOf('cli')?.windows.five_hour?.usedPercent).toBe(100);
    expect(snapshotOf('u1')).toBeNull(); // before: every Team window was filed here
  });

  it('an event with no account is dropped, never filed under the default', () => {
    accounts.setDefault('claude', 'u1');
    claude.emit('rate-limit', 't9', TEAM_FIGURE, null);
    claude.emit('rate-limit', 't9', TEAM_FIGURE);
    expect(snapshotOf('u1')).toBeNull();
    expect(snapshotOf('cli')).toBeNull();
  });

  it('a thread pinned to a removed account files under the account its env used (the default)', () => {
    const gone = accounts.addClaude({ token: 'tok-gone', label: 'Gone' }).id;
    older('t1', { accountId: gone });
    accounts.remove('claude', gone);
    accounts.setDefault('claude', 'u1');
    svc.relaunchTerminal('t1');
    claude.report('t1', TEAM_FIGURE);
    expect(snapshotOf('u1')).not.toBeNull();
    expect(snapshotOf(gone)).toBeNull();
  });

  it('a figure of an account removed while its process ran is dropped, and no key is made for it', () => {
    const gone = accounts.addClaude({ token: 'tok-gone2', label: 'Gone' }).id;
    older('t1', { accountId: gone });
    svc.relaunchTerminal('t1');
    expect(claude.starts[0].accountId).toBe(gone);
    accounts.remove('claude', gone); // the process is still running on it
    claude.report('t1', TEAM_FIGURE);
    expect(limits.limitSnapshots.keys()).toEqual([]);
  });

  it('a company-model thread\'s figure is dropped: its process names no account', () => {
    // The structured start passes no account for a company-model thread (tests/sessions/spawn-login.test.ts),
    // so the manager's event carries null.
    claude.emit('rate-limit', 'company-1', TEAM_FIGURE, null);
    expect(limits.limitSnapshots.keys()).toEqual([]);
  });

  it('Chat\'s figure files under the account its process started on, not the default', () => {
    chatProcesses.set('endless-turn-1', 'u1');
    chat.emit('rate-limit', 'endless-turn-1', TEAM_FIGURE); // Chat's spawns name no account: Chat's own map answers
    expect(snapshotOf('u1')).not.toBeNull();
    expect(snapshotOf('cli')).toBeNull();
    chat.emit('rate-limit', 'endless-turn-unknown', TEAM_FIGURE);
    expect(limits.limitSnapshots.keys()).toEqual([{ provider: 'claude-code', accountId: 'u1' }]);
  });
});
