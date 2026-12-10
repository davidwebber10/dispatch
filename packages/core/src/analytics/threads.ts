import type Database from 'better-sqlite3';
import { THREAD_SURFACES_SQL } from '../db/usage.js';
import {
  COVERAGE_CODE_SQL, COVERAGE_KINDS, TURN_END, TURN_END_CODE_SQL, TURN_ENDS, TURN_SECONDS_SQL, WORK_SECONDS_SQL, blendedCostByThread, rangeInstant, top,
} from './queries.js';
import { comparePeriod, waitsOfThread, type WaitTurn } from './overview.js';
import type { ThreadAnalytics, ThreadMark, ThreadMarkOutcome, ThreadRow, ThreadsAnalytics, ThreadsSort } from './threads-types.js';

/*
 * The Threads view of the Analytics screen: "Where did it go?". Two payloads (threads-types.ts):
 *   GET /api/analytics/threads              one row for each thread of the range, and four tiles
 *   GET /api/analytics/threads/:terminalId  one thread: its row, its turns as marks, its facts
 *
 * THE DEFINITIONS. They are the contract of the payloads.
 *
 * - Thread turns: closed turns with `surface IN ('thread','scheduled')`. A turn of Chat, voice or a
 *   plugin has no thread: it is in no row and in no figure of this module. Unless a rule below
 *   says otherwise, a figure uses the thread turns that started in the range `[from, to)`, with
 *   the project and provider filters. No `from`: all time. `to` defaults to now.
 * - The compare period: the rule of the Overview (overview.ts comparePeriod).
 * - A row: one thread with a turn in the range.
 *     turns, toolCalls: the turns of the range, and their tool calls.
 *     workSeconds: the rule of WORK_SECONDS_SQL (queries.ts): each turn capped at 6 hours.
 *     asked: the turns that ended `needs_help`. askedShare: `asked` against `turns`.
 *     waits, medianWaitSeconds: the wait rule of the Overview (overview.ts waitsOfThread), for the
 *       questions that the thread asked in the range. The median of an even number of waits is
 *       the mean of the two middle waits.
 *     costUsd: the blended rule of `summary()` (queries.ts blendedCostByThread): the dollars that
 *       the harness reported first, the list estimate otherwise. null ("no price"): the cost is 0
 *       and the thread holds tokens with no reported dollars for a model with no list price.
 *     costEstimatedUsd: the part of `costUsd` that is a list estimate.
 *     projectId, provider: those of the newest turn of the thread in the range.
 *     label, projectName: from `terminals` and `sessions`; the id when the row is gone.
 *     archived: the thread is archived (`terminals.archived_at`) or gone.
 * - The order: each sort is descending. `cost`: a thread with no price is after a thread that
 *   cost nothing. `asked`: the number of questions. `waited`: the median wait; a thread with no
 *   wait is last. Two equal threads: the newest `lastAt` first, then the thread id in rising order.
 * - The page: `limit` (50; from 1 to 200) and `offset`. `total` is the length of the whole list.
 * - The tiles.
 *     active: the threads of the range; `previous`: those of the compare period.
 *     started: the active threads whose first thread turn of all time (closed or open, any
 *       project and provider) is not before `from`. continued: the other active threads.
 *     median: the median of the turns of the active threads, and the median of their work
 *       seconds. An even number of threads: the mean of the two middle values.
 *     waitingNow: the threads that wait for the owner at this instant. ALL TIME (it is about
 *       now, not about the range), with the project and provider filters. A thread waits when
 *         (a) its newest thread turn is closed and ended `needs_help` (so it has no later turn),
 *             and it has no open turn; and
 *         (b) the app shows it as a question for the owner NOW: the thread exists, it is not
 *             archived, its status is `needs_input`, and the owner did not mark it `complete` or
 *             `resting` on the board.
 *       The status is the source of truth of the app for "needs you": `terminals.status`, the
 *       mirror of the status that StatusService committed (status/service.ts), which the project
 *       marks and the "is asking a question" alerts read. The board mark is
 *       `config.boardState.override` (routes/terminals.ts, POST /terminals/:id/board). With (a)
 *       alone, a question of last month counted for all time, and so did a thread that the owner
 *       marked complete. `longestSeconds`: from the end of that turn to now, the longest one.
 * - topShare: the cost of the most expensive threads of the range (3 at most) against the cost of
 *   the range: the blended dollars of EVERY surface, the Cost tile of the screen (a cost figure
 *   always holds every surface). The dollars of Chat, voice and plugins are in the total only.
 * - providers: each provider that has a thread turn, all time, with no filter.
 * - One thread. `thread`: its row, by the rules above; a thread with no turn in the range has an
 *   empty row. `rangeShare`: its cost against the cost of the range, every surface: the same
 *   share as the `costShare` insight of the Overview (cost-one-meaning.test.ts).
 *   `models`: the rule of `top()` for the dimension `model`. `coverage`: the rule of `summary()`.
 *   `marks`: its thread turns of the range, the oldest first, the newest 600 at most.
 *
 * SPEED. The two payloads run on each refresh of the view, and they are synchronous. The list
 * reads the thread turns one time into memory (each turn of each thread: a wait needs the next
 * turn, and "started" needs the first one) and the facts of the range one time (the cost). One
 * thread reads its own turns through the index on `terminal_id` (its figures, its marks and its
 * coverage: no summary), its models, and the facts of the range ONE time: its share needs the
 * cost of the range (every surface), and the cheapest read of that total also gives the cost of
 * the thread (queries.ts blendedCostByThread states the times). The limit is 40 ms for the list
 * on the generated ledger of scripts/bench-analytics-summary.mjs, which gives the times.
 */

export const THREADS_SORTS: readonly ThreadsSort[] = ['cost', 'turns', 'workSeconds', 'asked', 'waited', 'lastAt'];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const MAX_MARKS = 600;
const TOP_THREADS = 3;

/** The filters of the routes: the same ones as the other analytics routes. */
export interface ThreadsQuery { from?: string; to?: string; projectId?: string; provider?: string }
export interface ThreadsListQuery extends ThreadsQuery { sort?: ThreadsSort; limit?: number; offset?: number }

/** How a turn ended, as a code: the one rule of the screen (queries.ts turnEnd). */
const MARK_OUTCOMES: readonly ThreadMarkOutcome[] = TURN_ENDS;
const ASKED = TURN_END.asked;
const OUTCOME_SQL = TURN_END_CODE_SQL;

/** What the read knows about one thread. */
interface Thread {
  terminalId: string;
  /** Each thread turn of all time, for the wait rule. */
  list: WaitTurn[];
  /** The start of the first turn of all time, in milliseconds. */
  first: number;
  /** The newest turn of all time. `askedUntil`: the end of that turn when it is closed and asked. */
  newest: { start: number; askedUntil: string | null; passes: boolean; projectId: string; provider: string };
  /** The thread has an open turn. */
  open: boolean;
  /** The thread has a turn in the compare period. */
  inPrevious: boolean;
  // The turns of the range.
  turns: number;
  tools: number;
  work: number;
  asked: number;
  firstStart: number;
  lastStart: number;
  firstAt: string | null;
  lastAt: string | null;
  projectId: string;
  provider: string;
}

/** One turn of the range, as the read gives it. */
interface RangeTurn { start: number; startedAt: string; outcome: number; seconds: number | null; /** The code of COVERAGE_CODE_SQL. */ coverage: number | null }

interface Scan {
  from: string | null;
  to: string;
  threads: Map<string, Thread>;
  providers: Set<string>;
}

/**
 * The ONE read of the turns: each thread turn, closed or open, of all time (or of one thread).
 * The end instant comes only for a turn that asked: the one use of it is the start of a wait.
 * `+surface`: the surface is not a reason to read the turns through the surface index (queries.ts where).
 */
function scan(db: Database.Database, query: ThreadsQuery, now: Date, terminalId?: string, eachRangeTurn?: (turn: RangeTurn) => void): Scan {
  // A bound that is not an instant is no bound (queries.ts rangeInstant): the route refuses it, and a direct call does not throw.
  const from = rangeInstant(query.from);
  const to = rangeInstant(query.to) ?? now.toISOString();
  const compare = comparePeriod(from, to);
  const threads = new Map<string, Thread>();
  const providers = new Set<string>();

  const rows = db.prepare(`SELECT terminal_id, project_id, provider, started_at, ended_at IS NOT NULL AS closed,
      ${OUTCOME_SQL} AS outcome, CASE WHEN outcome = 'needs_help' THEN ended_at END AS asked_until, tool_calls,
      ${WORK_SECONDS_SQL} AS work${eachRangeTurn ? `, ${TURN_SECONDS_SQL} AS seconds, ${COVERAGE_CODE_SQL} AS coverage` : ''}
    FROM usage_turns WHERE +surface IN ${THREAD_SURFACES_SQL}${terminalId === undefined ? '' : ' AND terminal_id = ?'}`)
    .raw().all(...(terminalId === undefined ? [] : [terminalId])) as
    [string, string, string, string, number, number, string | null, number, number | null, (number | null)?, (number | null)?][];

  for (const [id, projectId, provider, startedAt, closed, outcome, askedUntil, tools, work, seconds, coverage] of rows) {
    // The ledger writes each instant as an ISO string in UTC.
    const start = Date.parse(startedAt);
    if (!Number.isFinite(start)) continue;
    providers.add(provider);
    const passes = (!query.projectId || projectId === query.projectId) && (!query.provider || provider === query.provider);
    const inRange = closed === 1 && passes && (from === null || startedAt >= from) && startedAt < to;

    let thread = threads.get(id);
    if (!thread) {
      thread = {
        terminalId: id, list: [], first: start, newest: { start: -Infinity, askedUntil: null, passes: false, projectId, provider },
        open: false, inPrevious: false, turns: 0, tools: 0, work: 0, asked: 0, firstStart: Infinity, lastStart: -Infinity, firstAt: null, lastAt: null, projectId, provider,
      };
      threads.set(id, thread);
    }
    thread.list.push({ start, askedUntil, asks: inRange && outcome === ASKED && askedUntil !== null });
    if (start < thread.first) thread.first = start;
    if (closed !== 1) thread.open = true;
    if (start >= thread.newest.start) thread.newest = { start, askedUntil: closed === 1 ? askedUntil : null, passes, projectId, provider };

    if (!inRange) {
      if (closed === 1 && passes && compare && startedAt >= compare.from && startedAt < compare.to) thread.inPrevious = true;
      continue;
    }
    thread.turns += 1;
    thread.tools += tools;
    thread.work += work ?? 0;
    if (outcome === ASKED) thread.asked += 1;
    if (start < thread.firstStart) { thread.firstStart = start; thread.firstAt = startedAt; }
    if (start >= thread.lastStart) { thread.lastStart = start; thread.lastAt = startedAt; thread.projectId = projectId; thread.provider = provider; }
    eachRangeTurn?.({ start, startedAt, outcome, seconds: seconds ?? null, coverage: coverage ?? null });
  }
  return { from, to, threads, providers };
}

/** The median of a list of numbers; the mean of the two middle values for an even number. null: no value. The list is sorted in place. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

type Cost = ReturnType<typeof blendedCostByThread>;
/** A row with no label yet: the labels are read for the rows of one page only. */
type Figures = Omit<ThreadRow, 'label' | 'projectName' | 'archived'>;

function figures(thread: Thread, cost: Cost): Figures {
  const waits = thread.asked > 0 ? waitsOfThread(thread.list) : [];
  const waited = median(waits);
  const usd = cost.byThread.get(thread.terminalId) ?? 0;
  // With no turn in the range, the thread shows where its newest turn of all time ran.
  const place = thread.turns > 0 ? thread : thread.newest;
  return {
    terminalId: thread.terminalId, projectId: place.projectId, provider: place.provider,
    costUsd: usd === 0 && cost.unpricedThreads.has(thread.terminalId) ? null : usd,
    costEstimatedUsd: cost.estimatedByThread.get(thread.terminalId) ?? 0,
    turns: thread.turns, toolCalls: thread.tools, workSeconds: Math.round(thread.work),
    asked: thread.asked, askedShare: thread.turns > 0 ? thread.asked / thread.turns : 0,
    medianWaitSeconds: waited === null ? null : Math.round(waited), waits: waits.length,
    firstAt: thread.firstAt, lastAt: thread.lastAt,
  };
}

/** The status of a thread that needs the owner (status/service.ts TO_TERMINAL). */
const NEEDS_OWNER_STATUS = 'needs_input';
/** The board marks of the owner that say "this thread does not wait for me" (routes/terminals.ts). */
const BOARD_SETTLED: ReadonlySet<string> = new Set(['complete', 'resting']);

/**
 * The readers of the labels. A thread or a project that is gone has its id as the label.
 * `asksNow`: the app shows the thread as a question for the owner at this instant (the rule (b)
 * of `waitingNow` at the top of this module).
 */
function labels(db: Database.Database): { row: (f: Figures) => ThreadRow; asksNow: (terminalId: string) => boolean } {
  const terminal = db.prepare('SELECT label, archived_at FROM terminals WHERE id = ?');
  // A config that is not JSON has no board mark.
  const state = db.prepare(`SELECT status, archived_at,
      CASE WHEN json_valid(config) THEN json_extract(config, '$.boardState.override') END AS board
    FROM terminals WHERE id = ?`);
  const project = db.prepare('SELECT name FROM sessions WHERE id = ?').pluck();
  const names = new Map<string, string>();
  const read = (terminalId: string) => terminal.get(terminalId) as { label: string | null; archived_at: string | null } | undefined;
  return {
    row: (f) => {
      const found = read(f.terminalId);
      let projectName = names.get(f.projectId);
      if (projectName === undefined) { projectName = (project.get(f.projectId) as string | null | undefined) || f.projectId; names.set(f.projectId, projectName); }
      return { ...f, label: found?.label || f.terminalId, projectName, archived: !found || found.archived_at !== null };
    },
    asksNow: (terminalId) => {
      const found = state.get(terminalId) as { status: string; archived_at: string | null; board: unknown } | undefined;
      return found !== undefined && found.archived_at === null && found.status === NEEDS_OWNER_STATUS
        && !(typeof found.board === 'string' && BOARD_SETTLED.has(found.board));
    },
  };
}

/** The value that a sort compares: the larger one is first. */
const SORT_VALUE: Record<ThreadsSort, (f: Figures) => number | string> = {
  cost: (f) => f.costUsd ?? -1,
  turns: (f) => f.turns,
  workSeconds: (f) => f.workSeconds,
  asked: (f) => f.asked,
  waited: (f) => f.medianWaitSeconds ?? -1,
  lastAt: (f) => f.lastAt ?? '',
};
const descending = <T extends number | string>(a: T, b: T): number => (a < b ? 1 : a > b ? -1 : 0);

export function threads(db: Database.Database, query: ThreadsListQuery, now: Date = new Date()): ThreadsAnalytics {
  const read = scan(db, query, now);
  const cost = blendedCostByThread(db, { from: read.from ?? undefined, to: read.to, projectId: query.projectId, provider: query.provider });
  const label = labels(db);

  const list: Figures[] = [];
  let previous = 0;
  let started = 0;
  let waiting = 0;
  let longest: number | null = null;
  const fromMs = read.from === null ? -Infinity : Date.parse(read.from);
  for (const thread of read.threads.values()) {
    if (thread.inPrevious) previous += 1;
    const { newest } = thread;
    if (!thread.open && newest.askedUntil !== null && newest.passes && label.asksNow(thread.terminalId)) {
      waiting += 1;
      const seconds = Math.max(0, Math.round((now.getTime() - Date.parse(newest.askedUntil)) / 1000));
      if (longest === null || seconds > longest) longest = seconds;
    }
    if (thread.turns === 0) continue;
    if (thread.first >= fromMs) started += 1;
    list.push(figures(thread, cost));
  }

  // The cost of the threads of the range, and the part of the most expensive ones.
  const costs = list.map((f) => f.costUsd ?? 0).sort((a, b) => b - a);
  // The cost of the range: every surface.
  const totalUsd = cost.costUsd;
  const topCount = Math.min(TOP_THREADS, costs.length);
  const topUsd = costs.slice(0, topCount).reduce((sum, usd) => sum + usd, 0);

  const value = SORT_VALUE[query.sort ?? 'cost'] ?? SORT_VALUE.cost;
  list.sort((a, b) => descending(value(a), value(b)) || descending(a.lastAt ?? '', b.lastAt ?? '') || descending(b.terminalId, a.terminalId));
  const limit = Number.isFinite(query.limit) ? Math.min(MAX_LIMIT, Math.max(1, Math.floor(query.limit!))) : DEFAULT_LIMIT;
  const offset = Number.isFinite(query.offset) ? Math.max(0, Math.floor(query.offset!)) : 0;

  const medianTurns = median(list.map((f) => f.turns));
  const medianWork = median(list.map((f) => f.workSeconds));
  return {
    tiles: {
      active: { value: list.length, previous: comparePeriod(read.from, read.to) ? previous : null },
      started,
      continued: list.length - started,
      median: medianTurns === null || medianWork === null ? null : { turns: medianTurns, workSeconds: Math.round(medianWork) },
      waitingNow: { count: waiting, longestSeconds: longest },
    },
    total: list.length,
    topShare: totalUsd > 0 ? { threads: topCount, share: topUsd / totalUsd } : null,
    rows: list.slice(offset, offset + limit).map(label.row),
    providers: [...read.providers].sort(),
  };
}

/** One thread. null: the thread has no thread turn at all. */
export function thread(db: Database.Database, terminalId: string, query: ThreadsQuery, now: Date = new Date()): ThreadAnalytics | null {
  const turns: RangeTurn[] = [];
  const read = scan(db, query, now, terminalId, (turn) => turns.push(turn));
  const found = read.threads.get(terminalId);
  if (!found) return null;

  const range = { from: read.from ?? undefined, to: read.to, projectId: query.projectId, provider: query.provider };
  // ONE read of the facts of the range: the cost of the range (every surface) for the share, and the cost of this thread.
  const cost = blendedCostByThread(db, range);
  const row = labels(db).row(figures(found, cost));
  const totalUsd = cost.costUsd;
  // The coverage of the thread turns of the range: the rule of `summary().coverage`, from the turns that this read has already.
  const covered: number[] = COVERAGE_KINDS.map(() => 0);
  for (const turn of turns) if (turn.coverage !== null) covered[turn.coverage] += 1;

  turns.sort((a, b) => a.start - b.start);
  const marks: ThreadMark[] = turns.slice(-MAX_MARKS).map((turn) => ({
    startedAt: turn.startedAt, outcome: MARK_OUTCOMES[turn.outcome] ?? 'other', seconds: turn.seconds === null ? null : Math.round(turn.seconds),
  }));

  return {
    thread: row,
    rangeShare: totalUsd > 0 && row.costUsd !== null ? row.costUsd / totalUsd : null,
    // A cost fact can have no model: it is not a model of the thread.
    models: top(db, { ...range, terminalId, dimension: 'model', limit: -1 }).map((model) => model.key).filter(Boolean),
    coverage: Object.fromEntries(COVERAGE_KINDS.map((kind, code) => [kind, covered[code]])) as ThreadAnalytics['coverage'],
    marks,
    marksTruncated: turns.length > MAX_MARKS,
  };
}
