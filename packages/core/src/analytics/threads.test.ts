// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { recordMeasurement, type Coverage, type Measurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { blendedCostByThread, summary, top } from './queries.js';
import { overview } from './overview.js';
import { thread as threadDetail, threads } from './threads.js';
import type { ThreadsAnalytics, ThreadsSort } from './threads-types.js';

/*
 * The Threads payloads (analytics/threads.ts). One test or more for each definition at the top
 * of that module. `NOW` is fixed: Saturday 2026-11-28, noon. `FROM` is the "Last 30 days" range
 * of the page: local midnight, 29 days before today.
 */
const NOW = new Date('2026-11-28T12:00:00.000Z');
const TODAY = Date.parse('2026-11-28T00:00:00.000Z');
const DAY = 86_400_000;
const OPUS = 'claude-opus-5';
/** A model with no list price. */
const MYSTERY = 'mystery-1';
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
  id?: string; terminalId?: string; projectId?: string; provider?: string; model?: string; at: string;
  /** Default 60. */
  seconds?: number;
  /** Default `idle`. null: the turn stays open. */
  outcome?: string | null;
  surface?: usageDb.Surface;
  /** One tool fact for each entry. */
  tools?: string[];
  /** Input tokens with no reported dollars: the cost is a list estimate. */
  input?: number;
  /** A cost fact: the reported dollars of the whole turn. */
  costUsd?: number;
  /** The coverage of the turn when it opens (default `reported`), and of its usage fact. */
  coverage?: Coverage;
}

/** One turn through the writers of the ledger (db/usage.ts, db/telemetry.ts). */
function turn(o: TurnOptions): string {
  const id = o.id ?? `turn-${++seq}`;
  const terminalId = o.terminalId ?? 't1';
  const provider = o.provider ?? 'claude-code';
  const model = o.model ?? OPUS;
  usageDb.openTurn(d, { id, terminalId, projectId: o.projectId ?? 'proj1', provider, model, role: 'agent', startedAt: o.at, transport: 'structured', surface: o.surface ?? 'thread', coverage: o.coverage ?? 'reported' });
  const context = { terminalId, provider, sessionId: 's', now: o.at };
  const fact = (key: string, f: Partial<Measurement>) => recordMeasurement(d, id, context, { ...zero, model, source: 'structured', eventId: `${id}:${key}`, coverage: 'reported', ...f });
  if (o.input) fact('u', { input: o.input, coverage: o.coverage ?? 'reported' });
  if (o.costUsd !== undefined) fact('c', { kind: 'cost', reportedCostUsd: o.costUsd });
  (o.tools ?? []).forEach((name, i) => fact(`t${i}`, { kind: 'tool', toolCalls: 1, toolName: name }));
  if (o.outcome !== null) usageDb.closeTurn(d, id, plus(o.at, o.seconds ?? 60), o.outcome ?? 'idle');
  return id;
}
/** `n` turns of one thread, one minute apart, from `first`. */
function turns(n: number, o: TurnOptions): void {
  for (let i = 0; i < n; i++) turn({ ...o, at: plus(o.at, i * 60), seconds: o.seconds ?? 30 });
}
/** A question and its answer: a turn that asks (60 s), and the next turn of the thread (30 s) `waitSeconds` after it ends. */
function ask(terminalId: string, askedAt: string, waitSeconds: number | null, answer: Partial<TurnOptions> = {}): void {
  turn({ terminalId, at: askedAt, seconds: 60, outcome: 'needs_help' });
  if (waitSeconds !== null) turn({ terminalId, at: plus(askedAt, 60 + waitSeconds), seconds: 30, ...answer });
}
const chat = (endedAt: string, extra: Partial<Parameters<typeof recordSurfaceTurn>[1]> = {}) =>
  recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt, durationMs: 10_000, tokens: zero, ...extra });
const thread = (id: string, label: string, sessionId = 'proj1') => terminalsDb.create(d, { id, sessionId, type: 'claude-code', label });

type ListExtra = { from?: string; to?: string; projectId?: string; provider?: string; sort?: ThreadsSort; limit?: number; offset?: number };
const last30 = (extra: ListExtra = {}) => threads(d, { from: FROM, ...extra }, NOW);
const allTime = (extra: ListExtra = {}) => threads(d, { ...extra }, NOW);
const row = (payload: ThreadsAnalytics, id: string) => payload.rows.find((r) => r.terminalId === id)!;
const ids = (payload: ThreadsAnalytics) => payload.rows.map((r) => r.terminalId);
const detail = (id: string, extra: ListExtra = {}) => threadDetail(d, id, { from: FROM, ...extra }, NOW);

beforeEach(() => {
  d = new Database(':memory:');
  initSchema(d);
  seq = 0;
  sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
  sessionsDb.create(d, { id: 'proj2', provider: 'claude-code', name: 'Project Two', workingDir: '/tmp/p2' });
});

describe('threads: an empty ledger', () => {
  it('gives a valid empty payload, and does not throw', () => {
    expect(last30()).toEqual({
      tiles: { active: { value: 0, previous: 0 }, started: 0, continued: 0, median: null, waitingNow: { count: 0, longestSeconds: null } },
      total: 0, topShare: null, rows: [], providers: [],
    });
  });

  it('is also valid for all time: no compare period', () => {
    expect(allTime().tiles.active).toEqual({ value: 0, previous: null });
    expect(allTime().rows).toEqual([]);
  });
});

describe('threads: one row for each thread', () => {
  it('gives each field of a thread from its turns in the range', () => {
    thread('t1', 'Storefront rebuild');
    turn({ terminalId: 't1', at: at(5), seconds: 120, tools: ['Read', 'Bash'], costUsd: 2 });
    ask('t1', at(4), 100);
    turn({ terminalId: 't1', at: at(3), seconds: 7 * 3600, input: 1_000_000 }); // longer than 6 hours: its work is 6 hours
    const o = last30();
    expect(o.total).toBe(1);
    const r = row(o, 't1');
    expect(r).toMatchObject({
      terminalId: 't1', label: 'Storefront rebuild', projectId: 'proj1', projectName: 'Project One', provider: 'claude-code',
      turns: 4, toolCalls: 2, workSeconds: 120 + 60 + 30 + 6 * 3600, asked: 1, askedShare: 0.25, medianWaitSeconds: 100, waits: 1,
      firstAt: at(5), lastAt: at(3), archived: false,
    });
    expect(r.costUsd).toBeCloseTo(2 + price(1_000_000), 9);
    expect(r.costEstimatedUsd).toBeCloseTo(price(1_000_000), 9);
    expect(Object.keys(r).sort()).toEqual(['archived', 'asked', 'askedShare', 'costEstimatedUsd', 'costUsd', 'firstAt', 'label', 'lastAt', 'medianWaitSeconds',
      'projectId', 'projectName', 'provider', 'terminalId', 'toolCalls', 'turns', 'waits', 'workSeconds']);
  });

  it('reads the range [from, to): `to` defaults to now, and an open turn is not a turn', () => {
    turn({ terminalId: 'a', at: at(9, '00:00') });   // at `from`: in the range
    turn({ terminalId: 'a', at: at(5) });
    turn({ terminalId: 'a', at: at(2, '00:00') });   // at `to`: not in the range
    turn({ terminalId: 'a', at: at(10) });           // before `from`
    turn({ terminalId: 'open', at: at(4), outcome: null });
    const o = threads(d, { from: at(9, '00:00'), to: at(2, '00:00') }, NOW);
    expect(ids(o)).toEqual(['a']);
    expect(row(o, 'a')).toMatchObject({ turns: 2, firstAt: at(9, '00:00'), lastAt: at(5) });
    // With no `to`, the range ends at now.
    expect(row(threads(d, { from: at(9, '00:00') }, NOW), 'a').turns).toBe(3);
  });

  it('takes the project and the provider of the newest turn of the thread in the range', () => {
    turn({ terminalId: 'moved', at: at(6), projectId: 'proj1', provider: 'claude-code' });
    turn({ terminalId: 'moved', at: at(3), projectId: 'proj2', provider: 'codex' });
    expect(row(last30(), 'moved')).toMatchObject({ projectId: 'proj2', projectName: 'Project Two', provider: 'codex', turns: 2 });
  });

  it('a thread that is gone has its id as the label, and is marked archived; so is an archived thread', () => {
    thread('live', 'Live thread');
    thread('arch', 'Old thread');
    terminalsDb.archive(d, 'arch');
    turn({ terminalId: 'live', at: at(3) });
    turn({ terminalId: 'arch', at: at(4) });
    turn({ terminalId: 'gone', at: at(5), projectId: 'projX' }); // no thread row, no project row
    const o = last30();
    expect(row(o, 'live')).toMatchObject({ label: 'Live thread', archived: false });
    expect(row(o, 'arch')).toMatchObject({ label: 'Old thread', archived: true });
    expect(row(o, 'gone')).toMatchObject({ label: 'gone', projectId: 'projX', projectName: 'projX', archived: true });
  });

  it('never shows a turn of Chat, voice or a plugin; a scheduled run is a thread turn', () => {
    turn({ terminalId: 't1', at: at(3) });
    turn({ terminalId: 'sched', at: at(3), surface: 'scheduled' });
    turn({ terminalId: 'assist:1', at: at(3), surface: 'assist', costUsd: 5 });
    chat(at(3), { reportedCostUsd: 100 });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(3), durationMs: 60_000, tokens: zero, reportedCostUsd: 7 });
    const o = last30();
    expect(ids(o).sort()).toEqual(['sched', 't1']);
    expect(o.total).toBe(2);
    expect(o.tiles.active.value).toBe(2);
    expect(o.tiles.started).toBe(2);
    expect(o.providers).toEqual(['claude-code']);
    // The dollars of the other surfaces are not a cost of a thread: they are in the cost of the range only.
    expect(o.topShare).toEqual({ threads: 2, share: 0 });
  });

  it('applies the project and the provider filters to the rows and to the tiles', () => {
    turn({ terminalId: 'a', at: at(3), projectId: 'proj1', provider: 'claude-code' });
    turn({ terminalId: 'b', at: at(3), projectId: 'proj2', provider: 'codex' });
    turn({ terminalId: 'c', at: at(3), projectId: 'proj2', provider: 'claude-code' });
    turn({ terminalId: 'b', at: at(40), projectId: 'proj2', provider: 'codex' });
    expect(ids(last30({ projectId: 'proj2' })).sort()).toEqual(['b', 'c']);
    expect(last30({ projectId: 'proj2' }).tiles.active).toEqual({ value: 2, previous: 1 });
    expect(ids(last30({ provider: 'codex' }))).toEqual(['b']);
    expect(last30({ provider: 'codex' }).total).toBe(1);
    expect(ids(last30({ projectId: 'proj2', provider: 'claude-code' }))).toEqual(['c']);
    // A filter value is a comparison in the daemon, never SQL.
    expect(last30({ provider: "x' OR '1'='1" }).rows).toEqual([]);
    // The domain of the colour scale has every provider, with and without a filter.
    expect(last30({ provider: 'codex' }).providers).toEqual(['claude-code', 'codex']);
  });
});

describe('threads: the tiles', () => {
  it('active: threads with a turn in the range, against the compare period of the same length', () => {
    turn({ terminalId: 'a', at: at(3) });
    turn({ terminalId: 'a', at: at(4) });
    turn({ terminalId: 'b', at: at(10) });
    turn({ terminalId: 'c', at: at(40) }); // the compare period: 2026-09-30 12:00 to 2026-10-30 00:00
    turn({ terminalId: 'd', at: at(45) });
    turn({ terminalId: 'a', at: at(50) });
    turn({ terminalId: 'e', at: at(70) }); // before the compare period
    const o = last30();
    expect(o.tiles.active).toEqual({ value: 2, previous: 3 });
    expect(o.total).toBe(2);
  });

  it('with no `from` there is no compare period, and each thread is a new thread', () => {
    turn({ terminalId: 'a', at: at(3) });
    turn({ terminalId: 'b', at: at(400) });
    const o = allTime();
    expect(o.tiles.active).toEqual({ value: 2, previous: null });
    expect(o.tiles.started).toBe(2);
    expect(o.tiles.continued).toBe(0);
  });

  it('started: the first turn of all time is in the range; continued: the other active threads', () => {
    turn({ terminalId: 'new', at: at(3) });
    turn({ terminalId: 'edge', at: FROM });              // the first turn is at `from`: in the range
    turn({ terminalId: 'old', at: at(40) });
    turn({ terminalId: 'old', at: at(2) });
    turn({ terminalId: 'older', at: plus(FROM, -1) });   // one second before `from`
    turn({ terminalId: 'older', at: at(1) });
    turn({ terminalId: 'quiet', at: at(60) });           // no turn in the range: not active
    const o = last30();
    expect(o.tiles.active.value).toBe(4);
    expect(o.tiles.started).toBe(2);
    expect(o.tiles.continued).toBe(2);
  });

  it('a thread that started in another project before the range is a continued thread under a project filter', () => {
    turn({ terminalId: 'moved', at: at(40), projectId: 'proj1' });
    turn({ terminalId: 'moved', at: at(2), projectId: 'proj2' });
    expect(last30({ projectId: 'proj2' }).tiles).toMatchObject({ started: 0, continued: 1 });
  });

  it('median: the middle thread by turns, and the middle agent work', () => {
    turns(1, { terminalId: 'a', at: at(3), seconds: 60 });
    turns(2, { terminalId: 'b', at: at(4), seconds: 60 });
    turns(4, { terminalId: 'c', at: at(5), seconds: 60 });
    expect(last30().tiles.median).toEqual({ turns: 2, workSeconds: 120 });
  });

  it('median of an even number of threads: the mean of the two middle values', () => {
    turns(1, { terminalId: 'a', at: at(3), seconds: 60 });
    turns(2, { terminalId: 'b', at: at(4), seconds: 60 });
    turns(5, { terminalId: 'c', at: at(5), seconds: 60 });
    turns(7, { terminalId: 'e', at: at(6), seconds: 60 });
    expect(last30().tiles.median).toEqual({ turns: 3.5, workSeconds: 210 });
  });

  describe('waiting now', () => {
    /*
     * Review A4: "waiting for you now" must be true now. The source of truth of the app is the
     * status of the thread (`terminals.status`, the mirror of what StatusService committed, which
     * the project marks and the "is asking a question" alerts read): `needs_input`. The ledger
     * says that the newest turn asked; the status says that the thread still needs the owner.
     */
    /** The thread asks the owner at this instant: the status that the app shows for it. */
    const asksNow = (...ids: string[]) => { for (const id of ids) terminalsDb.updateStatus(d, id, 'needs_input'); };

    it('counts a thread whose newest turn asked and that needs the owner now, with the wait to now', () => {
      thread('w1', 'Waits');
      ask('w1', at(2), null); // asked on 2026-11-26 10:00, ended 10:01
      asksNow('w1');
      const o = last30();
      expect(o.tiles.waitingNow).toEqual({ count: 1, longestSeconds: 2 * 86_400 + 2 * 3600 - 60 });
    });

    it('does not count an old question of a thread that does not need the owner now', () => {
      // The newest turn of each thread asked, a month ago and yesterday. The app shows each as idle, working or failed, not as a question.
      thread('idle', 'A'); thread('working', 'B'); thread('error', 'C'); thread('queued', 'E'); thread('asks', 'F');
      ask('idle', at(35), null);
      ask('working', at(1), null);
      ask('error', at(1), null);
      ask('queued', at(1), null);
      ask('asks', at(1), null);
      terminalsDb.updateStatus(d, 'working', 'working');
      terminalsDb.updateStatus(d, 'error', 'error');
      terminalsDb.updateStatus(d, 'queued', 'queued');
      asksNow('asks');
      expect(last30().tiles.waitingNow).toEqual({ count: 1, longestSeconds: 86_400 + 2 * 3600 - 60 });
    });

    it('does not count a thread that the owner marked complete or resting on the board; a board mark "needs help" keeps it', () => {
      const board = (id: string, override: string | null) => d.prepare('UPDATE terminals SET config = ? WHERE id = ?').run(JSON.stringify({ boardState: { override } }), id);
      for (const id of ['complete', 'resting', 'marked', 'cleared', 'badConfig']) { thread(id, id); ask(id, at(1), null); asksNow(id); }
      board('complete', 'complete');
      board('resting', 'resting');
      board('marked', 'needs_help');
      board('cleared', null);
      d.prepare("UPDATE terminals SET config = '{not json' WHERE id = 'badConfig'").run();
      expect(last30().tiles.waitingNow.count).toBe(3);
      // The status of the thread is the truth: a board mark "needs help" does not make a thread wait when its status does not.
      terminalsDb.updateStatus(d, 'marked', 'waiting');
      expect(last30().tiles.waitingNow.count).toBe(2);
    });

    it('does not count a thread with a later turn, or with an open turn, also when its status says that it asks', () => {
      thread('later', 'A'); thread('open', 'B'); thread('done', 'C');
      ask('later', at(2), 600);
      ask('open', at(2), null);
      turn({ terminalId: 'open', at: at(1), outcome: null });
      turn({ terminalId: 'done', at: at(1) });
      asksNow('later', 'open', 'done');
      expect(last30().tiles.waitingNow).toEqual({ count: 0, longestSeconds: null });
    });

    it('reads all time, not the range, and gives the longest wait', () => {
      thread('recent', 'A'); thread('longAgo', 'B');
      ask('recent', at(1), null);
      ask('longAgo', at(100), null);
      asksNow('recent', 'longAgo');
      const o = last30();
      expect(o.tiles.waitingNow).toEqual({ count: 2, longestSeconds: 100 * 86_400 + 2 * 3600 - 60 });
      expect(o.tiles.active.value).toBe(1);
      // A range with no thread: the tile is about now, and it is still there.
      const empty = threads(d, { from: at(0, '11:00') }, NOW);
      expect(empty.total).toBe(0);
      expect(empty.tiles.waitingNow).toEqual({ count: 2, longestSeconds: 100 * 86_400 + 2 * 3600 - 60 });
    });

    it('applies the project and the provider filters', () => {
      thread('p1', 'A'); thread('p2', 'B', 'proj2');
      turn({ terminalId: 'p1', at: at(1), outcome: 'needs_help', projectId: 'proj1', provider: 'claude-code' });
      turn({ terminalId: 'p2', at: at(3), outcome: 'needs_help', projectId: 'proj2', provider: 'codex' });
      asksNow('p1', 'p2');
      expect(last30().tiles.waitingNow.count).toBe(2);
      expect(last30({ projectId: 'proj2' }).tiles.waitingNow).toEqual({ count: 1, longestSeconds: 3 * 86_400 + 2 * 3600 - 60 });
      expect(last30({ provider: 'claude-code' }).tiles.waitingNow.count).toBe(1);
      expect(last30({ provider: 'grok' }).tiles.waitingNow).toEqual({ count: 0, longestSeconds: null });
    });

    // The owner cannot answer a thread that is archived or gone: it does not wait for the owner.
    it('does not count a thread that is archived or gone', () => {
      thread('arch', 'Old');
      ask('arch', at(2), null);
      asksNow('arch');
      terminalsDb.archive(d, 'arch');
      ask('gone', at(2), null);
      expect(last30().tiles.waitingNow).toEqual({ count: 0, longestSeconds: null });
      // The thread comes back from the archive: it waits again.
      d.prepare("UPDATE terminals SET archived_at = NULL, status = 'needs_input' WHERE id = 'arch'").run();
      expect(last30().tiles.waitingNow.count).toBe(1);
    });
  });
});

describe('threads: asked and the waits', () => {
  it('uses the wait rule of the Overview: the same waits for the same ledger', () => {
    for (let i = 0; i < 12; i++) ask('a', at(10, `${String(i).padStart(2, '0')}:00`), 30 + i * 10);
    for (let i = 0; i < 10; i++) ask('b', at(9, `${String(i).padStart(2, '0')}:00`), 400 + i);
    const o = last30();
    const waits = overview(d, { from: FROM }, NOW).insights.find((i) => i.id === 'waits');
    expect(waits).toMatchObject({ count: 22 });
    expect(row(o, 'a').waits + row(o, 'b').waits).toBe(22);
    expect(row(o, 'a')).toMatchObject({ asked: 12, askedShare: 0.5, waits: 12, medianWaitSeconds: 85 }); // the mean of 80 and 90
    expect(row(o, 'b')).toMatchObject({ asked: 10, waits: 10, medianWaitSeconds: 405 });                // the mean of 404 and 405
  });

  it('a question with no next turn is not a wait yet; a wait longer than 3 days is not counted; an open turn ends a wait', () => {
    ask('none', at(5), null);
    ask('long', at(10), 4 * 86_400);
    turn({ terminalId: 'open', at: at(6), outcome: 'needs_help' });
    turn({ terminalId: 'open', at: plus(at(6), 60 + 45), outcome: null });
    const o = last30();
    expect(row(o, 'none')).toMatchObject({ asked: 1, waits: 0, medianWaitSeconds: null });
    expect(row(o, 'long')).toMatchObject({ asked: 1, waits: 0, medianWaitSeconds: null });
    expect(row(o, 'open')).toMatchObject({ turns: 1, asked: 1, waits: 1, medianWaitSeconds: 45 });
  });

  it('a wait belongs to the range of the turn that asked', () => {
    ask('before', plus(FROM, -600), 1200); // asked before `from`, answered in the range
    const o = last30();
    expect(row(o, 'before')).toMatchObject({ turns: 1, asked: 0, waits: 0, medianWaitSeconds: null });
  });
});

describe('threads: the cost', () => {
  it('is the blended cost: reported dollars first, the list estimate otherwise', () => {
    turn({ terminalId: 'estimated', at: at(3), input: 1_000_000 });
    turn({ terminalId: 'reported', at: at(3), input: 2_000_000, costUsd: 1.5 });
    turn({ terminalId: 'both', at: at(3), input: 500_000 });
    turn({ terminalId: 'both', at: at(2), costUsd: 0.25 });
    const o = last30();
    expect(row(o, 'estimated').costUsd).toBeCloseTo(price(1_000_000), 9);
    expect(row(o, 'estimated').costEstimatedUsd).toBeCloseTo(price(1_000_000), 9);
    expect(row(o, 'reported')).toMatchObject({ costUsd: 1.5, costEstimatedUsd: 0 });
    expect(row(o, 'both').costUsd).toBeCloseTo(0.25 + price(500_000), 9);
    expect(row(o, 'both').costEstimatedUsd).toBeCloseTo(price(500_000), 9);
    // The rows add up to the cost of the thread turns of the range.
    expect(o.rows.reduce((n, r) => n + (r.costUsd ?? 0), 0)).toBeCloseTo(summary(d, { from: FROM }).costUsd, 9);
  });

  it('is null ("no price") for a thread with tokens, no reported dollars and no list price', () => {
    turn({ terminalId: 'noPrice', at: at(3), model: MYSTERY, input: 5000 });
    turn({ terminalId: 'noTokens', at: at(3) });
    turn({ terminalId: 'reportedZero', at: at(3), model: MYSTERY, input: 5000, costUsd: 0 });
    turn({ terminalId: 'partly', at: at(3), model: MYSTERY, input: 5000 });
    turn({ terminalId: 'partly', at: at(2), costUsd: 0.4 });
    const o = last30();
    expect(row(o, 'noPrice')).toMatchObject({ costUsd: null, costEstimatedUsd: 0 });
    expect(row(o, 'noTokens')).toMatchObject({ costUsd: 0, costEstimatedUsd: 0 });
    expect(row(o, 'reportedZero')).toMatchObject({ costUsd: 0, costEstimatedUsd: 0 });
    expect(row(o, 'partly')).toMatchObject({ costUsd: 0.4, costEstimatedUsd: 0 });
  });

  it('counts only the turns of the range', () => {
    turn({ terminalId: 'a', at: at(3), costUsd: 1 });
    turn({ terminalId: 'a', at: at(40), costUsd: 10 });
    expect(row(last30(), 'a').costUsd).toBe(1);
    expect(row(allTime(), 'a').costUsd).toBe(11);
  });

  it('topShare: the share of the cost that the 3 most expensive threads hold', () => {
    turn({ terminalId: 'a', at: at(3), costUsd: 50 });
    turn({ terminalId: 'b', at: at(3), costUsd: 30 });
    turn({ terminalId: 'c', at: at(3), costUsd: 15 });
    turn({ terminalId: 'e', at: at(3), costUsd: 5 });
    turn({ terminalId: 'noPrice', at: at(3), model: MYSTERY, input: 5000 });
    expect(last30().topShare).toEqual({ threads: 3, share: 0.95 });
    // The total is the cost of the range, every surface: $100 of Chat is not a cost of a thread, and it is in the total.
    chat(at(3), { reportedCostUsd: 100 });
    const o = last30();
    expect(o.topShare).toEqual({ threads: 3, share: 0.475 });
    // It does not follow the page or the order of the list.
    expect(last30({ sort: 'lastAt', limit: 1 }).topShare).toEqual({ threads: 3, share: 0.475 });
  });

  it('topShare: fewer than 3 threads, and a range with no cost', () => {
    turn({ terminalId: 'a', at: at(3), costUsd: 3 });
    turn({ terminalId: 'b', at: at(3), costUsd: 1 });
    expect(last30().topShare).toEqual({ threads: 2, share: 1 });
    expect(last30({ provider: 'codex' }).topShare).toBeNull();
    turn({ terminalId: 'free', at: at(3), projectId: 'proj2' });
    expect(last30({ projectId: 'proj2' }).topShare).toBeNull();
  });
});

describe('threads: the order and the page', () => {
  /** Four threads with a different order for each sort. */
  function seed(): void {
    turn({ terminalId: 'a', at: at(10), seconds: 600, costUsd: 4 });
    ask('b', at(8), 500);
    turn({ terminalId: 'b', at: at(8, '12:00'), seconds: 60, costUsd: 1 });
    ask('c', at(6), 50);
    ask('c', at(6, '11:00'), 70);
    turn({ terminalId: 'c', at: at(2), seconds: 1000, costUsd: 9 });
    turn({ terminalId: 'dd', at: at(1), seconds: 10 });
  }

  it('the default order is the cost, the largest first', () => {
    seed();
    expect(ids(last30())).toEqual(['c', 'a', 'b', 'dd']);
    expect(ids(last30({ sort: 'cost' }))).toEqual(['c', 'a', 'b', 'dd']);
  });

  it('a thread with no price is after a thread that cost nothing', () => {
    seed();
    turn({ terminalId: 'noPrice', at: at(1, '11:00'), model: MYSTERY, input: 5000 });
    expect(ids(last30({ sort: 'cost' }))).toEqual(['c', 'a', 'b', 'dd', 'noPrice']);
  });

  it.each<[ThreadsSort, string[]]>([
    ['turns', ['c', 'b', 'dd', 'a']],        // a and dd have 1 turn: the newest thread first
    ['workSeconds', ['c', 'a', 'b', 'dd']],
    ['asked', ['c', 'b', 'dd', 'a']],
    ['waited', ['b', 'c', 'dd', 'a']],       // the median wait; a thread with no wait is last
    ['lastAt', ['dd', 'c', 'b', 'a']],
  ])('sort=%s is descending, and `lastAt` breaks a tie', (sort, order) => {
    seed();
    expect(ids(last30({ sort }))).toEqual(order);
  });

  it.each<ThreadsSort>(['cost', 'turns', 'workSeconds', 'asked', 'waited', 'lastAt'])('sort=%s: two threads with the same figures and the same instant are in the order of their ids', (sort) => {
    for (const terminalId of ['x2', 'x1', 'x3']) turn({ terminalId, at: at(3), costUsd: 1 });
    expect(ids(last30({ sort }))).toEqual(['x1', 'x2', 'x3']);
  });

  it('limit and offset give one page; `total` is the whole list', () => {
    for (let i = 0; i < 60; i++) turn({ terminalId: `t${String(i).padStart(3, '0')}`, at: plus(at(3), -i * 60) });
    const first = last30({ sort: 'lastAt' });
    expect(first.rows).toHaveLength(50); // the default limit
    expect(first.total).toBe(60);
    expect(first.rows[0].terminalId).toBe('t000');
    const page = last30({ sort: 'lastAt', limit: 4, offset: 50 });
    expect(ids(page)).toEqual(['t050', 't051', 't052', 't053']);
    expect(page.total).toBe(60);
    expect(page.tiles).toEqual(first.tiles);
    expect(last30({ sort: 'lastAt', limit: 10, offset: 55 }).rows).toHaveLength(5);
    expect(last30({ sort: 'lastAt', offset: 60 }).rows).toEqual([]);
  });

  it('the limit is 200 at most and 1 at least; an offset under 0 is 0', () => {
    for (let i = 0; i < 205; i++) turn({ terminalId: `t${String(i).padStart(3, '0')}`, at: plus(at(3), -i * 60) });
    expect(last30({ limit: 5000 }).rows).toHaveLength(200);
    expect(last30({ limit: 0 }).rows).toHaveLength(1);
    expect(last30({ limit: -3 }).rows).toHaveLength(1);
    expect(last30({ limit: Number.NaN }).rows).toHaveLength(50);
    expect(last30({ sort: 'lastAt', limit: 2, offset: -5 }).rows.map((r) => r.terminalId)).toEqual(['t000', 't001']);
    expect(last30({ limit: 5000 }).total).toBe(205);
  });
});

describe('thread: the turns of one thread', () => {
  it('is null for a thread that has no turn at all, and for an id of another surface', () => {
    chat(at(3));
    turn({ terminalId: 'assist:1', at: at(3), surface: 'assist' });
    expect(detail('nope')).toBeNull();
    expect(detail('chat')).toBeNull();
    expect(detail('assist:1')).toBeNull();
  });

  it('gives the row of the thread as the list gives it, and its share of the cost of the range', () => {
    thread('t1', 'Storefront rebuild');
    turn({ terminalId: 't1', at: at(5), seconds: 120, tools: ['Read'], costUsd: 3 });
    ask('t1', at(4), 100);
    turn({ terminalId: 't2', at: at(3), costUsd: 1 });
    chat(at(3), { reportedCostUsd: 100 });
    const o = detail('t1')!;
    expect(o.thread).toEqual(row(last30(), 't1'));
    expect(o.thread).toMatchObject({ label: 'Storefront rebuild', turns: 3, costUsd: 3, asked: 1, waits: 1, medianWaitSeconds: 100 });
    // Against the cost of the range, every surface: $3 + $1 of the threads, and $100 of Chat.
    expect(o.rangeShare).toBeCloseTo(3 / 104, 12);
    expect(detail('t2')!.rangeShare).toBeCloseTo(1 / 104, 12);
  });

  it('rangeShare is null when the range has no cost, and when the thread has no price', () => {
    turn({ terminalId: 'free', at: at(3) });
    expect(detail('free')!.rangeShare).toBeNull();
    turn({ terminalId: 'noPrice', at: at(3), model: MYSTERY, input: 5000 });
    turn({ terminalId: 'paid', at: at(3), costUsd: 2 });
    expect(detail('noPrice')!.rangeShare).toBeNull();
    expect(detail('free')!.rangeShare).toBe(0);
    expect(detail('paid')!.rangeShare).toBe(1);
  });

  it('gives the models of the thread, the one with the most tokens first', () => {
    turn({ terminalId: 't1', at: at(5), input: 1000 });
    turn({ terminalId: 't1', at: at(4), model: 'claude-sonnet-5', input: 9000 });
    turn({ terminalId: 't1', at: at(40), model: 'gpt-5-codex', input: 99_000 }); // not in the range
    turn({ terminalId: 't2', at: at(4), model: MYSTERY, input: 50_000 });
    expect(detail('t1')!.models).toEqual(['claude-sonnet-5', OPUS]);
    expect(threadDetail(d, 't1', {}, NOW)!.models).toEqual(['gpt-5-codex', 'claude-sonnet-5', OPUS]);
    turn({ terminalId: 'silent', at: at(3) });
    expect(detail('silent')!.models).toEqual([]);
  });

  it('gives the coverage of the turns of the thread: the rule of the summary', () => {
    turn({ terminalId: 't1', at: at(5), input: 1000 });
    turn({ terminalId: 't1', at: at(4, '09:00'), input: 1000, coverage: 'partial' });
    turn({ terminalId: 't1', at: at(4, '11:00'), coverage: 'missing' });
    turn({ terminalId: 't1', at: at(3), coverage: 'unsupported' });
    turn({ terminalId: 't1', at: at(40), coverage: 'missing' }); // not in the range
    turn({ terminalId: 't2', at: at(3), coverage: 'missing' });
    const o = detail('t1')!;
    expect(o.coverage).toEqual({ reported: 1, partial: 1, missing: 1, unsupported: 1 });
    expect(o.coverage).toEqual(summary(d, { from: FROM, terminalId: 't1' }).coverage);
  });

  it('gives one mark for each turn of the range, the oldest first, with its outcome and its length', () => {
    turn({ terminalId: 't1', at: at(6), seconds: 90, outcome: 'exit' });
    turn({ terminalId: 't1', at: at(2), seconds: 45, outcome: 'error' });
    turn({ terminalId: 't1', at: at(5), seconds: 30, outcome: 'needs_help' });
    turn({ terminalId: 't1', at: at(4), seconds: 20 });
    const cut = turn({ terminalId: 't1', at: at(3), outcome: 'interrupted', seconds: 0 });
    d.prepare('UPDATE usage_turns SET duration_ms = NULL WHERE id = ?').run(cut); // as the recorder writes an interrupted turn
    turn({ terminalId: 't1', at: at(1), seconds: 15, outcome: 'scheduled' });
    turn({ terminalId: 't1', at: at(40) });                         // not in the range
    turn({ terminalId: 't2', at: at(3) });                          // another thread
    turn({ terminalId: 't1', at: at(1, '11:00'), outcome: null });  // open: not a turn yet
    const o = detail('t1')!;
    expect(o.marks).toEqual([
      // By the one rule of the screen (queries.ts turnEnd): an `exit` is interrupted, and a `scheduled` end is finished.
      { startedAt: at(6), outcome: 'interrupted', seconds: 90 },
      { startedAt: at(5), outcome: 'asked', seconds: 30 },
      { startedAt: at(4), outcome: 'finished', seconds: 20 },
      { startedAt: at(3), outcome: 'interrupted', seconds: null },
      { startedAt: at(2), outcome: 'error', seconds: 45 },
      { startedAt: at(1), outcome: 'finished', seconds: 15 },
    ]);
    expect(o.marksTruncated).toBe(false);
    expect(o.thread.turns).toBe(6);
  });

  it('gives the newest 600 marks at most, and says when there are more', () => {
    turns(600, { terminalId: 'big', at: at(5, '00:00') });
    const full = detail('big')!;
    expect(full.marks).toHaveLength(600);
    expect(full.marksTruncated).toBe(false);
    turn({ terminalId: 'big', at: at(6) }); // one older turn
    const cut = detail('big')!;
    expect(cut.thread.turns).toBe(601);
    expect(cut.marks).toHaveLength(600);
    expect(cut.marksTruncated).toBe(true);
    expect(cut.marks[0].startedAt).toBe(at(5, '00:00'));
    expect(cut.marks[599].startedAt).toBe(plus(at(5, '00:00'), 599 * 60));
  });

  /*
   * Review C3. The detail read the cost of each thread of the range and a full summary; it now
   * reads the facts of its own thread, one total for the range, and its own turns. This test holds
   * the answers: the row of the list, the share against the cost of the range (every surface),
   * the models of top(), and the coverage of the summary of the thread. (It passed before the change also.)
   */
  it('the detail of a thread gives the answers of the list, of the cost of the range and of the summary of the thread', () => {
    thread('t1', 'One');
    thread('t3', 'Three', 'proj2');
    turn({ terminalId: 't1', at: at(5), seconds: 120, tools: ['Read', 'Bash'], input: 1_000_000 });
    turn({ terminalId: 't1', at: at(5, '11:00'), costUsd: 3, coverage: 'partial' });
    ask('t1', at(4), 100);
    turn({ terminalId: 't1', at: at(40), costUsd: 7 });                                  // before the range
    turn({ terminalId: 't2', at: at(3), costUsd: 1, coverage: 'missing' });
    turn({ terminalId: 't2', at: at(3, '11:00'), model: MYSTERY, input: 5000 });           // no price
    turn({ terminalId: 't3', at: at(2), projectId: 'proj2', provider: 'codex', input: 250_000, coverage: 'unsupported' });
    turn({ terminalId: 't3', at: at(2, '11:00'), projectId: 'proj1', provider: 'codex', costUsd: 0.5 });
    turn({ terminalId: 'noPrice', at: at(3), model: MYSTERY, input: 5000 });
    turn({ terminalId: 'sched', at: at(3), surface: 'scheduled', costUsd: 0.25 });
    chat(at(3), { reportedCostUsd: 10 });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: at(3), durationMs: 60_000, tokens: zero, reportedCostUsd: 2 });
    const FILTERS: ListExtra[] = [{}, { from: undefined }, { projectId: 'proj1' }, { projectId: 'proj2' }, { provider: 'codex' }, { from: at(4, '00:00'), to: at(2, '10:30') }];
    for (const filters of FILTERS) {
      const range = { from: FROM, ...filters };
      const list = threads(d, { ...range, limit: 200 }, NOW);
      const rangeUsd = blendedCostByThread(d, { ...range, to: range.to ?? NOW.toISOString() }).costUsd;
      for (const id of ['t1', 't2', 't3', 'noPrice', 'sched']) {
        const label = `${id} ${JSON.stringify(filters)}`;
        const one = threadDetail(d, id, range, NOW)!;
        const inList = row(list, id);
        if (inList) expect(one.thread, label).toEqual(inList);
        else expect(one.thread, label).toMatchObject({ terminalId: id, turns: 0, costUsd: 0, costEstimatedUsd: 0 });
        if (rangeUsd > 0 && one.thread.costUsd !== null) expect(one.rangeShare, label).toBeCloseTo(one.thread.costUsd / rangeUsd, 12);
        else expect(one.rangeShare, label).toBeNull();
        const own = { ...range, to: range.to ?? NOW.toISOString(), terminalId: id };
        expect(one.coverage, label).toEqual(summary(d, own).coverage);
        expect(one.models, label).toEqual(top(d, { ...own, dimension: 'model', limit: -1 }).map((model) => model.key).filter(Boolean));
        expect(one.marks.length, label).toBe(one.thread.turns);
      }
    }
    // Some of the figures, as numbers: the test above compares two answers of the daemon.
    const t1 = detail('t1')!;
    expect(t1.thread).toMatchObject({ turns: 4, toolCalls: 2, asked: 1, waits: 1 });
    expect(t1.thread.costUsd).toBeCloseTo(price(1_000_000) + 3, 9);
    expect(t1.coverage).toEqual({ reported: 3, partial: 1, missing: 0, unsupported: 0 });
    expect(detail('noPrice')!.thread.costUsd).toBeNull();
    expect(detail('noPrice')!.rangeShare).toBeNull();
    expect(detail('t2')!.coverage).toEqual({ reported: 1, partial: 0, missing: 1, unsupported: 0 });
    expect(detail('t3', { projectId: 'proj2' })!.coverage).toEqual({ reported: 1, partial: 0, missing: 0, unsupported: 0 });
  });

  it('reads the facts of the range ONE time, and makes no summary: the coverage comes from the turns of the thread', () => {
    turn({ terminalId: 't1', at: at(5), input: 1_000_000 });
    turn({ terminalId: 't2', at: at(3), costUsd: 1 });
    const prepare = d.prepare.bind(d);
    const statements: string[] = [];
    const spy = vi.spyOn(d, 'prepare').mockImplementation(((sql: string) => { statements.push(sql); return prepare(sql); }) as typeof d.prepare);
    try { detail('t1'); } finally { spy.mockRestore(); }
    // One read of the facts: the cost of the range, which also gives the cost of this thread. (The summary of the thread was a second one.)
    expect(statements.filter((sql) => /CROSS JOIN usage_facts/.test(sql))).toHaveLength(1);
    // No statement of summary(): the count of the turns by coverage, and the count of the threads.
    expect(statements.some((sql) => /GROUP BY \+surface, 2/.test(sql))).toBe(false);
    expect(statements.some((sql) => /COUNT\(DISTINCT CASE WHEN surface/.test(sql))).toBe(false);
    // The turns are read one time, for this thread only.
    expect(statements.filter((sql) => /FROM usage_turns WHERE \+surface IN/.test(sql) && /terminal_id = \?/.test(sql))).toHaveLength(1);
  });

  it('a thread with no turn in the range has an empty row, not an error', () => {
    thread('old', 'Old work', 'proj2');
    turn({ terminalId: 'old', at: at(40), projectId: 'proj2', provider: 'codex', costUsd: 2 });
    turn({ terminalId: 'now', at: at(3), costUsd: 1 });
    const o = detail('old')!;
    expect(o.thread).toEqual({
      terminalId: 'old', label: 'Old work', projectId: 'proj2', projectName: 'Project Two', provider: 'codex',
      costUsd: 0, costEstimatedUsd: 0, turns: 0, toolCalls: 0, workSeconds: 0, asked: 0, askedShare: 0, medianWaitSeconds: null, waits: 0,
      firstAt: null, lastAt: null, archived: false,
    });
    expect(o).toMatchObject({ rangeShare: 0, models: [], marks: [], marksTruncated: false, coverage: { reported: 0, partial: 0, missing: 0, unsupported: 0 } });
  });

  it('applies the project and the provider filters', () => {
    turn({ terminalId: 't1', at: at(3), projectId: 'proj1', provider: 'claude-code', costUsd: 1 });
    turn({ terminalId: 't1', at: at(2), projectId: 'proj2', provider: 'codex', costUsd: 4 });
    expect(detail('t1')!.thread).toMatchObject({ turns: 2, costUsd: 5 });
    expect(detail('t1', { projectId: 'proj2' })!.thread).toMatchObject({ turns: 1, costUsd: 4, provider: 'codex' });
    expect(detail('t1', { projectId: 'proj2' })!.marks).toHaveLength(1);
    expect(detail('t1', { provider: 'grok' })!.thread.turns).toBe(0);
  });
});
