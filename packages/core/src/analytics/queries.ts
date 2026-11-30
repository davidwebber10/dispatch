import type Database from 'better-sqlite3';
import { notionalValueUsd } from './pricing.js';
import { THREAD_SURFACES, THREAD_SURFACES_SQL } from '../db/usage.js';

/**
 * `cost`: the blended dollars (the rule of `Summary.costUsd`). `workSeconds`: the sum of the turn
 * durations, each one capped at 6 hours. `toolCalls`: the number of tool calls.
 */
export type Metric = 'tokens' | 'outputTokens' | 'turns' | 'duration' | 'cost' | 'workSeconds' | 'toolCalls';
export type GroupBy = 'model' | 'provider' | 'project' | 'outcome' | 'surface' | 'none';
/** `tool`: the number of tool calls by tool name. `surface`: the tokens by surface. */
export type Dimension = 'project' | 'thread' | 'model' | 'tool' | 'surface';

/** The value of `Range.surface` that asks for every surface. */
export const ALL_SURFACES = 'all';
/**
 * `surface`: which turns a query reads.
 *  - absent (or ''): the turns of THREADS only, `thread` and `scheduled`. This is the meaning
 *    that each answer had before the ledger held other surfaces: a caller that sends no surface
 *    (the Usage page, a plugin) gets the same answers with and without Chat, voice and assist rows.
 *  - `'all'` (ALL_SURFACES): every surface.
 *  - one of db/usage.ts Surface: that surface only. A value that is not known matches nothing
 *    (the route refuses it with 400).
 * `summary().bySurface` and `summary().everySurface` are the two figures that do not follow it: see Summary.
 */
export interface Range { from?: string; to?: string; projectId?: string; provider?: string; terminalId?: string; surface?: string }
/** The figures of one surface in a range. `costUsd` is the blended dollars. */
export interface SurfaceTotals { turns: number; tokens: number; costUsd: number }

export interface Summary {
  /** Closed turns of the surfaces of the range (`Range.surface`): thread turns when no surface is given. */
  turns: number;
  /** Threads only: a Chat, voice or assist row has no thread. */
  threads: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  /** Closed turns with missing/unsupported usage, including partial turns with no usage facts. */
  unreportedTurns: number;
  /**
   * The blended dollars: for each turn and model, the dollars the harness reported when it
   * reported them, and the list-price estimate when it did not. A turn is never counted
   * two times.
   */
  costUsd: number;
  /** The part of `costUsd` that is a list-price estimate. 0 when every dollar was reported. */
  costEstimatedUsd: number;
  /** Estimated API list-price value only; provider-reported dollars are separate. */
  apiValueUsd: number;
  /** True when usage coverage or list-price coverage is incomplete. */
  valueIsPartial: boolean;
  reportedCostUsd: number | null;
  coverage: { reported: number; partial: number; missing: number; unsupported: number };
  pricingVersion: string;
  /** Compactions of the context of a thread (facts of kind `compaction`). */
  compactions: number;
  /** Turns that ran in fast mode. A turn whose speed is not known is not counted. */
  fastTurns: number;
  /** Agent work: the sum of the turn lengths, each one capped at 6 hours (WORK_SECONDS_SQL), in whole seconds. */
  workSeconds: number;
  /** The number of tool calls of the turns. */
  toolCalls: number;
  /**
   * The view across the surfaces: each surface that has a turn in the dates, project, provider and
   * thread of the range, whatever `Range.surface` says. Every other figure of the summary but `everySurface` follows
   * `Range.surface`. So with no surface, the `thread` and `scheduled` parts add up to `turns`,
   * `totalTokens` and `costUsd`; with `'all'`, all the parts do; with one surface, its part does.
   */
  bySurface: Record<string, SurfaceTotals>;
  /**
   * The blended dollars of EVERY surface of the dates, project, provider and thread of the range
   * (threads, runs of a schedule, Chat, voice, plugin assist), whatever `Range.surface` says. The
   * `bySurface` parts add up to its `costUsd`. It is the ONE cost figure of the Analytics screen:
   * the Cost tile of the Overview (analytics/overview.ts) and the Cost tile of the Usage view show
   * it (cost-one-meaning.test.ts holds the two together).
   * `costIsPartial`: a part of the usage has no cost figure, because a turn has no measured usage
   * or a part of it only, or because tokens have no reported dollars and no list price.
   */
  everySurface: { costUsd: number; costEstimatedUsd: number; reportedCostUsd: number; costIsPartial: boolean };
}

export interface SeriesPoint { day: string; key: string; value: number }
export interface TopRow { key: string; label: string; value: number }
export interface Records {
  totalTokens: number;
  totalTurns: number;
  busiestDay: string | null;
  busiestDayTokens: number;
  topModel: string | null;
  activeDays: number;
  longestTurnSeconds: number;
}

/** An ISO instant: a date, a time, and a zone (`Z` or an offset). */
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const FIRST_INSTANT = Date.UTC(2000, 0, 1);
const END_INSTANT = Date.UTC(2100, 0, 1);
/**
 * A bound of a range (`from`, `to`) as the ledger writes an instant: ISO, in UTC, with
 * milliseconds. null: the value is not an ISO instant between the years 2000 and 2100 (also an
 * empty text, a date with no time, a time with no zone, and a day that no month has).
 *
 * The queries compare a bound with the instants of the ledger as TEXT, and the Overview and the
 * Threads payloads make dates from it: only this form is correct for the two. The routes check
 * each bound with it one time (routes/analytics.ts); the functions that make dates from a bound
 * read it also, so a direct call cannot throw.
 */
export function rangeInstant(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const parts = ISO_INSTANT.exec(value);
  if (!parts) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < FIRST_INSTANT || ms >= END_INSTANT) return null;
  // JavaScript reads February 30 as March 2: the day must be a day of its month.
  if (Number(parts[3]) > new Date(Date.UTC(Number(parts[1]), Number(parts[2]), 0)).getUTCDate()) return null;
  return new Date(ms).toISOString();
}

/** True for a surface that a range reads. The rule of `Range.surface`, for rows that were read with no surface filter. */
function surfacePicker(r: Range): (surface: string) => boolean {
  if (!r.surface) return (surface) => (THREAD_SURFACES as readonly string[]).includes(surface);
  if (r.surface === ALL_SURFACES) return () => true;
  return (surface) => surface === r.surface;
}

/**
 * Build the shared WHERE clause. Every query filters identically.
 *
 * The surface follows the rule of `Range.surface`. `everySurface` leaves the surface out: for
 * the reads of `summary()`, which also gives the view across the surfaces (`bySurface`) and
 * picks the rows of its totals with `surfacePicker`.
 * The default is written `+surface IN (...)`: the `+` keeps SQLite from the surface index for
 * it. Nearly every turn is a thread turn, so that index would read the table in a slower order;
 * with the `+`, a query with no surface has the plan that it had before the surfaces.
 *
 * `alias`, when given, prefixes the filtered columns with a table alias (e.g.
 * `u.`) so the clause can be reused in a query that joins usage_turns against
 * another table. This is structural (a plain string built from a fixed set of
 * known column names), not textual rewriting of arbitrary SQL, so there is no
 * risk of an unintended substring match elsewhere in the query.
 */
export function where(r: Range, alias?: string, everySurface = false): { sql: string; params: unknown[] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const parts = [`${col('ended_at')} IS NOT NULL`];
  const params: unknown[] = [];
  if (r.from) { parts.push(`${col('started_at')} >= ?`); params.push(r.from); }
  if (r.to) { parts.push(`${col('started_at')} < ?`); params.push(r.to); }
  if (r.projectId) { parts.push(`${col('project_id')} = ?`); params.push(r.projectId); }
  if (r.terminalId) { parts.push(`${col('terminal_id')} = ?`); params.push(r.terminalId); }
  if (r.provider) { parts.push(`${col('provider')} = ?`); params.push(r.provider); }
  if (!everySurface) {
    if (!r.surface) parts.push(`+${col('surface')} IN ${THREAD_SURFACES_SQL}`);
    else if (r.surface !== ALL_SURFACES) { parts.push(`${col('surface')} = ?`); params.push(r.surface); }
  }
  return { sql: parts.join(' AND '), params };
}

/**
 * The usage coverage of a turn, as SQL over the columns of `usage_turns`: `reported`, `partial`,
 * `missing` or `unsupported`. A ledger turn has its own coverage. A turn from before the ledger
 * has none: it is `partial` when it counted a message, and `missing` when it did not.
 * `summary().coverage` and the Usage view (analytics/usage-view.ts) count the turns by it.
 */
export const COVERAGE_SQL = `CASE WHEN telemetry_version=0 THEN CASE WHEN messages>0 THEN 'partial' ELSE 'missing' END ELSE coverage END`;
/** The kinds of coverage that `Summary.coverage` counts. The index of a kind is its code in COVERAGE_CODE_SQL. */
export const COVERAGE_KINDS = ['reported', 'partial', 'missing', 'unsupported'] as const;
/**
 * COVERAGE_SQL as a number: the index of the kind in COVERAGE_KINDS, and NULL for a value that is
 * not one of them. For a read of one row for each turn (analytics/overview.ts), where a number
 * costs less than a text. It is the same rule: it names no kind by itself.
 */
export const COVERAGE_CODE_SQL = `CASE ${COVERAGE_SQL} ${COVERAGE_KINDS.map((kind, code) => `WHEN '${kind}' THEN ${code}`).join(' ')} END`;

/**
 * How a turn ended, as the screen names it. ONE rule for the block "How turns end" of the Usage
 * view (analytics/usage-view.ts), the marks of one thread (analytics/threads.ts) and the Overview
 * (analytics/overview.ts):
 *   finished: `idle`, `scheduled` (the turn came to its end; a `scheduled` turn set its next wake).
 *   asked: `needs_help` (the turn ended with a question for the owner).
 *   error: `error`.
 *   interrupted: `interrupted` (a restart cut the turn), `exit` (the harness process ended).
 *   other: any other value, and no value.
 * The index of an end in TURN_ENDS is its code in TURN_END_CODE_SQL.
 */
export const TURN_ENDS = ['other', 'finished', 'asked', 'error', 'interrupted'] as const;
export type TurnEnd = typeof TURN_ENDS[number];
const END_OF_OUTCOME: Readonly<Record<string, TurnEnd>> = {
  idle: 'finished', scheduled: 'finished', needs_help: 'asked', error: 'error', interrupted: 'interrupted', exit: 'interrupted',
};
export const turnEnd = (outcome: string | null | undefined): TurnEnd => (outcome != null && Object.hasOwn(END_OF_OUTCOME, outcome) ? END_OF_OUTCOME[outcome] : 'other');
/** The code of each end: `TURN_END.asked` is the index of `asked` in TURN_ENDS. */
export const TURN_END = Object.fromEntries(TURN_ENDS.map((end, code) => [end, code])) as Record<TurnEnd, number>;
/** `turnEnd` as SQL over the `outcome` column of `usage_turns`: a number costs less than a text for each row. */
export const TURN_END_CODE_SQL = `CASE outcome ${Object.entries(END_OF_OUTCOME).map(([outcome, end]) => `WHEN '${outcome}' THEN ${TURN_END[end]}`).join(' ')} ELSE ${TURN_END.other} END`;

/** A turn that someone left open must not count as days of work. */
export const WORK_CAP_SECONDS = 6 * 3600;

/**
 * The rules for the length of a turn, as SQL over the columns of `usage_turns`. Each reader that
 * needs one of them uses these words (analytics/overview.ts reads them for each turn).
 *
 * `TURN_SECONDS_SQL`: the length of a turn. A ledger turn has `duration_ms` (NULL: no length);
 * a turn from before the ledger has the time between its two instants.
 * `WORK_SECONDS_SQL`: the work of a turn. Its length, at least 0 and at most 6 hours; a turn with
 * no length counts 0. The `workSeconds` metric of `series()` is the sum of it.
 * `RECORD_TURN_SECONDS_SQL`: the length of a turn that can be the longest turn of `records()`,
 * and NULL for any other turn. See the note in `records()`. It holds the thread surfaces itself,
 * so a read of every surface can use it (`records()` also reads thread turns only).
 */
export const TURN_SECONDS_SQL = `CASE WHEN telemetry_version=1 THEN duration_ms/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END`;
/**
 * True for a turn that has a length: the turns of the median of `series()` (metric `duration`) and
 * of the turn length of the Usage view. A turn that a restart cut has `ended_at` = `started_at`,
 * and it has none.
 */
export const TURN_HAS_LENGTH_SQL = `ended_at > started_at AND (telemetry_version=0 OR duration_ms IS NOT NULL)`;
export const WORK_SECONDS_SQL = `MIN(${WORK_CAP_SECONDS}.0, MAX(0, CASE WHEN telemetry_version=1 THEN COALESCE(duration_ms, 0)/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END))`;
export const RECORD_TURN_SECONDS_SQL = `CASE WHEN ended_at > started_at AND (telemetry_version=0 OR duration_ms IS NOT NULL)
               AND messages > 0 AND outcome IN ('idle', 'needs_help', 'scheduled') AND surface IN ${THREAD_SURFACES_SQL}
             THEN ${TURN_SECONDS_SQL} END`;

/** The date of the last change to the price table (analytics/pricing.ts). */
export const PRICING_VERSION = 'claude-list-2026-11-28';

/** The token figures of a group of rows, with the column names of the queries below. */
export interface TokenSums { input: number; output: number; cache_read: number; cache_create: number }
export const addTokens = (to: TokenSums, row: TokenSums): void => {
  to.input += row.input; to.output += row.output; to.cache_read += row.cache_read; to.cache_create += row.cache_create;
};
export const listValueUsd = (model: string, t: TokenSums): number | null =>
  notionalValueUsd({ model, input: t.input, output: t.output, cacheRead: t.cache_read, cacheCreate: t.cache_create });
/** The entry of `key`, made when it is not there. */
export function entry<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) { value = make(); map.set(key, value); }
  return value;
}
export const newTokens = (): TokenSums => ({ input: 0, output: 0, cache_read: 0, cache_create: 0 });
export const ascending = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * A cost fact holds the dollars of its whole turn (the cumulative counter path, and OpenCode),
 * so a turn that has one is covered and none of its tokens is estimated. `turnId`: the SQL of
 * the turn id. `kind != 'tool'` changes nothing in the answer: it lets SQLite use the summary index.
 */
const coveredByCostFact = (turnId: string): string =>
  `EXISTS (SELECT 1 FROM usage_facts c WHERE c.turn_id = ${turnId} AND c.kind = 'cost' AND c.kind != 'tool' AND c.reported_cost_usd IS NOT NULL)`;

/**
 * How the read of the facts groups its rows. `key`: the first key of the groups, as SQL over the
 * turn `t`. `perTurn`: see factPassSql.
 * `ownKey`: the key is not a surface (a project). The read then takes the surfaces of the range
 * only (the rule of `Range.surface`, in `where`), and `measure` picks each of its rows.
 * `costModelOfTurn`: a cost fact that names no model has the model of its turn. A cost fact holds
 * the dollars of its whole turn, and the harnesses write it with no model: with this, the dollars
 * of a model are a row of that model, not of "no model". It moves no dollar between two keys.
 */
export interface FactPass { key: string; perTurn: boolean; ownKey?: boolean; costModelOfTurn?: boolean }
/** For `summary()`: by surface. */
const BY_SURFACE: FactPass = { key: 't.surface', perTurn: false };
/**
 * For `blendedCostByThread()`: by the thread of a thread turn, and '' for a turn with no thread
 * (Chat, voice, plugin assist). The key is not a surface, so the caller of this pass asks for
 * every surface (`surface: 'all'`): then `measure` picks each row.
 */
const BY_THREAD: FactPass = { key: `CASE WHEN t.surface IN ${THREAD_SURFACES_SQL} THEN t.terminal_id ELSE '' END`, perTurn: true };

/**
 * The ONE read of the facts of a range. Each figure of `summary()` that comes from the facts comes
 * from this statement. It reads every surface of the range (the groups carry the surface):
 * `measure` then picks the surfaces of the totals, and `bySurface` gets them all.
 *
 * The inner query adds up the facts of each turn, kind and model. Its join order is fixed
 * (CROSS JOIN): the turns of the range first, then the facts of each turn through the summary
 * index (db/telemetry.ts initSummaryIndex), which gives them in the order of the groups. So
 * SQLite sorts nothing and reads no fact row, and a range of one thread reads the facts of that
 * thread only. The outer query then knows, for each turn and model, if its usage has reported
 * dollars (`estimated` = 1: it has none, and no cost fact covers the turn), and adds the groups
 * up by surface and model. It gives a few rows, not one row for each turn.
 *
 * The same statement is correct, and slower, on a database that does not have the index.
 *
 * `pass` is one of the two constants above, never a value of a request. With `perTurn` the outer
 * query adds nothing up: it gives one row for each turn, kind and model, with the same `estimated`
 * rule, and `measure` adds the rows up. A key with many values (the threads) makes the second
 * GROUP BY of SQLite cost more than the rows do. It also reads the turns in table order
 * (NOT INDEXED): for a range with two bounds SQLite takes the index on `started_at`, and then it
 * must sort the facts of the range for the groups.
 */
function factPassSql(r: Range, pass: FactPass = BY_SURFACE): { sql: string; params: unknown[] } {
  const wt = where(r, 't', !pass.ownKey);
  const model = pass.costModelOfTurn ? `CASE WHEN f.kind = 'cost' AND f.model = '' THEN t.model ELSE f.model END` : 'f.model';
  const sum = (column: string) => (pass.perTurn ? `g.${column}` : `SUM(g.${column})`);
  return { params: wt.params, sql: `
    SELECT g.surface AS surface, g.model AS model, g.kind AS kind,
      (g.kind = 'usage' AND g.reported IS NULL AND NOT ${coveredByCostFact('g.turn_id')}) AS estimated,
      ${sum('input')} AS input, ${sum('output')} AS output, ${sum('cache_read')} AS cache_read, ${sum('cache_create')} AS cache_create,
      ${sum('reported')} AS reported, ${sum('n')} AS n
    FROM (
      SELECT t.id AS turn_id, ${pass.key} AS surface, ${model} AS model, f.kind AS kind,
        SUM(f.input_tokens) AS input, SUM(f.output_tokens) AS output,
        SUM(f.cache_read_tokens) AS cache_read, SUM(f.cache_create_tokens) AS cache_create,
        SUM(f.reported_cost_usd) AS reported, COUNT(*) AS n
      FROM usage_turns t${pass.perTurn ? ' NOT INDEXED' : ''} CROSS JOIN usage_facts f ON f.turn_id = t.id
      WHERE ${wt.sql} AND f.kind != 'tool'
      GROUP BY t.rowid, f.kind, f.model
    ) g${pass.perTurn ? '' : `
    GROUP BY 1, 2, 3, 4`}` };
}

/** The query plan of the read of the facts, one line for each step. For a test and for the benchmark. */
export function summaryFactPlan(db: Database.Database, r: Range): string[] {
  const q = factPassSql(r);
  return (db.prepare(`EXPLAIN QUERY PLAN ${q.sql}`).all(...q.params) as { detail: string }[]).map((row) => row.detail);
}

/**
 * What the facts and the legacy turns of a range hold. `summary()` and `records()` read it.
 * The figures "by surface" hold every surface of the range. The other figures hold the surfaces
 * that `Range.surface` picks.
 */
export interface Measured {
  /** The tokens of the usage and cost facts and of the legacy turns, by model: the rows of `usage_measurements`. */
  byModel: Map<string, TokenSums>;
  /** The tokens that have no reported dollars, by surface and by model: the list-price estimate is made from them. */
  unreported: Map<string, Map<string, TokenSums>>;
  /** The dollars that the harness reported, by surface. */
  reportedBySurface: Map<string, number>;
  /**
   * The dollars that the harness reported, by key and by model. Only a pass with `ownKey` fills
   * it. Each key and model that has a measurement has an entry, also one with no dollars (0).
   */
  reportedByModel: Map<string, Map<string, number>>;
  /** null when no row of the range reported dollars. */
  reportedCostUsd: number | null;
  compactions: number;
}

export function measure(db: Database.Database, r: Range, pass: FactPass = BY_SURFACE): Measured {
  const out: Measured = { byModel: new Map(), unreported: new Map(), reportedBySurface: new Map(), reportedByModel: new Map(), reportedCostUsd: null, compactions: 0 };
  const picked = pass.ownKey ? () => true : surfacePicker(r);
  type Row = TokenSums & { surface: string; model: string; estimated: number; reported: number | null };
  const book = (row: Row): void => {
    out.reportedBySurface.set(row.surface, (out.reportedBySurface.get(row.surface) ?? 0) + (row.reported ?? 0));
    if (pass.ownKey) {
      const models = entry(out.reportedByModel, row.surface, () => new Map<string, number>());
      models.set(row.model, (models.get(row.model) ?? 0) + (row.reported ?? 0));
    }
    if (row.estimated) addTokens(entry(entry(out.unreported, row.surface, () => new Map<string, TokenSums>()), row.model, newTokens), row);
    if (!picked(row.surface)) return;
    addTokens(entry(out.byModel, row.model, newTokens), row);
    if (row.reported !== null) out.reportedCostUsd = (out.reportedCostUsd ?? 0) + row.reported;
  };

  // Rows as arrays, in the order of the columns of factPassSql: by thread there is one row for each turn, kind and model.
  const facts = factPassSql(r, pass);
  for (const [surface, model, kind, estimated, input, output, cache_read, cache_create, reported, n] of db.prepare(facts.sql).raw().all(...facts.params) as
    [string, string, string, number, number, number, number, number, number | null, number][]) {
    if (kind === 'compaction') { if (picked(surface)) out.compactions += n; }
    // A measurement is a usage fact or a cost fact (the view `usage_measurements`).
    else if (kind === 'usage' || kind === 'cost') book({ surface, model, estimated, input, output, cache_read, cache_create, reported });
  }

  // A turn from before the ledger has no facts: its figures are on the turn row, with the model
  // of the turn, and `cost_usd` > 0 is its reported dollars.
  const wt = where(r, 't', !pass.ownKey);
  for (const row of db.prepare(`
    SELECT ${pass.key} AS surface, t.model AS model,
      CASE WHEN t.cost_usd > 0 THEN 0 ELSE NOT ${coveredByCostFact('t.id')} END AS estimated,
      SUM(t.input_tokens) AS input, SUM(t.output_tokens) AS output,
      SUM(t.cache_read_tokens) AS cache_read, SUM(t.cache_create_tokens) AS cache_create,
      SUM(CASE WHEN t.cost_usd > 0 THEN t.cost_usd END) AS reported
    FROM usage_turns t WHERE ${wt.sql} AND t.telemetry_version = 0
    GROUP BY +${pass.key}, 2, 3`).all(...wt.params) as Row[]) book(row);
  return out;
}

/**
 * The blended dollars of what `measure` read: the rule of `Summary.costUsd`.
 *
 * `byKey`: for each key of `keys` (a surface, a thread), its reported dollars and its tokens with
 * no reported dollars at the list price of each model. `costEstimatedUsd`: the tokens with no
 * reported dollars of the keys that `picked` takes (the surfaces of the range), priced by model:
 * the parts of those keys add up to it.
 * `estimatedByKey`: the part of `byKey` that is a list-price estimate. `unpricedKeys`: the keys
 * that hold tokens with no reported dollars for a model that has no list price ("no price").
 */
export function blendedTotals(measured: Measured, keys: Iterable<string>, picked: (key: string) => boolean): {
  costUsd: number; costEstimatedUsd: number; byKey: Map<string, number>; estimatedByKey: Map<string, number>; unpricedKeys: Set<string>;
} {
  const byKey = new Map<string, number>();
  const estimatedByKey = new Map<string, number>();
  const unpricedKeys = new Set<string>();
  const unreportedByModel = new Map<string, TokenSums>();
  for (const name of keys) {
    let usd = measured.reportedBySurface.get(name) ?? 0;
    let estimated = 0;
    const models = measured.unreported.get(name) ?? new Map<string, TokenSums>();
    for (const model of [...models.keys()].sort(ascending)) {
      const tokens = models.get(model)!;
      const value = listValueUsd(model, tokens);
      usd += value ?? 0;
      estimated += value ?? 0;
      if (value === null && tokens.input + tokens.output + tokens.cache_read + tokens.cache_create > 0) unpricedKeys.add(name);
      if (picked(name)) addTokens(entry(unreportedByModel, model, newTokens), tokens);
    }
    byKey.set(name, usd);
    estimatedByKey.set(name, estimated);
  }
  let costEstimatedUsd = 0;
  for (const model of [...unreportedByModel.keys()].sort(ascending)) costEstimatedUsd += listValueUsd(model, unreportedByModel.get(model)!) ?? 0;
  return { costUsd: (measured.reportedCostUsd ?? 0) + costEstimatedUsd, costEstimatedUsd, byKey, estimatedByKey, unpricedKeys };
}

/**
 * The blended dollars of a range (the figures of `summary()`), and of each of its threads, from
 * ONE read of the facts. `costUsd` and `costEstimatedUsd` hold every surface. `byThread` holds
 * the threads only: a Chat, voice or assist turn has no thread, and its dollars are in the total.
 * `estimatedByThread` is the part of `byThread` that is a list-price estimate, and
 * `unpricedThreads` names the threads that hold tokens with no reported dollars and no list
 * price (the Threads view, analytics/threads.ts, reads the two).
 *
 * It is also the cheapest read of the ONE total of a range (`costUsd`): on the generated ledger
 * of scripts/bench-analytics-summary.mjs, the read that SQLite adds up by surface takes 8.5 ms
 * for 30 days and 24.6 ms for all time, and this read takes 6.5 ms and 23.9 ms. The time is the
 * read of the facts of the range, which the total needs in each form.
 */
export function blendedCostByThread(db: Database.Database, r: Pick<Range, 'from' | 'to' | 'projectId' | 'provider'>): {
  costUsd: number; costEstimatedUsd: number; byThread: Map<string, number>; estimatedByThread: Map<string, number>; unpricedThreads: Set<string>;
} {
  // Every surface (`surface: 'all'`): the total holds Chat, voice and plugin assist. Then each key of the read is picked.
  const measured = measure(db, { ...r, surface: ALL_SURFACES }, BY_THREAD);
  const { costUsd, costEstimatedUsd, byKey, estimatedByKey, unpricedKeys } = blendedTotals(measured, [...measured.reportedBySurface.keys()].sort(ascending), () => true);
  // The key '' holds the turns with no thread.
  byKey.delete('');
  estimatedByKey.delete('');
  unpricedKeys.delete('');
  return { costUsd, costEstimatedUsd, byThread: byKey, estimatedByThread: estimatedByKey, unpricedThreads: unpricedKeys };
}

/**
 * Three reads of the turns of the range and one read of its facts (`measure`). It ran six reads
 * of the facts and a sort for each: 128 ms on a real ledger of 63,000 facts, and this function
 * is synchronous, so the daemon answered nothing else in that time. The answers are the same:
 * summary-equivalence.test.ts holds the old statements and compares each field.
 * scripts/bench-analytics-summary.mjs gives the times.
 *
 * The reads take every surface of the range, with no surface filter: `bySurface` needs them all.
 * The totals are added up from the same rows, for the surfaces that `Range.surface` picks
 * (threads when it is absent). So the rule of the surface adds no read.
 */
export function summary(db: Database.Database, r: Range): Summary {
  const w = where(r, undefined, true);
  const picked = surfacePicker(r);
  const total = { turns: 0, unreported: 0, fast: 0, work: 0, tools: 0, ...newTokens() };
  const coverage: Record<string, number> = Object.fromEntries(COVERAGE_KINDS.map((kind) => [kind, 0]));
  const bySurface: Record<string, SurfaceTotals> = {};
  /** A turn of any surface with no measured usage, or with a part of it only. */
  let unmeasured = false;
  // The turns, by surface and by coverage. A legacy turn has no coverage of its own.
  // `+surface`: the group is not a reason to read the turns through the surface index. With no
  // filter, SQLite then reads the table in its own order (one third faster on a large ledger).
  for (const row of db.prepare(`
    SELECT surface,
      ${COVERAGE_SQL} AS coverage,
      COUNT(*) AS turns,
      SUM(CASE WHEN (telemetry_version=0 AND messages=0) OR (telemetry_version=1 AND (coverage IN ('missing','unsupported') OR (coverage='partial' AND messages=0))) THEN 1 ELSE 0 END) AS unreported,
      SUM(input_tokens) AS input, SUM(output_tokens) AS output,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_create_tokens) AS cache_create,
      SUM(CASE WHEN fast = 1 THEN 1 ELSE 0 END) AS fast,
      SUM(${WORK_SECONDS_SQL}) AS work, SUM(tool_calls) AS tools
    FROM usage_turns WHERE ${w.sql} GROUP BY +surface, 2
  `).all(...w.params) as (TokenSums & { surface: string; coverage: string; turns: number; unreported: number; fast: number; work: number; tools: number })[]) {
    const surface = (bySurface[row.surface] ??= { turns: 0, tokens: 0, costUsd: 0 });
    surface.turns += row.turns;
    surface.tokens += row.input + row.output + row.cache_read + row.cache_create;
    if (row.coverage !== 'reported' && row.turns > 0) unmeasured = true;
    if (!picked(row.surface)) continue;
    total.turns += row.turns; total.unreported += row.unreported; total.fast += row.fast;
    total.work += row.work; total.tools += row.tools;
    addTokens(total, row);
    coverage[row.coverage] = (coverage[row.coverage] ?? 0) + row.turns;
  }
  // The threads of the surfaces of the range: this read has the surface filter.
  const ws = where(r);
  const threads = (db.prepare(`SELECT COUNT(DISTINCT CASE WHEN surface IN ${THREAD_SURFACES_SQL} THEN terminal_id END) AS n
    FROM usage_turns WHERE ${ws.sql}`).get(...ws.params) as { n: number }).n;

  const measured = measure(db, r);
  let apiValueUsd = 0;
  let valueIsPartial = false;
  for (const model of [...measured.byModel.keys()].sort(ascending)) {
    const tokens = measured.byModel.get(model)!;
    const value = listValueUsd(model, tokens);
    if (value !== null) apiValueUsd += value;
    else if (tokens.input + tokens.output + tokens.cache_read + tokens.cache_create > 0) valueIsPartial = true;
  }
  valueIsPartial ||= coverage.partial + coverage.missing + coverage.unsupported > 0;

  // The estimated part of the blended cost: the tokens of each turn+model that has NO reported
  // dollars, at the list price. For the range it is priced by model, over the surfaces of the
  // range; for a surface, by the models of that surface (the rule of blendedCost, so the
  // surfaces of the range add up to `costUsd`).
  const blended = blendedTotals(measured, Object.keys(bySurface), picked);
  for (const [name, surface] of Object.entries(bySurface)) surface.costUsd = blended.byKey.get(name) ?? 0;
  const { costEstimatedUsd } = blended;

  // Every surface: the same read, with each surface picked. The reported dollars of the surfaces add up.
  const every = blendedTotals(measured, Object.keys(bySurface), () => true);
  let reportedEvery = 0;
  for (const name of Object.keys(bySurface)) reportedEvery += measured.reportedBySurface.get(name) ?? 0;
  const everySurface: Summary['everySurface'] = {
    costUsd: reportedEvery + every.costEstimatedUsd, costEstimatedUsd: every.costEstimatedUsd, reportedCostUsd: reportedEvery,
    costIsPartial: unmeasured || every.unpricedKeys.size > 0,
  };

  return {
    turns: total.turns,
    threads,
    inputTokens: total.input,
    outputTokens: total.output,
    cacheReadTokens: total.cache_read,
    cacheCreateTokens: total.cache_create,
    totalTokens: total.input + total.output + total.cache_read + total.cache_create,
    unreportedTurns: total.unreported,
    costUsd: blended.costUsd,
    costEstimatedUsd,
    apiValueUsd,
    valueIsPartial,
    reportedCostUsd: measured.reportedCostUsd, coverage: coverage as Summary['coverage'], pricingVersion: PRICING_VERSION,
    compactions: measured.compactions, fastTurns: total.fast, bySurface, everySurface,
    workSeconds: Math.round(total.work), toolCalls: total.tools,
  };
}

const GROUP_COLUMN: Record<Exclude<GroupBy, 'none'>, string> = {
  model: 'model', provider: 'provider', project: 'project_id', outcome: 'outcome', surface: 'surface',
};

/**
 * The blended dollars of a range for each local day, split by an optional group: the `cost`
 * metric of `series()`. It is the rule of `summary().costUsd` (the dollars that the harness
 * reported first, the list-price estimate otherwise) from the same ONE read of the facts
 * (`measure`), with the day and the group as the key: the points add up to that figure.
 * A day and group with a measurement has a point, also when it cost nothing.
 *
 * By model, the group of a fact is the model of the fact (one turn can use two models), and a
 * cost fact that names no model belongs to the model of its turn (FactPass.costModelOfTurn).
 */
function costSeries(db: Database.Database, r: Range & { groupBy: GroupBy }): SeriesPoint[] {
  const day = `date(t.started_at, 'localtime')`;
  const byModel = r.groupBy === 'model';
  const column = r.groupBy === 'none' || byModel ? null : GROUP_COLUMN[r.groupBy];
  const measured = measure(db, r, {
    key: column ? `${day} || char(0) || COALESCE(t.${column}, '')` : day,
    perTurn: false, ownKey: true, costModelOfTurn: byModel,
  });
  const keys = [...measured.reportedBySurface.keys()];
  const out: SeriesPoint[] = [];
  if (byModel) {
    for (const key of keys) {
      const unreported = measured.unreported.get(key);
      for (const [model, reported] of measured.reportedByModel.get(key) ?? []) {
        const tokens = unreported?.get(model);
        out.push({ day: key, key: model, value: reported + (tokens ? listValueUsd(model, tokens) ?? 0 : 0) });
      }
    }
  } else {
    const blended = blendedTotals(measured, keys, () => true).byKey;
    for (const key of keys) {
      const cut = key.indexOf('\u0000');
      out.push({ day: cut < 0 ? key : key.slice(0, cut), key: cut < 0 ? '' : key.slice(cut + 1), value: blended.get(key) ?? 0 });
    }
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.key.localeCompare(b.key));
}

export function series(
  db: Database.Database,
  r: Range & { metric: Metric; groupBy: GroupBy },
): SeriesPoint[] {
  const w = where(r);
  const key = r.groupBy === 'none' ? `''` : GROUP_COLUMN[r.groupBy];

  // Day buckets are LOCAL time: 'localtime' converts before the date is taken, so a
  // 22:00 turn lands on the day the human worked, not the following UTC day.
  const day = `date(started_at, 'localtime')`;

  if (r.metric === 'duration') {
    // MEDIAN seconds per bucket, over the turns that actually have a duration. With no surface
    // they are THREAD turns (a voice session or a plugin call is not a turn of a thread, and
    // would move the median): the rule of `Range.surface`, in `where`. Real data has
    // turns left open for days, and one of them moved a daily mean by hours; the median
    // shows the typical turn. An interrupted row has ended_at == started_at and is excluded.
    // SQLite has no median aggregate, so the rows are reduced here.
    const durationSource = r.groupBy === 'model' ? `(SELECT DISTINCT t.*, COALESCE(m.model,t.model) AS usage_model FROM usage_turns t LEFT JOIN usage_measurements m ON m.turn_id=t.id)` : 'usage_turns';
    const durationKey = r.groupBy === 'model' ? 'usage_model' : key;
    const rows = db.prepare(`
      SELECT ${day} AS day, ${durationKey} AS key,
             CASE WHEN telemetry_version=1 THEN duration_ms/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END AS seconds
      FROM ${durationSource}
      WHERE ${w.sql} AND ${TURN_HAS_LENGTH_SQL}
      ORDER BY day, key, seconds
    `).all(...w.params) as { day: string; key: string; seconds: number }[];
    const out: SeriesPoint[] = [];
    for (let i = 0; i < rows.length;) {
      let j = i;
      while (j < rows.length && rows[j].day === rows[i].day && rows[j].key === rows[i].key) j++;
      const n = j - i; // the rows of one bucket, in rising order
      const mid = i + (n >> 1);
      const median = n % 2 ? rows[mid].seconds : (rows[mid - 1].seconds + rows[mid].seconds) / 2;
      out.push({ day: rows[i].day, key: rows[i].key, value: Math.round(median) });
      i = j;
    }
    return out;
  }

  if (r.metric === 'cost') return costSeries(db, r);

  // Turn figures. By model they take the model of the turn (its last one).
  if (r.metric === 'workSeconds' || r.metric === 'toolCalls') {
    const turnValue = r.metric === 'toolCalls' ? 'COALESCE(SUM(tool_calls), 0)' : `CAST(ROUND(COALESCE(SUM(${WORK_SECONDS_SQL}), 0)) AS INTEGER)`;
    return db.prepare(`
      SELECT ${day} AS day, ${key} AS key, ${turnValue} AS value FROM usage_turns WHERE ${w.sql}
      GROUP BY day, key ORDER BY day, key`).all(...w.params) as SeriesPoint[];
  }

  // The turns: one row of `usage_turns` is one turn, for each split. By model that is the model of
  // the turn, as for the work seconds and the tool calls above (a turn with no model has the key
  // ''). So the series of a split add up to the turns with no split: a count of the turns by the
  // model of their FACTS left out a turn with no fact, and counted a turn with two models two times.
  if (r.metric === 'turns') return db.prepare(`
    SELECT ${day} AS day, ${key} AS key, COUNT(*) AS value FROM usage_turns WHERE ${w.sql}
    GROUP BY day, key ORDER BY day, key`).all(...w.params) as SeriesPoint[];

  const value = r.metric === 'outputTokens' ? 'SUM(output_tokens)'
    : 'SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens)';

  return db.prepare(`
    SELECT ${day} AS day, ${key} AS key, COALESCE(${value}, 0) AS value
    FROM usage_measurements WHERE ${w.sql}
    GROUP BY day, key ORDER BY day
  `).all(...w.params) as SeriesPoint[];
}

export function top(db: Database.Database, r: Range & { dimension: Dimension; limit?: number }): TopRow[] {
  const limit = r.limit ?? 10;

  if (r.dimension === 'model') {
    const w = where(r);
    return db.prepare(`
      SELECT model AS key, model AS label,
             SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value
      FROM usage_measurements WHERE ${w.sql} GROUP BY model ORDER BY value DESC LIMIT ?
    `).all(...w.params, limit) as TopRow[];
  }

  if (r.dimension === 'tool') {
    // The number of tool facts by tool NAME. The name is in the side table `usage_fact_tools`
    // (db/telemetry.ts initFactTools). A fact with no name (a turn from before the names) has no
    // row there and is left out.
    // The join order is fixed (CROSS JOIN): the turns of the range, then the tool facts of each
    // turn through their index (db/telemetry.ts initToolTurnIndex), then the name of each fact.
    // With the order of the planner, a count for all time took 15 ms on 63,000 facts; this takes 11 ms.
    const w = where(r, 't');
    return db.prepare(`
      SELECT n.tool_name AS key, n.tool_name AS label, COUNT(*) AS value
      FROM usage_turns t CROSS JOIN usage_facts f ON f.turn_id = t.id CROSS JOIN usage_fact_tools n ON n.fact_id = f.id
      WHERE ${w.sql} AND f.kind = 'tool'
      GROUP BY n.tool_name ORDER BY value DESC, key LIMIT ?
    `).all(...w.params, limit) as TopRow[];
  }

  if (r.dimension === 'surface') {
    const w = where(r);
    return db.prepare(`
      SELECT surface AS key, surface AS label,
             SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value
      FROM usage_turns WHERE ${w.sql} GROUP BY surface ORDER BY value DESC, key LIMIT ?
    `).all(...w.params, limit) as TopRow[];
  }

  if (r.dimension === 'thread') {
    const w = where(r, 'u');
    return db.prepare(`
      SELECT u.terminal_id AS key, COALESCE(t.label, u.terminal_id) AS label,
             SUM(u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_create_tokens) AS value
      FROM usage_turns u LEFT JOIN terminals t ON t.id = u.terminal_id
      WHERE ${w.sql} AND +u.surface IN ${THREAD_SURFACES_SQL}
      GROUP BY u.terminal_id ORDER BY value DESC LIMIT ?
    `).all(...w.params, limit) as TopRow[];
  }

  const w = where(r, 'u');
  return db.prepare(`
    SELECT u.project_id AS key, COALESCE(s.name, u.project_id) AS label,
           SUM(u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_create_tokens) AS value
    FROM usage_turns u LEFT JOIN sessions s ON s.id = u.project_id
    WHERE ${w.sql} AND +u.surface IN ${THREAD_SURFACES_SQL}
    GROUP BY u.project_id ORDER BY value DESC LIMIT ?
  `).all(...w.params, limit) as TopRow[];
}

/**
 * One read of the turns (by local day) and one read of the facts. It ran `summary({})` and four
 * more whole-table statements. The answers are the same (summary-equivalence.test.ts).
 *
 * The records are about THREADS only (`thread` and `scheduled` turns), each figure of them: it
 * takes no range, so it has the meaning of a range with no surface. A voice session or a failed
 * plugin call is not a turn of the total, not a busy day, and its model is not the top model.
 */
export function records(db: Database.Database): Records {
  // The longest turn is a turn that did work and came to an end by itself (a voice session of
  // 20 minutes is not a turn of a thread at all). A turn that reported no
  // usage, or that an exit, an error or a restart closed, can be a thread left open for days
  // (real data: 109.5 hours, 0 output tokens, outcome `exit`).
  const days = db.prepare(`
    SELECT date(started_at, 'localtime') AS day, COUNT(*) AS turns,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value,
           MAX(${RECORD_TURN_SECONDS_SQL}) AS longest
    FROM usage_turns WHERE ended_at IS NOT NULL AND +surface IN ${THREAD_SURFACES_SQL}
    GROUP BY 1 ORDER BY 1
  `).all() as { day: string | null; turns: number; value: number; longest: number | null }[];

  let totalTurns = 0;
  let totalTokens = 0;
  let activeDays = 0;
  let longest: number | null = null;
  // The busiest day. When two days have the same value, the later day: the old statement
  // (`ORDER BY value DESC LIMIT 1`) gave that one, and the answer must not move.
  let busiest: { day: string | null; value: number } | undefined;
  for (const row of days) {
    totalTurns += row.turns;
    totalTokens += row.value;
    if (row.day !== null) activeDays += 1;
    if (row.longest !== null && (longest === null || row.longest > longest)) longest = row.longest;
    if (!busiest || row.value >= busiest.value) busiest = row;
  }

  // The model with the most tokens. When two models have the same value, the last one in
  // rising order (the same rule, for the same reason).
  let topModel: string | null = null;
  let topValue = 0;
  const byModel = measure(db, {}).byModel; // no surface: the models of thread turns
  for (const model of [...byModel.keys()].sort(ascending)) {
    const tokens = byModel.get(model)!;
    const value = tokens.input + tokens.output + tokens.cache_read + tokens.cache_create;
    if (value >= topValue) { topModel = model; topValue = value; }
  }

  return {
    totalTokens,
    totalTurns,
    busiestDay: busiest?.day ?? null,
    busiestDayTokens: busiest?.value ?? 0,
    topModel,
    activeDays,
    longestTurnSeconds: Math.round(longest ?? 0),
  };
}
