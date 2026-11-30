import type Database from 'better-sqlite3';
import { THREAD_SURFACES_SQL } from '../db/usage.js';
import {
  COVERAGE_CODE_SQL, COVERAGE_KINDS, RECORD_TURN_SECONDS_SQL, TURN_END, TURN_END_CODE_SQL, TURN_SECONDS_SQL, WORK_CAP_SECONDS, WORK_SECONDS_SQL, blendedCostByThread,
  rangeInstant, top,
} from './queries.js';
import type {
  OverviewAnalytics, OverviewInsight, OverviewRecords, OverviewVersusKey,
} from './overview-types.js';

/*
 * The Overview view of the Analytics screen: GET /api/analytics/overview. One payload for each
 * refresh of the page.
 *
 * THE DEFINITIONS. They are the contract of the payload (overview-types.ts).
 *
 * - Thread turns: closed turns with `surface IN ('thread','scheduled')`. Unless a rule below says
 *   otherwise, a stat uses the thread turns that started in the range `[from, to)`, with the
 *   project and provider filters. No `from`: all time. `to` defaults to now.
 * - The surface set of each figure, by the one rule of `Range.surface` (queries.ts): no surface
 *   is the thread turns, and `surface: 'all'` is every surface.
 *     Thread turns: work, turns, threads, projects, asked, waits, the heatmap, peak concurrency,
 *     the records, and the insights `waits`, `asked`, `longestRun`, `busyHour`, `topTool`.
 *     Every surface (Chat, voice and plugin assist also): cost, and the active days (the active
 *     days of the headline, the streak, the calendar).
 *     Coverage is of the thread turns also: see below.
 *   The read of the turns in this module takes every surface, and marks the thread turns
 *   (`is_thread`); the loop then states which figure takes which turns.
 * - The compare period: the period of the same length that ends at `from`. With no `from` there
 *   is no compare period, and every `previous` is null.
 * - Work seconds: the sum of the turn lengths, each capped at 6 hours. A turn with no length
 *   counts 0. The rule is WORK_SECONDS_SQL (queries.ts): the `workSeconds` metric of `series()`.
 * - Days: the local days of the daemon, by SQLite's `localtime`, as in queries.ts (`series`,
 *   `records`). The hour and the weekday of a turn are local in the same way, and so are today
 *   and the days of the range. ONE clock: the clock of the Node process does not agree with
 *   SQLite for each zone (Africa/Casablanca: the Overview had 28 active days where `series()`
 *   had 27). The read of the turns takes the local time of each turn in one `localtime` call
 *   (LOCAL_SECONDS_SQL); overview-localtime.test.ts and overview-localtime-casablanca.test.ts
 *   hold the Overview to the days of `series()`.
 * - A wait for the owner: from the end of a thread turn with the outcome `needs_help` to the
 *   start of the next turn of the same thread (a turn that is still open also ends the wait).
 *   A question with no next turn is not a wait yet. A wait longer than 3 days is not counted.
 *   A wait belongs to the range of the turn that asked.
 * - Peak concurrency: the largest number of thread turns that were open at the same instant,
 *   the length of each turn capped at 6 hours, with the instant of the first peak. A turn is open
 *   from its start to its end, the end not included.
 * - An active day: a local day with at least one closed turn of ANY surface that passes the
 *   project and provider filters. The headline, the streak and the calendar use this ONE day set:
 *     Active days: the active days of the range.
 *     Streak: consecutive active days over all time (not the range). Current streak: the run
 *       that ends today or yesterday, else 0. Best streak: the longest run.
 *     The calendar: see below. A day of the calendar has a count when it is an active day.
 *   The record `bestStreak` is of all time with NO filter, as each record is: under a filter it
 *   can differ from the best streak of the headline.
 * - Cost: the blended rule of `summary()` (queries.ts blendedCostByThread): the dollars that the
 *   harness reported first, the list estimate otherwise, for every surface.
 * - The heatmap: thread turns that started in the 90 days before `to` (not the range), by local
 *   weekday (Sunday first) and local hour, with the filters.
 * - The calendar: the closed turns of every surface for each local day of 26 whole weeks, with
 *   the filters: the rows that make an active day. The last week is the current week (of now,
 *   not of `to`).
 * - Coverage: the thread turns of the range by their usage coverage. The rule is the rule of
 *   `summary().coverage` (queries.ts COVERAGE_SQL, read here as a code), so the header chip of
 *   the Overview view and the coverage strip of the Usage view show one number.
 * - Records: thread turns of all time. The filters and the range do not apply.
 *     busiestDay: the local day with the most turns (two days with the same number: the later day).
 *     longestThread: the thread with the most turns; `days` counts the local days from its first
 *       turn to its last turn, both included.
 *     longestTurnSeconds: the rule of `records()` (RECORD_TURN_SECONDS_SQL): a turn that reported
 *       usage and ended `idle`, `needs_help` or `scheduled`.
 *     mostToolsInTurn, toolCalls: the tool calls of one turn, and of all turns.
 *
 * THE INSIGHTS. The daemon selects them; the web writes the sentences. Each candidate has a
 * threshold and a score. A candidate under its threshold is never shown. The 4 candidates with
 * the highest score are shown, the highest first; two equal scores keep the order of this list.
 *
 * The score is `tier + size`. `size` is a share or a change, from 0 to 1. The tier puts the facts
 * about the owner's attention (4) before the facts about the work (2) and the plain facts (0), so
 * a candidate of a lower tier is shown only when a higher one is under its threshold.
 *
 * - `waits` (tier 4). Threshold: 20 waits in the range. Size: the wait that 1 in 10 is longer
 *   than (`p90Seconds`) against one hour, at most 1. The median of an even number of waits is
 *   the mean of the two middle waits; `p90Seconds` is the nearest-rank 90th percentile.
 * - `asked` (tier 4). Threshold: 20 thread turns in the range AND in the compare period, and a
 *   change of the share of 2 percentage points or more. Size: the change against the larger of
 *   the two shares.
 * - `longestRun` (tier 2): the longest thread turn of the range that finished (`idle` or
 *   `scheduled`: the rule of queries.ts turnEnd), with one tool call or more and a length of at
 *   most 6 hours. Threshold: 20 minutes. Size: its length against 6 hours.
 * - `costShare` (tier 2): the thread with the largest blended cost in the range. Threshold: a
 *   total (every surface) of $1 or more and a share of 25% or more. Size: the share.
 * - `busyHour` (tier 0): the local hour with the most thread turns in the range (the earliest of
 *   two equal hours), and the share of turns that start outside 08:00 to 18:00. Threshold: 50
 *   turns. Size: the share of the busiest hour.
 * - `topTool` (tier 0): the most used tool of the thread turns of the range (facts of kind `tool`
 *   with a `tool_name`; the rule of `top()`). Threshold: 50 calls with a name. Size: its share.
 *
 * SPEED. This runs on each refresh, and it is synchronous. It reads the turns one time into
 * memory (one row for each turn: the records and the streak need all of them), the facts one
 * time for the cost of the range and one time for the compare period, and the names of the tools
 * one time, from their side table (db/telemetry.ts initFactTools). The names are for `topTool`
 * only: they are not read when four candidates of a higher tier are in (a range with a compare
 * period; all time has no `asked` candidate, so it always reads them). The limit is 40 ms on the
 * generated ledger of scripts/bench-analytics-summary.mjs, which gives the times.
 */

const DAY_MS = 86_400_000;
const WAIT_LIMIT_SECONDS = 3 * 86_400;
const HEATMAP_DAYS = 90;
const CALENDAR_WEEKS = 26;
const MAX_INSIGHTS = 4;
const THRESHOLD = { waits: 20, askedTurns: 20, askedChange: 0.02, runSeconds: 20 * 60, costUsd: 1, costShare: 0.25, busyTurns: 50, toolCalls: 50 };
const TIER = { attention: 4, work: 2, fact: 0 };
/** The two ends that a figure reads, by the one rule of the screen (queries.ts turnEnd): a turn that asked the owner, and a turn that finished. */
const OUTCOME = { asked: TURN_END.asked, finished: TURN_END.finished };
/** The working day of the `busyHour` insight: 08:00 to 18:00, the end not included. */
const WORKDAY = { start: 8, end: 18 };

/** The filters of the route: the same ones as the other analytics routes. */
export interface OverviewQuery { from?: string; to?: string; projectId?: string; provider?: string }

/**
 * The local time of an instant, by SQLite's `localtime`: the seconds from 1970-01-01 00:00 to the
 * date and the time that the clock of the daemon shows, with no zone left in it. ONE `localtime`
 * call gives the local day (a count of days), the weekday and the hour: see `localParts`.
 * It is the clock of `date(started_at, 'localtime')` in queries.ts.
 */
const localSecondsSql = (instant: string): string => `CAST(strftime('%s', ${instant}, 'localtime') AS INTEGER)`;
/** The local day (a count of days: 0 is 1970-01-01), the weekday (0 is Sunday) and the hour of a local time in seconds. */
function localParts(localSeconds: number): { day: number; weekday: number; hour: number } {
  const day = Math.floor(localSeconds / 86_400);
  // 1970-01-01 was a Thursday.
  return { day, weekday: (((day + 4) % 7) + 7) % 7, hour: Math.floor((localSeconds - day * 86_400) / 3600) };
}
/** A count of days as 'YYYY-MM-DD'. Calendar arithmetic only: no zone is read. */
const dayString = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** The figures of the thread turns of one period. */
interface Period { turns: number; asked: number; tools: number; work: number; threads: Set<string> }
const newPeriod = (): Period => ({ turns: 0, asked: 0, tools: 0, work: 0, threads: new Set() });

/**
 * The largest number of turns open at one instant, and the first instant of it. `starts` and
 * `ends` are the two ends of each turn in milliseconds, in any order. A turn that ends at an
 * instant is not open at that instant.
 */
function peakOf(starts: number[], ends: number[]): { value: number; at: number | null } {
  const s = Float64Array.from(starts).sort();
  const e = Float64Array.from(ends).sort();
  let value = 0;
  let at: number | null = null;
  for (let i = 0, j = 0; i < s.length; i++) {
    while (j < e.length && e[j] <= s[i]) j++;
    if (i + 1 - j > value) { value = i + 1 - j; at = s[i]; }
  }
  return { value, at };
}

/**
 * The compare period of a range: the period of the same length that ends at `from`. null with
 * no `from`, and for a range that has no length.
 */
export function comparePeriod(from: string | null, to: string): { from: string; to: string } | null {
  if (from === null) return null;
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  return toMs > fromMs ? { from: new Date(fromMs - (toMs - fromMs)).toISOString(), to: from } : null;
}

/**
 * One turn of a thread, for the wait rule. `start`: its start in milliseconds. `askedUntil`: the
 * end of a turn that ended `needs_help`, else null. `asks`: the turn asked the owner and it is a
 * turn of the range (its `askedUntil` is then not null).
 */
export interface WaitTurn { start: number; askedUntil: string | null; asks: boolean }

/**
 * The waits for the owner of one thread, in seconds, in the order of time: the wait rule at the
 * top of this module. `list` holds EVERY thread turn of the thread, closed or open, in any order
 * (the next turn of a question can be out of the range, or open); it is sorted in place.
 * analytics/threads.ts reads the same rule for each row of the Threads view.
 */
export function waitsOfThread(list: WaitTurn[]): number[] {
  const waits: number[] = [];
  list.sort((a, b) => a.start - b.start);
  for (let i = 0; i + 1 < list.length; i++) {
    if (!list[i].asks) continue;
    const wait = Math.max(0, (list[i + 1].start - Date.parse(list[i].askedUntil!)) / 1000);
    if (wait <= WAIT_LIMIT_SECONDS) waits.push(wait);
  }
  return waits;
}

/** The lengths of the runs of consecutive days. `days`: a set of day counts. */
function streaks(days: Set<number>, today: number): { current: number; best: number } {
  const sorted = [...days].sort((a, b) => a - b);
  let best = 0;
  let current = 0;
  let run = 0;
  for (let i = 0; i < sorted.length; i++) {
    run = i > 0 && sorted[i] === sorted[i - 1] + 1 ? run + 1 : 1;
    if (run > best) best = run;
    if (sorted[i] === today || sorted[i] === today - 1) current = run;
  }
  return { current, best };
}

export function overview(db: Database.Database, query: OverviewQuery, now: Date = new Date()): OverviewAnalytics {
  const nowIso = now.toISOString();
  // A bound that is not an instant is no bound (queries.ts rangeInstant): the route refuses it, and a direct call does not throw.
  const from = rangeInstant(query.from);
  const to = rangeInstant(query.to) ?? nowIso;
  const fromMs = from === null ? NaN : Date.parse(from);
  const toMs = Date.parse(to);
  const compare = comparePeriod(from, to);
  const heatFrom = Number.isFinite(toMs) ? new Date(toMs - HEATMAP_DAYS * DAY_MS).toISOString() : null;

  // The local days of now and of the two ends of the range, by the clock of the read below. The last instant of the range is 1 ms before `to`.
  const localOf = db.prepare(`SELECT ${localSecondsSql('?')}`).pluck();
  const partsOf = (instant: string) => localParts(localOf.get(instant) as number);
  const { day: today, weekday: todayWeekday } = partsOf(nowIso);
  const rangeDays = from !== null ? Math.max(0, partsOf(new Date(toMs - 1).toISOString()).day - partsOf(from).day + 1) : null;
  const calendarStart = today - todayWeekday - (CALENDAR_WEEKS - 1) * 7;
  const calendar: number[] = Array(CALENDAR_WEEKS * 7).fill(0);
  const heatmap: number[][] = Array.from({ length: 7 }, () => Array(24).fill(0));

  const range = newPeriod();
  const previous = newPeriod();
  const projects = new Set<string>();
  const activeDays = new Set<number>();
  const hours: number[] = Array(24).fill(0);
  /** The thread turns of the range by coverage: the index is the code of COVERAGE_CODE_SQL. */
  const covered: number[] = COVERAGE_KINDS.map(() => 0);
  const rangeStarts: number[] = [];
  const rangeEnds: number[] = [];
  let run: { ms: number; tools: number; terminalId: string; provider: string; startedAt: string } | null = null;

  // All time, no filter: the days of the record `bestStreak`.
  const everyDay = new Set<number>();
  // All time, with the filters: the active days of the streak of the headline. With no filter they are `everyDay`.
  const hasFilter = Boolean(query.projectId) || Boolean(query.provider);
  const passingDays = hasFilter ? new Set<number>() : everyDay;
  const allStarts: number[] = [];
  const allEnds: number[] = [];
  const turnsByDay = new Map<number, number>();
  const threads = new Map<string, { turns: number; first: number; last: number; list: WaitTurn[] }>();
  const all = { work: 0, tools: 0, mostTools: 0, longest: 0 };
  let sameSet = true; // each thread turn of all time is also a turn of the range: one peak serves the two figures

  /*
   * The ONE read of the turns: each turn of each surface, closed or open. `is_thread` states the
   * thread surfaces here, and the loop below states which figure takes which surface.
   * A text column costs more than a number for each row, so the outcome is a code, and the end
   * instant comes only for a turn that asked (the one use of it is the start of a wait).
   */
  const rows = db.prepare(`SELECT terminal_id, project_id, provider, started_at, ended_at IS NOT NULL AS closed,
      ${TURN_END_CODE_SQL} AS outcome,
      CASE WHEN outcome = 'needs_help' THEN ended_at END AS asked_until, tool_calls,
      surface IN ${THREAD_SURFACES_SQL} AS is_thread,
      ${TURN_SECONDS_SQL} AS seconds, ${WORK_SECONDS_SQL} AS work, ${RECORD_TURN_SECONDS_SQL} AS record,
      ${COVERAGE_CODE_SQL} AS coverage, ${localSecondsSql('started_at')} AS local_seconds
    FROM usage_turns`).raw().all() as
    [string, string, string, string, number, number, string | null, number, number, number | null, number | null, number | null, number | null, number | null][];

  for (const [terminalId, projectId, provider, startedAt, closed, outcome, askedUntil, tools, isThread, seconds, workSeconds, record, coverage, localSeconds] of rows) {
    // The ledger writes each instant as an ISO string in UTC.
    const start = Date.parse(startedAt);
    const passes = (!query.projectId || projectId === query.projectId) && (!query.provider || provider === query.provider);
    const inRange = closed === 1 && passes && (from === null || startedAt >= from) && startedAt < to;

    // The turns of each thread in the order of time, for the waits. An open turn is the answer to a question.
    let thread = isThread ? threads.get(terminalId) : undefined;
    if (isThread && Number.isFinite(start)) {
      if (!thread) { thread = { turns: 0, first: Infinity, last: -Infinity, list: [] }; threads.set(terminalId, thread); }
      thread.list.push({ start, askedUntil, asks: Boolean(inRange) && outcome === OUTCOME.asked && askedUntil !== null });
    }
    if (!closed || !Number.isFinite(start) || localSeconds === null) continue;

    const { day, weekday, hour } = localParts(localSeconds);

    // Every surface: the active days. One day set for the streak (all time), the active days of the range, and the calendar.
    everyDay.add(day);
    if (passes) {
      if (hasFilter) passingDays.add(day);   // with no filter the two are one set
      if (inRange) activeDays.add(day);
      if (day >= calendarStart && day < calendarStart + calendar.length) calendar[day - calendarStart] += 1;
    }
    if (!isThread) continue;

    // Thread turns from here on.
    const work = workSeconds ?? 0;
    const end = start + Math.round(work * 1000);
    all.work += work;
    all.tools += tools;
    if (tools > all.mostTools) all.mostTools = tools;
    if (record !== null && record > all.longest) all.longest = record;
    turnsByDay.set(day, (turnsByDay.get(day) ?? 0) + 1);
    if (thread) {
      thread.turns += 1;
      if (day < thread.first) thread.first = day;
      if (day > thread.last) thread.last = day;
    }
    allStarts.push(start);
    allEnds.push(end);

    if (!inRange) sameSet = false;
    if (passes && heatFrom !== null && startedAt >= heatFrom && startedAt < to) heatmap[weekday][hour] += 1;
    const period = inRange ? range : passes && compare && startedAt >= compare.from && startedAt < compare.to ? previous : null;
    if (!period) continue;
    period.turns += 1;
    period.tools += tools;
    period.work += work;
    period.threads.add(terminalId);
    if (outcome === OUTCOME.asked) period.asked += 1;
    if (period !== range) continue;

    projects.add(projectId);
    hours[hour] += 1;
    if (coverage !== null) covered[coverage] += 1;
    rangeStarts.push(start);
    rangeEnds.push(end);
    // The longest run: a length of exactly 6 hours is in (the length is a float: compare whole milliseconds).
    const ms = seconds === null ? -1 : Math.round(seconds * 1000);
    if (outcome === OUTCOME.finished && tools >= 1 && ms >= 0 && ms <= WORK_CAP_SECONDS * 1000
      && (!run || ms > run.ms || (ms === run.ms && startedAt < run.startedAt))) run = { ms, tools, terminalId, provider, startedAt };
  }

  // The waits of the range, and the thread with the most turns of all time.
  const waits: number[] = [];
  const waitsByThread = new Map<string, number>();
  let longestThread: { terminalId: string; turns: number; first: number; last: number } | null = null;
  for (const [terminalId, thread] of threads) {
    if (thread.turns > 0 && (!longestThread || thread.turns > longestThread.turns || (thread.turns === longestThread.turns && terminalId < longestThread.terminalId))) {
      longestThread = { terminalId, turns: thread.turns, first: thread.first, last: thread.last };
    }
    if (!thread.list.some((t) => t.asks)) continue;
    const own = waitsOfThread(thread.list);
    for (const wait of own) waits.push(wait);
    if (own.length > 0) waitsByThread.set(terminalId, own.length);
  }

  const label = db.prepare('SELECT label FROM terminals WHERE id = ?').pluck();
  const labelOf = (terminalId: string): string => (label.get(terminalId) as string | null | undefined) || terminalId;

  // Cost: every surface. blendedCostByThread asks for `surface: 'all'` itself.
  const filters = { projectId: query.projectId, provider: query.provider };
  const cost = blendedCostByThread(db, { from: from ?? undefined, to, ...filters });
  const previousCost = compare ? blendedCostByThread(db, { ...compare, ...filters }).costUsd : null;

  const rangePeak = peakOf(rangeStarts, rangeEnds);
  const allPeak = sameSet ? rangePeak : peakOf(allStarts, allEnds);
  const streak = streaks(passingDays, today);
  const recordStreak = hasFilter ? streaks(everyDay, today).best : streak.best;

  let busiestDay: OverviewRecords['busiestDay'] = null;
  for (const [n, count] of turnsByDay) {
    if (!busiestDay || count > busiestDay.turns || (count === busiestDay.turns && dayString(n) > busiestDay.day)) busiestDay = { day: dayString(n), turns: count };
  }

  // ── The insights ────────────────────────────────────────────────────────────────────────────
  const candidates: OverviewInsight[] = [];

  if (waits.length >= THRESHOLD.waits) {
    waits.sort((a, b) => a - b);
    const mid = waits.length >> 1;
    const median = waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2;
    const p90 = waits[Math.ceil(waits.length * 0.9) - 1];
    let topThread: { terminalId: string; waits: number } | null = null;
    for (const [terminalId, count] of waitsByThread) {
      if (!topThread || count > topThread.waits || (count === topThread.waits && terminalId < topThread.terminalId)) topThread = { terminalId, waits: count };
    }
    candidates.push({
      id: 'waits', score: TIER.attention + Math.min(1, p90 / 3600), count: waits.length,
      medianSeconds: Math.round(median), p90Seconds: Math.round(p90),
      topThread: topThread ? { terminalId: topThread.terminalId, label: labelOf(topThread.terminalId), waits: topThread.waits } : null,
    });
  }

  const share = range.turns > 0 ? range.asked / range.turns : null;
  const previousShare = compare && previous.turns > 0 ? previous.asked / previous.turns : null;
  if (share !== null && previousShare !== null && range.turns >= THRESHOLD.askedTurns && previous.turns >= THRESHOLD.askedTurns
    && Math.abs(share - previousShare) >= THRESHOLD.askedChange) {
    candidates.push({
      id: 'asked', score: TIER.attention + Math.abs(share - previousShare) / Math.max(share, previousShare),
      share, previousShare, asked: range.asked, turns: range.turns,
    });
  }

  if (run && run.ms >= THRESHOLD.runSeconds * 1000) {
    candidates.push({
      id: 'longestRun', score: TIER.work + run.ms / (WORK_CAP_SECONDS * 1000), seconds: Math.round(run.ms / 1000), toolCalls: run.tools,
      terminalId: run.terminalId, label: labelOf(run.terminalId), provider: run.provider, startedAt: run.startedAt,
    });
  }

  let first: { terminalId: string; usd: number } | null = null;
  let second: { terminalId: string; usd: number } | null = null;
  for (const [terminalId, usd] of [...cost.byThread].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 2)) {
    if (!first) first = { terminalId, usd }; else second = { terminalId, usd };
  }
  if (first && cost.costUsd >= THRESHOLD.costUsd && first.usd / cost.costUsd >= THRESHOLD.costShare) {
    candidates.push({
      id: 'costShare', score: TIER.work + Math.min(1, first.usd / cost.costUsd), share: first.usd / cost.costUsd, costUsd: first.usd, totalUsd: cost.costUsd,
      terminalId: first.terminalId, label: labelOf(first.terminalId), nextShare: second ? second.usd / cost.costUsd : null,
    });
  }

  if (range.turns >= THRESHOLD.busyTurns) {
    let busiest = 0;
    let outside = 0;
    for (let h = 0; h < 24; h++) {
      if (hours[h] > hours[busiest]) busiest = h;
      if (h < WORKDAY.start || h >= WORKDAY.end) outside += hours[h];
    }
    candidates.push({ id: 'busyHour', score: TIER.fact + hours[busiest] / range.turns, hour: busiest, share: hours[busiest] / range.turns, outsideShare: outside / range.turns });
  }

  // The tools of the thread turns, by name: every name (LIMIT -1 is no limit), the most used one first.
  // The range has no `surface`: by the rule of `Range.surface` that is the thread turns.
  // When four candidates of a higher tier are in, no plain fact can be shown, and the names are not read.
  const full = candidates.filter((c) => c.score >= TIER.work).length >= MAX_INSIGHTS;
  const tools = full ? [] : top(db, { from: from ?? undefined, to, ...filters, dimension: 'tool', limit: -1 });
  const namedCalls = tools.reduce((n, row) => n + row.value, 0);
  if (namedCalls >= THRESHOLD.toolCalls) {
    candidates.push({ id: 'topTool', score: TIER.fact + tools[0].value / namedCalls, name: tools[0].key, calls: tools[0].value, share: tools[0].value / namedCalls, totalCalls: namedCalls });
  }

  // The highest score first. The sort is stable: two equal scores keep the order of the list above.
  const insights = [...candidates].sort((a, b) => b.score - a.score).slice(0, MAX_INSIGHTS);

  const versus = (key: OverviewVersusKey, value: number, before: number) => ({ key, value, previous: compare ? before : null });
  const workSeconds = Math.round(range.work);
  return {
    range: { from, to, days: rangeDays },
    compare,
    headline: {
      workSeconds, activeDays: activeDays.size, rangeDays, currentStreak: streak.current, bestStreak: streak.best,
      turns: range.turns, threads: range.threads.size, projects: projects.size,
    },
    tiles: {
      work: { value: workSeconds, previous: compare ? Math.round(previous.work) : null },
      cost: { value: cost.costUsd, estimatedUsd: cost.costEstimatedUsd, previous: previousCost },
      asked: { share, previousShare, asked: range.asked, turns: range.turns },
      peak: { value: rangePeak.value, at: rangePeak.at === null ? null : new Date(rangePeak.at).toISOString() },
    },
    versus: [
      versus('workSeconds', workSeconds, Math.round(previous.work)),
      versus('threads', range.threads.size, previous.threads.size),
      versus('toolCalls', range.tools, previous.tools),
      versus('turns', range.turns, previous.turns),
      versus('asked', range.asked, previous.asked),
    ],
    heatmap,
    calendar: { start: dayString(calendarStart), values: calendar },
    records: {
      busiestDay,
      longestThread: longestThread
        ? { terminalId: longestThread.terminalId, label: labelOf(longestThread.terminalId), turns: longestThread.turns, days: longestThread.last - longestThread.first + 1 }
        : null,
      longestTurnSeconds: Math.round(all.longest),
      mostToolsInTurn: all.mostTools,
      bestStreak: recordStreak,
      peakConcurrency: allPeak.value,
      workSeconds: Math.round(all.work),
      toolCalls: all.tools,
    },
    insights,
    coverage: Object.fromEntries(COVERAGE_KINDS.map((kind, code) => [kind, covered[code]])) as OverviewAnalytics['coverage'],
  };
}
