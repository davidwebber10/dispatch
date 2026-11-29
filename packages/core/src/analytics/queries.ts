import type Database from 'better-sqlite3';
import { notionalValueUsd } from './pricing.js';
import { THREAD_SURFACES_SQL } from '../db/usage.js';

/**
 * `cost`: the blended dollars (the rule of `Summary.costUsd`). `workSeconds`: the sum of the turn
 * durations, each one capped at 6 hours. `toolCalls`: the number of tool calls.
 */
export type Metric = 'tokens' | 'outputTokens' | 'turns' | 'duration' | 'cost' | 'workSeconds' | 'toolCalls';
export type GroupBy = 'model' | 'provider' | 'project' | 'outcome' | 'surface' | 'none';
/** `tool`: the number of tool calls by tool name. `surface`: the tokens by surface. */
export type Dimension = 'project' | 'thread' | 'model' | 'tool' | 'surface';

/** `surface`: one of db/usage.ts Surface. An unknown value matches nothing. */
export interface Range { from?: string; to?: string; projectId?: string; provider?: string; terminalId?: string; surface?: string }
/** The figures of one surface in a range. `costUsd` is the blended dollars. */
export interface SurfaceTotals { turns: number; tokens: number; costUsd: number }

export interface Summary {
  /** Closed turns of every surface (threads, runs of schedules, Chat, voice, plugin assist). */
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
  /** Per surface that has a turn in the range. The parts add up to `turns`, `totalTokens` and `costUsd`. */
  bySurface: Record<string, SurfaceTotals>;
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

/**
 * Build the shared WHERE clause. Every query filters identically.
 *
 * `alias`, when given, prefixes the filtered columns with a table alias (e.g.
 * `u.`) so the clause can be reused in a query that joins usage_turns against
 * another table. This is structural (a plain string built from a fixed set of
 * known column names), not textual rewriting of arbitrary SQL, so there is no
 * risk of an unintended substring match elsewhere in the query.
 */
function where(r: Range, alias?: string): { sql: string; params: unknown[] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const parts = [`${col('ended_at')} IS NOT NULL`];
  const params: unknown[] = [];
  if (r.from) { parts.push(`${col('started_at')} >= ?`); params.push(r.from); }
  if (r.to) { parts.push(`${col('started_at')} < ?`); params.push(r.to); }
  if (r.projectId) { parts.push(`${col('project_id')} = ?`); params.push(r.projectId); }
  if (r.terminalId) { parts.push(`${col('terminal_id')} = ?`); params.push(r.terminalId); }
  if (r.provider) { parts.push(`${col('provider')} = ?`); params.push(r.provider); }
  if (r.surface) { parts.push(`${col('surface')} = ?`); params.push(r.surface); }
  return { sql: parts.join(' AND '), params };
}

/** A turn that someone left open must not count as days of work. */
export const WORK_CAP_SECONDS = 6 * 3600;

/**
 * The blended dollars of a range, split by an optional day and a key: for each turn and model,
 * the dollars the harness reported when it reported them, and the list-price estimate when it
 * did not. This is the rule of `summary().costUsd`, with a GROUP BY: the parts add up to it.
 *
 * `key.view` is a column of `usage_measurements`. `key.turn` and `key.fact` are the same key for
 * a legacy turn row (alias `t`) and for the facts of a turn (aliases `t` and `f`).
 */
function blendedCost(db: Database.Database, r: Range, key: { view: string; turn: string; fact: string }, byDay: boolean): { day: string; key: string; value: number }[] {
  const w = where(r);
  const wt = where(r, 't');
  const day = (alias?: string) => (byDay ? `date(${alias ? `${alias}.` : ''}started_at, 'localtime')` : `''`);
  const out = new Map<string, { day: string; key: string; value: number }>();
  const add = (d: string, k: string | null, usd: number) => {
    const id = `${d}\u0000${k ?? ''}`;
    const row = out.get(id) ?? { day: d, key: k ?? '', value: 0 };
    row.value += usd;
    out.set(id, row);
  };
  // Every turn of the range has a row, also a turn that cost nothing.
  for (const row of db.prepare(`SELECT ${day()} AS day, ${key.view} AS key, SUM(reported_cost_usd) AS reported
    FROM usage_measurements WHERE ${w.sql} GROUP BY 1, 2`).all(...w.params) as { day: string; key: string | null; reported: number | null }[]) add(row.day, row.key, row.reported ?? 0);
  const unreported = db.prepare(`
    WITH g AS (
      SELECT f.turn_id AS turn_id, f.model AS model, ${day('t')} AS day, ${key.fact} AS key, SUM(f.input_tokens) AS input, SUM(f.output_tokens) AS output,
        SUM(f.cache_read_tokens) AS cache_read, SUM(f.cache_create_tokens) AS cache_create, SUM(f.reported_cost_usd) AS reported
      FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
      WHERE ${wt.sql} AND f.kind = 'usage' GROUP BY f.turn_id, f.model
      UNION ALL
      SELECT t.id, t.model, ${day('t')}, ${key.turn}, t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_create_tokens,
        CASE WHEN t.cost_usd > 0 THEN t.cost_usd ELSE NULL END
      FROM usage_turns t WHERE ${wt.sql} AND t.telemetry_version = 0
    )
    SELECT day, key, model, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_create) AS cache_create
    FROM g WHERE reported IS NULL
      AND NOT EXISTS (SELECT 1 FROM usage_facts c WHERE c.turn_id = g.turn_id AND c.kind = 'cost' AND c.reported_cost_usd IS NOT NULL)
    GROUP BY day, key, model
  `).all(...wt.params, ...wt.params) as { day: string; key: string | null; model: string; input: number; output: number; cache_read: number; cache_create: number }[];
  for (const g of unreported) add(g.day, g.key, notionalValueUsd({ model: g.model, input: g.input, output: g.output, cacheRead: g.cache_read, cacheCreate: g.cache_create }) ?? 0);
  return [...out.values()].sort((a, b) => a.day.localeCompare(b.day) || a.key.localeCompare(b.key));
}

/** The date of the last change to the price table (analytics/pricing.ts). */
export const PRICING_VERSION = 'claude-list-2026-11-28';

export function summary(db: Database.Database, r: Range): Summary {
  const w = where(r);
  const agg = db.prepare(`
    SELECT COUNT(*) AS turns, COUNT(DISTINCT CASE WHEN surface IN ${THREAD_SURFACES_SQL} THEN terminal_id END) AS threads,
           COALESCE(SUM(CASE WHEN (telemetry_version=0 AND messages=0) OR (telemetry_version=1 AND (coverage IN ('missing','unsupported') OR (coverage='partial' AND messages=0))) THEN 1 ELSE 0 END), 0) AS unreported_turns,
           COALESCE(SUM(input_tokens), 0)        AS input_tokens,
           COALESCE(SUM(output_tokens), 0)       AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0)   AS cache_read_tokens,
           COALESCE(SUM(cache_create_tokens), 0) AS cache_create_tokens,
           COALESCE(SUM(CASE WHEN fast = 1 THEN 1 ELSE 0 END), 0) AS fast_turns
    FROM usage_turns WHERE ${w.sql}
  `).get(...w.params) as Record<string, number>;

  const measured = db.prepare(`
    SELECT model, SUM(input_tokens) AS input, SUM(output_tokens) AS output,
      SUM(cache_read_tokens) AS cache_read, SUM(cache_create_tokens) AS cache_create
    FROM usage_measurements WHERE ${w.sql} GROUP BY model
  `).all(...w.params) as { model: string; input: number; output: number; cache_read: number; cache_create: number }[];
  let apiValueUsd = 0;
  let valueIsPartial = false;
  for (const g of measured) {
    const value = notionalValueUsd({ model: g.model, input: g.input, output: g.output, cacheRead: g.cache_read, cacheCreate: g.cache_create });
    if (value !== null) apiValueUsd += value;
    else if (g.input + g.output + g.cache_read + g.cache_create > 0) valueIsPartial = true;
  }
  const coverage = { reported: 0, partial: 0, missing: 0, unsupported: 0 };
  for (const row of db.prepare(`SELECT CASE WHEN telemetry_version=0 THEN CASE WHEN messages>0 THEN 'partial' ELSE 'missing' END ELSE coverage END AS coverage,
    COUNT(*) AS n FROM usage_turns WHERE ${w.sql} GROUP BY 1`).all(...w.params) as { coverage: keyof typeof coverage; n: number }[]) coverage[row.coverage] = row.n;
  valueIsPartial ||= coverage.partial + coverage.missing + coverage.unsupported > 0;
  const reportedCostUsd = (db.prepare(`SELECT SUM(reported_cost_usd) AS value FROM usage_measurements WHERE ${w.sql}`).get(...w.params) as { value: number | null }).value;

  // The estimated part of the blended cost: the tokens of each turn+model that has NO reported
  // dollars. A cost fact holds the dollars of its whole turn (the cumulative counter path, and
  // OpenCode), so a turn that has one is covered and none of its tokens is estimated.
  const wt = where(r, 't');
  const unreported = db.prepare(`
    WITH g AS (
      SELECT f.turn_id AS turn_id, f.model AS model, SUM(f.input_tokens) AS input, SUM(f.output_tokens) AS output,
        SUM(f.cache_read_tokens) AS cache_read, SUM(f.cache_create_tokens) AS cache_create, SUM(f.reported_cost_usd) AS reported
      FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
      WHERE ${wt.sql} AND f.kind = 'usage' GROUP BY f.turn_id, f.model
      UNION ALL
      SELECT t.id, t.model, t.input_tokens, t.output_tokens, t.cache_read_tokens, t.cache_create_tokens,
        CASE WHEN t.cost_usd > 0 THEN t.cost_usd ELSE NULL END
      FROM usage_turns t WHERE ${wt.sql} AND t.telemetry_version = 0
    )
    SELECT model, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_create) AS cache_create
    FROM g WHERE reported IS NULL
      AND NOT EXISTS (SELECT 1 FROM usage_facts c WHERE c.turn_id = g.turn_id AND c.kind = 'cost' AND c.reported_cost_usd IS NOT NULL)
    GROUP BY model
  `).all(...wt.params, ...wt.params) as typeof measured;
  let costEstimatedUsd = 0;
  for (const g of unreported) {
    costEstimatedUsd += notionalValueUsd({ model: g.model, input: g.input, output: g.output, cacheRead: g.cache_read, cacheCreate: g.cache_create }) ?? 0;
  }

  const compactions = (db.prepare(`SELECT COUNT(*) AS n FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
    WHERE ${wt.sql} AND f.kind = 'compaction'`).get(...wt.params) as { n: number }).n;
  const bySurface: Record<string, SurfaceTotals> = {};
  for (const row of db.prepare(`SELECT surface, COUNT(*) AS turns,
      COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens), 0) AS tokens
    FROM usage_turns WHERE ${w.sql} GROUP BY surface`).all(...w.params) as { surface: string; turns: number; tokens: number }[]) {
    bySurface[row.surface] = { turns: row.turns, tokens: row.tokens, costUsd: 0 };
  }
  for (const row of blendedCost(db, r, { view: 'surface', turn: 't.surface', fact: 't.surface' }, false)) {
    if (bySurface[row.key]) bySurface[row.key].costUsd = row.value;
  }

  return {
    turns: agg.turns,
    threads: agg.threads,
    inputTokens: agg.input_tokens,
    outputTokens: agg.output_tokens,
    cacheReadTokens: agg.cache_read_tokens,
    cacheCreateTokens: agg.cache_create_tokens,
    totalTokens: agg.input_tokens + agg.output_tokens + agg.cache_read_tokens + agg.cache_create_tokens,
    unreportedTurns: agg.unreported_turns,
    costUsd: (reportedCostUsd ?? 0) + costEstimatedUsd,
    costEstimatedUsd,
    apiValueUsd,
    valueIsPartial,
    reportedCostUsd, coverage, pricingVersion: PRICING_VERSION,
    compactions, fastTurns: agg.fast_turns, bySurface,
  };
}

const GROUP_COLUMN: Record<Exclude<GroupBy, 'none'>, string> = {
  model: 'model', provider: 'provider', project: 'project_id', outcome: 'outcome', surface: 'surface',
};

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
    // MEDIAN seconds per bucket, over THREAD turns that actually have a duration (a voice session
    // or a plugin call is not a turn of a thread, and would move the median). A surface filter
    // asks for the turns of that surface instead. Real data has
    // turns left open for days, and one of them moved a daily mean by hours; the median
    // shows the typical turn. An interrupted row has ended_at == started_at and is excluded.
    // SQLite has no median aggregate, so the rows are reduced here.
    const durationSource = r.groupBy === 'model' ? `(SELECT DISTINCT t.*, COALESCE(m.model,t.model) AS usage_model FROM usage_turns t LEFT JOIN usage_measurements m ON m.turn_id=t.id)` : 'usage_turns';
    const durationKey = r.groupBy === 'model' ? 'usage_model' : key;
    const rows = db.prepare(`
      SELECT ${day} AS day, ${durationKey} AS key,
             CASE WHEN telemetry_version=1 THEN duration_ms/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END AS seconds
      FROM ${durationSource}
      WHERE ${w.sql} AND ended_at > started_at AND (telemetry_version=0 OR duration_ms IS NOT NULL)
        ${r.surface ? '' : `AND surface IN ${THREAD_SURFACES_SQL}`}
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

  if (r.metric === 'cost') {
    const column = r.groupBy === 'none' ? null : GROUP_COLUMN[r.groupBy];
    return blendedCost(db, r, {
      view: column ?? `''`,
      turn: column ? `t.${column}` : `''`,
      // By model, the key of a fact is the model of the fact: one turn can use two models.
      fact: !column ? `''` : r.groupBy === 'model' ? 'f.model' : `t.${column}`,
    }, true);
  }

  // Turn figures. By model they take the model of the turn (its last one).
  if (r.metric === 'workSeconds' || r.metric === 'toolCalls') {
    const seconds = `MIN(${WORK_CAP_SECONDS}.0, MAX(0, CASE WHEN telemetry_version=1 THEN COALESCE(duration_ms, 0)/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END))`;
    const turnValue = r.metric === 'toolCalls' ? 'COALESCE(SUM(tool_calls), 0)' : `CAST(ROUND(COALESCE(SUM(${seconds}), 0)) AS INTEGER)`;
    return db.prepare(`
      SELECT ${day} AS day, ${key} AS key, ${turnValue} AS value FROM usage_turns WHERE ${w.sql}
      GROUP BY day, key ORDER BY day, key`).all(...w.params) as SeriesPoint[];
  }

  if (r.metric === 'turns' && r.groupBy !== 'model') return db.prepare(`
    SELECT ${day} AS day, ${key} AS key, COUNT(*) AS value FROM usage_turns WHERE ${w.sql}
    GROUP BY day, key ORDER BY day`).all(...w.params) as SeriesPoint[];

  const value = r.metric === 'turns' ? 'COUNT(DISTINCT turn_id)'
    : r.metric === 'outputTokens' ? 'SUM(output_tokens)'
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
    // The number of tool facts by tool NAME. A fact with no name (a turn from before the names) is left out.
    const w = where(r, 't');
    return db.prepare(`
      SELECT f.tool_name AS key, f.tool_name AS label, COUNT(*) AS value
      FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
      WHERE ${w.sql} AND f.kind = 'tool' AND f.tool_name IS NOT NULL
      GROUP BY f.tool_name ORDER BY value DESC, key LIMIT ?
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
      WHERE ${w.sql} AND u.surface IN ${THREAD_SURFACES_SQL}
      GROUP BY u.terminal_id ORDER BY value DESC LIMIT ?
    `).all(...w.params, limit) as TopRow[];
  }

  const w = where(r, 'u');
  return db.prepare(`
    SELECT u.project_id AS key, COALESCE(s.name, u.project_id) AS label,
           SUM(u.input_tokens + u.output_tokens + u.cache_read_tokens + u.cache_create_tokens) AS value
    FROM usage_turns u LEFT JOIN sessions s ON s.id = u.project_id
    WHERE ${w.sql} AND u.surface IN ${THREAD_SURFACES_SQL}
    GROUP BY u.project_id ORDER BY value DESC LIMIT ?
  `).all(...w.params, limit) as TopRow[];
}

export function records(db: Database.Database): Records {
  const s = summary(db, {});
  const busiest = db.prepare(`
    SELECT date(started_at, 'localtime') AS day,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value
    FROM usage_turns WHERE ended_at IS NOT NULL
    GROUP BY day ORDER BY value DESC LIMIT 1
  `).get() as { day: string; value: number } | undefined;

  const topModel = top(db, { dimension: 'model', limit: 1 })[0]?.key ?? null;

  const activeDays = (db.prepare(`
    SELECT COUNT(DISTINCT date(started_at, 'localtime')) AS n
    FROM usage_turns WHERE ended_at IS NOT NULL
  `).get() as { n: number }).n;

  // A record is a turn of a THREAD that did work and came to an end by itself (a voice session of
  // 20 minutes is not the longest turn). A turn that reported no
  // usage, or that an exit, an error or a restart closed, can be a thread left open for days
  // (real data: 109.5 hours, 0 output tokens, outcome `exit`).
  const longest = (db.prepare(`
    SELECT COALESCE(MAX(CASE WHEN telemetry_version=1 THEN duration_ms/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END), 0) AS s
    FROM usage_turns WHERE ended_at > started_at AND (telemetry_version=0 OR duration_ms IS NOT NULL)
      AND messages > 0 AND outcome IN ('idle', 'needs_help', 'scheduled')
      AND surface IN ${THREAD_SURFACES_SQL}
  `).get() as { s: number }).s;

  return {
    totalTokens: s.totalTokens,
    totalTurns: s.turns,
    busiestDay: busiest?.day ?? null,
    busiestDayTokens: busiest?.value ?? 0,
    topModel,
    activeDays,
    longestTurnSeconds: Math.round(longest),
  };
}
