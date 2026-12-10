// Day buckets are local time: fix the zone before anything reads the clock.
// (overview-localtime.test.ts holds the same rules in a zone that is not UTC.)
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { summary, series, records, top } from './queries.js';
import { overview } from './overview.js';
import type { OverviewAnalytics, OverviewInsight } from './overview-types.js';

/*
 * The Overview payload (analytics/overview.ts). One test or more for each definition at the top
 * of that module. `NOW` is fixed: Saturday 2026-11-28, noon. `FROM` is the "Last 30 days" range
 * of the page: local midnight, 29 days before today.
 */
const NOW = new Date('2026-11-28T12:00:00.000Z');
const TODAY = Date.parse('2026-11-28T00:00:00.000Z');
const DAY = 86_400_000;
const OPUS = 'claude-opus-5';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

/** The local day `n` days before today, as YYYY-MM-DD. */
const day = (n: number): string => new Date(TODAY - n * DAY).toISOString().slice(0, 10);
/** An instant `n` days before today, at a time of the day. */
const at = (n: number, hhmm = '10:00'): string => `${day(n)}T${hhmm}:00.000Z`;
const plus = (iso: string, seconds: number): string => new Date(Date.parse(iso) + seconds * 1000).toISOString();
const FROM = at(29, '00:00');
const price = (input: number): number => notionalValueUsd({ model: OPUS, input, output: 0, cacheRead: 0, cacheCreate: 0 })!;

let d: Database.Database;
let seq = 0;

interface TurnOptions {
  id?: string; terminalId?: string; projectId?: string; provider?: string; at: string;
  /** Default 60. */
  seconds?: number;
  /** Default `idle`. null: the turn stays open. */
  outcome?: string | null;
  surface?: usageDb.Surface;
  /** One tool fact for each entry. null: a tool call with no name. */
  tools?: (string | null)[];
  /** Input tokens with no reported dollars: the cost is a list estimate. */
  input?: number;
  /** A cost fact: the reported dollars of the whole turn. */
  costUsd?: number;
}

/** One turn through the writers of the ledger (db/usage.ts, db/telemetry.ts). */
function turn(o: TurnOptions): string {
  const id = o.id ?? `turn-${++seq}`;
  const terminalId = o.terminalId ?? 't1';
  const provider = o.provider ?? 'claude-code';
  usageDb.openTurn(d, { id, terminalId, projectId: o.projectId ?? 'proj1', provider, model: OPUS, role: 'agent', startedAt: o.at, transport: 'structured', surface: o.surface ?? 'thread', coverage: 'reported' });
  const context = { terminalId, provider, sessionId: 's', now: o.at };
  const fact = (key: string, f: Partial<Measurement>) => recordMeasurement(d, id, context, { ...zero, model: OPUS, source: 'structured', eventId: `${id}:${key}`, coverage: 'reported', ...f });
  if (o.input) fact('u', { input: o.input });
  if (o.costUsd !== undefined) fact('c', { kind: 'cost', reportedCostUsd: o.costUsd });
  (o.tools ?? []).forEach((name, i) => fact(`t${i}`, { kind: 'tool', toolCalls: 1, ...(name ? { toolName: name } : {}) }));
  if (o.outcome !== null) usageDb.closeTurn(d, id, plus(o.at, o.seconds ?? 60), o.outcome ?? 'idle');
  return id;
}
/** `n` turns of one thread, one minute apart, from `first`. */
function turns(n: number, o: TurnOptions): void {
  for (let i = 0; i < n; i++) turn({ ...o, at: plus(o.at, i * 60), seconds: o.seconds ?? 30 });
}
/** A question and its answer: a turn that asks, and the next turn of the thread `waitSeconds` after it ends. */
function ask(terminalId: string, askedAt: string, waitSeconds: number | null, answer: Partial<TurnOptions> = {}): void {
  turn({ terminalId, at: askedAt, seconds: 60, outcome: 'needs_help' });
  if (waitSeconds !== null) turn({ terminalId, at: plus(askedAt, 60 + waitSeconds), seconds: 30, ...answer });
}
const chat = (endedAt: string, extra: Partial<Parameters<typeof recordSurfaceTurn>[1]> = {}) =>
  recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt, durationMs: 10_000, tokens: zero, ...extra });
const thread = (id: string, label: string, sessionId = 'proj1') => terminalsDb.create(d, { id, sessionId, type: 'claude-code', label });

function insight<K extends OverviewInsight['id']>(o: OverviewAnalytics, id: K): Extract<OverviewInsight, { id: K }> | undefined {
  return o.insights.find((i) => i.id === id) as Extract<OverviewInsight, { id: K }> | undefined;
}
const last30 = (extra: Record<string, string> = {}) => overview(d, { from: FROM, ...extra }, NOW);
const allTime = (extra: Record<string, string> = {}) => overview(d, { ...extra }, NOW);

beforeEach(() => {
  d = new Database(':memory:');
  initSchema(d);
  seq = 0;
  sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
  sessionsDb.create(d, { id: 'proj2', provider: 'claude-code', name: 'Project Two', workingDir: '/tmp/p2' });
});

describe('overview: an empty ledger', () => {
  it('gives a valid empty payload, and does not throw', () => {
    const o = last30();
    expect(o.range).toEqual({ from: FROM, to: NOW.toISOString(), days: 30 });
    expect(o.compare).toEqual({ from: '2026-09-30T12:00:00.000Z', to: FROM });
    expect(o.headline).toEqual({ workSeconds: 0, activeDays: 0, rangeDays: 30, currentStreak: 0, bestStreak: 0, turns: 0, threads: 0, projects: 0 });
    expect(o.tiles).toEqual({
      work: { value: 0, previous: 0 },
      cost: { value: 0, estimatedUsd: 0, previous: 0 },
      asked: { share: null, previousShare: null, asked: 0, turns: 0 },
      peak: { value: 0, at: null },
    });
    expect(o.versus).toEqual(['workSeconds', 'threads', 'toolCalls', 'turns', 'asked'].map((key) => ({ key, value: 0, previous: 0 })));
    expect(o.heatmap).toEqual(Array.from({ length: 7 }, () => Array(24).fill(0)));
    expect(o.calendar).toEqual({ start: '2026-05-31', values: Array(182).fill(0) });
    expect(o.records).toEqual({ busiestDay: null, longestThread: null, longestTurnSeconds: 0, mostToolsInTurn: 0, bestStreak: 0, peakConcurrency: 0, workSeconds: 0, toolCalls: 0 });
    expect(o.insights).toEqual([]);
    expect(o.coverage).toEqual({ reported: 0, partial: 0, missing: 0, unsupported: 0 });
  });

  it('is also valid for all time', () => {
    const o = allTime();
    expect(o.range).toEqual({ from: null, to: NOW.toISOString(), days: null });
    expect(o.compare).toBeNull();
    expect(o.headline.rangeDays).toBeNull();
    expect(o.insights).toEqual([]);
  });
});

describe('overview: the range and the compare period', () => {
  it('with no `from` there is no compare period, and every `previous` is null', () => {
    turn({ at: at(3), outcome: 'needs_help', tools: ['Read'] });
    turn({ at: at(400) });
    const o = allTime();
    expect(o.compare).toBeNull();
    expect(o.headline.turns).toBe(2);
    expect(o.tiles.work.previous).toBeNull();
    expect(o.tiles.cost.previous).toBeNull();
    expect(o.tiles.asked.previousShare).toBeNull();
    expect(o.versus.map((row) => row.previous)).toEqual([null, null, null, null, null]);
  });

  it('`to` defaults to now, the range is [from, to), and the compare period has the same length and ends at `from`', () => {
    turn({ at: at(9, '00:00') });   // at `from`: in the range
    turn({ at: at(5) });
    turn({ at: at(2, '00:00') });   // at `to`: not in the range
    turn({ at: at(12) });           // in the compare period
    turn({ at: at(16, '00:00') });  // at the start of the compare period: in it
    turn({ at: at(17) });           // before the compare period
    const o = overview(d, { from: at(9, '00:00'), to: at(2, '00:00') }, NOW);
    expect(o.range).toEqual({ from: at(9, '00:00'), to: at(2, '00:00'), days: 7 });
    expect(o.compare).toEqual({ from: at(16, '00:00'), to: at(9, '00:00') });
    expect(o.headline.turns).toBe(2);
    expect(o.versus.find((row) => row.key === 'turns')).toEqual({ key: 'turns', value: 2, previous: 2 });
    // A turn that starts after now is not in a range that ends now.
    turn({ at: plus(NOW.toISOString(), 3600) });
    expect(allTime().headline.turns).toBe(6);
  });
});

describe('overview: thread turns', () => {
  it('are closed turns of threads and of schedules: not an open turn, and not Chat, voice or plugin assist', () => {
    turn({ at: at(3), terminalId: 't1' });
    turn({ at: at(3, '11:00'), terminalId: 't1' });
    turn({ at: at(2), terminalId: 't2', projectId: 'proj2', surface: 'scheduled' });
    turn({ at: at(1), terminalId: 't3', outcome: null });
    chat(at(1, '09:00'));
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(1, '15:00'), durationMs: 1_200_000, tokens: zero });
    recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', projectId: 'proj3', provider: 'claude-code', model: OPUS, endedAt: at(4, '15:00'), durationMs: 2000, tokens: zero });
    const o = last30();
    // The counts are of thread turns. The active days are of every surface: days 4 (plugin assist), 3, 2 and 1 (Chat, voice).
    expect(o.headline).toMatchObject({ turns: 3, threads: 2, projects: 2, activeDays: 4, rangeDays: 30 });
    expect(o.tiles.asked.turns).toBe(3);
  });

  it('a turn from before the ledger (a legacy row) is a thread turn, with the length between its two times', () => {
    usageDb.insertClosed(d, { id: 'old', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent',
      startedAt: at(3), endedAt: plus(at(3), 30), outcome: 'idle', input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 4, backfilled: false });
    const o = last30();
    expect(o.headline).toMatchObject({ turns: 1, threads: 1, workSeconds: 30 });
    expect(o.versus.find((row) => row.key === 'toolCalls')!.value).toBe(4);
  });
});

describe('overview: work seconds', () => {
  it('is the sum of the turn lengths, each capped at 6 hours; a turn with no length counts 0; the series metric gives the same figure', () => {
    turn({ at: at(3, '01:00'), seconds: 100 });
    turn({ at: at(3, '02:00'), seconds: 9 * 3600, terminalId: 't2' });             // a turn left open for 9 hours counts 6
    turn({ at: at(2), seconds: 50, terminalId: 't3', surface: 'scheduled' });
    const noLength = turn({ at: at(1), seconds: 500 });
    d.prepare('UPDATE usage_turns SET duration_ms = NULL WHERE id = ?').run(noLength);
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(1, '15:00'), durationMs: 1_200_000, tokens: zero });
    turn({ at: at(40), seconds: 200 });                                              // the compare period
    const o = last30();
    expect(o.headline.workSeconds).toBe(100 + 6 * 3600 + 50);
    expect(o.tiles.work).toEqual({ value: 100 + 6 * 3600 + 50, previous: 200 });
    expect(o.versus[0]).toEqual({ key: 'workSeconds', value: 100 + 6 * 3600 + 50, previous: 200 });
    const ofSeries = (surface: string) => series(d, { from: FROM, metric: 'workSeconds', groupBy: 'none', surface }).reduce((n, p) => n + p.value, 0);
    expect(o.headline.workSeconds).toBe(ofSeries('thread') + ofSeries('scheduled'));
    expect(o.records.workSeconds).toBe(100 + 6 * 3600 + 50 + 200);
  });
});

describe('overview: waits for the owner', () => {
  /** 20 waits on thread A: 100 s, 110 s, ... 290 s. */
  const twentyWaits = () => {
    thread('tA', 'Thread A');
    for (let i = 0; i < 20; i++) ask('tA', plus(at(10, '00:00'), i * 3600), 100 + i * 10);
  };

  it('a wait is from the end of a turn that asked to the start of the next turn of the same thread', () => {
    twentyWaits();
    // A turn of another thread between a question and its answer does not end the wait.
    turn({ terminalId: 'tOther', at: plus(at(10, '00:00'), 90) });
    expect(insight(last30(), 'waits')).toMatchObject({ id: 'waits', count: 20, medianSeconds: 195, p90Seconds: 270, topThread: { terminalId: 'tA', label: 'Thread A', waits: 20 } });
  });

  it('a wait longer than 3 days is not counted; a wait of 3 days is; a question with no next turn is not a wait; an open next turn ends the wait', () => {
    twentyWaits();
    ask('tB', at(20), 3 * 86_400 + 1);                  // longer than 3 days
    ask('tC', at(20, '11:00'), 3 * 86_400);             // 3 days
    ask('tD', at(2), null);                             // the owner did not answer yet
    ask('tE', at(4), 500, { outcome: null });           // the answer started a turn that is still open
    const waits = insight(last30(), 'waits')!;
    expect(waits.count).toBe(22);
    expect(waits.topThread).toMatchObject({ terminalId: 'tA', waits: 20 });
    // Sorted: 100 ... 290, 500, 259200. The median is the mean of the two middle values (200, 210).
    expect(waits.medianSeconds).toBe(205);
    expect(waits.p90Seconds).toBe(290);
  });

  it('a wait belongs to the range of the turn that asked', () => {
    twentyWaits();
    ask('tF', at(29, '00:00'), 600);                    // asked at the first instant of the range
    ask('tG', plus(at(29, '00:00'), -120), 600);        // asked before the range, answered in it
    expect(insight(last30(), 'waits')!.count).toBe(21);
    expect(insight(allTime(), 'waits')!.count).toBe(22);
  });

  it('needs at least 20 waits in the range', () => {
    thread('tA', 'Thread A');
    for (let i = 0; i < 19; i++) ask('tA', plus(at(10, '00:00'), i * 3600), 100);
    expect(insight(last30(), 'waits')).toBeUndefined();
    ask('tA', at(9), 100);
    expect(insight(last30(), 'waits')).toMatchObject({ count: 20, medianSeconds: 100, p90Seconds: 100 });
  });

  it('the thread with the most waits is named; a thread with no label carries its id', () => {
    for (let i = 0; i < 9; i++) ask('tA', plus(at(10, '00:00'), i * 3600), 100);
    for (let i = 0; i < 11; i++) ask('tB', plus(at(8, '00:00'), i * 3600), 100);
    expect(insight(last30(), 'waits')!.topThread).toEqual({ terminalId: 'tB', label: 'tB', waits: 11 });
  });
});

describe('overview: peak concurrency', () => {
  it('is the largest number of thread turns open at one instant, with the instant of the first peak', () => {
    turn({ terminalId: 'a', at: at(4, '10:00'), seconds: 3600 });
    turn({ terminalId: 'b', at: at(4, '10:10'), seconds: 3600 });
    turn({ terminalId: 'c', at: at(4, '10:20'), seconds: 600 });   // three are open at 10:20
    turn({ terminalId: 'c', at: at(4, '10:30'), seconds: 600 });   // starts at the instant the turn before it ends: three, not four
    chat(at(4, '10:25'));                                          // not a thread turn
    turn({ terminalId: 'x', at: at(4, '10:21'), outcome: null });  // an open turn has no length yet
    // The same peak again, two days later: the first one is reported.
    for (const [id, time] of [['a', '10:00'], ['b', '10:01'], ['c', '10:02']]) turn({ terminalId: id, at: at(2, time), seconds: 600 });
    const o = last30();
    expect(o.tiles.peak).toEqual({ value: 3, at: at(4, '10:20') });
    expect(o.records.peakConcurrency).toBe(3);
  });

  it('caps the length of each turn at 6 hours', () => {
    turn({ terminalId: 'a', at: at(3, '00:00'), seconds: 9 * 3600 });
    turn({ terminalId: 'b', at: at(3, '07:00'), seconds: 60 });    // 7 hours later: the first turn is not counted as open
    expect(last30().tiles.peak).toEqual({ value: 1, at: at(3, '00:00') });
    turn({ terminalId: 'c', at: at(3, '05:59'), seconds: 60 });
    expect(last30().tiles.peak).toEqual({ value: 2, at: at(3, '05:59') });
  });

  it('the tile is of the range and its filters; the record is of all time', () => {
    for (const id of ['a', 'b', 'c', 'e']) turn({ terminalId: id, at: at(60), seconds: 600 });
    turn({ terminalId: 'a', at: at(3), seconds: 600 });
    turn({ terminalId: 'b', at: at(3, '10:01'), seconds: 600, projectId: 'proj2' });
    expect(last30().tiles.peak).toEqual({ value: 2, at: at(3, '10:01') });
    expect(last30({ projectId: 'proj1' }).tiles.peak).toEqual({ value: 1, at: at(3) });
    expect(last30({ projectId: 'proj1' }).records.peakConcurrency).toBe(4);
  });
});

/*
 * Review A3: the headline, the streak and the calendar use ONE day set. An active day is a local
 * day with at least one closed turn of ANY surface that passes the project and provider filters.
 * (Before: the streak counted every surface with no filter, "active on N days" counted thread
 * turns with the filters, and the calendar counted every surface with the filters. Thread turns
 * on 4 days and then Chat on 5 days read "active on 4 of 30 days, and the current streak is 9 days".)
 */
describe('overview: one set of active days for the headline, the streak and the calendar', () => {
  /** The days of the calendar that have a count, as days before today. */
  const calendarDays = (o: OverviewAnalytics): number[] => {
    const start = Date.parse(`${o.calendar.start}T00:00:00.000Z`);
    return o.calendar.values.flatMap((value, i) => (value > 0 ? [Math.round((TODAY - (start + i * DAY)) / DAY)] : [])).sort((a, b) => a - b);
  };

  it('thread turns on 4 days, then Chat on 5 days: 9 active days, a streak of 9 days, and 9 days in the calendar', () => {
    for (const n of [8, 7, 6, 5]) turn({ at: at(n) });
    for (const n of [4, 3, 2, 1, 0]) chat(at(n, '09:00'));
    const o = last30();
    expect(o.headline).toMatchObject({ activeDays: 9, currentStreak: 9, bestStreak: 9, turns: 4 });
    expect(calendarDays(o)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(o.calendar.values.reduce((a, b) => a + b, 0)).toBe(9);
    expect(o.records.bestStreak).toBe(9);
  });

  it('with a project filter the three follow the filter: one day of that project is 1 active day and a streak of 1 day', () => {
    for (const n of [8, 7, 6, 5]) turn({ at: at(n) });
    for (const n of [4, 3, 2, 1, 0]) chat(at(n, '09:00'));
    turn({ at: at(0, '08:00'), terminalId: 't2', projectId: 'proj2', provider: 'codex' });
    const two = last30({ projectId: 'proj2' });
    expect(two.headline).toMatchObject({ activeDays: 1, currentStreak: 1, bestStreak: 1, turns: 1 });
    expect(calendarDays(two)).toEqual([0]);
    // The record is of all time, with no filter: it is in the block "all time, every project and provider".
    expect(two.records.bestStreak).toBe(9);
    // A provider filter: the Chat turns of that provider, and its thread turns.
    const claude = last30({ provider: 'claude-code' });
    expect(claude.headline).toMatchObject({ activeDays: 9, currentStreak: 9, bestStreak: 9 });
    expect(calendarDays(claude)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // A project filter leaves the Chat days out (a Chat turn has no project): 4 days that ended 5 days ago.
    const one = last30({ projectId: 'proj1' });
    expect(one.headline).toMatchObject({ activeDays: 4, currentStreak: 0, bestStreak: 4 });
    expect(calendarDays(one)).toEqual([5, 6, 7, 8]);
  });

  it('the active days are of the range; the streak and the calendar are of all time, from the same days', () => {
    for (const n of [40, 39, 38]) turn({ at: at(n) });   // before the range
    turn({ at: at(2) });
    chat(at(1, '09:00'));
    const o = last30();
    expect(o.headline).toMatchObject({ activeDays: 2, currentStreak: 2, bestStreak: 3 });
    expect(calendarDays(o)).toEqual([1, 2, 38, 39, 40]);
    // The days of the calendar that are in the range are the active days.
    expect(calendarDays(o).filter((n) => n <= 29)).toHaveLength(o.headline.activeDays);
  });
});

describe('overview: streaks', () => {
  it('counts consecutive local days with a closed turn of any surface, over all time, with the filters; the record has no filter', () => {
    for (const n of [50, 49, 48, 47]) turn({ at: at(n) });         // 4 days, before the range
    turn({ at: at(3), projectId: 'proj2', provider: 'codex' });
    chat(at(2, '09:00'));                                          // a day with only a Chat turn is a day of the streak
    turn({ at: at(1) });
    turn({ at: at(1, '11:00'), terminalId: 'tOpen', outcome: null });
    const o = last30();
    expect(o.headline).toMatchObject({ currentStreak: 3, bestStreak: 4 });  // the run ends yesterday
    expect(o.records.bestStreak).toBe(4);
    // With a filter, the streak is of the days that pass it: the day of Project Two and the day of Chat are not days of Project One.
    const one = last30({ projectId: 'proj1', provider: 'claude-code' });
    expect(one.headline).toMatchObject({ currentStreak: 1, bestStreak: 4 });
    expect(one.records.bestStreak).toBe(4);
    expect(last30({ projectId: 'proj2' }).headline).toMatchObject({ currentStreak: 0, bestStreak: 1 });
    expect(last30({ projectId: 'proj2' }).records.bestStreak).toBe(4);
    turn({ at: at(0, '09:00') });
    expect(last30().headline).toMatchObject({ currentStreak: 4, bestStreak: 4 });
    turn({ at: at(4) });
    expect(last30().headline).toMatchObject({ currentStreak: 5, bestStreak: 5 });
  });

  it('a streak that ended two days ago is not the current streak', () => {
    for (const n of [5, 4, 3, 2]) turn({ at: at(n) });
    expect(last30().headline).toMatchObject({ currentStreak: 0, bestStreak: 4 });
  });

  it('an open turn does not make a day', () => {
    turn({ at: at(1) });
    turn({ at: at(0, '09:00'), terminalId: 'tOpen', outcome: null });
    expect(last30().headline).toMatchObject({ currentStreak: 1, bestStreak: 1 });
  });
});

describe('overview: cost', () => {
  it('is the blended dollars of summary(), for every surface; the estimated part is named; the compare period has its own', () => {
    turn({ at: at(3), terminalId: 't1', input: 1_000_000 });                          // no dollars: a list estimate
    turn({ at: at(3, '11:00'), terminalId: 't2', input: 2_000_000, costUsd: 1.5 });   // reported dollars for the whole turn
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(2), durationMs: 60_000, tokens: zero, reportedCostUsd: 0.42 });
    turn({ at: at(40), input: 500_000 });                                             // the compare period
    const o = last30();
    const range = summary(d, { from: FROM, to: NOW.toISOString(), surface: 'all' });
    expect(o.tiles.cost.value).toBeCloseTo(price(1_000_000) + 1.5 + 0.42, 9);
    expect(o.tiles.cost.value).toBeCloseTo(range.costUsd, 9);
    expect(o.tiles.cost.estimatedUsd).toBeCloseTo(price(1_000_000), 9);
    expect(o.tiles.cost.estimatedUsd).toBeCloseTo(range.costEstimatedUsd, 9);
    expect(o.tiles.cost.previous).toBeCloseTo(price(500_000), 9);
    expect(o.tiles.cost.previous).toBeCloseTo(summary(d, { from: o.compare!.from, to: o.compare!.to, surface: 'all' }).costUsd, 9);
    // The synthetic surface is in the cost, and not in the work or the threads.
    expect(o.headline).toMatchObject({ turns: 2, threads: 2, workSeconds: 120 });
    const all = allTime();
    expect(all.tiles.cost.value).toBeCloseTo(summary(d, { surface: 'all' }).costUsd, 9);
    expect(all.tiles.cost.previous).toBeNull();
  });
});

describe('overview: asked you, and this period against the last', () => {
  it('gives the share of thread turns that asked, and five rows in a fixed order', () => {
    turns(8, { at: at(3), terminalId: 't1', tools: ['Read'] });
    turns(2, { at: at(2), terminalId: 't2', outcome: 'needs_help' });
    chat(at(2, '09:00'));
    turns(3, { at: at(40), terminalId: 't1', tools: ['Read', 'Bash'] });
    turns(1, { at: at(39), terminalId: 't3', outcome: 'needs_help' });
    const o = last30();
    expect(o.tiles.asked).toEqual({ share: 0.2, previousShare: 0.25, asked: 2, turns: 10 });
    expect(o.versus).toEqual([
      { key: 'workSeconds', value: 300, previous: 120 },
      { key: 'threads', value: 2, previous: 2 },
      { key: 'toolCalls', value: 8, previous: 6 },
      { key: 'turns', value: 10, previous: 4 },
      { key: 'asked', value: 2, previous: 1 },
    ]);
  });

  it('a compare period with no turns has no previous share, and zeros for the counts', () => {
    turns(4, { at: at(3), outcome: 'needs_help' });
    const o = last30();
    expect(o.tiles.asked).toEqual({ share: 1, previousShare: null, asked: 4, turns: 4 });
    expect(o.versus.map((row) => row.previous)).toEqual([0, 0, 0, 0, 0]);
  });
});

describe('overview: the heatmap', () => {
  it('counts thread turns by local weekday and hour, for the 90 days before `to`, whatever `from` is', () => {
    turn({ at: '2026-11-23T16:05:00.000Z' });                    // a Monday
    turn({ at: '2026-11-23T16:55:00.000Z', terminalId: 't2' });
    turn({ at: '2026-11-22T00:30:00.000Z' });                    // a Sunday
    turn({ at: at(60, '08:00') });                               // before the 30-day range: counted (2026-09-29, a Tuesday)
    turn({ at: at(90, '13:00') });                               // 2026-08-30, a Sunday: in the 90 days
    turn({ at: at(90, '11:00') });                               // one hour too old
    chat('2026-11-23T16:10:10.000Z');                            // not a thread turn
    turn({ at: '2026-11-23T16:20:00.000Z', terminalId: 'tOpen', outcome: null });
    const o = last30();
    expect(o.heatmap).toHaveLength(7);
    expect(o.heatmap.every((row) => row.length === 24)).toBe(true);
    expect(o.heatmap[1][16]).toBe(2);
    expect(o.heatmap[0][0]).toBe(1);
    expect(o.heatmap[2][8]).toBe(1);
    expect(o.heatmap[0][13]).toBe(1);
    expect(o.heatmap.flat().reduce((a, b) => a + b, 0)).toBe(5);
  });

  it('takes the project and provider filters', () => {
    turn({ at: at(5, '16:00') });
    turn({ at: at(5, '17:00'), projectId: 'proj2', provider: 'codex' });
    const cells = (o: OverviewAnalytics) => o.heatmap.flat().reduce((a, b) => a + b, 0);
    expect(cells(last30())).toBe(2);
    expect(cells(last30({ projectId: 'proj2' }))).toBe(1);
    expect(cells(last30({ provider: 'claude-code' }))).toBe(1);
    expect(last30({ provider: 'codex' }).heatmap[1][17]).toBe(1);   // 2026-11-23, a Monday
  });
});

describe('overview: the calendar', () => {
  it('holds the turns of every surface for each local day of the 26 whole weeks that end with the current week', () => {
    turn({ at: at(0, '09:00') });
    turn({ at: at(0, '09:30'), terminalId: 't2' });
    chat(at(1, '09:00'));
    turn({ at: '2026-05-31T12:00:00.000Z' });     // the first day
    turn({ at: '2026-05-30T12:00:00.000Z' });     // the day before the first day
    turn({ at: at(2), terminalId: 'tOpen', outcome: null });
    const o = last30();
    expect(o.calendar.start).toBe('2026-05-31');
    expect(o.calendar.values).toHaveLength(182);
    expect(o.calendar.values[181]).toBe(2);       // today is a Saturday: the last day of the current week
    expect(o.calendar.values[180]).toBe(1);
    expect(o.calendar.values[0]).toBe(1);
    expect(o.calendar.values.reduce((a, b) => a + b, 0)).toBe(4);
  });

  it('the current week is whole: the days after today hold 0', () => {
    turn({ at: '2026-11-25T09:00:00.000Z' });
    const o = overview(d, { from: FROM }, new Date('2026-11-25T12:00:00.000Z'));   // a Wednesday
    expect(o.calendar.start).toBe('2026-05-31');
    expect(o.calendar.values).toHaveLength(182);
    expect(o.calendar.values.slice(178)).toEqual([1, 0, 0, 0]);
  });

  it('takes the project and provider filters', () => {
    turn({ at: at(5) });
    turn({ at: at(5, '11:00'), projectId: 'proj2', provider: 'codex' });
    const total = (o: OverviewAnalytics) => o.calendar.values.reduce((a, b) => a + b, 0);
    expect(total(last30())).toBe(2);
    expect(total(last30({ projectId: 'proj2' }))).toBe(1);
    expect(total(last30({ provider: 'claude-code' }))).toBe(1);
  });
});

describe('overview: records', () => {
  const seed = () => {
    thread('tL', 'Long thread');
    thread('t1', 'Thread one');
    // Before the 30-day range.
    turn({ terminalId: 'tL', at: at(50, '08:00'), seconds: 1800, tools: ['Read', 'Read', 'Bash', 'Edit', null] });
    turn({ terminalId: 'tL', at: at(50, '09:00'), seconds: 100 });
    turn({ terminalId: 'tL', at: at(50, '09:30'), seconds: 100 });
    turn({ terminalId: 'tL', at: at(47), seconds: 100 });
    turn({ terminalId: 'tX', at: at(50, '09:31'), seconds: 9 * 3600, outcome: 'exit' });   // left open, then closed by an exit
    // In the range.
    turn({ terminalId: 't1', at: at(3), seconds: 200, tools: ['Read'] });
    turn({ terminalId: 't1', at: at(3, '11:00'), seconds: 200, projectId: 'proj2' });
    for (let i = 0; i < 6; i++) chat(at(5, `0${i}:30`));                                   // a day with 6 Chat turns
  };

  it('are of all time, of thread turns', () => {
    seed();
    const r = last30().records;
    expect(r.busiestDay).toEqual({ day: day(50), turns: 4 });
    expect(r.longestThread).toEqual({ terminalId: 'tL', label: 'Long thread', turns: 4, days: 4 });
    expect(r.mostToolsInTurn).toBe(5);
    expect(r.toolCalls).toBe(6);
    expect(r.workSeconds).toBe(1800 + 300 + 6 * 3600 + 400);
    expect(r.peakConcurrency).toBe(2);
    expect(r.bestStreak).toBe(1);
  });

  it('the longest turn follows the rule of records(): a turn that reported usage and came to an end by itself', () => {
    seed();
    turn({ terminalId: 't1', at: at(20), seconds: 1234, input: 10 });
    turn({ terminalId: 't1', at: at(19), seconds: 5000, input: 10, outcome: 'error' });
    const r = last30().records;
    expect(r.longestTurnSeconds).toBe(1234);
    expect(r.longestTurnSeconds).toBe(records(d).longestTurnSeconds);
  });

  it('ignore the filters and the range', () => {
    seed();
    const all = last30().records;
    expect(all.busiestDay).not.toBeNull();
    expect(last30({ projectId: 'proj2' }).records).toEqual(all);
    expect(last30({ provider: 'no-such-provider' }).records).toEqual(all);
    expect(allTime().records).toEqual(all);
    expect(overview(d, { from: at(1), to: at(0) }, NOW).records).toEqual(all);
  });

  it('two days with the same number of turns: the later day is the busiest', () => {
    turn({ at: at(9) });
    turn({ at: at(4) });
    expect(last30().records.busiestDay).toEqual({ day: day(4), turns: 1 });
  });
});

describe('overview: the insight `asked`', () => {
  const seed = (now: { turns: number; asked: number }, before: { turns: number; asked: number }) => {
    turns(now.turns - now.asked, { at: at(6), terminalId: 't1' });
    turns(now.asked, { at: at(5), terminalId: 't2', outcome: 'needs_help' });
    turns(before.turns - before.asked, { at: at(45), terminalId: 't1' });
    turns(before.asked, { at: at(44), terminalId: 't2', outcome: 'needs_help' });
  };

  it('shows a change of 2 percentage points or more, with 20 turns in each period', () => {
    seed({ turns: 20, asked: 4 }, { turns: 20, asked: 2 });
    expect(insight(last30(), 'asked')).toMatchObject({ id: 'asked', share: 0.2, previousShare: 0.1, asked: 4, turns: 20 });
  });

  it('does not show with 19 turns in the range', () => {
    seed({ turns: 19, asked: 4 }, { turns: 20, asked: 2 });
    expect(insight(last30(), 'asked')).toBeUndefined();
  });

  it('does not show with 19 turns in the compare period, or with no compare period', () => {
    seed({ turns: 20, asked: 4 }, { turns: 19, asked: 2 });
    expect(insight(last30(), 'asked')).toBeUndefined();
    expect(insight(allTime(), 'asked')).toBeUndefined();
  });

  it('does not show for a change of less than 2 percentage points', () => {
    seed({ turns: 100, asked: 11 }, { turns: 100, asked: 10 });
    expect(insight(last30(), 'asked')).toBeUndefined();
    turns(1, { at: at(4), terminalId: 't2', outcome: 'needs_help' });
    turns(1, { at: at(4, '11:00'), terminalId: 't2', outcome: 'needs_help' });   // 13 of 102, from 10 of 100
    expect(insight(last30(), 'asked')).toMatchObject({ asked: 13, turns: 102, previousShare: 0.1 });
  });
});

describe('overview: the insight `longestRun`', () => {
  it('is the longest thread turn of the range that ended idle with a tool call and a length of at most 6 hours', () => {
    thread('tR', 'Refactor');
    turn({ terminalId: 'tR', at: at(6), seconds: 1500, tools: ['Bash', 'Bash', 'Read'], provider: 'codex' });
    turn({ terminalId: 't2', at: at(5), seconds: 7200, tools: ['Bash'], outcome: 'needs_help' });   // it asked
    turn({ terminalId: 't3', at: at(4), seconds: 10_800 });                                         // no tool call
    turn({ terminalId: 't4', at: at(3, '00:00'), seconds: 7 * 3600, tools: ['Bash'] });             // longer than 6 hours
    turn({ terminalId: 't5', at: at(40), seconds: 3000, tools: ['Bash'] });                         // before the range
    turn({ terminalId: 'chat', at: at(2), seconds: 4000, tools: ['Bash'], surface: 'chat' });       // not a thread turn
    expect(insight(last30(), 'longestRun')).toMatchObject({ id: 'longestRun', seconds: 1500, toolCalls: 3, terminalId: 'tR', label: 'Refactor', provider: 'codex', startedAt: at(6) });
    expect(insight(allTime(), 'longestRun')).toMatchObject({ seconds: 3000, terminalId: 't5' });
  });

  it('needs at least 20 minutes', () => {
    turn({ at: at(6), seconds: 1199, tools: ['Bash'] });
    expect(insight(last30(), 'longestRun')).toBeUndefined();
    turn({ at: at(5), seconds: 1200, tools: ['Bash'] });
    expect(insight(last30(), 'longestRun')).toMatchObject({ seconds: 1200 });
  });

  it('a turn of exactly 6 hours is a run', () => {
    turn({ at: at(6, '00:00'), seconds: 6 * 3600, tools: ['Bash'] });
    expect(insight(last30(), 'longestRun')).toMatchObject({ seconds: 21_600 });
  });
});

describe('overview: the insight `costShare`', () => {
  it('names the thread with the largest blended cost, when the total is $1 or more and its share is 25% or more', () => {
    thread('tA', 'Storefront');
    turn({ terminalId: 'tA', at: at(6), costUsd: 2 });
    turn({ terminalId: 'tA', at: at(5), costUsd: 1 });
    turn({ terminalId: 'tB', at: at(5, '11:00'), costUsd: 1 });
    turn({ terminalId: 'tC', at: at(40), costUsd: 50 });                            // before the range
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(2), durationMs: 60_000, tokens: zero, reportedCostUsd: 1 });
    const cost = insight(last30(), 'costShare')!;
    expect(cost).toMatchObject({ id: 'costShare', terminalId: 'tA', label: 'Storefront' });
    expect(cost.costUsd).toBeCloseTo(3, 9);
    expect(cost.totalUsd).toBeCloseTo(5, 9);        // every surface: the figure of the Cost tile
    expect(cost.totalUsd).toBeCloseTo(last30().tiles.cost.value, 9);
    expect(cost.share).toBeCloseTo(0.6, 9);
    expect(cost.nextShare).toBeCloseTo(0.2, 9);
    expect(insight(allTime(), 'costShare')).toMatchObject({ terminalId: 'tC' });
  });

  it('uses the list estimate for a thread with no reported dollars, and has no next share when one thread has all the cost', () => {
    turn({ terminalId: 'tA', at: at(6), input: 1_000_000 });
    const cost = insight(last30(), 'costShare')!;
    expect(price(1_000_000)).toBeGreaterThan(1);
    expect(cost.costUsd).toBeCloseTo(price(1_000_000), 9);
    expect(cost.share).toBeCloseTo(1, 9);
    expect(cost.nextShare).toBeNull();
  });

  it('does not show for a total under $1', () => {
    turn({ terminalId: 'tA', at: at(6), costUsd: 0.8 });
    turn({ terminalId: 'tB', at: at(5), costUsd: 0.19 });
    expect(insight(last30(), 'costShare')).toBeUndefined();
    turn({ terminalId: 'tB', at: at(4), costUsd: 0.05 });
    expect(insight(last30(), 'costShare')).toMatchObject({ terminalId: 'tA' });
  });

  it('does not show for a share under 25%', () => {
    for (const id of ['tA', 'tB', 'tC', 'tD', 'tE']) turn({ terminalId: id, at: at(6), costUsd: 1 });
    expect(insight(last30(), 'costShare')).toBeUndefined();
    turn({ terminalId: 'tC', at: at(5), costUsd: 0.4 });      // 1.4 of 5.4 = 25.9%
    expect(insight(last30(), 'costShare')).toMatchObject({ terminalId: 'tC' });
  });

  it('follows the project and provider filters', () => {
    turn({ terminalId: 'tA', at: at(6), costUsd: 3 });
    turn({ terminalId: 'tB', at: at(5), costUsd: 2, projectId: 'proj2', provider: 'codex' });
    expect(insight(last30(), 'costShare')).toMatchObject({ terminalId: 'tA' });
    const filtered = insight(last30({ projectId: 'proj2' }), 'costShare')!;
    expect(filtered).toMatchObject({ terminalId: 'tB' });
    expect(filtered.totalUsd).toBeCloseTo(2, 9);
    expect(insight(last30({ provider: 'codex' }), 'costShare')).toMatchObject({ terminalId: 'tB' });
  });
});

describe('overview: the insight `busyHour`', () => {
  const seed = (extra = 0) => {
    turns(30, { at: at(6, '16:00') });                         // 16:00 to 16:29
    turns(10, { at: at(6, '08:00'), terminalId: 't2' });       // 08:00 is inside the working day
    turns(5, { at: at(6, '18:00'), terminalId: 't3' });        // 18:00 is outside
    turns(4 + extra, { at: at(6, '07:50'), terminalId: 't4' }); // before 08:00: outside
  };

  it('gives the local hour with the most thread turns, its share, and the share of turns that start outside 08:00 to 18:00', () => {
    seed(1);
    chat(at(6, '03:00'));
    expect(insight(last30(), 'busyHour')).toMatchObject({ id: 'busyHour', hour: 16, share: 0.6, outsideShare: 0.2 });
  });

  it('needs at least 50 turns', () => {
    seed();
    expect(last30().headline.turns).toBe(49);
    expect(insight(last30(), 'busyHour')).toBeUndefined();
  });
});

describe('overview: the insight `topTool`', () => {
  it('gives the most used tool of the thread turns of the range, by name', () => {
    turn({ at: at(6), tools: [...Array(30).fill('Bash'), ...Array(15).fill('Read'), null, null, null] });
    turn({ at: at(5), tools: Array(5).fill('mcp__dispatch__report_status'), surface: 'scheduled', terminalId: 't2' });
    turn({ at: at(40), tools: Array(40).fill('Edit') });                                        // before the range
    turn({ at: at(4), tools: Array(40).fill('WebSearch'), surface: 'chat', terminalId: 'chat' }); // not a thread turn
    expect(insight(last30(), 'topTool')).toMatchObject({ id: 'topTool', name: 'Bash', calls: 30, share: 0.6, totalCalls: 50 });
    expect(insight(allTime(), 'topTool')).toMatchObject({ name: 'Edit', calls: 40, totalCalls: 90 });
  });

  it('needs at least 50 calls with a name', () => {
    turn({ at: at(6), tools: [...Array(49).fill('Bash'), ...Array(10).fill(null)] });
    expect(insight(last30(), 'topTool')).toBeUndefined();
    turn({ at: at(5), tools: ['Read'] });
    expect(insight(last30(), 'topTool')).toMatchObject({ name: 'Bash', calls: 49, totalCalls: 50 });
  });
});

describe('overview: the selection of insights', () => {
  /** A ledger where each of the six candidates is over its threshold. */
  const everything = () => {
    thread('tA', 'Thread A');
    thread('tBig', 'Big spender');
    for (let i = 0; i < 20; i++) ask('tA', plus(at(10, '00:00'), i * 3600), 600);              // waits; 20 of 40 turns asked
    turns(20, { at: at(45), terminalId: 'tA' });                                               // the compare period: none asked
    turn({ terminalId: 'tRun', at: at(6, '13:00'), seconds: 3600, tools: Array(60).fill('Bash') });   // the longest run, the top tool
    turn({ terminalId: 'tBig', at: at(5, '13:00'), costUsd: 8 });                              // 80% of the cost
    turn({ terminalId: 'tA', at: at(5, '14:00'), costUsd: 2 });
    turns(10, { at: at(4, '13:00'), terminalId: 'tA' });                                       // 53 turns in the range
  };

  it('each candidate is over its threshold, and only four are shown, the highest score first', () => {
    everything();
    const o = last30();
    expect(o.headline.turns).toBe(53);
    expect(o.insights.map((i) => i.id)).toEqual(['asked', 'waits', 'costShare', 'longestRun']);
    const scores = o.insights.map((i) => i.score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    expect(new Set(scores).size).toBe(4);
  });

  it('a candidate under its threshold gives its place to the next one', () => {
    everything();
    // All time has no compare period: `asked` is not a candidate.
    const ids = allTime().insights.map((i) => i.id);
    expect(ids).toHaveLength(4);
    expect(ids.slice(0, 3)).toEqual(['waits', 'costShare', 'longestRun']);
    expect(['busyHour', 'topTool']).toContain(ids[3]);
  });

  it('gives the same answer each time', () => {
    everything();
    expect(last30()).toEqual(last30());
  });

  /*
   * The names of the tools are read for `topTool` only, and `topTool` is a plain fact (tier 0).
   * With four candidates of a higher tier, no plain fact can be one of the four that are shown:
   * the names are then not read, and the answer is the same as with the read.
   */
  /** The payload of `run`, and the number of statements on the table of the tool names that it prepared. */
  function toolReads(run: () => OverviewAnalytics): { payload: OverviewAnalytics; reads: number } {
    const prepare = d.prepare.bind(d);
    let reads = 0;
    const spy = vi.spyOn(d, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('usage_fact_tools')) reads += 1;
      return prepare(sql);
    }) as typeof d.prepare);
    try { return { payload: run(), reads }; } finally { spy.mockRestore(); }
  }

  it('with four candidates of a higher tier, the names of the tools are not read, and the answer is the same', () => {
    everything();
    const { payload, reads } = toolReads(() => last30());
    expect(reads).toBe(0);
    expect(payload.insights.map((i) => i.id)).toEqual(['asked', 'waits', 'costShare', 'longestRun']);
    expect(Math.min(...payload.insights.map((i) => i.score))).toBeGreaterThanOrEqual(2);
    // The two plain facts are over their thresholds: with the read, they are candidates, and each has a score of 1 at most.
    expect(top(d, { from: FROM, to: NOW.toISOString(), dimension: 'tool', limit: -1 }).reduce((n, row) => n + row.value, 0)).toBeGreaterThanOrEqual(50);
    expect(payload.headline.turns).toBeGreaterThanOrEqual(50);
    // The answer does not depend on the names: the payload of the same ledger with no tool name is the same payload.
    d.exec('DELETE FROM usage_fact_tools');
    expect(last30()).toEqual(payload);
  });

  it('with fewer than four candidates of a higher tier, the names of the tools are read one time, and `topTool` can be shown', () => {
    everything();
    // All time has no compare period: `asked` is not a candidate, so three candidates of a higher tier are left.
    const all = toolReads(() => allTime());
    expect(all.reads).toBe(1);
    expect(all.payload.insights.map((i) => i.id)).toEqual(['waits', 'costShare', 'longestRun', 'topTool']);
    expect(insight(all.payload, 'topTool')).toMatchObject({ name: 'Bash', calls: 60, totalCalls: 60 });
    // A filter that leaves no candidate of a higher tier: the read is made also.
    const none = toolReads(() => last30({ provider: 'codex' }));
    expect(none.reads).toBe(1);
    expect(none.payload.insights).toEqual([]);
  });
});

/*
 * The usage coverage of the range. The header chip of the Overview view shows it, and the
 * coverage strip of the Usage view shows `summary().coverage`: the two are one rule (queries.ts
 * COVERAGE_SQL), so the two show one number. The Overview takes it from its one read of the
 * turns, so the web makes no request for the summary on an Overview refresh.
 */
describe('overview: coverage', () => {
  const cover = (id: string, kind: string) => { d.prepare('UPDATE usage_turns SET coverage = ? WHERE id = ?').run(kind, id); };
  /** A turn from before the ledger: it has no coverage of its own. */
  const legacy = (id: string, messages: number) => { d.prepare('UPDATE usage_turns SET telemetry_version = 0, messages = ? WHERE id = ?').run(messages, id); };
  const ledger = () => {
    turn({ at: at(3), input: 1000 });
    turn({ at: at(3, '11:00'), input: 1000 });
    cover(turn({ at: at(4) }), 'partial');
    for (const time of ['10:00', '11:00', '12:00']) cover(turn({ at: at(5, time) }), 'missing');
    cover(turn({ at: at(6), surface: 'scheduled', terminalId: 't2' }), 'unsupported');
    legacy(turn({ at: at(7) }), 2);            // it counted a message: partial
    legacy(turn({ at: at(7, '11:00') }), 0);   // it counted no message: missing
    // Project Two, Codex.
    cover(turn({ at: at(2, '15:00'), projectId: 'proj2', provider: 'codex', terminalId: 't3' }), 'unsupported');
    // Not turns of the figure: a turn before the range, an open turn, and a Chat turn.
    cover(turn({ at: at(40) }), 'missing');
    turn({ at: at(2), outcome: null, terminalId: 't9' });
    chat(at(2, '09:00'));
  };

  it('counts the thread turns of the range by the coverage rule of summary(): the two give one answer', () => {
    ledger();
    const o = last30();
    expect(o.coverage).toEqual({ reported: 2, partial: 2, missing: 4, unsupported: 2 });
    expect(o.coverage).toEqual(summary(d, { from: FROM, to: NOW.toISOString() }).coverage);
    // Each thread turn of the range has one kind.
    expect(o.coverage.reported + o.coverage.partial + o.coverage.missing + o.coverage.unsupported).toBe(o.headline.turns);
  });

  it('follows the range and the filters, as summary() does', () => {
    ledger();
    const all = allTime();
    expect(all.coverage).toEqual({ reported: 2, partial: 2, missing: 5, unsupported: 2 });
    expect(all.coverage).toEqual(summary(d, { to: NOW.toISOString() }).coverage);
    const filters: Record<string, string>[] = [{ projectId: 'proj2' }, { provider: 'codex' }, { provider: 'claude-code' }, { projectId: 'proj1', provider: 'claude-code' }, { provider: 'none' }];
    for (const filter of filters) {
      expect(last30(filter).coverage, JSON.stringify(filter)).toEqual(summary(d, { from: FROM, to: NOW.toISOString(), ...filter }).coverage);
    }
    expect(last30({ projectId: 'proj2' }).coverage).toEqual({ reported: 0, partial: 0, missing: 0, unsupported: 1 });
    expect(last30({ provider: 'none' }).coverage).toEqual({ reported: 0, partial: 0, missing: 0, unsupported: 0 });
  });
});

describe('overview: the project and provider filters', () => {
  it('narrow the figures of the range, and an unknown value matches nothing', () => {
    turn({ at: at(3), terminalId: 't1', tools: ['Read'], input: 1_000_000 });
    turn({ at: at(3, '11:00'), terminalId: 't1', outcome: 'needs_help' });
    turn({ at: at(2), terminalId: 't2', projectId: 'proj2', provider: 'codex', seconds: 500, costUsd: 2 });
    turn({ at: at(40), terminalId: 't2', projectId: 'proj2', provider: 'codex', seconds: 70 });
    expect(last30().headline).toMatchObject({ turns: 3, threads: 2, projects: 2, workSeconds: 620, activeDays: 2 });
    const two = last30({ projectId: 'proj2' });
    expect(two.headline).toMatchObject({ turns: 1, threads: 1, projects: 1, workSeconds: 500, activeDays: 1 });
    expect(two.tiles.work).toEqual({ value: 500, previous: 70 });
    expect(two.tiles.asked).toMatchObject({ asked: 0, turns: 1 });
    expect(two.tiles.cost.value).toBeCloseTo(2, 9);
    expect(two.tiles.cost.value).toBeCloseTo(summary(d, { from: FROM, projectId: 'proj2', surface: 'all' }).costUsd, 9);
    const claude = last30({ provider: 'claude-code' });
    expect(claude.headline).toMatchObject({ turns: 2, threads: 1, workSeconds: 120 });
    expect(claude.tiles.cost.value).toBeCloseTo(price(1_000_000), 9);
    expect(claude.versus.find((row) => row.key === 'toolCalls')).toEqual({ key: 'toolCalls', value: 1, previous: 0 });
    expect(last30({ projectId: 'proj2', provider: 'claude-code' }).headline.turns).toBe(0);
    expect(last30({ provider: "x' OR '1'='1" }).headline.turns).toBe(0);
    expect(last30({ provider: "x' OR '1'='1" }).tiles.cost.value).toBe(0);
  });
});
