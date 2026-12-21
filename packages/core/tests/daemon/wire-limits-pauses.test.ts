import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as parksDb from '../../src/db/usage-limits.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import { StatusService } from '../../src/status/service.js';
import { createNoopBroadcaster } from '../../src/ws/events.js';
import { CHAT_ID } from '../../src/limits/service.js';
import { wireLimits, type LimitInputs, type LimitServices } from '../../src/daemon/wire-limits.js';

// Plan 2026-12-21, 2.5, 2.7 and 2.8: the wiring of a pause per account. The real wireLimits, the real StatusService
// and a real DB. The managers are emitters, Chat is a fake.

let sandbox: string;
let db: Database.Database;
let accounts: AccountsStore;
let claude: EventEmitter;
let chat: EventEmitter;
let status: StatusService;
let limits: LimitServices;
let chatProcesses: Map<string, string>;
let chatPin: string | null;
let watchWakes: string[];
let activity: string[];
let endless: Record<string, any>;
const resetsAt = Math.floor(Date.now() / 1000) + 3600;
const FIGURE = { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.33, resetsAt, unifiedWindows: { seven_day: { utilization: 0.33, resetsAt } } };
const LIMIT = { kind: 'session' as const, resetsAt: Date.now() + 3_600_000, message: "You've hit your session limit" };
const configOf = (id: string) => JSON.parse(terminalsDb.getById(db, id)!.config || '{}');

function thread(id: string): void {
  terminalsDb.create(db, { id, sessionId: 's1', type: 'claude-code', label: id, workingDir: path.join(sandbox, 'proj'), config: { transport: 'structured' } });
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'limits-pauses-'));
  fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'home'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'ultra'), { recursive: true });
  vi.stubEnv('HOME', path.join(sandbox, 'home'));
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  accounts = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
  accounts.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir: path.join(sandbox, 'ultra') });
  claude = new EventEmitter();
  chat = new EventEmitter();
  chatProcesses = new Map();
  chatPin = null;
  watchWakes = []; activity = [];
  status = new StatusService(db, createNoopBroadcaster(), (id) => activity.push(id), (id, s) => watchWakes.push(`${id}:${s}`));
  endless = {
    accountOfProcess: (id: string) => chatProcesses.get(id) ?? null,
    turns: { status: 'idle' },
    chatSettings: () => ({ accountId: chatPin }),
    noteLimit: () => {},
    wakeAfterLimit: () => true,
  };
  limits = wireLimits({
    db, env: {}, accounts, network: false, spawnEnv: () => ({}),
    sessionService: { resumeAfterUsageLimit: () => 'structured' } as never, claudeLogin: {} as never,
    pushService: { notifyAccount: async () => {} } as never,
    statusService: status, endless: endless as never, endlessManager: chat as never, claudeManager: claude as never,
    broadcaster: { broadcast: () => {} } as never,
  } satisfies Record<keyof Omit<LimitInputs, 'clock'>, unknown> as never);
});
afterEach(() => {
  limits.usageLimits.stop();
  limits.usageGauge.stop();
  vi.unstubAllEnvs();
  db.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('the plan of a folder account (the gap of 2026-12-21: Personal Ultra showed no plan)', () => {
  it('a stream figure of a folder account carries the plan its .claude.json names', () => {
    fs.writeFileSync(path.join(sandbox, 'ultra', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'p1', planDisplayName: 'Ultra' } }));
    claude.emit('rate-limit', 't1', FIGURE, 'u1');
    expect(limits.limitSnapshots.get('claude-code', limits.limitAccount('claude-code', 'u1'), 'u1')?.plan).toBe('Ultra');
  });

  it('a folder with no plan keeps the plan the snapshot had; the CLI login gets none from the stream', () => {
    claude.emit('rate-limit', 't1', FIGURE, 'u1');
    expect(limits.limitSnapshots.get('claude-code', limits.limitAccount('claude-code', 'u1'), 'u1')?.plan).toBeUndefined();
    fs.writeFileSync(path.join(sandbox, 'home', '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'p2', planDisplayName: 'Team' } }));
    claude.emit('rate-limit', 't2', FIGURE, 'cli');
    expect(limits.limitSnapshots.get('claude-code', limits.limitAccount('claude-code', 'cli'), 'cli')?.plan).toBeUndefined();
  });
});

describe('Chat\'s pause carries its account and moves with it (N43 A)', () => {
  it('a Chat usage limit parks on the account its process ran on', () => {
    chatProcesses.set('endless-turn-1', 'u1');
    endless.turns.status = 'working';
    chat.emit('usage-limit', 'endless-turn-1', LIMIT);
    expect(parksDb.get(db, CHAT_ID)?.account_id).toBe('u1');
  });

  it('a change of Chat\'s account moves its pause; a late limit from the old process does not park it back', () => {
    chatProcesses.set('endless-turn-1', 'cli');
    endless.turns.status = 'working';
    chat.emit('usage-limit', 'endless-turn-1', LIMIT);
    expect(parksDb.get(db, CHAT_ID)?.account_id).toBe('cli');
    endless.onAccountChanged('u1');
    const row = parksDb.get(db, CHAT_ID)!;
    expect(row.account_id).toBe('u1');
    expect(row.moved_at).not.toBeNull();
    chat.emit('usage-limit', 'endless-turn-1', LIMIT); // the old process's banner, after the move
    expect(parksDb.get(db, CHAT_ID)?.account_id).toBe('u1');
    expect(parksDb.get(db, CHAT_ID)?.moved_at).not.toBeNull();
  });

  it('a change with no pause does nothing', () => {
    endless.onAccountChanged('u1');
    expect(parksDb.get(db, CHAT_ID)).toBeNull();
  });
});

describe('"Resuming on <account>" survives the new process\'s start (2.8.3)', () => {
  function moved(id: string): void {
    thread(id);
    limits.usageLimits.park(id, 'claude-code', LIMIT, 'cli');
    expect(limits.usageLimits.beginMove(id)).toBe('set');
    expect(limits.usageLimits.reassign(id, 'u1')).toBe(true);
    expect(configOf(id).scheduledWake).toBe('Resuming on Personal Ultra');
  }

  it('a structured start: the relaunch writes waiting, the stream starts, SessionStart lands', () => {
    moved('t1');
    status.setTerminalState('t1', 'waiting'); // what a relaunch of a stopped thread writes
    const base = { terminalId: 't1', provider: 'claude-code', generation: 'g1', observedAt: new Date().toISOString(), transport: 'structured' as const };
    status.accept({ ...base, type: 'process.started', sequence: 0, eventId: 'g1:0' });
    status.accept({ ...base, type: 'session.identified', sessionId: 'sess-1', sequence: 1, eventId: 'g1:1' });
    status.ingest('claude', 't1', { hook_event_name: 'SessionStart', session_id: 'sess-1' });
    expect(terminalsDb.getById(db, 't1')!.status).toBe('scheduled');
    expect(configOf('t1').scheduledWake).toBe('Resuming on Personal Ultra');
  });

  it('a PTY start: the Claude SessionStart hook', () => {
    moved('t2');
    status.ingest('claude', 't2', { hook_event_name: 'SessionStart' });
    expect(terminalsDb.getById(db, 't2')!.status).toBe('scheduled');
    expect(configOf('t2').scheduledWake).toBe('Resuming on Personal Ultra');
  });

  it('a thread paused but not moved keeps the ordinary behavior: its start is not relabeled', () => {
    thread('t3');
    limits.usageLimits.park('t3', 'claude-code', LIMIT, 'cli');
    status.ingest('claude', 't3', { hook_event_name: 'SessionStart' });
    expect(terminalsDb.getById(db, 't3')!.status).toBe('waiting');
  });

  it('once the move is over, a start is not relabeled', () => {
    moved('t4');
    limits.usageLimits.dropNotRunning('t4');
    status.ingest('claude', 't4', { hook_event_name: 'SessionStart' });
    expect(terminalsDb.getById(db, 't4')!.status).toBe('waiting');
  });
});

describe('clearPaused ends a pause with no wake (2.8.3)', () => {
  it('idle, the label gone, no settled listener, no peer watch, no activity', () => {
    thread('t1');
    const settled = vi.fn();
    status.addThreadSettledListener(settled);
    limits.usageLimits.park('t1', 'claude-code', LIMIT, 'cli');
    expect(terminalsDb.getById(db, 't1')!.status).toBe('scheduled');
    watchWakes = []; activity = [];
    expect(status.clearPaused('t1')).toBe(true);
    expect(terminalsDb.getById(db, 't1')!.status).toBe('waiting');
    expect(status.snapshot('t1')?.status).toBe('idle');
    expect(configOf('t1').scheduledWake).toBeUndefined();
    expect(settled).not.toHaveBeenCalled();
    expect(watchWakes).toEqual([]);
    expect(activity).toEqual([]);
  });

  it('an unknown thread: false', () => {
    expect(status.clearPaused('nope')).toBe(false);
  });
});
