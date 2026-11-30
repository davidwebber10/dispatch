// The day buckets of records() are local time. The zone is fixed, and it is not UTC, so that a
// `from` instant and a local day do not fall on the same boundary.
process.env.TZ = 'America/New_York';

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { refreshTurn } from '../db/telemetry.js';
import { THREAD_SURFACES_SQL } from '../db/usage.js';
import { notionalValueUsd } from './pricing.js';
import { summary, records, series, PRICING_VERSION, type GroupBy, type Range, type Summary, type SurfaceTotals, type Records } from './queries.js';

/*
 * A GUARD for the speed work on summary() and records() (analytics/queries.ts).
 *
 * `referenceSummary` and `referenceRecords` below are FROZEN COPIES of the implementation from
 * before that work (branch feat/analytics-tracking, commit 8c037c02). They are slow (they read
 * the facts six times) and they are the definition of the correct answer. Do NOT make them
 * faster and do NOT keep them in step with queries.ts: change them only when the MEANING of a
 * figure changes on purpose, and say so in the commit.
 *
 * Each test builds a seeded pseudo-random ledger and asserts that the live function gives the
 * same answer as the frozen one, for each kind of range.
 *
 * TWO NEW FIELDS since the copy (2026-11-29, the Usage view): `workSeconds` and `toolCalls`. The
 * reference got one new column for each in its first statement (the note "NEW FIELDS"), written
 * out in full, and no other change.
 *
 * ONE MORE NEW FIELD (2026-11-29, the Cost tile of the Usage view): `everySurface`, the blended
 * dollars of every surface whatever the surface of the range. The reference has no copy of it: its
 * dollars are compared with the reference of the same range with `surface: 'all'` (the tests
 * "summary: the cost of every surface"), and `expectSameSummary` leaves it out.
 *
 * ONE change of meaning since the copy (2026-11-29, the rule of `Range.surface`): a range with no
 * surface reads the turns of threads only, `surface: 'all'` reads every surface, and `bySurface`
 * always holds every surface. Three places of the reference changed for it, and no other one.
 * Each has a note that starts with "SURFACE RULE":
 *   1. `refWhere`: the surface line.
 *   2. `referenceSummary`: `bySurface` is read with every surface.
 *   3. `referenceRecords`: the busiest day, the top model and the active days are of thread turns
 *      (its totals come from `referenceSummary(db, {})`, which place 1 changed).
 */

// ── The frozen reference ─────────────────────────────────────────────────────────────────────

function refWhere(r: Range, alias?: string): { sql: string; params: unknown[] } {
  const col = (name: string) => (alias ? `${alias}.${name}` : name);
  const parts = [`${col('ended_at')} IS NOT NULL`];
  const params: unknown[] = [];
  if (r.from) { parts.push(`${col('started_at')} >= ?`); params.push(r.from); }
  if (r.to) { parts.push(`${col('started_at')} < ?`); params.push(r.to); }
  if (r.projectId) { parts.push(`${col('project_id')} = ?`); params.push(r.projectId); }
  if (r.terminalId) { parts.push(`${col('terminal_id')} = ?`); params.push(r.terminalId); }
  if (r.provider) { parts.push(`${col('provider')} = ?`); params.push(r.provider); }
  // SURFACE RULE 1. It was: `if (r.surface) { parts.push(`${col('surface')} = ?`); params.push(r.surface); }`
  // (no surface = every surface). Now: no surface = threads only, 'all' = every surface.
  if (!r.surface) parts.push(`${col('surface')} IN ${THREAD_SURFACES_SQL}`);
  else if (r.surface !== 'all') { parts.push(`${col('surface')} = ?`); params.push(r.surface); }
  return { sql: parts.join(' AND '), params };
}

function refBlendedCost(db: Database.Database, r: Range, key: { view: string; turn: string; fact: string }, byDay: boolean): { day: string; key: string; value: number }[] {
  const w = refWhere(r);
  const wt = refWhere(r, 't');
  const day = (alias?: string) => (byDay ? `date(${alias ? `${alias}.` : ''}started_at, 'localtime')` : `''`);
  const out = new Map<string, { day: string; key: string; value: number }>();
  const add = (d: string, k: string | null, usd: number) => {
    const id = `${d}\u0000${k ?? ''}`;
    const row = out.get(id) ?? { day: d, key: k ?? '', value: 0 };
    row.value += usd;
    out.set(id, row);
  };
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

/** The summary of the reference: it has no `everySurface` (the note "ONE MORE NEW FIELD" at the top of this file). */
type ReferenceSummary = Omit<Summary, 'everySurface'>;

/** FROZEN: summary() as it was before the speed work. See the note at the top of this file. */
function referenceSummary(db: Database.Database, r: Range): ReferenceSummary {
  const w = refWhere(r);
  const agg = db.prepare(`
    SELECT COUNT(*) AS turns, COUNT(DISTINCT CASE WHEN surface IN ${THREAD_SURFACES_SQL} THEN terminal_id END) AS threads,
           COALESCE(SUM(CASE WHEN (telemetry_version=0 AND messages=0) OR (telemetry_version=1 AND (coverage IN ('missing','unsupported') OR (coverage='partial' AND messages=0))) THEN 1 ELSE 0 END), 0) AS unreported_turns,
           COALESCE(SUM(input_tokens), 0)        AS input_tokens,
           COALESCE(SUM(output_tokens), 0)       AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0)   AS cache_read_tokens,
           COALESCE(SUM(cache_create_tokens), 0) AS cache_create_tokens,
           COALESCE(SUM(CASE WHEN fast = 1 THEN 1 ELSE 0 END), 0) AS fast_turns,
           -- NEW FIELDS (2026-11-29). The agent work: the length of each turn, at least 0 and at most 6 hours;
           -- a turn with no length counts 0. The tool calls: the sum of the column.
           COALESCE(SUM(MIN(21600.0, MAX(0, CASE WHEN telemetry_version=1 THEN COALESCE(duration_ms, 0)/1000.0 ELSE (julianday(ended_at) - julianday(started_at))*86400.0 END))), 0) AS work_seconds,
           COALESCE(SUM(tool_calls), 0) AS tool_calls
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

  const wt = refWhere(r, 't');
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
  // SURFACE RULE 2. `bySurface` is the view across the surfaces: it is read with every surface,
  // whatever the surface of the range. It was read with `w` and `r` (the surface of the range).
  const everySurface: Range = { ...r, surface: 'all' };
  const wAll = refWhere(everySurface);
  const bySurface: Record<string, SurfaceTotals> = {};
  for (const row of db.prepare(`SELECT surface, COUNT(*) AS turns,
      COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens), 0) AS tokens
    FROM usage_turns WHERE ${wAll.sql} GROUP BY surface`).all(...wAll.params) as { surface: string; turns: number; tokens: number }[]) {
    bySurface[row.surface] = { turns: row.turns, tokens: row.tokens, costUsd: 0 };
  }
  for (const row of refBlendedCost(db, everySurface, { view: 'surface', turn: 't.surface', fact: 't.surface' }, false)) {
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
    workSeconds: Math.round(agg.work_seconds), toolCalls: agg.tool_calls,
  };
}

/** FROZEN: records() as it was before the speed work (with the top-model query of top() inline). */
function referenceRecords(db: Database.Database): Records {
  // SURFACE RULE 3. The records are about threads only. `referenceSummary(db, {})` is of thread
  // turns by place 1. The three statements below each got `AND surface IN ${THREAD_SURFACES_SQL}`;
  // they had no surface condition. (`longest` had it before.)
  const s = referenceSummary(db, {});
  const busiest = db.prepare(`
    SELECT date(started_at, 'localtime') AS day,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value
    FROM usage_turns WHERE ended_at IS NOT NULL AND surface IN ${THREAD_SURFACES_SQL}
    GROUP BY day ORDER BY value DESC LIMIT 1
  `).get() as { day: string; value: number } | undefined;

  const topModel = (db.prepare(`
    SELECT model AS key, model AS label,
           SUM(input_tokens + output_tokens + cache_read_tokens + cache_create_tokens) AS value
    FROM usage_measurements WHERE ended_at IS NOT NULL AND surface IN ${THREAD_SURFACES_SQL} GROUP BY model ORDER BY value DESC LIMIT ?
  `).all(1) as { key: string }[])[0]?.key ?? null;

  const activeDays = (db.prepare(`
    SELECT COUNT(DISTINCT date(started_at, 'localtime')) AS n
    FROM usage_turns WHERE ended_at IS NOT NULL AND surface IN ${THREAD_SURFACES_SQL}
  `).get() as { n: number }).n;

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

// ── The seeded ledgers ───────────────────────────────────────────────────────────────────────

/** mulberry32: a small deterministic generator. The same seed gives the same ledger. */
function prng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)];
  const chance = (p: number) => next() < p;
  return { next, int, pick, chance };
}

const SURFACES = ['thread', 'scheduled', 'chat', 'voice', 'assist'] as const;
const PROJECTS = ['proj-a', 'proj-b', 'proj-c'];
const PROVIDERS = ['claude-code', 'codex', 'opencode', 'grok'];
/** Priced models, and models with no price (an unknown id, a tier alias the table does not know, no model). */
const MODELS = ['claude-opus-5', 'claude-sonnet-5', 'claude-haiku-5', 'claude-fable-5-2', 'claude-opus-4-8[1m]', 'gpt-6-codex', 'openrouter/mystery-1', ''];
const OUTCOMES = ['idle', 'idle', 'idle', 'needs_help', 'scheduled', 'error', 'exit'];
const T0 = Date.parse('2026-10-01T00:00:00.000Z');
const DAY = 86_400_000;
const SPAN_DAYS = 40;
const iso = (ms: number) => new Date(ms).toISOString();

interface LedgerOptions {
  turns: number;
  /** Every token figure is 0 (records(): every day has the same value). */
  zeroTokens?: boolean;
}

function buildLedger(seed: number, options: LedgerOptions): Database.Database {
  const db = new Database(':memory:');
  initSchema(db);
  const rnd = prng(seed);
  const tokens = () => (options.zeroTokens ? 0 : rnd.chance(0.15) ? 0 : rnd.int(rnd.chance(0.1) ? 3_000_000 : 40_000));
  const dollars = () => Math.round(rnd.next() * 500_000) / 100_000; // up to 5 dollars, 5 decimals

  const insertTurn = db.prepare(`INSERT INTO usage_turns
    (id, terminal_id, project_id, provider, model, role, started_at, ended_at, outcome,
     input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, messages, tool_calls, cost_usd,
     telemetry_version, coverage, transport, external_session_id, duration_ms, surface, fast)
    VALUES (@id, @terminal_id, @project_id, @provider, @model, 'agent', @started_at, @ended_at, @outcome,
     @input, @output, @cache_read, @cache_create, @messages, 0, @cost_usd,
     @version, @coverage, @transport, 'sess', @duration_ms, @surface, @fast)`);
  const insertFact = db.prepare(`INSERT INTO usage_facts
    (id, turn_id, terminal_id, provider, external_session_id, event_id, kind, model, source, parser_version, coverage, observed_at,
     input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, tool_calls, reported_cost_usd)
    VALUES (@id, @turn_id, @terminal_id, @provider, 'sess', @id, @kind, @model, 'structured', 1, @coverage, @observed_at,
     @input, @output, @cache_read, @cache_create, @tool_calls, @reported)`);
  // The name of a tool is in the side table (db/telemetry.ts initFactTools).
  const insertToolName = db.prepare('INSERT INTO usage_fact_tools (fact_id, tool_name) VALUES (?, ?)');

  let factSeq = 0;
  const openThreads = new Set<string>();
  const fact = (turn: { id: string; terminal_id: string; provider: string; started_at: string }, f: {
    kind: string; model?: string; input?: number; output?: number; cache_read?: number; cache_create?: number;
    reported?: number | null; coverage?: string; tool_name?: string | null;
  }) => {
    const id = `f${seed}-${factSeq++}`;
    insertFact.run({
      id, turn_id: turn.id, terminal_id: turn.terminal_id, provider: turn.provider,
      kind: f.kind, model: f.model ?? '', coverage: f.coverage ?? 'reported', observed_at: turn.started_at,
      input: f.input ?? 0, output: f.output ?? 0, cache_read: f.cache_read ?? 0, cache_create: f.cache_create ?? 0,
      tool_calls: f.kind === 'tool' ? 1 : 0, reported: f.reported ?? null,
    });
    if (f.tool_name) insertToolName.run(id, f.tool_name);
  };

  db.transaction(() => {
    for (let i = 0; i < options.turns; i++) {
      const surface = rnd.chance(0.55) ? 'thread' : rnd.pick(SURFACES);
      const threadLike = surface === 'thread' || surface === 'scheduled';
      const started = T0 + rnd.int(SPAN_DAYS * DAY);
      const seconds = rnd.chance(0.03) ? 9 * 3600 : rnd.int(900) + 1;
      const legacy = rnd.chance(0.18);
      const terminalId = threadLike ? `term-${rnd.int(9)}` : surface === 'assist' ? `assist:${rnd.int(2)}` : surface;
      // The ledger allows one open turn for each thread (the index usage_one_open_turn).
      const open = !legacy && rnd.chance(0.05) && !openThreads.has(terminalId);
      if (open) openThreads.add(terminalId);
      const interrupted = !open && rnd.chance(0.04);
      const model = rnd.pick(MODELS);
      const turn = {
        id: `t${seed}-${i}`,
        terminal_id: terminalId,
        project_id: rnd.pick(PROJECTS), provider: rnd.pick(PROVIDERS), model, surface,
        started_at: iso(started),
        ended_at: open ? null : interrupted ? iso(started) : iso(started + seconds * 1000),
        outcome: open ? null : interrupted ? 'interrupted' : rnd.pick(OUTCOMES),
        fast: rnd.pick([null, null, 0, 1]),
      };

      if (legacy) {
        // A row from before the ledger: its figures are on the turn. Messages and dollars can each be absent.
        insertTurn.run({ ...turn, input: tokens(), output: tokens(), cache_read: tokens(), cache_create: tokens(),
          messages: rnd.chance(0.3) ? 0 : rnd.int(6) + 1, cost_usd: rnd.chance(0.4) ? dollars() : 0,
          version: 0, coverage: 'missing', transport: 'legacy', duration_ms: null });
        // Not a state the recorder makes, but the queries do not refuse it: a legacy row with facts.
        if (rnd.chance(0.06)) {
          fact(turn, { kind: 'usage', model: rnd.pick(MODELS), input: tokens(), output: tokens(), reported: rnd.chance(0.5) ? dollars() : null });
          if (rnd.chance(0.5)) fact(turn, { kind: 'cost', reported: dollars() });
        }
        continue;
      }

      insertTurn.run({ ...turn, input: 0, output: 0, cache_read: 0, cache_create: 0, messages: 0, cost_usd: 0,
        version: 1, coverage: rnd.pick(['missing', 'missing', 'missing', 'unsupported', 'partial']),
        transport: rnd.pick(['structured', 'pty', 'runner']),
        duration_ms: open || (interrupted && rnd.chance(0.8)) ? null : seconds * 1000 });

      // What the turn reported. `silent`: nothing at all. `costOnly`: dollars and no usage.
      const shape = rnd.pick(['usage', 'usage', 'usage', 'usage', 'usageWithDollars', 'usageWithDollars', 'mixedDollars', 'costFact', 'costFact', 'costOnly', 'nullCostFact', 'silent']);
      if (shape !== 'silent' && shape !== 'costOnly') {
        const second = rnd.chance(0.3) ? rnd.pick(MODELS) : model;
        const count = rnd.int(6) + 1;
        for (let k = 0; k < count; k++) {
          const reported = shape === 'usageWithDollars' ? dollars() : shape === 'mixedDollars' && rnd.chance(0.5) ? dollars() : null;
          fact(turn, { kind: 'usage', model: rnd.chance(0.35) ? second : model, input: tokens(), output: tokens(), cache_read: tokens(), cache_create: tokens(),
            reported, coverage: rnd.chance(0.1) ? 'partial' : 'reported' });
        }
      }
      // A cost fact holds the dollars of its whole turn. One with no dollars covers nothing.
      if (shape === 'costFact' || shape === 'costOnly') fact(turn, { kind: 'cost', model: rnd.chance(0.5) ? model : '', reported: dollars() });
      if (shape === 'nullCostFact') fact(turn, { kind: 'cost', model: '', reported: null });
      if (shape !== 'silent') {
        for (let k = rnd.int(5); k > 0; k--) fact(turn, { kind: 'tool', model, tool_name: rnd.chance(0.9) ? rnd.pick(['Read', 'Bash', 'Edit', 'mcp__dispatch__report_status']) : null });
      }
      if (rnd.chance(0.12)) for (let k = rnd.int(2) + 1; k > 0; k--) fact(turn, { kind: 'compaction' });
      refreshTurn(db, turn.id);
    }
  })();
  return db;
}

// ── The comparison ───────────────────────────────────────────────────────────────────────────

/** The dollar fields are sums of floats: the order of a sum can move the last bits, and no more. */
function expectSameSummary(actual: Summary, expected: ReferenceSummary): void {
  const split = (s: ReferenceSummary) => {
    const { costUsd, costEstimatedUsd, apiValueUsd, reportedCostUsd, bySurface, ...exact } = s;
    const surfaces = Object.fromEntries(Object.entries(bySurface).map(([k, v]) => [k, { turns: v.turns, tokens: v.tokens }]));
    const surfaceDollars = Object.fromEntries(Object.entries(bySurface).map(([k, v]) => [k, v.costUsd]));
    const dollars: Record<string, number> = { costUsd, costEstimatedUsd, apiValueUsd, ...Object.fromEntries(Object.entries(surfaceDollars).map(([k, v]) => [`surface ${k}`, v])) };
    return { exact: { ...exact, surfaces }, dollars, reportedCostUsd };
  };
  // `everySurface` is not a field of the reference: the tests "the cost of every surface" compare it.
  const { everySurface: _everySurface, ...live } = actual;
  const a = split(live);
  const e = split(expected);
  expect(a.exact).toEqual(e.exact);
  expect(Object.keys(a.dollars).sort()).toEqual(Object.keys(e.dollars).sort());
  for (const [key, value] of Object.entries(e.dollars)) expect(a.dollars[key], key).toBeCloseTo(value, 7);
  // "No dollars were reported" (null) and "0 dollars" are different answers.
  if (e.reportedCostUsd === null) expect(a.reportedCostUsd).toBeNull();
  else { expect(a.reportedCostUsd).not.toBeNull(); expect(a.reportedCostUsd!).toBeCloseTo(e.reportedCostUsd, 7); }
}

const RANGES: [string, Range][] = [
  ['every turn', {}],
  ['a from', { from: iso(T0 + 12 * DAY + 5 * 3_600_000) }],
  ['a from and a to', { from: iso(T0 + 8 * DAY), to: iso(T0 + 21 * DAY + 7 * 3_600_000) }],
  ['a to', { to: iso(T0 + 15 * DAY) }],
  ['a from after the last turn', { from: iso(T0 + (SPAN_DAYS + 2) * DAY) }],
  ['a project', { projectId: 'proj-b' }],
  ['a provider', { provider: 'codex' }],
  ['a thread', { terminalId: 'term-3' }],
  ['a thread that has no turn', { terminalId: 'no-such-thread' }],
  ...SURFACES.map((surface): [string, Range] => [`the surface ${surface}`, { surface }]),
  ['every surface', { surface: 'all' }],
  ['every surface, with a from and a to', { surface: 'all', from: iso(T0 + 8 * DAY), to: iso(T0 + 21 * DAY + 7 * 3_600_000) }],
  ['every surface, with a project and a provider', { surface: 'all', projectId: 'proj-c', provider: 'opencode' }],
  ['a surface that is not a thread surface, with a project', { surface: 'chat', projectId: 'proj-a' }],
  ['a surface that is not known', { surface: 'no-such-surface' }],
  ['a from, a project, a provider and a surface', { from: iso(T0 + 5 * DAY), projectId: 'proj-a', provider: 'claude-code', surface: 'thread' }],
];

const LEDGERS: [string, number, LedgerOptions][] = [
  ['seed 1, 400 turns', 1, { turns: 400 }],
  ['seed 2, 400 turns', 2, { turns: 400 }],
  ['seed 3, 900 turns', 3, { turns: 900 }],
  ['seed 4, 25 turns', 4, { turns: 25 }],
  ['seed 5, 3 turns', 5, { turns: 3 }],
  ['seed 6, 300 turns with no tokens', 6, { turns: 300, zeroTokens: true }],
  ['an empty ledger', 7, { turns: 0 }],
];

describe('summary() and records() give the answers of the frozen reference', () => {
  it('the seeded ledgers hold each kind of row that the queries tell apart', () => {
    const db = buildLedger(1, { turns: 400 });
    const one = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    for (const surface of SURFACES) expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE surface='${surface}'`), surface).toBeGreaterThan(0);
    for (const kind of ['usage', 'cost', 'tool', 'compaction']) expect(one(`SELECT COUNT(*) AS n FROM usage_facts WHERE kind='${kind}'`), kind).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE ended_at IS NULL`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE telemetry_version=0 AND cost_usd>0`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE telemetry_version=0 AND cost_usd=0`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE telemetry_version=0 AND messages=0`)).toBeGreaterThan(0);
    for (const fast of ['fast IS NULL', 'fast=0', 'fast=1']) expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE ${fast}`), fast).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_facts WHERE kind='usage' AND reported_cost_usd IS NOT NULL`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_facts WHERE kind='usage' AND reported_cost_usd IS NULL`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_facts WHERE kind='cost' AND reported_cost_usd IS NULL`)).toBeGreaterThan(0);
    // A turn with a cost fact and usage facts, a turn with dollars and no usage, a turn with two models.
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns t WHERE EXISTS (SELECT 1 FROM usage_facts f WHERE f.turn_id=t.id AND f.kind='cost') AND EXISTS (SELECT 1 FROM usage_facts f WHERE f.turn_id=t.id AND f.kind='usage')`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns t WHERE EXISTS (SELECT 1 FROM usage_facts f WHERE f.turn_id=t.id AND f.kind='cost') AND NOT EXISTS (SELECT 1 FROM usage_facts f WHERE f.turn_id=t.id AND f.kind='usage')`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM (SELECT turn_id FROM usage_facts WHERE kind='usage' GROUP BY turn_id HAVING COUNT(DISTINCT model) > 1)`)).toBeGreaterThan(0);
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE telemetry_version=1 AND messages=0 AND ended_at IS NOT NULL`)).toBeGreaterThan(0);
    // The reference is not empty on this ledger: an estimate, reported dollars, compactions, fast turns.
    // With no surface it is about threads, and it is less than the reference of every surface.
    const everything = referenceSummary(db, { surface: 'all' });
    expect(everything.turns).toBeGreaterThan(referenceSummary(db, {}).turns);
    expect(everything.turns).toBe(one('SELECT COUNT(*) AS n FROM usage_turns WHERE ended_at IS NOT NULL'));
    expect(referenceSummary(db, {}).turns).toBe(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE ended_at IS NOT NULL AND surface IN ('thread','scheduled')`));
    expect(referenceSummary(db, {}).bySurface).toEqual(everything.bySurface);
    const s = referenceSummary(db, {});
    expect(s.costEstimatedUsd).toBeGreaterThan(0);
    expect(s.reportedCostUsd).toBeGreaterThan(0);
    expect(s.compactions).toBeGreaterThan(0);
    expect(s.fastTurns).toBeGreaterThan(0);
    expect(s.workSeconds).toBeGreaterThan(0);
    expect(s.toolCalls).toBeGreaterThan(0);
    // A turn of 9 hours is in the ledger: the cap of 6 hours has work to do.
    expect(one(`SELECT COUNT(*) AS n FROM usage_turns WHERE duration_ms > 21600000 AND surface IN ('thread','scheduled')`)).toBeGreaterThan(0);
    expect(s.valueIsPartial).toBe(true);
    expect(Object.keys(s.bySurface).sort()).toEqual([...SURFACES].sort());
    db.close();
  });

  for (const [name, seed, options] of LEDGERS) {
    describe(name, () => {
      const db = buildLedger(seed, options);
      for (const [label, range] of RANGES) {
        it(`summary: ${label}`, () => expectSameSummary(summary(db, range), referenceSummary(db, range)));
        // The surface of the range does not change it: it is the cost of the reference that reads every surface.
        it(`summary: the cost of every surface, ${label}`, () => {
          const every = summary(db, range).everySurface;
          const expected = referenceSummary(db, { ...range, surface: 'all' });
          expect(every.costUsd).toBeCloseTo(expected.costUsd, 7);
          expect(every.costEstimatedUsd).toBeCloseTo(expected.costEstimatedUsd, 7);
          expect(every.reportedCostUsd).toBeCloseTo(expected.reportedCostUsd ?? 0, 7);
          expect(every.reportedCostUsd + every.costEstimatedUsd).toBeCloseTo(every.costUsd, 9);
        });
      }
      it('records', () => expect(records(db)).toEqual(referenceRecords(db)));
    });
  }

  /*
   * The `cost` metric of series() reads the facts one time, as summary() does (2026-11-29). It
   * read them through `refBlendedCost`, which is its frozen form: the answers are the same for
   * each split but one. By model, a cost fact that names no model now belongs to the model of its
   * turn (it was a row of the model ''), so the days are compared, and the rule has its own test
   * in tracking-queries.test.ts.
   */
  describe('series(cost) gives the answers of the frozen blended cost', () => {
    const COLUMN: Record<Exclude<GroupBy, 'none' | 'model'>, string> = { provider: 'provider', project: 'project_id', outcome: 'outcome', surface: 'surface' };
    const SERIES_RANGES = RANGES.filter(([label]) => !label.includes('thread'));
    for (const [name, seed, options] of [LEDGERS[0], LEDGERS[2], LEDGERS[4], LEDGERS[6]]) {
      const db = buildLedger(seed, options);
      for (const groupBy of ['none', 'provider', 'project', 'outcome', 'surface'] as const) {
        it(`${name}: by ${groupBy}, for each range`, () => {
          for (const [label, range] of SERIES_RANGES) {
            const column = groupBy === 'none' ? null : COLUMN[groupBy];
            const expected = refBlendedCost(db, range, { view: column ?? `''`, turn: column ? `t.${column}` : `''`, fact: column ? `t.${column}` : `''` }, true);
            const actual = series(db, { ...range, metric: 'cost', groupBy });
            expect(actual.map((p) => `${p.day} ${p.key}`), label).toEqual(expected.map((p) => `${p.day} ${p.key}`));
            actual.forEach((p, i) => expect(p.value, `${label} ${p.day} ${p.key}`).toBeCloseTo(expected[i].value, 7));
          }
        });
      }
      it(`${name}: by model, each day has the dollars of the frozen form, and no cost fact makes a row of the model ''`, () => {
        for (const [label, range] of SERIES_RANGES) {
          const expected = new Map(refBlendedCost(db, range, { view: `''`, turn: `''`, fact: `''` }, true).map((p) => [p.day, p.value]));
          const days = new Map<string, number>();
          const actual = series(db, { ...range, metric: 'cost', groupBy: 'model' });
          for (const p of actual) days.set(p.day, (days.get(p.day) ?? 0) + p.value);
          expect([...days.keys()], label).toEqual([...expected.keys()]);
          for (const [day, value] of expected) expect(days.get(day), `${label} ${day}`).toBeCloseTo(value, 7);
          // The frozen form, by the model of the fact: the two forms have the same rows but for the model ''.
          const frozen = refBlendedCost(db, range, { view: 'model', turn: 't.model', fact: 'f.model' }, true);
          const named = (rows: { day: string; key: string }[]) => new Set(rows.filter((p) => p.key !== '').map((p) => `${p.day} ${p.key}`));
          for (const id of named(frozen)) expect(named(actual).has(id), `${label} ${id}`).toBe(true);
        }
      });
    }
  });

  it('summary: each thread of a ledger, one by one', () => {
    const db = buildLedger(8, { turns: 500 });
    const ids = (db.prepare('SELECT DISTINCT terminal_id AS id FROM usage_turns').all() as { id: string }[]).map((row) => row.id);
    expect(ids.length).toBeGreaterThan(9);
    for (const terminalId of ids) expectSameSummary(summary(db, { terminalId }), referenceSummary(db, { terminalId }));
    db.close();
  });

  it('records: two days and two models with the same largest value give the day and the model that the reference gives', () => {
    const db = new Database(':memory:');
    initSchema(db);
    const turn = db.prepare(`INSERT INTO usage_turns (id, terminal_id, project_id, provider, model, started_at, ended_at, outcome, input_tokens, messages)
      VALUES (?, 'term-1', 'proj-a', 'claude-code', ?, ?, ?, 'idle', ?, 1)`);
    // Legacy turns: the figures are on the turn. Noon in New York, so each turn is on its own local day.
    const rows: [string, string, number][] = [
      ['2026-10-01', 'claude-haiku-5', 100], ['2026-10-02', 'claude-opus-5', 500], ['2026-10-03', 'claude-sonnet-5', 500],
      ['2026-10-04', 'claude-fable-5-2', 200], ['2026-10-05', 'openrouter/mystery-1', 500], ['2026-10-06', 'gpt-6-codex', 1],
    ];
    rows.forEach(([day, model, tokens], i) => turn.run(`t${i}`, model, `${day}T16:00:00.000Z`, `${day}T16:00:30.000Z`, tokens));
    const expected = referenceRecords(db);
    expect(expected.busiestDayTokens).toBe(500);
    expect(['2026-10-02', '2026-10-03', '2026-10-05']).toContain(expected.busiestDay);
    expect(['claude-opus-5', 'claude-sonnet-5', 'openrouter/mystery-1']).toContain(expected.topModel);
    expect(records(db)).toEqual(expected);
    db.close();
  });

  it('records: every day has the same value (no tokens at all), and the busiest day is still the same day', () => {
    const db = buildLedger(6, { turns: 300, zeroTokens: true });
    const expected = referenceRecords(db);
    expect(expected.busiestDayTokens).toBe(0);
    expect(expected.busiestDay).not.toBeNull();
    expect(records(db)).toEqual(expected);
    db.close();
  });
});
