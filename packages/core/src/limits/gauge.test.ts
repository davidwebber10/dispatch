import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import * as gaugeSettings from './gauge-settings.js';
import { LimitSnapshots, parseClaudeRateLimit } from './snapshot.js';
import { UsageGauge } from './gauge.js';
import { CHAT_ID, UsageLimitService } from './service.js';

const ZONE = 'America/Indianapolis';
const T0 = Date.UTC(2026, 10, 5, 4, 0); // 23:00 local, Nov 4
const RESET = Date.UTC(2026, 10, 5, 6, 10); // 1:10 AM local
const WEEK = Date.UTC(2026, 10, 9, 14, 0);
const MIN = 60_000;

let db: Database.Database;
let snaps: LimitSnapshots;
let clock: number;
let account: string;
let events: any[];
let pushes: { title: string; body: string; tag: string }[];
let gauge: UsageGauge;
let refreshed: string[];

const make = () => {
  const g = new UsageGauge({
    db, snapshots: snaps, accountFor: () => account, now: () => clock, zone: ZONE,
    broadcast: (e) => events.push(e),
    push: { notifyAccount: async (i) => { pushes.push(i); } },
    refreshCodex: (id) => { refreshed.push(id); return true; },
  });
  snaps.addRecordListener((p) => g.onRecord(p));
  return g;
};
const claude = (five: number | null, week: number | null, extra: Record<string, any> = {}) =>
  snaps.record('claude-code', account, { five_hour: { usedPercent: five, resetsAt: RESET }, seven_day: { usedPercent: week, resetsAt: WEEK }, ...extra }, clock);
const thread = (id: string, type = 'claude-code') => {
  if (!sessionsDb.getById(db, 'proj')) sessionsDb.create(db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: '/tmp/p' });
  terminalsDb.create(db, { id, sessionId: 'proj', type, label: `T ${id}` });
};
const park = (id: string, o: Partial<parksDb.ParkRow> = {}) => parksDb.upsert(db, {
  terminal_id: id, provider: 'claude-code', kind: 'session', resets_at: RESET, wake_at: RESET + 90_000, message: 'm', parsed: 1, attempts: 0, state: 'parked', parked_at: clock, account_id: 'cli', ...o,
}, clock);

beforeEach(() => {
  vi.useFakeTimers();
  db = new Database(':memory:');
  initSchema(db);
  snaps = new LimitSnapshots(db);
  clock = T0; account = 'acct-A'; events = []; pushes = []; refreshed = [];
  gauge = make();
});
afterEach(() => { gauge.stop(); vi.useRealTimers(); db.close(); });

describe('summary', () => {
  it('is empty with no snapshot, and never carries the account id', () => {
    expect(gauge.summary()).toEqual({ type: 'usage-limits', at: T0, epoch: expect.any(String), rev: expect.any(Number), warnPercent: 80, pushOnWarn: true, providers: [], paused: [] });
    claude(46.4, 21);
    const s = gauge.summary();
    expect(s.providers).toEqual([{ provider: 'claude-code', accountId: 'cli', label: 'Claude', plan: undefined, asOf: T0, windows: { five_hour: { usedPercent: 46, resetsAt: RESET }, seven_day: { usedPercent: 21, resetsAt: WEEK } } }]);
    expect(JSON.stringify(s)).not.toContain('acct-A');
  });

  it('shows only the current account', () => {
    claude(46, 21);
    account = 'acct-B';
    expect(gauge.summary().providers).toEqual([]);
  });

  it('groups paused threads by provider: counts, capped, earliest reset, first thread, episode', () => {
    thread('a'); thread('b');
    park('a', { parked_at: T0 + 5, resets_at: RESET + 10 * MIN });
    park('b', { parked_at: T0 + 1, resets_at: RESET });
    park(CHAT_ID, { parked_at: T0 + 9, state: 'capped' });
    park('x', { provider: 'codex', kind: 'weekly', parked_at: T0 + 2 });
    parksDb.upsert(db, { terminal_id: 'w', provider: 'claude-code', kind: 'session', resets_at: RESET, wake_at: RESET, message: 'm', parsed: 1, attempts: 1, state: 'woken', parked_at: T0 }, T0);
    const p = gauge.summary().paused;
    const c = p.find((g) => g.provider === 'claude-code')!;
    expect(c).toEqual({ provider: 'claude-code', accountId: 'cli', label: 'Claude', kind: 'session', earliestResetsAt: RESET, threads: 3, capped: 1, chat: true, firstTerminalId: 'b', firstSessionId: 'proj', episodeStartedAt: T0 + 1, latestStartedAt: T0 + 9, activeUntil: RESET + 10 * MIN });
    expect(p.find((g) => g.provider === 'codex')).toMatchObject({ kind: 'weekly', threads: 1, firstSessionId: null });
  });

  it('activeUntil is the latest reset over every row, capped included; null while any row has none read', () => {
    thread('a'); thread('b'); thread('c');
    park('a', { state: 'capped', resets_at: RESET });
    park('c', { resets_at: RESET + 3 * 60 * MIN });
    expect(gauge.summary().paused[0].activeUntil).toBe(RESET + 3 * 60 * MIN);
    parksDb.remove(db, 'c');
    park('b', { resets_at: null, wake_at: RESET + 3 * 60 * MIN, parsed: 0 });
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    parksDb.remove(db, 'b');
    expect(gauge.summary().paused[0].activeUntil).toBe(RESET);
  });

  it('a row with no readable reset has no end time (null) while the limit may still hold, however old its retry time', () => {
    thread('a');
    park('a', { state: 'capped', resets_at: null, wake_at: RESET + 30 * MIN, parsed: 0 });
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    clock = RESET + 24 * 60 * MIN; // a day past the retry time: still unknown
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
  });

  it('fresh figures taken after the pause that show the window under 100% end an unknown-reset pause', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0 });
    // Figures from before the pause (or at the pause) prove nothing.
    snaps.record('claude-code', account, { five_hour: { usedPercent: 40, resetsAt: RESET } }, T0);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    // Fresh figures still at the limit: still active.
    clock = T0 + 5 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 100, resetsAt: RESET } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    // Fresh figures under 100%: the limit cleared, so the chip may leave red (end time = when we learned it).
    clock = T0 + 10 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 12, resetsAt: RESET }, seven_day: { usedPercent: 58, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
    // Another provider's figures say nothing about this one.
  });

  it('no real below-limit figure means unknown: an empty snapshot, only null percentages, or only windows past their reset', () => {
    thread('a');
    park('a', { kind: 'usage', resets_at: null, parsed: 0, parked_at: T0 }); // kind usage: the window is unknown, any window counts
    clock = T0 + 5 * MIN;
    snaps.record('claude-code', account, {}, clock, undefined, true); // a snapshot with no windows
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    snaps.record('claude-code', account, { five_hour: { usedPercent: null, resetsAt: RESET }, seven_day: { usedPercent: null, resetsAt: WEEK } }, clock + 1, undefined, true);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    snaps.record('claude-code', account, { five_hour: { usedPercent: 10, resetsAt: clock - 1 } }, clock + 2, undefined, true); // past its reset: not a live figure
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    // A live figure under 100% on any counted window does clear it.
    snaps.record('claude-code', account, { five_hour: { usedPercent: null, resetsAt: RESET }, seven_day: { usedPercent: 58, resetsAt: WEEK } }, clock + 3, undefined, true);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock + 3);
  });

  it('a null-percentage update after the limit hit does not clear it: the kept 20% is an old reading', () => {
    thread('a');
    snaps.record('claude-code', account, { five_hour: { usedPercent: 20, resetsAt: RESET } }, T0); // last reading, before the limit
    park('a', { resets_at: null, parsed: 0, parked_at: T0 + 10 * MIN, detected_at: T0 + 10 * MIN }); // the limit hits
    clock = T0 + 15 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: null, resetsAt: RESET } }, clock); // a report with a reset time and no figure
    expect(snaps.get('claude-code', account)!.windows.five_hour.usedPercent).toBe(20); // the old figure is kept
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    // Another window's real figure does not turn the old 20% into a new reading either.
    clock = T0 + 16 * MIN;
    snaps.record('claude-code', account, { seven_day: { usedPercent: 100, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    // A genuine new reading under 100% after the detection does clear it, stamped with its own time.
    clock = T0 + 20 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 12, resetsAt: RESET }, seven_day: { usedPercent: 58, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('when the limited window is unknown (kind usage), a new real figure on any window clears it, an old carried one does not', () => {
    thread('a');
    snaps.record('claude-code', account, { five_hour: { usedPercent: 20, resetsAt: RESET } }, T0);
    park('a', { kind: 'usage', resets_at: null, parsed: 0, parked_at: T0 + 10 * MIN, detected_at: T0 + 10 * MIN });
    clock = T0 + 20 * MIN;
    // A new real figure arrives on the weekly window only: it is a genuine new reading under 100%.
    snaps.record('claude-code', account, { seven_day: { usedPercent: 58, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('99.6% is below the limit even though it displays as 100%; 100.0% is not', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
    clock = T0 + MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 100, resetsAt: RESET } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    clock = T0 + 2 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 99.6, resetsAt: RESET } }, clock);
    expect(gauge.summary().providers[0].windows.five_hour.usedPercent).toBe(100); // shown rounded
    expect(gauge.summary().paused[0].activeUntil).toBe(clock); // but it is not at the limit
  });

  describe('a limit with no reset time clears only on the window that hit it', () => {
    const KINDS: [string, string, string][] = [['session', 'five_hour', 'seven_day'], ['weekly', 'seven_day', 'five_hour'], ['opus', 'seven_day_opus', 'five_hour'], ['sonnet', 'seven_day_sonnet', 'five_hour'], ['fable', 'seven_day_fable', 'five_hour']];
    it.each(KINDS)('%s limit: a fresh figure under 100%% on %s clears; on %s it does not', (kind, limited, other) => {
      thread('a');
      park('a', { kind: kind as any, resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
      clock = T0 + 5 * MIN;
      snaps.record('claude-code', account, { [other]: { usedPercent: 12, resetsAt: WEEK } }, clock);
      expect(gauge.summary().paused[0].activeUntil).toBeNull(); // another window's reading says nothing about this limit
      clock = T0 + 6 * MIN;
      snaps.record('claude-code', account, { [limited]: { usedPercent: null, resetsAt: WEEK } }, clock);
      expect(gauge.summary().paused[0].activeUntil).toBeNull(); // a blank update is not a reading
      clock = T0 + 7 * MIN;
      snaps.record('claude-code', account, { [limited]: { usedPercent: 12, resetsAt: WEEK } }, clock);
      expect(gauge.summary().paused[0].activeUntil).toBe(clock);
    });
    it('the limited window still at the limit keeps it red, whatever the other windows say', () => {
      thread('a');
      park('a', { kind: 'opus', resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
      clock = T0 + 5 * MIN;
      snaps.record('claude-code', account, { seven_day_opus: { usedPercent: 100, resetsAt: WEEK }, five_hour: { usedPercent: 3, resetsAt: RESET } }, clock);
      expect(gauge.summary().paused[0].activeUntil).toBeNull();
    });
    it('kind usage (the window could not be named) keeps the any-window rule', () => {
      thread('a');
      park('a', { kind: 'usage', resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
      clock = T0 + 5 * MIN;
      snaps.record('claude-code', account, { seven_day: { usedPercent: 12, resetsAt: WEEK } }, clock);
      expect(gauge.summary().paused[0].activeUntil).toBe(clock);
    });
  });

  it('99.96% read through the real Claude parser is below the limit; 100% is not', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
    const ingest = (utilization: number, at: number) => { clock = at; snaps.record('claude-code', account, parseClaudeRateLimit({ unifiedWindows: { five_hour: { utilization, resetsAt: Math.floor(RESET / 1000) } } }), at); };
    ingest(1, T0 + MIN);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    ingest(0.9996, T0 + 2 * MIN);
    expect(gauge.summary().paused[0].activeUntil).toBe(T0 + 2 * MIN);
  });

  it('once cleared it stays cleared: the reading expiring, or a restart, does not turn it red again, and a new detection does', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
    clock = T0 + 5 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 12, resetsAt: RESET } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
    // The clearing reading's window passes its reset, and the snapshot later drops it.
    clock = RESET + 2 * 3600_000;
    snaps.record('claude-code', account, { seven_day: { usedPercent: 3, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(T0 + 5 * MIN);
    // A restart (a new gauge and snapshots over the same db) keeps it too.
    gauge.stop();
    snaps = new LimitSnapshots(db);
    gauge = make();
    expect(gauge.summary().paused[0].activeUntil).toBe(T0 + 5 * MIN);
    // A new detection of the limit starts over: red again until a fresh reading.
    park('a', { resets_at: null, parsed: 0, parked_at: T0, detected_at: clock + MIN });
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
  });

  it('a weekly limit (even one that was really the Opus window) is held while any seven_day window is at 100%', () => {
    thread('a');
    park('a', { kind: 'weekly', resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
    clock = T0 + 5 * MIN;
    // Fresh weekly reading under 100%, but Opus weekly is the one at the limit.
    snaps.record('claude-code', account, { seven_day: { usedPercent: 40, resetsAt: WEEK }, seven_day_opus: { usedPercent: 100, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    clock = T0 + 10 * MIN;
    snaps.record('claude-code', account, { seven_day: { usedPercent: 40, resetsAt: WEEK }, seven_day_opus: { usedPercent: 60, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('an unknown-kind Codex stop keeps the any-window rule', () => {
    thread('c', 'codex');
    park('c', { provider: 'codex', kind: 'usage', resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 });
    clock = T0 + 5 * MIN;
    snaps.record('codex', account, { seven_day: { usedPercent: 12, resetsAt: WEEK } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('figures from before the latest detection do not clear a renewed limit, only newer ones', () => {
    thread('a');
    // The chain began at T0; the limit was detected again at T0 + 10 min (a resume that hit it again).
    park('a', { resets_at: null, parsed: 0, parked_at: T0, detected_at: T0 + 10 * MIN });
    clock = T0 + 5 * MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 12, resetsAt: RESET } }, clock); // newer than the chain, older than the detection
    clock = T0 + 12 * MIN;
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    snaps.record('claude-code', account, { five_hour: { usedPercent: 12, resetsAt: RESET } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('another provider\'s figures do not clear it', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0 });
    clock = T0 + MIN;
    snaps.record('codex', 'acct-A', { five_hour: { usedPercent: 5, resetsAt: RESET } }, clock);
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
  });

  it('a new figure that clears the pause is broadcast', () => {
    thread('a');
    park('a', { resets_at: null, parsed: 0, parked_at: T0 });
    gauge.pausesChanged();
    const n = events.length;
    clock = T0 + 10 * MIN;
    claude(12, 58);
    vi.advanceTimersByTime(5000);
    expect(events.length).toBe(n + 1);
    expect(events.at(-1).paused[0].activeUntil).toBe(clock);
  });

  it('mixed kinds: weekly beats session', () => {
    thread('a'); thread('b');
    park('a', { kind: 'weekly', parked_at: T0 });
    park('b', { kind: 'session', parked_at: T0 + 10 });
    expect(gauge.summary().paused[0].kind).toBe('weekly');
  });

  it('Chat alone: the first thread is Chat', () => {
    park(CHAT_ID);
    expect(gauge.summary().paused[0]).toMatchObject({ chat: true, threads: 1, firstTerminalId: CHAT_ID, firstSessionId: null });
  });
});

describe('archived threads and the push switch', () => {
  it('a paused or capped row of an archived thread is not shown', () => {
    thread('a'); thread('b');
    park('a', { state: 'capped' });
    park('b');
    db.prepare("UPDATE terminals SET archived_at = 'x' WHERE id = 'a'").run();
    const g = gauge.summary().paused[0];
    expect(g).toMatchObject({ threads: 1, capped: 0, firstTerminalId: 'b' });
    db.prepare("UPDATE terminals SET archived_at = 'x' WHERE id = 'b'").run();
    expect(gauge.summary().paused).toEqual([]);
    expect(gauge.activePauses('claude-code')).toEqual([]);
  });

  it('the summary carries the push switch, so other devices follow it', () => {
    expect(gauge.summary().pushOnWarn).toBe(true);
    gaugeSettings.set(db, { pushOnWarn: false });
    gauge.settingsChanged();
    expect(events.at(-1)).toMatchObject({ pushOnWarn: false });
  });

  it('the summary is stamped with the time it was built, outside the change check', () => {
    claude(46, 21);
    gauge.pausesChanged();
    const n = events.length;
    clock += 3 * MIN;
    gauge.pausesChanged();
    expect(events).toHaveLength(n); // same figures: no new event just for a new stamp
    expect(gauge.summary().at).toBe(clock);
  });
});

describe('the chip across failed wakes (D1, D2)', () => {
  it('an earlier failed send leaves the chip red (no end time); the last failed send ends it', () => {
    thread('a');
    const svc = new UsageLimitService({
      db, now: () => clock, zone: ZONE,
      wake: () => { throw new Error('no pty'); }, markPaused: () => {}, note: () => {},
    });
    svc.park('a', 'claude-code', { kind: 'session', resetsAt: null, message: 'm' });
    for (let i = 1; i <= 4; i++) {
      clock = parksDb.get(db, 'a')!.wake_at + 1;
      svc.tick();
      expect(gauge.summary().paused[0].activeUntil).toBeNull();
    }
    clock = parksDb.get(db, 'a')!.wake_at + 1;
    svc.tick();
    const g = gauge.summary().paused[0];
    expect(g.capped).toBe(1); // the banner still lists it
    expect(g.activeUntil).toBe(clock); // the chip may leave red
  });
});

describe('nearLimit and activePauses (for a future spawn guard)', () => {
  it('names the highest counted live window at or above the threshold', () => {
    claude(79, 20);
    expect(gauge.nearLimit('claude-code')).toBeNull();
    claude(80, 20);
    expect(gauge.nearLimit('claude-code')).toEqual({ windowType: 'five_hour', usedPercent: 80, resetsAt: RESET });
    claude(81, 20, { seven_day_opus: { usedPercent: 90, resetsAt: WEEK } });
    expect(gauge.nearLimit('claude-code')?.windowType).toBe('seven_day_opus');
  });
  it('ignores overage, a null figure, and a window past its reset', () => {
    claude(null, 20, { overage: { usedPercent: 99, resetsAt: WEEK } });
    expect(gauge.nearLimit('claude-code')).toBeNull();
    claude(95, 20);
    clock = RESET + 1;
    expect(gauge.nearLimit('claude-code')).toBeNull();
  });
  it('lists the provider\'s paused rows', () => {
    thread('a');
    park('a');
    park('x', { provider: 'codex' });
    expect(gauge.activePauses('claude-code').map((r) => r.terminal_id)).toEqual(['a']);
  });
});

describe('threshold push', () => {
  it('sends one push per window, with template copy and a coalescing tag', async () => {
    claude(46, 21);
    expect(pushes).toEqual([]);
    claude(82, 21);
    claude(85, 21);
    clock += 30 * MIN;
    claude(90, 21);
    expect(pushes).toEqual([{ title: 'Claude usage at 82%', body: 'Session (5h) window, resets 1:10 AM.', tag: 'usage-claude-code-five_hour' }]);
  });

  it('treats the threshold exactly as crossed', () => {
    claude(80, 21);
    expect(pushes).toHaveLength(1);
  });

  it('a reset that jitters inside 10 minutes is the same window, a new reset is a new one', () => {
    claude(85, 21);
    snaps.record('claude-code', account, { five_hour: { usedPercent: 86, resetsAt: RESET + 60_000 } }, clock + 1);
    expect(pushes).toHaveLength(1);
    clock = RESET + MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 81, resetsAt: RESET + 5 * 60 * MIN } }, clock);
    expect(pushes).toHaveLength(2);
  });

  it('a reset that jitters across a 10-minute rounding boundary is still the same window', () => {
    const edge = Date.UTC(2026, 10, 5, 6, 5); // exactly between two 10-minute buckets
    snaps.record('claude-code', account, { five_hour: { usedPercent: 85, resetsAt: edge - 1000 } }, clock);
    snaps.record('claude-code', account, { five_hour: { usedPercent: 86, resetsAt: edge + 1000 } }, clock + 1);
    expect(pushes).toHaveLength(1);
  });

  it('a reset that moves 20 minutes is a new window', () => {
    snaps.record('claude-code', account, { five_hour: { usedPercent: 85, resetsAt: RESET } }, clock);
    snaps.record('claude-code', account, { five_hour: { usedPercent: 86, resetsAt: RESET + 20 * MIN } }, clock + 1);
    expect(pushes).toHaveLength(2);
  });

  it('still matches an alert key written by the 3.11 rounded format', () => {
    const rounded = Math.round(RESET / (10 * MIN)) * 10 * MIN;
    db.prepare("INSERT INTO app_state (key, value) VALUES ('usage_limit_alerts', ?)").run(JSON.stringify({ [`claude-code|acct-A|five_hour|${rounded}`]: rounded }));
    claude(85, 21);
    expect(pushes).toHaveLength(0);
  });

  it('never pushes for overage, and names a weekly day', () => {
    claude(10, 88, { overage: { usedPercent: 99, resetsAt: WEEK } });
    expect(pushes).toEqual([{ title: 'Claude usage at 88%', body: 'Weekly window, resets Mon 9:00 AM.', tag: 'usage-claude-code-seven_day' }]);
  });

  it('does not repeat after a restart (a new instance on the same db)', () => {
    claude(85, 21);
    expect(pushes).toHaveLength(1);
    gauge.stop();
    snaps = new LimitSnapshots(db);
    gauge = make();
    claude(87, 21);
    expect(pushes).toHaveLength(1);
  });

  it('an account switch alerts again in its own window', () => {
    claude(85, 21);
    account = 'acct-B';
    claude(85, 21);
    expect(pushes).toHaveLength(2);
  });

  it('changing the threshold never pushes, and marks windows already over it', () => {
    claude(70, 21);
    gaugeSettings.set(db, { warnPercent: 60 });
    gauge.settingsChanged();
    expect(pushes).toEqual([]);
    claude(72, 21);
    expect(pushes).toEqual([]);
    // Raising it again does not re-arm the window that already counted as alerted.
    gaugeSettings.set(db, { warnPercent: 71 });
    gauge.settingsChanged();
    claude(75, 21);
    expect(pushes).toEqual([]);
  });

  it('push off: the alert key is still written, nothing is sent', () => {
    gaugeSettings.set(db, { pushOnWarn: false });
    claude(85, 21);
    expect(pushes).toEqual([]);
    gaugeSettings.set(db, { pushOnWarn: true });
    claude(86, 21);
    expect(pushes).toEqual([]);
  });

  it('prunes alert keys past their reset', () => {
    claude(85, 21);
    clock = RESET + MIN;
    snaps.record('claude-code', account, { five_hour: { usedPercent: 81, resetsAt: RESET + 5 * 60 * MIN } }, clock);
    const stored = JSON.parse((db.prepare("SELECT value FROM app_state WHERE key = 'usage_limit_alerts'").get() as { value: string }).value);
    expect(Object.keys(stored)).toHaveLength(1);
    expect(Object.keys(stored)[0]).toContain(String(RESET + 5 * 60 * MIN));
  });
});

describe('broadcast', () => {
  it('throttles: 20 records in 5 s give one event, on the trailing edge', () => {
    for (let i = 0; i < 20; i++) { clock += 200; claude(40 + i, 21); }
    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('usage-limits');
    expect(events[0].providers[0].windows.five_hour.usedPercent).toBe(59);
  });

  it('skips a payload that did not change after rounding', () => {
    claude(46.1, 21);
    vi.advanceTimersByTime(5000);
    clock += 1000;
    claude(46.3, 21);
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
  });

  it('a pause change sends at once', () => {
    thread('a');
    park('a');
    gauge.pausesChanged();
    expect(events).toHaveLength(1);
    expect(events[0].paused[0].threads).toBe(1);
  });

  it('a settings change sends at once with the new threshold', () => {
    gaugeSettings.set(db, { warnPercent: 90 });
    gauge.settingsChanged();
    expect(events).toEqual([{ type: 'usage-limits', at: T0, epoch: expect.any(String), rev: expect.any(Number), warnPercent: 90, pushOnWarn: true, providers: [], paused: [] }]);
  });
});

describe('Codex refresh tick', () => {
  const codex = (id: string, ext: string, at: number, status = 'waiting') =>
    db.prepare('UPDATE terminals SET external_id = ?, last_activity_at = ?, status = ? WHERE id = ?').run(ext, new Date(at).toISOString(), status, id);

  it('refreshes the recently active Codex threads, newest first, only within 10 minutes', () => {
    thread('c1', 'codex'); thread('c2', 'codex'); thread('k', 'claude-code');
    codex('c1', 'e1', T0 - 5 * MIN);
    codex('c2', 'e2', T0 - 2 * MIN);
    db.prepare('UPDATE terminals SET external_id = ?, last_activity_at = ? WHERE id = ?').run('e3', new Date(T0).toISOString(), 'k');
    gauge.tick();
    expect(refreshed).toEqual(['c2', 'c1']);
    clock = T0 + 20 * MIN;
    refreshed = [];
    gauge.tick();
    expect(refreshed).toEqual([]);
  });

  // Review finding 1: a Codex turn longer than 10 minutes writes no activity, and was never polled.
  it('keeps polling a working Codex thread whose last activity is old', () => {
    thread('long', 'codex'); thread('recent', 'codex');
    codex('long', 'eL', T0 - 45 * MIN, 'working');
    codex('recent', 'eR', T0 - 1 * MIN);
    gauge.tick();
    expect(refreshed).toEqual(['long', 'recent']);
  });

  it('refreshes a bounded set', () => {
    for (let i = 0; i < 10; i++) { thread(`c${i}`, 'codex'); codex(`c${i}`, `e${i}`, T0 - i * 1000, 'working'); }
    gauge.tick();
    expect(refreshed).toEqual(['c0', 'c1', 'c2', 'c3']);
  });

  // Review of #131: a fixed set of 4 starved the 5th working thread. Least recently polled goes first.
  it('rotates: with 6 working threads, every one is polled within 2 ticks', () => {
    for (let i = 0; i < 6; i++) { thread(`w${i}`, 'codex'); codex(`w${i}`, `e${i}`, T0 - i * 1000, 'working'); }
    gauge.tick();
    expect(refreshed).toEqual(['w0', 'w1', 'w2', 'w3']);
    clock += MIN;
    gauge.tick();
    expect(new Set(refreshed)).toEqual(new Set(['w0', 'w1', 'w2', 'w3', 'w4', 'w5']));
    expect(refreshed.slice(4, 6)).toEqual(['w4', 'w5']);
  });

  it('stuck working rows never crowd out a live thread for more than a few ticks', () => {
    // The stuck rows rank above the live one by activity, so a fixed top 4 never reaches it.
    for (let i = 0; i < 8; i++) { thread(`s${i}`, 'codex'); codex(`s${i}`, `es${i}`, T0 - 20 * MIN - i * 1000, 'working'); }
    thread('live', 'codex'); codex('live', 'eLive', T0 - 90 * MIN, 'working');
    for (let t = 0; t < 3; t++) { gauge.tick(); clock += MIN; }
    expect(refreshed).toContain('live');
  });

  it('keeps polling a Codex thread that is still working, however old its last activity', () => {
    thread('c1', 'codex'); thread('c2', 'codex');
    db.prepare('UPDATE terminals SET external_id = ?, last_activity_at = ?, status = ? WHERE id = ?').run('e1', new Date(T0 - 40 * MIN).toISOString(), 'working', 'c1');
    db.prepare('UPDATE terminals SET external_id = ?, last_activity_at = ?, status = ? WHERE id = ?').run('e2', new Date(T0 - 40 * MIN).toISOString(), 'idle', 'c2');
    gauge.tick();
    expect(refreshed).toEqual(['c1']);
  });

  it('does not poll an archived working thread', () => {
    thread('c1', 'codex');
    db.prepare("UPDATE terminals SET external_id = 'e1', status = 'working', archived_at = 'x' WHERE id = 'c1'").run();
    gauge.tick();
    expect(refreshed).toEqual([]);
  });

  it('asks Codex directly only when no Codex thread is a candidate', async () => {
    gauge.stop();
    const polls: number[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: () => {},
      refreshCodex: (id) => { refreshed.push(id); return true; }, pollCodex: async () => { polls.push(clock); return true; } });
    thread('c1', 'codex'); codex('c1', 'e1', T0 - MIN);
    g.tick(); await Promise.resolve();
    expect(refreshed).toEqual(['c1']);
    expect(polls).toEqual([]);
    clock = T0 + 20 * MIN;
    g.tick(); await Promise.resolve();
    expect(polls).toEqual([clock]);
    g.stop();
  });

  it('asks Codex directly when the active threads\' files held nothing newer (2026-11-06: a restart stamps activity, the figure stayed days old)', async () => {
    gauge.stop();
    const polls: number[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: () => {},
      refreshCodex: (id) => { refreshed.push(id); return false; }, pollCodex: async () => { polls.push(clock); return true; } });
    thread('c1', 'codex'); codex('c1', 'e1', T0 - MIN);
    g.tick(); await Promise.resolve();
    expect(refreshed).toEqual(['c1']);
    expect(polls).toEqual([clock]);
    g.stop();
  });

  it('a refresh that throws does not stop the others or the broadcast', () => {
    thread('c1', 'codex'); thread('c2', 'codex');
    codex('c1', 'e1', T0 - MIN); codex('c2', 'e2', T0 - 2 * MIN);
    gauge.stop();
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: (e) => events.push(e),
      refreshCodex: (id) => { if (id === 'c1') throw new Error('boom'); refreshed.push(id); return true; } });
    g.tick();
    vi.advanceTimersByTime(5000);
    expect(refreshed).toEqual(['c2']);
    expect(events).toHaveLength(1);
  });
});

// Review finding 4: an account switch changes the summary with no new record. The tick must notice.
describe('account switch', () => {
  it('the next tick broadcasts the new account\'s summary', () => {
    claude(46, 21);
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    account = 'acct-B';
    gauge.tick();
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(2);
    expect(events[1].providers).toEqual([]);
  });

  it('works without a Codex refresher, and an unchanged tick sends nothing', () => {
    snaps = new LimitSnapshots(db);
    const mine: any[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: (e) => mine.push(e) });
    snaps.addRecordListener((p) => g.onRecord(p));
    claude(46, 21);
    vi.advanceTimersByTime(5000);
    g.tick(); vi.advanceTimersByTime(5000);
    expect(mine).toHaveLength(1);
    account = 'acct-B';
    g.tick(); vi.advanceTimersByTime(5000);
    expect(mine).toHaveLength(2);
    g.stop();
  });
});

// Fable re-review of #131: a forecast's runsOutAt is computed from now, so an idle tick must not
// resend it to every client once there is enough history for a forecast.
describe('idle tick with a forecast', () => {
  it('sends nothing when only the clock moved, then sends again on a new figure', () => {
    claude(10, 20);
    clock = T0 + 60 * MIN;
    claude(70, 22); // five_hour runs out at T0 + 90 min, before the reset; seven_day lasts 39 h at 2 an hour
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    const w = events[0].providers[0].windows;
    expect(w.five_hour.forecast).toMatchObject({ runsOutAt: T0 + 90 * MIN, lastsUntilReset: false });
    expect(w.seven_day.forecast.lastsUntilReset).toBe(false);
    const sevenDay = w.seven_day.forecast.runsOutAt;
    for (let i = 0; i < 10; i++) { clock += MIN; gauge.tick(); vi.advanceTimersByTime(5000); }
    // The projection moved by hours, and still nothing was sent.
    expect(gauge.summary().providers[0].windows.seven_day.forecast!.runsOutAt! - sevenDay).toBeGreaterThan(5 * 60 * MIN);
    expect(events).toHaveLength(1);
    claude(75, 22);
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(2);
    expect(events[1].providers[0].windows.five_hour.forecast.runsOutAt).toBeGreaterThan(clock);
  });

  it('sends when the forecast flips to lasting until the reset', () => {
    claude(10, 20);
    clock = T0 + 60 * MIN;
    claude(70, 22);
    vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    // With no new figure the pace slows as the span grows: at T0 + 88 min, 60 points took 88 min,
    // so the last 30 take 44 more, past the reset at T0 + 130 min. The basis is still 1 hour.
    clock = T0 + 88 * MIN; gauge.tick(); vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(2);
    expect(events[1].providers[0].windows.five_hour.forecast).toMatchObject({ lastsUntilReset: true, basisHours: 1 });
  });
});

// N18 (#131 round 3): runsOutAt is not in the key, so an idle client would keep a run-out time the
// clock has passed and show "used up". The gauge resends once the soonest one sent is past.
describe('idle resend when the sent run-out time passes', () => {
  // One window with a far reset: 10% at T0, then `last` at T0 + 40 min. At 70 it runs out at T0 + 60 min.
  const five = (pct: number) => snaps.record('claude-code', account, { five_hour: { usedPercent: pct, resetsAt: WEEK } }, clock);
  const held = () => events[events.length - 1].providers[0].windows.five_hour.forecast;
  const idle = (minutes: number, each?: () => void) => {
    for (let i = 0; i < minutes; i++) { clock += MIN; gauge.tick(); vi.advanceTimersByTime(5000); each?.(); }
  };
  const start = (last: number) => { five(10); clock = T0 + 40 * MIN; five(last); vi.advanceTimersByTime(5000); };

  it('an idle client never holds a past runsOutAt for more than one tick', () => {
    start(70);
    expect(held()).toMatchObject({ runsOutAt: T0 + 60 * MIN, lastsUntilReset: false });
    idle(6 * 60, () => {
      const f = held();
      if (!f.lastsUntilReset && f.runsOutAt !== null) expect(f.runsOutAt).toBeGreaterThan(clock - MIN);
    });
    // The first resend came on the tick the sent time passed, with a later run-out time.
    expect(events[1].at).toBe(T0 + 60 * MIN);
    expect(events[1].providers[0].windows.five_hour.forecast.runsOutAt).toBeGreaterThan(T0 + 60 * MIN);
  });

  it('idle resends stay bounded: a handful in six hours, not one a minute', () => {
    start(70);
    idle(6 * 60);
    // About one per basis hour, plus the run-out resends, which space out as the pace slows.
    expect(events.length).toBeGreaterThan(2);
    expect(events.length).toBeLessThanOrEqual(15);
  });

  // The bound is not "a handful" near saturation. The next run-out is span * left / gained ahead:
  // 0 to 99.4 in an hour puts it 0.6 / 99.4 * span away, under a minute until the span passes
  // about 166 minutes. Until then every tick resends. This pins that worst case.
  it('near saturation an idle client gets one resend a minute until the run-out is a minute out', () => {
    five(0); clock = T0 + 60 * MIN; five(99.4); vi.advanceTimersByTime(5000);
    expect(events).toHaveLength(1);
    expect(events[0].providers[0].windows.five_hour.usedPercent).toBe(99); // shown as 99, so not "used up for real"
    idle(105);
    expect(events).toHaveLength(106); // every idle tick so far was a resend
    idle(6 * 60 - 105);
    // After that the resends space out: still far more than the typical case, and under one a tick.
    expect(events.length).toBeGreaterThan(200);
    expect(events.length).toBeLessThan(240);
  });

  it('a window already at 100% does not resend', () => {
    start(99.6); // shows 100, and the unrounded figure still runs out a few seconds later
    expect(events).toHaveLength(1);
    expect(events[0].providers[0].windows.five_hour.usedPercent).toBe(100);
    expect(held().runsOutAt).toBeGreaterThan(clock);
    idle(45); // the basis stays 1 hour, so nothing else changes
    expect(events).toHaveLength(1);
  });
});

// Review finding 5: a client must be able to tell an older GET answer from a newer socket event.
describe('summary revision', () => {
  it('rises on every summary, even with the clock standing still, and survives a restart', () => {
    const a = gauge.summary().rev;
    const b = gauge.summary().rev;
    expect(b).toBeGreaterThan(a);
    // A new daemon starts from the clock, so a client holding the old daemon's revision still updates.
    clock += 1000;
    const g2 = make();
    expect(g2.summary().rev).toBeGreaterThan(b);
    g2.stop();
  });

  // Codex re-review of #131: a client tells a restarted daemon apart by its epoch, not its revision.
  it('carries one epoch per daemon instance, the same on every summary', () => {
    const e1 = gauge.summary().epoch;
    expect(e1).toMatch(/^[0-9a-f-]{36}$/);
    expect(gauge.summary().epoch).toBe(e1);
    const g2 = make();
    expect(g2.summary().epoch).not.toBe(e1);
    g2.stop();
  });

  it('is carried on the broadcast but never makes an unchanged payload resend', () => {
    claude(46, 21);
    vi.advanceTimersByTime(5000);
    gauge.pausesChanged();
    expect(events).toHaveLength(1);
    expect(typeof events[0].rev).toBe('number');
  });
});

describe('direct Codex poll and the run-out forecast', () => {
  it('asks Codex itself when no Codex thread was active, at most every 5 minutes', async () => {
    gauge.stop();
    const polls: number[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, zone: ZONE, broadcast: () => {}, pollCodex: async () => { polls.push(clock); return true; } });
    g.tick();
    await Promise.resolve();
    clock = T0 + 2 * MIN; g.tick(); await Promise.resolve();
    expect(polls).toEqual([T0]);
    clock = T0 + 6 * MIN; g.tick(); await Promise.resolve();
    expect(polls).toEqual([T0, T0 + 6 * MIN]);
    g.stop();
  });

  it('adds a forecast from the recent pace once there is enough history in the window', () => {
    claude(10, 20);
    expect(gauge.summary().providers[0].windows.five_hour.forecast).toBeUndefined(); // one sample is not a pace
    clock = T0 + 60 * MIN;
    claude(30, 22); // 20 points in an hour: 70 left takes 3.5 h, after the 1:10 AM reset
    const f = gauge.summary().providers[0].windows.five_hour.forecast!;
    expect(f.basisHours).toBe(1);
    expect(f.lastsUntilReset).toBe(true);
    expect(f.runsOutAt).toBe(clock + 3.5 * 60 * MIN);
  });
});

describe('background Claude probe', () => {
  const probeGauge = (probes: number[]) => new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, zone: ZONE, broadcast: () => {}, probeClaude: async () => { probes.push(clock); return true; } });
  const activeThread = (at: number) => { thread('k1'); db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(at).toISOString(), 'k1'); };

  it('probes when the figures are stale and something was active, at most every 5 minutes', async () => {
    gauge.stop();
    const probes: number[] = [];
    const g = probeGauge(probes);
    activeThread(clock - 2 * MIN);
    g.tick(); await Promise.resolve();
    clock += 2 * MIN; g.tick(); await Promise.resolve();
    expect(probes).toEqual([T0]);
    clock = T0 + 6 * MIN; g.tick(); await Promise.resolve();
    expect(probes).toHaveLength(2);
    g.stop();
  });

  it('with a usage reader, reads every 2 minutes while active even when the stream keeps asOf fresh, and probes only when the read fails', async () => {
    gauge.stop();
    const reads: number[] = [];
    const probes: number[] = [];
    let readOk = true;
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, zone: ZONE, broadcast: () => {},
      readClaudeUsage: async () => { reads.push(clock); return readOk; }, probeClaude: async () => { probes.push(clock); return true; } });
    activeThread(clock);
    claude(10, 20); // a Pretty thread just reported: the read still runs (it carries Fable and the spend)
    g.tick(); await Promise.resolve(); await Promise.resolve();
    expect(reads).toEqual([T0]);
    expect(probes).toEqual([]);
    clock = T0 + MIN; g.tick(); await Promise.resolve();
    expect(reads).toEqual([T0]); // not yet 2 minutes
    clock = T0 + 2 * MIN; g.tick(); await Promise.resolve();
    expect(reads).toEqual([T0, T0 + 2 * MIN]);
    // The read fails (token expired): the tiny turn runs instead, but only once the figures are stale.
    readOk = false;
    clock = T0 + 4 * MIN; g.tick(); await Promise.resolve(); await Promise.resolve();
    expect(probes).toEqual([]); // figures are 4 minutes old: not stale yet
    clock = T0 + 6 * MIN; g.tick(); await Promise.resolve(); await Promise.resolve();
    expect(probes).toEqual([T0 + 6 * MIN]);
    g.stop();
  });

  it('does not probe while a Pretty thread keeps the figures fresh, or when nothing has been active', async () => {
    gauge.stop();
    const probes: number[] = [];
    const g = probeGauge(probes);
    g.tick(); await Promise.resolve(); // idle machine
    expect(probes).toEqual([]);
    activeThread(clock);
    claude(10, 20); // just reported
    g.tick(); await Promise.resolve();
    expect(probes).toEqual([]);
    g.stop();
  });
});

describe('accounts (multi-account spec 2026-11-06)', () => {
  it('lists one entry per account with its label, reads Claude usage per account, and asks Codex per account that no thread refreshed', async () => {
    gauge.stop();
    const reads: string[] = [];
    const polls: string[] = [];
    const g = new UsageGauge({
      db, snapshots: snaps, accountFor: (p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
      accounts: () => [
        { provider: 'claude-code', accountId: 'cli', label: 'CLI login' }, { provider: 'claude-code', accountId: 'w1', label: 'Work' },
        { provider: 'codex', accountId: 'cli', label: 'CLI login' }, { provider: 'codex', accountId: 'p9', label: 'Personal' },
      ],
      readClaudeUsage: async (id) => { reads.push(id ?? 'cli'); return true; },
      refreshCodex: () => false,
      pollCodex: async (id) => { polls.push(id ?? 'cli'); return true; },
    });
    thread('k1'); db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'k1');
    g.tick(); await Promise.resolve();
    expect(reads.sort()).toEqual(['cli', 'w1']);
    expect(polls.sort()).toEqual(['cli', 'p9']);
    snaps.record('claude-code', `${account}:cli`, { seven_day: { usedPercent: 10, resetsAt: WEEK } }, clock, undefined, true, undefined, 'cli');
    snaps.record('claude-code', `${account}:w1`, { seven_day: { usedPercent: 55, resetsAt: WEEK } }, clock, 'Max', true, undefined, 'w1');
    const s = g.summary();
    expect(s.providers.map((p) => [p.provider, p.accountId, p.label, p.plan, p.windows.seven_day.usedPercent])).toEqual([
      ['claude-code', 'cli', 'CLI login', undefined, 10], ['claude-code', 'w1', 'Work', 'Max', 55],
    ]);
    g.stop();
  });
});

describe('the CLI login named by its plan (owner decision N44)', () => {
  const STOCK = 'CLI login (this computer)';
  const gaugeWith = (refs: () => { provider: string; accountId: string; label: string; stockLabel?: boolean }[]) => new UsageGauge({
    db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
    push: { notifyAccount: async (i) => { pushes.push(i); } }, accounts: refs,
  });
  const figures = (id: string, plan: string | undefined, five: number) =>
    snaps.record('claude-code', `${account}:${id}`, { five_hour: { usedPercent: five, resetsAt: RESET } }, clock, plan, true, undefined, id);

  it('with a second account, a stock-named CLI login is its plan; alone or renamed, it keeps its name; pushes say the plan', () => {
    gauge.stop();
    let refs = [{ provider: 'claude-code', accountId: 'cli', label: STOCK, stockLabel: true }, { provider: 'claude-code', accountId: 'u1', label: 'Personal Ultra' }];
    const g = gaugeWith(() => refs);
    snaps.addRecordListener((p, id) => g.onRecord(p, id));
    figures('cli', 'Team', 10);
    figures('u1', 'Ultra', 5);
    expect(g.summary().providers.map((p) => [p.accountId, p.label, p.plan])).toEqual([['cli', 'Team', 'Team'], ['u1', 'Personal Ultra', 'Ultra']]);
    // A push for the CLI login names it by the plan now that two accounts are listed.
    figures('cli', 'Team', 100);
    expect(pushes.map((x) => x.title)).toContain('Claude (Team) usage at 100%');
    // Alone: the stock name stays (one entry is just "Claude" in the views).
    refs = [refs[0]];
    expect(g.summary().providers.map((p) => p.label)).toEqual([STOCK]);
    // Renamed by the owner: never replaced.
    refs = [{ provider: 'claude-code', accountId: 'cli', label: 'Work laptop' }, { provider: 'claude-code', accountId: 'u1', label: 'Personal Ultra' }];
    expect(g.summary().providers.map((p) => p.label)).toEqual(['Work laptop', 'Personal Ultra']);
    g.stop();
  });

  it('a lower-case plan (Codex) is named in title case; a display name is left alone', () => {
    gauge.stop();
    const g = new UsageGauge({
      db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
      accounts: () => [{ provider: 'codex', accountId: 'cli', label: STOCK, stockLabel: true }, { provider: 'codex', accountId: 'c1', label: 'Work Codex' }],
    });
    snaps.record('codex', `${account}:cli`, { five_hour: { usedPercent: 10, resetsAt: RESET } }, clock, 'business', true, undefined, 'cli');
    expect(g.summary().providers.find((p) => p.accountId === 'cli')?.label).toBe('Business');
    g.stop();
  });

  it('with no plan known, the stock name stays', () => {
    gauge.stop();
    const g = gaugeWith(() => [{ provider: 'claude-code', accountId: 'cli', label: STOCK, stockLabel: true }, { provider: 'claude-code', accountId: 'u1', label: 'Personal Ultra' }]);
    figures('cli', undefined, 10);
    expect(g.summary().providers[0].label).toBe(STOCK);
    g.stop();
  });
});

describe('added Claude accounts show without use (2026-11-07)', () => {
  // A `claude setup-token` token may only run a model: the usage read answers 429 and the profile 403.
  const two = () => [{ provider: 'claude-code', accountId: 'cli', label: 'Ultra 1' }, { provider: 'claude-code', accountId: 'w1', label: 'Team' }];
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it('a new account with no figures is read at once, even when nothing was active; an account with figures waits for activity', async () => {
    gauge.stop();
    const reads: string[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
      accounts: two, readClaudeUsage: async (id) => { reads.push(id ?? 'cli'); return true; } });
    snaps.record('claude-code', `${account}:cli`, { seven_day: { usedPercent: 10, resetsAt: WEEK } }, clock, undefined, true, undefined, 'cli');
    g.tick(); await flush();
    expect(reads).toEqual(['w1']);
    g.stop();
  });

  it('adding an account reads it without waiting for the next tick', async () => {
    gauge.stop();
    const reads: string[] = [];
    let list = [two()[0]];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
      accounts: () => list, readClaudeUsage: async (id) => { reads.push(id ?? 'cli'); return true; } });
    snaps.record('claude-code', `${account}:cli`, { seven_day: { usedPercent: 10, resetsAt: WEEK } }, clock, undefined, true, undefined, 'cli');
    list = two();
    g.accountsChanged(); await flush();
    expect(reads).toEqual(['w1']);
    g.stop();
  });

  it('when an added account\'s usage read fails, the tiny turn runs as that account, and the read backs off 30 minutes', async () => {
    gauge.stop();
    const reads: string[] = [];
    const probes: string[] = [];
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {},
      accounts: two,
      readClaudeUsage: async (id) => { reads.push(id ?? 'cli'); return id !== 'w1'; },
      probeClaude: async (id) => { probes.push(id ?? 'cli'); return true; } });
    snaps.record('claude-code', `${account}:cli`, { seven_day: { usedPercent: 10, resetsAt: WEEK } }, clock, undefined, true, undefined, 'cli');
    g.tick(); await flush();
    expect(reads).toEqual(['w1']);
    expect(probes).toEqual(['w1']);
    thread('k1'); db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'k1');
    snaps.record('claude-code', `${account}:w1`, { seven_day: { usedPercent: 40, resetsAt: WEEK } }, clock, undefined, true, undefined, 'w1');
    reads.length = 0;
    clock += 3 * MIN; db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'k1');
    g.tick(); await flush();
    expect(reads).toEqual(['cli']); // w1's read waits: it failed 3 minutes ago
    clock = T0 + 31 * MIN; db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'k1');
    reads.length = 0;
    g.tick(); await flush();
    expect(reads.sort()).toEqual(['cli', 'w1']);
    g.stop();
  });
});

describe('Claude limit resets in the summary (2026-11-09)', () => {
  it('a Claude account carries the resets of its last read; Codex keeps its own', () => {
    gauge.stop();
    const credits = { available: 3, nextExpiresAt: WEEK, credits: [{ id: 'g1', expiresAt: WEEK, title: 'Fable reset' }] };
    const g = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: () => {},
      claudeCredits: (id) => (id === 'cli' ? credits : null), codexCredits: () => null });
    claude(10, 74);
    const p = g.summary().providers.find((x) => x.provider === 'claude-code')!;
    expect(p.resetCredits).toEqual(credits);
    g.stop();
  });
});

// W1-H (2026-11-09): a failed usage read backs off by its reason (nextReadAfter), for the CLI login
// too, and the gauge keeps what each account's sign-in can do (`usageAccess`).
describe('Claude read back-off and usage access (W1-H)', () => {
  type R = import('./claude-usage.js').UsageReadResult;
  const HOUR = 60 * MIN;
  const refs = () => [{ provider: 'claude-code', accountId: 'cli', label: 'CLI login' }, { provider: 'claude-code', accountId: 'w1', label: 'Work' }];
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const RATE: R = { ok: false, reason: 'rate-limited', status: 429 };
  const SCOPE: R = { ok: false, reason: 'forbidden', status: 403, detail: 'scope' };
  const OK: R = { ok: true };
  let reads: Record<string, number[]>;
  let probes: Record<string, number[]>;
  let answer: Record<string, R>;
  let stamps: Record<string, string>;
  let g: UsageGauge;
  /** Minutes after T0 of each read (or tiny turn) of one account. */
  const at = (log: Record<string, number[]>, id: string) => (log[id] ?? []).map((t) => (t - T0) / MIN);
  const build = (accounts = refs) => {
    gauge.stop();
    reads = {}; probes = {}; answer = { cli: OK, w1: OK }; stamps = { w1: 'tok-1' };
    g = new UsageGauge({
      db, snapshots: snaps, accountFor: (_p, id) => `${account}:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {}, accounts,
      readClaudeUsage: async (id = 'cli') => { (reads[id] ??= []).push(clock); return answer[id]; },
      probeClaude: async (id = 'cli') => { (probes[id] ??= []).push(clock); return true; },
      claudeTokenStamp: (id) => stamps[id] ?? null,
    });
    thread('k1');
  };
  /** One tick a minute for `minutes`, with a thread active the whole time. */
  const run = async (minutes: number) => {
    for (let i = 0; i < minutes; i++) {
      db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'k1');
      g.tick(); await flush();
      clock += MIN;
    }
  };
  afterEach(() => { g?.stop(); });

  it('after a 429 the cli account is not read again before the wait ends', async () => {
    build(() => [refs()[0]]);
    answer.cli = { ok: false, reason: 'rate-limited', status: 429, retryAfterMs: 11 * MIN };
    await run(11);
    expect(at(reads, 'cli')).toEqual([0]); // not every 2 minutes
    expect(g.claudeUsageAccess('cli')).toEqual({ state: 'rate-limited', lastOkAt: null });
    await run(2);
    expect(at(reads, 'cli')).toEqual([0, 11]);
  });

  it('the wait doubles on a second 429 and stops at 60 minutes', async () => {
    build(() => [refs()[0]]);
    answer.cli = RATE;
    await run(4 * 60 + 5);
    expect(at(reads, 'cli')).toEqual([0, 4, 12, 28, 60, 120, 180, 240]);
  });

  it('a good read clears the wait', async () => {
    build(() => [refs()[0]]);
    answer.cli = RATE;
    await run(13); // 0, 4, 12: the next would be at 28
    answer.cli = OK;
    await run(20); // 28 is good; then every 2 minutes again
    expect(at(reads, 'cli')).toEqual([0, 4, 12, 28, 30, 32]);
    expect(g.claudeUsageAccess('cli')).toEqual({ state: 'ok', lastOkAt: T0 + 32 * MIN });
    answer.cli = RATE;
    await run(7); // 34 fails: the count started again, so 4 minutes, not 32
    expect(at(reads, 'cli')).toEqual([0, 4, 12, 28, 30, 32, 34, 38]);
    // The last figures stay marked with the time of the last good read.
    expect(g.claudeUsageAccess('cli')).toEqual({ state: 'rate-limited', lastOkAt: T0 + 32 * MIN });
  });

  it('after a 403 a saved account is read again only after 6 hours or a token change', async () => {
    build();
    answer.w1 = SCOPE;
    await run(6 * 60);
    expect(at(reads, 'w1')).toEqual([0]);
    expect(g.claudeUsageAccess('w1')).toEqual({ state: 'not-available', lastOkAt: null });
    await run(2);
    expect(at(reads, 'w1')).toEqual([0, 360]);
    // The owner signed the account in again: its token changed, so it is read at once.
    stamps.w1 = 'tok-2';
    answer.w1 = OK;
    await run(1);
    expect(at(reads, 'w1')).toEqual([0, 360, 362]);
    expect(g.claudeUsageAccess('w1')).toEqual({ state: 'ok', lastOkAt: T0 + 362 * MIN });
  });

  it('the tiny turn still runs for a not-available account', async () => {
    build();
    answer.w1 = SCOPE;
    await run(65);
    expect(at(reads, 'w1')).toEqual([0]);
    expect(at(probes, 'w1')).toEqual([0, 30, 60]); // the same pace as before: one tiny turn per 30 minutes
    expect(at(probes, 'cli')).toEqual([]); // the CLI login's reads are good
  });

  it('two accounts back off independently', async () => {
    build();
    answer.cli = RATE;
    answer.w1 = SCOPE;
    await run(13);
    expect(at(reads, 'cli')).toEqual([0, 4, 12]);
    expect(at(reads, 'w1')).toEqual([0]);
    answer.cli = OK;
    await run(20);
    expect(at(reads, 'cli').slice(-2)).toEqual([30, 32]);
    expect(at(reads, 'w1')).toEqual([0]);
    expect(g.claudeUsageAccess('cli')!.state).toBe('ok');
    expect(g.claudeUsageAccess('w1')!.state).toBe('not-available');
  });

  it('a 401, or a 403 that says expired or revoked, is sign-in-needed; a saved account then runs no tiny turn', async () => {
    build();
    answer.w1 = { ok: false, reason: 'unauthorized', status: 401 };
    await run(65);
    expect(g.claudeUsageAccess('w1')).toEqual({ state: 'sign-in-needed', lastOkAt: null });
    expect(at(reads, 'w1')).toEqual([0]);
    expect(at(probes, 'w1')).toEqual([]); // the token is refused: a turn as it would fail too
    stamps.w1 = 'tok-2';
    answer.w1 = { ok: false, reason: 'forbidden', status: 403, detail: 'expired' };
    await run(1);
    expect(at(reads, 'w1')).toEqual([0, 65]);
    expect(g.claudeUsageAccess('w1')!.state).toBe('sign-in-needed');
  });

  it('a 401 on the CLI login waits, and is read again once the tiny turn made the CLI renew its token', async () => {
    build(() => [refs()[0]]);
    answer.cli = { ok: false, reason: 'unauthorized', status: 401 };
    await run(1);
    expect(at(reads, 'cli')).toEqual([0]);
    expect(at(probes, 'cli')).toEqual([0]); // no figures yet: the turn runs at once, as before
    answer.cli = OK;
    await run(3);
    expect(at(reads, 'cli')).toEqual([0, 2]); // not 6 hours later
    expect(g.claudeUsageAccess('cli')!.state).toBe('ok');
  });

  it('a 429 or a network failure does not hide what a refused sign-in said', async () => {
    build();
    answer.w1 = SCOPE;
    await run(1);
    stamps.w1 = 'tok-2';
    answer.w1 = RATE;
    await run(2);
    expect(at(reads, 'w1')).toEqual([0, 1]);
    expect(g.claudeUsageAccess('w1')!.state).toBe('not-available');
  });

  it('"Check again" reads the account at once, inside the wait and with nothing active', async () => {
    build();
    answer.w1 = SCOPE;
    await run(3);
    expect(at(reads, 'w1')).toEqual([0]);
    db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock - 2 * HOUR).toISOString(), 'k1');
    snaps.record('claude-code', `${account}:w1`, { seven_day: { usedPercent: 40, resetsAt: WEEK } }, clock, undefined, true, undefined, 'w1');
    g.checkClaudeNow('w1'); await flush();
    expect(at(reads, 'w1')).toEqual([0, 3]);
  });

  // The Refresh button of the usage window (2026-11-09): read every account now and wait for the answers.
  it('refreshNow reads every Claude account at once, also inside the normal 2-minute clock, and resolves after the reads', async () => {
    build();
    await run(1); // 0: both read
    let slow!: () => void;
    const gate = new Promise<void>((r) => { slow = r; });
    const base = (g as any).d.readClaudeUsage;
    (g as any).d.readClaudeUsage = async (id = 'cli') => { await gate; return base(id); };
    let done = false;
    const p = g.refreshNow().then(() => { done = true; });
    await flush();
    expect(done).toBe(false); // it waits for the reads
    slow(); await p;
    expect(done).toBe(true);
    expect(at(reads, 'cli')).toEqual([0, 1]);
    expect(at(reads, 'w1')).toEqual([0, 1]);
  });

  it('refreshNow does not read an account that Anthropic asked to wait (429), and reads the others', async () => {
    build();
    answer.cli = { ok: false, reason: 'rate-limited', status: 429, retryAfterMs: 30 * MIN };
    await run(2);
    expect(at(reads, 'cli')).toEqual([0]);
    expect(g.claudeUsageAccess('cli')!.state).toBe('rate-limited');
    await g.refreshNow();
    expect(at(reads, 'cli')).toEqual([0]); // the Retry-After wait holds
    expect(at(reads, 'w1')).toEqual([0, 2]);
  });

  // v4.5.0 review, I6: the wait held only for an account whose state was `rate-limited`. An account that a 403
  // refused keeps `not-available` through a later 429, so each press of Refresh read it again: ten reads in 5 seconds.
  it('refreshNow after a 403 and then a 429: the wait of the 429 holds for a not-available account, for every press', async () => {
    build();
    answer.w1 = SCOPE;
    await run(1);
    expect(at(reads, 'w1')).toEqual([0]);
    expect(g.claudeUsageAccess('w1')!.state).toBe('not-available');
    // Refresh reads inside the 6-hour wait of the 403 (the owner asked). This read answers 429.
    answer.w1 = { ok: false, reason: 'rate-limited', status: 429, retryAfterMs: 30 * MIN };
    await g.refreshNow();
    expect(at(reads, 'w1')).toEqual([0, 1]);
    expect(g.claudeUsageAccess('w1')!.state).toBe('not-available'); // the refusal stays said
    for (let i = 0; i < 10; i++) { clock += 500; await g.refreshNow(); }
    clock += 5 * MIN;
    await g.refreshNow();
    expect(at(reads, 'w1')).toEqual([0, 1]); // no read inside the wait, whatever the state says
    // The wait ended: the next press reads again.
    clock += 25 * MIN;
    await g.refreshNow();
    expect(reads.w1).toHaveLength(3);
  });

  it('"Check again" after a 403 and then a 429 does not read inside the wait of the 429 either', async () => {
    build();
    answer.w1 = SCOPE;
    await run(1);
    answer.w1 = { ok: false, reason: 'rate-limited', status: 429, retryAfterMs: 30 * MIN };
    g.checkClaudeNow('w1'); await flush();
    expect(at(reads, 'w1')).toEqual([0, 1]);
    for (let i = 0; i < 5; i++) { clock += MIN; g.checkClaudeNow('w1'); await flush(); }
    await run(3); // the request is not kept for a later pass
    expect(at(reads, 'w1')).toEqual([0, 1]);
    clock += 30 * MIN;
    g.checkClaudeNow('w1'); await flush();
    expect(reads.w1).toHaveLength(3);
  });

  it('a read that the owner asks for comes at most once in 30 seconds for one account', async () => {
    build();
    answer.w1 = SCOPE;
    await run(1); // 0: both read
    for (let i = 0; i < 10; i++) { await g.refreshNow(); clock += 500; } // ten presses in 5 seconds
    expect(at(reads, 'cli')).toEqual([0, 1]);
    expect(at(reads, 'w1')).toEqual([0, 1]);
    for (let i = 0; i < 10; i++) { g.checkClaudeNow('w1'); await flush(); clock += 500; }
    expect(at(reads, 'w1')).toEqual([0, 1]);
    // 30 seconds after the last read, the request that waited is done on the next pass, and a new press reads again.
    clock = T0 + MIN + 31_000;
    g.tick(); await flush();
    expect(reads.w1).toEqual([T0, T0 + MIN, T0 + MIN + 31_000]);
    clock += 31_000;
    await g.refreshNow();
    expect(reads.w1).toHaveLength(4);
    expect(reads.cli).toHaveLength(3);
  });

  it('refreshNow asks every Codex account directly, whatever its poll clock', async () => {
    gauge.stop();
    const polls: string[] = [];
    const g2 = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: () => {},
      accounts: () => [{ provider: 'codex', accountId: 'cli', label: 'CLI' }, { provider: 'codex', accountId: 'b1', label: 'Biz' }],
      pollCodex: async (id = 'cli') => { polls.push(id); return true; } });
    await g2.refreshNow();
    await g2.refreshNow();
    expect(polls).toEqual(['cli', 'b1', 'cli', 'b1']);
    g2.stop();
  });

  it('refreshNow with a harness reads only the accounts of that harness', async () => {
    gauge.stop();
    const polls: string[] = [];
    const claudeReads: string[] = [];
    const g2 = new UsageGauge({ db, snapshots: snaps, accountFor: () => account, now: () => clock, broadcast: () => {},
      accounts: () => [{ provider: 'claude-code', accountId: 'cli', label: 'CLI' }, { provider: 'codex', accountId: 'cli', label: 'CLI' }],
      readClaudeUsage: async (id = 'cli') => { claudeReads.push(id); return true; },
      pollCodex: async (id = 'cli') => { polls.push(id); return true; } });
    await g2.refreshNow('codex');
    expect(claudeReads).toEqual([]);
    expect(polls).toEqual(['cli']);
    g2.stop();
  });

  it('a reader that still answers true or false works as before (false: a failure with no reason)', async () => {
    build(() => [refs()[0]]);
    (answer as Record<string, unknown>).cli = false;
    await run(5);
    expect(at(reads, 'cli')).toEqual([0, 4]);
    expect(g.claudeUsageAccess('cli')).toBeNull(); // nothing known: no state is claimed
  });
});

// The Antigravity usage poll (spec 2026-12-08, 5.4): `agy usage --json` for each account, in the tick.
describe('provider polls (Antigravity)', () => {
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  const refs = () => [{ provider: 'antigravity', accountId: 'cli', label: 'CLI login' }, { provider: 'antigravity', accountId: 'a2', label: 'Second' }];
  const POLL = 5 * MIN;
  let calls: string[];
  let g: UsageGauge;
  const build = (more: Record<string, unknown> = {}) => {
    gauge.stop();
    calls = [];
    g = new UsageGauge({ db, snapshots: snaps, accountFor: (_p, id) => `acct:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {}, accounts: refs,
      polls: { antigravity: async (id: string) => { calls.push(id); return true; } }, ...more });
  };
  const figure = (id: string, used = 10) => snaps.record('antigravity', `acct:${id}`, { seven_day: { usedPercent: used, resetsAt: WEEK } }, clock, undefined, true, undefined, id);
  const active = (id: string, type: string, at = clock) => { thread(id, type); db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(at).toISOString(), id); };
  afterEach(() => { g?.stop(); });

  it('a poll of a provider runs for each of its accounts, at most one time in pollMs', async () => {
    build();
    active('ag1', 'antigravity');
    g.tick(); await flush();
    expect(calls.sort()).toEqual(['a2', 'cli']);
    clock += MIN;
    g.tick(); await flush();
    expect(calls).toHaveLength(2);
    clock = T0 + POLL;
    db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'ag1');
    g.tick(); await flush();
    expect(calls).toHaveLength(4);
  });

  it('an idle Mac is not polled, but an account with no figure gets its first read', async () => {
    build();
    figure('cli');
    g.tick(); await flush();
    expect(calls).toEqual(['a2']); // no figure yet: read once, active or not
    clock += POLL + MIN;
    g.tick(); await flush();
    expect(calls).toEqual(['a2']); // nothing active: no read, also not again for the account with no figure
  });

  it('only a thread of the polled harness counts as active: a busy Claude thread runs no agy', async () => {
    build();
    figure('cli'); figure('a2');
    active('c1', 'claude-code');
    g.tick(); await flush();
    expect(calls).toEqual([]);
    active('ag1', 'antigravity', clock - 20 * MIN); // within claudeIdleMs (30 minutes)
    g.tick(); await flush();
    expect(calls.sort()).toEqual(['a2', 'cli']);
    clock += 31 * MIN; // the Antigravity thread went idle more than 30 minutes ago
    g.tick(); await flush();
    expect(calls).toHaveLength(2);
  });

  it('a working Antigravity thread counts as active however old its last activity', async () => {
    build();
    figure('cli'); figure('a2');
    active('ag1', 'antigravity', clock - 5 * 60 * MIN);
    db.prepare("UPDATE terminals SET status = 'working' WHERE id = ?").run('ag1');
    g.tick(); await flush();
    expect(calls.sort()).toEqual(['a2', 'cli']);
  });

  it('an archived Antigravity thread does not count as active', async () => {
    build();
    figure('cli'); figure('a2');
    active('ag1', 'antigravity');
    db.prepare('UPDATE terminals SET archived_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'ag1');
    g.tick(); await flush();
    expect(calls).toEqual([]);
  });

  it('a new account gets its first read when the accounts change, with nothing active', async () => {
    build();
    figure('cli'); figure('a2');
    g.tick(); await flush();
    expect(calls).toEqual([]);
    const three = [...refs(), { provider: 'antigravity', accountId: 'a3', label: 'Third' }];
    (g as unknown as { d: { accounts: () => unknown } }).d.accounts = () => three;
    g.accountsChanged(); await flush();
    expect(calls).toEqual(['a3']);
  });

  it('a poll that throws or rejects does not stop the tick or the other accounts', async () => {
    gauge.stop();
    calls = [];
    g = new UsageGauge({ db, snapshots: snaps, accountFor: (_p, id) => `acct:${id ?? 'cli'}`, now: () => clock, zone: ZONE, broadcast: () => {}, accounts: refs,
      polls: { antigravity: async (id: string) => { calls.push(id); if (id === 'cli') throw new Error('boom'); return true; } } });
    thread('ag0', 'antigravity'); // the CLI login was used once (C3), so it gets its first read
    g.tick(); await flush();
    expect(calls.sort()).toEqual(['a2', 'cli']);
  });

  it('refreshNow reads the polled providers, and the harness filter holds', async () => {
    const claudeReads: string[] = [];
    build({ accounts: () => [{ provider: 'claude-code', accountId: 'cli', label: 'CLI' }, ...refs()], readClaudeUsage: async (id = 'cli') => { claudeReads.push(id); return true; } });
    figure('cli'); figure('a2');
    thread('ag0', 'antigravity'); // the CLI login was used once (C3): the Refresh of every account reads it
    await g.refreshNow('antigravity');
    expect(calls).toEqual(['cli', 'a2']);
    expect(claudeReads).toEqual([]);
    await g.refreshNow('codex');
    expect(calls).toHaveLength(2);
    await g.refreshNow();
    expect(calls).toHaveLength(4);
    expect(claudeReads).toEqual(['cli']);
  });

  it('security review 2, C3: no Antigravity account added and no Antigravity thread ever: no `agy` at the start, later, or on Refresh', async () => {
    build({ accounts: () => [{ provider: 'antigravity', accountId: 'cli', label: 'CLI login' }] });
    active('c1', 'claude-code');
    g.tick(); await flush();
    clock += 61 * MIN;
    g.tick(); await flush();
    await g.refreshNow();
    expect(calls).toEqual([]);
    // The owner picks Antigravity in the New Thread window: that read still runs.
    await g.refreshNow('antigravity');
    expect(calls).toEqual(['cli']);
  });

  it('security review 2, C3: the CLI login gets its first read once the Mac had an Antigravity thread (archived counts)', async () => {
    build({ accounts: () => [{ provider: 'antigravity', accountId: 'cli', label: 'CLI login' }] });
    active('ag1', 'antigravity', clock - 5 * 60 * MIN);
    db.prepare('UPDATE terminals SET archived_at = ? WHERE id = ?').run(new Date(clock).toISOString(), 'ag1');
    g.tick(); await flush();
    expect(calls).toEqual(['cli']);
  });

  it('the summary of an Antigravity account carries its groups', () => {
    build();
    const groups = [{ name: 'Gemini Models', window: 'weekly', usedPercent: 10.4, resetsAt: WEEK }, { name: 'Other Models', window: 'weekly', usedPercent: 59.6, resetsAt: WEEK }];
    snaps.record('antigravity', 'acct:a2', { seven_day: { usedPercent: 59.6, resetsAt: WEEK } }, clock, undefined, true, { groups }, 'a2');
    const p = g.summary().providers.find((x) => x.provider === 'antigravity' && x.accountId === 'a2')!;
    expect(p.label).toBe('Second');
    expect(p.windows.seven_day.usedPercent).toBe(60);
    expect(p.groups).toEqual([{ name: 'Gemini Models', window: 'weekly', usedPercent: 10, resetsAt: WEEK }, { name: 'Other Models', window: 'weekly', usedPercent: 60, resetsAt: WEEK }]);
  });

  it('a crossing of the weekly Antigravity window warns, as any counted window does', () => {
    build({ push: { notifyAccount: async (i: { title: string; body: string; tag: string }) => { pushes.push(i); } } });
    snaps.addRecordListener((p, id) => g.onRecord(p, id));
    snaps.record('antigravity', 'acct:a2', { seven_day: { usedPercent: 85, resetsAt: WEEK } }, clock, undefined, true, undefined, 'a2');
    expect(pushes.map((p) => p.title)).toEqual(['Antigravity (Second) usage at 85%']);
  });
});
