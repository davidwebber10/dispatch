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
import { SessionService } from '../../src/sessions/service.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import { UsageLimitService, MOVE_RESUME_TEXT } from '../../src/limits/service.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// Plan 2026-12-21, 2.8.4 (owner decision N43 A): switching a thread paused on a usage limit to another account ends its
// pause there and resumes it on the account its process now runs on, through the usual wake.

const T0 = Date.UTC(2026, 11, 21, 18, 42);
const RESET = Date.UTC(2026, 11, 21, 20, 10);
const limit = { kind: 'session' as const, resetsAt: RESET, message: "You've hit your 5-hour limit" };

class FakePty extends EventEmitter {
  live = new Set<string>();
  starts: string[] = [];
  private pid = 100;
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { if (this.live.delete(id)) this.emit('exit', id, 0, this.pid - 1); }
  spawn(id: string) { this.starts.push(id); this.live.add(id); return this.pid++; }
  write() {}
  setDefaultEnv() {}
}
/** A structured manager. Its kill raises what a real one can: a turn-end edge and a late usage-limit event of the old process. */
class FakeStructured extends EventEmitter {
  accounts = new Map<string, string | undefined>();
  starts: { id: string; accountId?: string }[] = [];
  onKill: ((id: string) => void) | null = null;
  failSpawn = false;
  /** The killed process reports its old limit once more as it ends. */
  lateStop = false;
  /** What an interrupt of a working turn raises before the turn settles. */
  onInterrupt: ((id: string) => void) | null = null;
  interrupt(id: string) { this.onInterrupt?.(id); this.emit('idle', id); }
  setDefaultEnv() {}
  isAlive(id: string) { return this.accounts.has(id); }
  accountOf(id: string) { return this.accounts.has(id) ? this.accounts.get(id) ?? null : undefined; }
  spawn(id: string, o: { accountId?: string }) {
    if (this.failSpawn) throw new Error('spawn failed');
    this.starts.push({ id, accountId: o.accountId }); this.accounts.set(id, o.accountId); return 200;
  }
  kill(id: string) {
    const was = this.accounts.get(id);
    this.onKill?.(id);
    this.emit('failed', id);
    if (this.lateStop) this.emit('usage-limit', id, limit, was ?? null);
    this.accounts.delete(id);
    this.emit('exit', id);
  }
  takeUnanswered() { return []; }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
}

let sandbox: string;
let accounts: AccountsStore;
let db: Database.Database;
let pty: FakePty;
let claude: FakeStructured;
let codex: FakeStructured;
let svc: SessionService;
let limits: UsageLimitService;
let clock: number;
let wakes: { id: string; text: string }[];
let labels: { id: string; label: string }[];
let cleared: string[];
let ultra: string;

const cfg = (config: Record<string, unknown>) => ({ ...config });
function thread(id: string, config: Record<string, unknown>, type = 'claude-code'): void {
  terminalsDb.create(db, { id, sessionId: 's1', type, label: id, workingDir: path.join(sandbox, 'proj'), externalId: `conv-${id}`, config: cfg(config) });
  terminalsDb.updateStatus(db, id, 'scheduled');
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-pause-'));
  fs.mkdirSync(path.join(sandbox, 'home'), { recursive: true });
  fs.mkdirSync(path.join(sandbox, 'proj'), { recursive: true });
  vi.stubEnv('HOME', path.join(sandbox, 'home'));
  vi.stubEnv('CODEX_HOME', path.join(sandbox, 'cli-codex'));
  accounts = new AccountsStore(path.join(sandbox, 'data'), path.join(sandbox, 'home'));
  ultra = accounts.addClaude({ token: 'tok-ultra', label: 'Personal Ultra' }).id;
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  pty = new FakePty();
  claude = new FakeStructured();
  codex = new FakeStructured();
  svc = new SessionService(db, pty as never, path.join(sandbox, 'mcp.json'));
  svc.setStructuredManager(claude as unknown as IStructuredManager);
  svc.registerStructuredManager('codex', codex as unknown as IStructuredManager);
  svc.setStructuredCommandOverride({ command: 'true', args: [] });
  svc.setAccountLogin((type, config) => accounts.threadLogin(type, config), (type, config) => accounts.threadAccountId(type, config));
  svc.setAccountDirectory(accounts.directory());
  clock = T0; wakes = []; labels = []; cleared = [];
  limits = new UsageLimitService({
    db, now: () => clock,
    wake: (id, text) => { wakes.push({ id, text }); return 'structured'; },
    markPaused: (id, label) => labels.push({ id, label }),
    note: () => {},
    accountLabel: (_p, id) => (id === ultra ? 'Personal Ultra' : id === 'cli' ? 'Team' : null),
    clearPaused: (id) => cleared.push(id),
  });
  svc.setUsageLimitService(limits);
});
afterEach(() => { db.close(); vi.unstubAllEnvs(); fs.rmSync(sandbox, { recursive: true, force: true }); });

describe('switching a paused thread to another account (N43 A)', () => {
  it('resumes it on the new account through the wake path; a settle the kill raises does not remove the row', async () => {
    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    // The settle a kill can raise (the status service's settled listener calls onTurnSettled).
    claude.onKill = (id) => limits.onTurnSettled(id);
    const r = await svc.switchAccountWithOutcome('t', ultra);
    expect(r.usageLimit).toBe('moved');
    expect(claude.starts.at(-1)).toEqual({ id: 't', accountId: ultra });
    expect(parksDb.get(db, 't')).toMatchObject({ account_id: ultra, state: 'parked', attempts: 0, resets_at: null });
    expect(labels.at(-1)).toEqual({ id: 't', label: 'Resuming on Personal Ultra' });
    clock += 16_000;
    limits.tick();
    expect(wakes).toEqual([{ id: 't', text: MOVE_RESUME_TEXT }]);
  });

  it('a usage-limit event of the old session, during the kill or after the move, does not park the thread again', async () => {
    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    claude.lateStop = true;
    await svc.switchAccountWithOutcome('t', ultra);
    claude.emit('usage-limit', 't', limit, 'cli'); // later still
    expect(parksDb.get(db, 't')).toMatchObject({ account_id: ultra, resets_at: null });
    expect(parksDb.get(db, 't')!.moved_at).not.toBeNull();
  });

  it('a switch that throws after the mark (a 409 busy, a spawn error) releases it, and a later settle removes the row as today', async () => {
    thread('busy', {});
    svc.relaunchTerminal('busy'); // a CLI process
    terminalsDb.updateStatus(db, 'busy', 'working');
    limits.park('busy', 'claude-code', limit, 'cli');
    await expect(svc.switchAccountWithOutcome('busy', ultra)).rejects.toMatchObject({ status: 409 });
    expect(limits.movePhase('busy')).toBeUndefined();
    limits.onTurnSettled('busy');
    expect(parksDb.get(db, 'busy')).toBeNull();

    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    claude.failSpawn = true;
    await expect(svc.switchAccountWithOutcome('t', ultra)).rejects.toThrow();
    expect(limits.movePhase('t')).toBeUndefined();
    expect(parksDb.get(db, 't')).toMatchObject({ account_id: 'cli', resets_at: RESET });
    limits.onTurnSettled('t');
    expect(parksDb.get(db, 't')).toBeNull();
  });

  it('the retry: a thread already pinned to the target with a row on another account restarts when it does not run there, and only moves when it does', async () => {
    // An earlier switch pinned it and failed before the move.
    thread('t', { transport: 'structured', accountId: ultra });
    claude.accounts.set('t', 'cli'); // still runs on the CLI login
    limits.park('t', 'claude-code', limit, 'cli');
    const r = await svc.switchAccountWithOutcome('t', ultra);
    expect(r.usageLimit).toBe('moved');
    expect(claude.starts).toEqual([{ id: 't', accountId: ultra }]);

    thread('u', { transport: 'structured', accountId: ultra });
    claude.accounts.set('u', ultra); // already runs on the target
    limits.park('u', 'claude-code', limit, 'cli');
    const r2 = await svc.switchAccountWithOutcome('u', ultra);
    expect(r2.usageLimit).toBe('moved');
    expect(claude.starts.filter((s) => s.id === 'u')).toEqual([]); // no kill and no spawn
    expect(parksDb.get(db, 'u')!.account_id).toBe(ultra);
  });

  it('the same pin with no pause elsewhere is unchanged, as before', async () => {
    thread('t', { transport: 'structured', accountId: ultra });
    const r = await svc.switchAccountWithOutcome('t', ultra);
    expect(r.usageLimit).toBe('unchanged');
  });

  it('a PTY thread with no process: its row is removed, clearPaused runs, and it is not started', async () => {
    thread('p', {});
    limits.park('p', 'claude-code', limit, 'cli');
    const r = await svc.switchAccountWithOutcome('p', ultra);
    expect(r.usageLimit).toBe('notRunning');
    expect(parksDb.get(db, 'p')).toBeNull();
    expect(cleared).toEqual(['p']);
    expect(pty.starts).toEqual([]);
  });

  it('a CLI thread is restarted on the new account and its pause moves with the account of the new process', async () => {
    thread('p', {});
    svc.relaunchTerminal('p');
    limits.park('p', 'claude-code', limit, 'cli');
    const r = await svc.switchAccountWithOutcome('p', ultra);
    expect(r.usageLimit).toBe('moved');
    expect(svc.ptyAccount('p')).toBe(ultra);
    expect(parksDb.get(db, 'p')!.account_id).toBe(ultra);
  });

  it('the account comes from the process: a company-model thread stays without one and keeps its pause', async () => {
    thread('co', { transport: 'structured', modelSource: 'company', model: 'claude-x' });
    limits.park('co', 'claude-code', limit, null);
    const r = await svc.switchAccountWithOutcome('co', ultra);
    expect(r.usageLimit).toBe('unchanged');
    expect(parksDb.get(db, 'co')).toMatchObject({ account_id: null, resets_at: RESET, moved_at: null });
    expect(limits.movePhase('co')).toBeUndefined();
  });

  it('the account comes from the process: a target removed during the switch files under the default the process runs on', async () => {
    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    const other = accounts.addClaude({ token: 'tok-other', label: 'Other' }).id;
    accounts.setDefault('claude', ultra);
    claude.onKill = () => { accounts.remove('claude', other); };
    const r = await svc.switchAccountWithOutcome('t', other);
    expect(r.usageLimit).toBe('moved');
    expect(parksDb.get(db, 't')!.account_id).toBe(ultra);
  });

  it('the account comes from the process: a shared Pretty process files under the CLI login', async () => {
    const work = accounts.addCodex('Work');
    thread('cx', { transport: 'structured', accountId: work.id }, 'codex');
    svc.relaunchTerminal('cx');
    limits.park('cx', 'codex', limit, work.id);
    const r = await svc.switchAccountWithOutcome('cx', 'cli');
    expect(r.usageLimit).toBe('moved');
    expect(parksDb.get(db, 'cx')!.account_id).toBe('cli');
  });

  // Review of PR #245, Fable finding 1: the mark was read once, before the settle wait.
  it('a working thread that stops on a limit while the switch waits for its turn to settle still moves', async () => {
    thread('w', { transport: 'structured' });
    svc.relaunchTerminal('w');
    terminalsDb.updateStatus(db, 'w', 'working');
    // The turn stops on the limit as it settles: the status service shows it paused, the manager reports the stop.
    claude.onInterrupt = (id) => { terminalsDb.updateStatus(db, id, 'scheduled'); claude.emit('usage-limit', id, limit, 'cli'); };
    const r = await svc.switchAccountWithOutcome('w', ultra);
    expect(claude.starts.at(-1)).toEqual({ id: 'w', accountId: ultra });
    expect(r.usageLimit).toBe('moved');
    expect(parksDb.get(db, 'w')).toMatchObject({ account_id: ultra, state: 'parked', resets_at: null });
    expect(parksDb.get(db, 'w')!.moved_at).not.toBeNull();
    clock += 16_000;
    limits.tick();
    expect(wakes).toEqual([{ id: 'w', text: MOVE_RESUME_TEXT }]);
  });

  // Fable finding 2, Opus finding 1: a second switch while the first one's wake is still ahead.
  it('a second switch in the resume window is not woken during its own kill, and moves the pause again', async () => {
    const other = accounts.addClaude({ token: 'tok-other', label: 'Other' }).id;
    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    expect((await svc.switchAccountWithOutcome('t', ultra)).usageLimit).toBe('moved');
    expect(limits.movePhase('t')).toBe('resuming');
    clock += 20_000; // past the first wake time, before any tick
    claude.onKill = () => limits.tick();
    const r = await svc.switchAccountWithOutcome('t', other);
    expect(wakes).toEqual([]);
    expect(r.usageLimit).toBe('moved');
    expect(parksDb.get(db, 't')).toMatchObject({ account_id: other, state: 'parked' });
    expect(limits.movePhase('t')).toBe('resuming');
    claude.onKill = null;
    clock += 16_000;
    limits.tick();
    expect(wakes).toEqual([{ id: 't', text: MOVE_RESUME_TEXT }]);
  });

  it('a second switch in the resume window that fails leaves the first move resuming', async () => {
    const other = accounts.addClaude({ token: 'tok-other', label: 'Other' }).id;
    thread('t', { transport: 'structured' });
    svc.relaunchTerminal('t');
    limits.park('t', 'claude-code', limit, 'cli');
    await svc.switchAccountWithOutcome('t', ultra);
    claude.failSpawn = true;
    await expect(svc.switchAccountWithOutcome('t', other)).rejects.toThrow();
    expect(limits.movePhase('t')).toBe('resuming');
    expect(parksDb.get(db, 't')).toMatchObject({ account_id: ultra, state: 'parked' });
  });

  // Opus finding 2: a switch that starts a new conversation has nothing to continue.
  it('a Codex CLI switch that clears the conversation ends the pause with no wake', async () => {
    const work = accounts.addCodex('Work');
    thread('cx', { accountId: work.id }, 'codex'); // a CLI thread: its conversation is in the Work login's folder
    svc.relaunchTerminal('cx');
    limits.park('cx', 'codex', limit, work.id);
    const r = await svc.switchAccountWithOutcome('cx', 'cli');
    expect(terminalsDb.getById(db, 'cx')!.external_id).toBeNull();
    expect(r.usageLimit).toBe('newConversation');
    expect(parksDb.get(db, 'cx')).toBeNull();
    expect(cleared).toEqual(['cx']);
    expect(limits.movePhase('cx')).toBeUndefined();
    clock += 16_000;
    limits.tick();
    expect(wakes).toEqual([]);
  });

  it('switchAccount still answers the thread', async () => {
    thread('t', { transport: 'structured' });
    const t = await svc.switchAccount('t', ultra);
    expect(t.id).toBe('t');
  });
});
