// The gauge with two Claude accounts (plan 2026-12-21, 2.7, 2.8.1 and 3.3): a pause per account, the no-account
// group, the clear check on the row's own account, resuming rows, the default account and the chip's empty entry.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import { LimitSnapshots } from './snapshot.js';
import { UsageGauge, type AccountRef } from './gauge.js';
import { UsageLimitService } from './service.js';

const T0 = Date.UTC(2026, 11, 21, 18, 0);
const RESET = Date.UTC(2026, 11, 21, 20, 10);
const WEEK = Date.UTC(2026, 11, 26, 7, 0);
const MIN = 60_000;
const STOCK = 'CLI login (this computer)';

let db: Database.Database;
let snaps: LimitSnapshots;
let clock: number;
let events: any[];
let def: string;
let gauge: UsageGauge;

const refs = (): AccountRef[] => [
  { provider: 'claude-code', accountId: 'cli', label: STOCK, stockLabel: true, ...(def === 'cli' ? { isDefault: true } : {}) },
  { provider: 'claude-code', accountId: 'ultra', label: 'Personal Ultra', ...(def === 'ultra' ? { isDefault: true } : {}) },
  { provider: 'codex', accountId: 'cli', label: STOCK, stockLabel: true, isDefault: true },
];
const acct = (_provider: string, accountId = 'cli') => `login-${accountId}`;
const record = (accountId: string, windows: Record<string, { usedPercent: number | null; resetsAt: number | null }>, plan?: string) =>
  snaps.record('claude-code', acct('claude-code', accountId), windows, clock, plan, false, undefined, accountId);
const thread = (id: string) => {
  if (!sessionsDb.getById(db, 'proj')) sessionsDb.create(db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: '/tmp/p' });
  terminalsDb.create(db, { id, sessionId: 'proj', type: 'claude-code', label: `T ${id}` });
};
const park = (id: string, accountId: string | null, o: Partial<parksDb.ParkRow> = {}) => parksDb.upsert(db, {
  terminal_id: id, provider: 'claude-code', kind: 'session', resets_at: RESET, wake_at: RESET + 90_000, message: 'm', parsed: 1, attempts: 0,
  state: 'parked', parked_at: clock, account_id: accountId, ...o,
}, clock);

beforeEach(() => {
  vi.useFakeTimers();
  db = new Database(':memory:');
  initSchema(db);
  snaps = new LimitSnapshots(db);
  clock = T0; events = []; def = 'cli';
  gauge = new UsageGauge({ db, snapshots: snaps, accountFor: acct, now: () => clock, broadcast: (e) => events.push(e), accounts: refs });
});
afterEach(() => { gauge.stop(); vi.useRealTimers(); db.close(); });

describe('paused groups per account', () => {
  it('one group per account, each named; a row with no account is its own group, never the CLI login', () => {
    record('cli', { five_hour: { usedPercent: 100, resetsAt: RESET } }, 'Team');
    thread('a'); thread('b'); thread('c');
    park('a', 'cli');
    park('b', 'ultra', { resets_at: RESET + 60 * MIN });
    park('c', null);
    const p = gauge.summary().paused;
    expect(p.map((g) => [g.accountId, g.label, g.threads])).toEqual([['cli', 'Team', 1], ['ultra', 'Personal Ultra', 1], [null, null, 1]]);
  });

  it("a clear figure on account B does not end account A's pause; A's own figure does", () => {
    thread('a');
    park('a', 'cli', { resets_at: null, parsed: 0 });
    clock = T0 + 5 * MIN;
    record('ultra', { five_hour: { usedPercent: 3, resetsAt: RESET } });
    expect(gauge.summary().paused[0].activeUntil).toBeNull();
    record('cli', { five_hour: { usedPercent: 20, resetsAt: RESET } });
    expect(gauge.summary().paused[0].activeUntil).toBe(clock);
  });

  it('the null short-circuit: a no-account row with no reset stays active while the CLI login reads clear; with a reset it ends at it', () => {
    thread('a'); thread('b');
    park('a', null, { resets_at: null, parsed: 0 });
    clock = T0 + 5 * MIN;
    record('cli', { five_hour: { usedPercent: 2, resetsAt: RESET }, seven_day: { usedPercent: 2, resetsAt: WEEK } });
    expect(gauge.summary().paused.find((g) => g.accountId === null)!.activeUntil).toBeNull();
    parksDb.remove(db, 'a');
    park('b', null);
    expect(gauge.summary().paused[0].activeUntil).toBe(RESET);
  });

  it('nearLimit and activePauses take the account; nearLimit defaults to the default account', () => {
    record('cli', { five_hour: { usedPercent: 95, resetsAt: RESET } });
    record('ultra', { seven_day: { usedPercent: 10, resetsAt: WEEK } });
    thread('a'); thread('b'); thread('c');
    park('a', 'cli'); park('b', 'ultra'); park('c', null);
    expect(gauge.nearLimit('claude-code', 'cli')?.usedPercent).toBe(95);
    expect(gauge.nearLimit('claude-code', 'ultra')).toBeNull();
    expect(gauge.nearLimit('claude-code')?.usedPercent).toBe(95);
    def = 'ultra';
    expect(gauge.nearLimit('claude-code')).toBeNull();
    expect(gauge.activePauses('claude-code', 'cli').map((r) => r.terminal_id)).toEqual(['a']);
    expect(gauge.activePauses('claude-code', 'ultra').map((r) => r.terminal_id)).toEqual(['b']);
    expect(gauge.activePauses('claude-code', null).map((r) => r.terminal_id)).toEqual(['c']);
    expect(gauge.activePauses('claude-code').map((r) => r.terminal_id).sort()).toEqual(['a', 'b', 'c']);
  });
});

describe('resuming rows (review item 1)', () => {
  it('a thread moved to account B gives no paused group and no activePauses entry for B, and the row still wakes', () => {
    def = 'ultra';
    record('cli', { five_hour: { usedPercent: 100, resetsAt: RESET } });
    thread('a');
    const wakes: string[] = [];
    const svc = new UsageLimitService({ db, now: () => clock, wake: (id) => { wakes.push(id); return 'structured'; }, markPaused: () => {}, note: () => {} });
    svc.park('a', 'claude-code', { kind: 'session', resetsAt: RESET, message: 'm' }, 'cli');
    expect(gauge.summary().paused.map((g) => g.accountId)).toEqual(['cli']);
    expect(svc.reassign('a', 'ultra')).toBe(true);
    expect(gauge.summary().paused).toEqual([]);
    expect(gauge.activePauses('claude-code', 'ultra')).toEqual([]);
    clock += 16_000;
    svc.tick();
    expect(wakes).toEqual(['a']);
  });
});

describe('the default account (N42 B)', () => {
  it('each entry says whether it is the default; a change of default with no figure change broadcasts', () => {
    record('cli', { five_hour: { usedPercent: 40, resetsAt: RESET } });
    record('ultra', { seven_day: { usedPercent: 2, resetsAt: WEEK } });
    expect(gauge.summary().providers.map((p) => [p.accountId, p.isDefault ?? false])).toEqual([['cli', true], ['ultra', false]]);
    gauge.accountsChanged();
    const before = events.length;
    gauge.accountsChanged(); // nothing changed: not sent again
    expect(events.length).toBe(before);
    def = 'ultra';
    gauge.accountsChanged();
    expect(events.length).toBe(before + 1);
    expect(events.at(-1).providers.find((p: any) => p.isDefault).accountId).toBe('ultra');
  });

  it('the default with no figures gets an entry with no windows beside the paused account', () => {
    record('cli', { five_hour: { usedPercent: 100, resetsAt: RESET } }, 'Team');
    thread('a');
    park('a', 'cli');
    def = 'ultra';
    const s = gauge.summary();
    expect(s.providers.filter((p) => p.provider === 'claude-code')).toEqual([
      expect.objectContaining({ accountId: 'cli', label: 'Team' }),
      { provider: 'claude-code', accountId: 'ultra', label: 'Personal Ultra', asOf: 0, windows: {}, isDefault: true },
    ]);
  });

  it('a tool nobody uses gets no empty entry (the Codex CLI login here)', () => {
    record('cli', { five_hour: { usedPercent: 10, resetsAt: RESET } });
    expect(gauge.summary().providers.map((p) => p.provider)).toEqual(['claude-code']);
  });

  it('accountName gives the summary name, N44 included', () => {
    record('cli', { five_hour: { usedPercent: 10, resetsAt: RESET } }, 'Team');
    expect(gauge.accountName('claude-code', 'cli')).toBe('Team');
    expect(gauge.accountName('claude-code', 'ultra')).toBe('Personal Ultra');
    expect(gauge.accountName('claude-code', 'gone')).toBeNull();
  });
});
