// Pauses per account and the account move (plan 2026-12-21, 2.7 and 2.8, owner decision N43 A).
import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import { UsageLimitService, RESUME_TEXT, MOVE_RESUME_TEXT, CHAT_ID } from './service.js';

const ZONE = 'America/Indianapolis';
const T0 = Date.UTC(2026, 9, 24, 4, 31);
const RESET = Date.UTC(2026, 9, 24, 5, 10);
const MIN = 60_000;

let db: Database.Database;
let clock: number;
let wakes: { id: string; text: string }[];
let labels: { id: string; label: string }[];
let notes: { id: string; text: string; deliver: boolean }[];
let cleared: string[];
let sent: string[];
let wakeError: Error | null;
let chatBusy: boolean;
let chatWakes: string[];
let svc: UsageLimitService;

function thread(id: string, status = 'scheduled'): void {
  if (!sessionsDb.getById(db, 'proj')) sessionsDb.create(db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: '/tmp/p' });
  terminalsDb.create(db, { id, sessionId: 'proj', type: 'claude-code', label: `Thread ${id}`, config: { transport: 'structured' } });
  terminalsDb.updateStatus(db, id, status);
}
const session = { kind: 'session' as const, resetsAt: RESET, message: "You've hit your session limit" };
const NAMES: Record<string, string> = { cli: 'Team', ultra: 'Personal Ultra' };

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  clock = T0; wakes = []; labels = []; notes = []; cleared = []; sent = []; wakeError = null; chatBusy = false; chatWakes = [];
  svc = new UsageLimitService({
    db, now: () => clock, zone: ZONE,
    wake: (id, text) => { if (wakeError) throw wakeError; wakes.push({ id, text }); return 'structured'; },
    markPaused: (id, label) => labels.push({ id, label }),
    note: (id, text, opts) => notes.push({ id, text, deliver: opts.deliver }),
    chat: { isBusy: () => chatBusy, wake: (text) => { chatWakes.push(text); return true; } },
    accountLabel: (_p, id) => NAMES[id] ?? null,
    clearPaused: (id) => cleared.push(id),
    wakeSent: (id) => sent.push(id),
  });
});
afterEach(() => { svc.stop(); db.close(); });

describe('park stores the account', () => {
  it('the account of the process, null included', () => {
    thread('a'); thread('b');
    svc.park('a', 'claude-code', session, 'ultra');
    svc.park('b', 'claude-code', session, null);
    expect(parksDb.get(db, 'a')!.account_id).toBe('ultra');
    expect(parksDb.get(db, 'b')!.account_id).toBeNull();
    expect(parksDb.get(db, 'a')!.moved_at).toBeNull();
  });

  it('a later park writes the account the thread then ran on, and a real stop ends a move', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    expect(svc.reassign('a', 'ultra')).toBe(true);
    clock += 20_000;
    svc.tick(); // the first wake attempt ends the mark
    expect(svc.movePhase('a')).toBeUndefined();
    svc.park('a', 'claude-code', { ...session, resetsAt: RESET + 60 * MIN }, 'ultra');
    expect(parksDb.get(db, 'a')).toMatchObject({ account_id: 'ultra', moved_at: null, state: 'parked' });
  });

  it('the stagger is per account: two accounts do not wait on each other, one account wakes one at a time', () => {
    thread('a'); thread('b'); thread('c');
    svc.park('a', 'claude-code', session, 'cli');
    svc.park('b', 'claude-code', session, 'cli');
    svc.park('c', 'claude-code', session, 'ultra');
    clock = RESET + 2 * MIN;
    svc.tick();
    expect(wakes.map((w) => w.id).sort()).toEqual(['a', 'c']);
    clock += 30_000;
    svc.tick();
    expect(wakes.map((w) => w.id)).toContain('b');
  });
});

describe('reassign (N43 A)', () => {
  it('moves the row to the new account and wakes it after moveWakeMs with the move text; parked_at stays', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    const parkedAt = parksDb.get(db, 'a')!.parked_at;
    clock = T0 + 5 * MIN;
    parksDb.setState(db, 'a', 'parked', 3, RESET + 90_000, clock);
    expect(svc.reassign('a', 'ultra')).toBe(true);
    expect(parksDb.get(db, 'a')).toMatchObject({
      account_id: 'ultra', state: 'parked', attempts: 0, resets_at: null, parsed: 0, cleared_at: null,
      detected_at: clock, moved_at: clock, wake_at: clock + 15_000, parked_at: parkedAt,
    });
    expect(labels.at(-1)).toEqual({ id: 'a', label: 'Resuming on Personal Ultra' });
    expect(svc.movePhase('a')).toBe('resuming');
    clock += 14_000;
    svc.tick();
    expect(wakes).toEqual([]);
    clock += 2_000;
    svc.tick();
    expect(wakes).toEqual([{ id: 'a', text: MOVE_RESUME_TEXT }]);
    expect(MOVE_RESUME_TEXT).not.toBe(RESUME_TEXT);
    expect(notes.at(-1)!.text).toBe('[Thread a] resumed on Personal Ultra after the move (attempt 1 of 5).');
    expect(sent).toEqual(['a']);
  });

  it('a second call with the same account changes nothing', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    expect(svc.reassign('a', 'ultra')).toBe(true);
    const row = parksDb.get(db, 'a');
    clock += 1000;
    expect(svc.reassign('a', 'ultra')).toBe(false);
    expect(parksDb.get(db, 'a')).toEqual(row);
  });

  it('a null account on a row with no account keeps the pause; an unknown account (undefined) moves nothing', () => {
    thread('a'); thread('b');
    svc.park('a', 'claude-code', session, null);
    svc.park('b', 'claude-code', session, 'cli');
    expect(svc.reassign('a', null)).toBe(false);
    expect(parksDb.get(db, 'a')).toMatchObject({ account_id: null, resets_at: RESET, moved_at: null });
    expect(svc.reassign('b', undefined)).toBe(false);
    expect(parksDb.get(db, 'b')).toMatchObject({ account_id: 'cli', moved_at: null });
  });

  it('a capped row is reassigned and woken too', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    parksDb.setState(db, 'a', 'capped', 5, RESET + 90_000, clock);
    expect(svc.reassign('a', 'ultra')).toBe(true);
    expect(parksDb.get(db, 'a')).toMatchObject({ state: 'parked', attempts: 0 });
    clock += 16_000;
    svc.tick();
    expect(wakes).toEqual([{ id: 'a', text: MOVE_RESUME_TEXT }]);
  });

  it('a woken row is not moved', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    parksDb.setState(db, 'a', 'woken', 1, RESET + 90_000, clock);
    expect(svc.reassign('a', 'ultra')).toBe(false);
  });

  it('two moved rows on one account wake a tick apart; a row on another account is not held back', () => {
    thread('a'); thread('b'); thread('c');
    svc.park('a', 'claude-code', session, 'cli');
    svc.park('b', 'claude-code', session, 'cli');
    svc.park('c', 'claude-code', { ...session, resetsAt: T0 }, 'cli');
    svc.reassign('a', 'ultra');
    svc.reassign('b', 'ultra');
    clock = T0 + 2 * MIN;
    svc.tick();
    expect(wakes.map((w) => w.id).sort()).toEqual(['a', 'c']);
    clock += 30_000;
    svc.tick();
    expect(wakes.map((w) => w.id)).toEqual(expect.arrayContaining(['a', 'b', 'c']));
  });

  it("Chat's wake gets the move text", () => {
    svc.park(CHAT_ID, 'claude-code', session, 'cli');
    expect(svc.reassign(CHAT_ID, 'ultra')).toBe(true);
    clock += 16_000;
    svc.tick();
    expect(chatWakes).toEqual([MOVE_RESUME_TEXT]);
    expect(sent).toEqual([]); // Chat has no thread label to clear
  });

  it("a plain reset still wakes with the reset text, and Chat's with its own", () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.park(CHAT_ID, 'claude-code', session, 'ultra');
    clock = RESET + 2 * MIN;
    svc.tick();
    expect(wakes).toEqual([{ id: 'a', text: RESUME_TEXT }]);
    expect(chatWakes).toEqual([RESUME_TEXT]);
  });
});

describe('the move mark (review items 2, 3 and 4)', () => {
  it('switching: a tick does not wake the row and does not remove it; park, settle and turn end leave it', () => {
    thread('a', 'working'); // a working thread's due row would otherwise be removed
    svc.park('a', 'claude-code', session, 'cli');
    expect(svc.beginMove('a')).toBe('set');
    clock = RESET + 2 * MIN;
    svc.tick();
    expect(wakes).toEqual([]);
    expect(parksDb.get(db, 'a')).not.toBeNull();
    svc.park('a', 'claude-code', { ...session, resetsAt: RESET + 99 * MIN }, 'cli');
    expect(parksDb.get(db, 'a')!.resets_at).toBe(RESET);
    svc.onTurnSettled('a');
    svc.onTurnEnded('a');
    expect(parksDb.get(db, 'a')).not.toBeNull();
  });

  it('a mark already there is kept; a release after a failure lets a later settle remove the row', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    expect(svc.beginMove('a')).toBe('set');
    expect(svc.beginMove('a')).toBe('kept');
    svc.releaseMove('a');
    expect(svc.movePhase('a')).toBeUndefined();
    svc.onTurnSettled('a');
    expect(parksDb.get(db, 'a')).toBeNull();
  });

  it('a second switch before the first wake takes resuming back to switching: a due tick neither wakes nor removes it, and a release gives resuming back (review of PR #245)', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.beginMove('a');
    svc.reassign('a', 'ultra');
    expect(svc.movePhase('a')).toBe('resuming');
    expect(svc.beginMove('a')).toBe('resumed');
    expect(svc.movePhase('a')).toBe('switching');
    clock += 20_000; // past the first wake time
    svc.tick();
    expect(wakes).toEqual([]);
    expect(parksDb.get(db, 'a')).toMatchObject({ state: 'parked', account_id: 'ultra' });
    svc.releaseMove('a', 'resumed');
    expect(svc.movePhase('a')).toBe('resuming');
    svc.tick();
    expect(wakes).toHaveLength(1);
  });

  it('no paused row: no mark', () => {
    thread('a');
    expect(svc.beginMove('a')).toBe(false);
    expect(svc.movePhase('a')).toBeUndefined();
  });

  it('resuming: a park is ignored (a late event of the old process, a repainted banner), the tick wakes it, and the mark goes at that first try', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.beginMove('a');
    svc.reassign('a', 'ultra');
    svc.park('a', 'claude-code', session, 'cli'); // the old banner, repainted by the restarted TUI
    expect(parksDb.get(db, 'a')).toMatchObject({ account_id: 'ultra', resets_at: null });
    svc.onTurnSettled('a');
    expect(parksDb.get(db, 'a')).not.toBeNull();
    clock += 16_000;
    svc.tick();
    expect(wakes).toHaveLength(1);
    expect(svc.movePhase('a')).toBeUndefined();
  });

  it('the mark goes at the first try even when the send fails; the retry keeps moved_at', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.reassign('a', 'ultra');
    wakeError = new Error('no process');
    clock += 16_000;
    svc.tick();
    expect(svc.movePhase('a')).toBeUndefined();
    expect(parksDb.get(db, 'a')).toMatchObject({ state: 'parked', attempts: 1 });
    expect(parksDb.get(db, 'a')!.moved_at).not.toBeNull();
  });

  it('onStopped and onUserMessage remove the row and release the mark in either phase', () => {
    thread('a'); thread('b');
    svc.park('a', 'claude-code', session, 'cli');
    svc.park('b', 'claude-code', session, 'cli');
    svc.beginMove('a');
    svc.beginMove('b'); svc.reassign('b', 'ultra');
    svc.onStopped('a');
    svc.onUserMessage('b');
    expect(parksDb.get(db, 'a')).toBeNull();
    expect(parksDb.get(db, 'b')).toBeNull();
    expect(svc.movePhase('a')).toBeUndefined();
    expect(svc.movePhase('b')).toBeUndefined();
  });

  it('every removal releases the mark: Chat busy at the first wake removes the row, and a later stop of Chat parks it again', () => {
    svc.park(CHAT_ID, 'claude-code', session, 'cli');
    svc.reassign(CHAT_ID, 'ultra');
    chatBusy = true;
    clock += 16_000;
    svc.tick();
    expect(parksDb.get(db, CHAT_ID)).toBeNull();
    expect(svc.movePhase(CHAT_ID)).toBeUndefined();
    svc.park(CHAT_ID, 'claude-code', session, 'ultra');
    expect(parksDb.get(db, CHAT_ID)).toMatchObject({ account_id: 'ultra', state: 'parked' });
  });

  it('a thread that cannot be woken: the row goes, clearPaused runs, and the mark is released', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.beginMove('a');
    expect(svc.endPause('a')).toBe(true);
    expect(parksDb.get(db, 'a')).toBeNull();
    expect(cleared).toEqual(['a']);
    expect(svc.movePhase('a')).toBeUndefined();
  });
});

describe('restore', () => {
  it('labels a resuming row "Resuming on ..." and keeps it in its resuming phase', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.reassign('a', 'ultra');
    const next = new UsageLimitService({
      db, now: () => clock, zone: ZONE, wake: () => 'structured', note: () => {},
      markPaused: (id, label) => labels.push({ id, label }), accountLabel: (_p, id) => NAMES[id] ?? null,
    });
    labels = [];
    next.restore();
    expect(labels).toEqual([{ id: 'a', label: 'Resuming on Personal Ultra' }]);
    expect(next.movePhase('a')).toBe('resuming');
    expect(next.resumingLabelOf('a')).toBe('Resuming on Personal Ultra');
  });

  it('a moved row that an older daemon stopped again (detected after the move) is a pause again', () => {
    thread('a');
    svc.park('a', 'claude-code', session, 'cli');
    svc.reassign('a', 'ultra');
    // An older daemon's upsert: it knows no moved_at, so it leaves it set and renews detected_at.
    db.prepare('UPDATE usage_limit_parks SET detected_at = ?, resets_at = ? WHERE terminal_id = ?').run(clock + 60_000, RESET, 'a');
    labels = [];
    svc.restore();
    expect(parksDb.get(db, 'a')!.moved_at).toBeNull();
    expect(labels[0].label).toMatch(/^Paused: session limit/);
  });

  it('"Resuming" with no account name', () => {
    expect(svc.resumingLabel('claude-code', null)).toBe('Resuming');
    expect(svc.resumingLabel('claude-code', 'other')).toBe('Resuming on other');
  });
});
