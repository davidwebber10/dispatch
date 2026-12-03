#!/usr/bin/env node
// Benchmark of the Analytics summary queries (src/analytics/queries.ts). Not a test.
//
// summary() runs on each refresh of the Analytics page and for each thread header, and it is
// synchronous: its time is time that the daemon answers nothing else. This script builds a
// GENERATED ledger in a new temporary folder (about the size of a real one: 63,000 facts over
// 7,600 turns) and prints the mean time of summary({}), summary({from}), summary({terminalId}),
// records(), the Overview payload (src/analytics/overview.ts) and the Usage payload
// (src/analytics/usage-view.ts) for the last 30 days and for all time, and the two Threads payloads
// (src/analytics/threads.ts: the list, and one thread), over 20 runs each. It also prints the other
// reads of one refresh of the Usage view: the summary of the compare period, the series of the main
// chart, and the count of tool calls by name. A payload has a limit of about 40 ms on this ledger.
// The lines "overview part" are the two reads of the facts inside the Overview payload: they show
// where its time goes (all time: about 23 ms for the cost of each thread, 9 ms for the tool names,
// and the rest for the one read of the turns). The Overview does not read the tool names when four
// insights of a higher tier are in; all time has three at most (it has no compare period), so it
// always reads them: `overviewCheck.allTimeInsights` shows which insights each range selects.
// The Overview payload holds the coverage of its range (`overviewCheck.coverage`): the web makes
// no request for the summary on an Overview refresh, and the two figures are one rule
// (`overviewCheck.coverageIsOfSummary`).
//
// It takes no arguments and it never opens a real database: HOME is a temporary folder before
// the built code loads, and the database file is made inside it and removed at the end.
// BENCH_SCALE (a number, default 1) multiplies the size of the ledger, for example 22 for
// about 1.4 million facts.
//
// It reads the BUILT code. Build first:
//   pnpm --filter dispatch-server build && node packages/core/scripts/bench-analytics-summary.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-analytics-'));
process.env.HOME = home; // before the imports: no built module can then resolve the real home folder
const { default: Database } = await import('better-sqlite3');
const { initSchema } = await import('../dist/db/schema.js');
const { summary, records, series, top, summaryFactPlan, blendedCostByThread } = await import('../dist/analytics/queries.js');
// A build from before the Overview view has no such module.
const { overview } = await import('../dist/analytics/overview.js').catch(() => ({ overview: null }));
// A build from before the Usage view has no such module.
const { usageView } = await import('../dist/analytics/usage-view.js').catch(() => ({ usageView: null }));
// A build from before the Threads view has no such module.
const { threads: threadsList, thread: threadDetail } = await import('../dist/analytics/threads.js').catch(() => ({ threads: null, thread: null }));

const scale = Math.max(0.01, Number(process.env.BENCH_SCALE) || 1);
const TURNS = Math.round(7_600 * scale);
const FACTS = Math.round(63_000 * scale);
const RUNS = 20;

/** mulberry32: the same ledger on each run. */
let state = 20261128;
const next = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(next() * n);
const pick = (list) => list[int(list.length)];
const chance = (p) => next() < p;
const uuid = () => 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => int(16).toString(16));

const SURFACES = ['thread', 'thread', 'thread', 'thread', 'thread', 'thread', 'scheduled', 'scheduled', 'chat', 'voice', 'assist'];
const PROVIDERS = ['claude-code', 'claude-code', 'claude-code', 'codex', 'codex', 'opencode', 'grok'];
const MODELS = ['claude-opus-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-5', 'claude-haiku-5', 'claude-opus-4-8[1m]', 'gpt-6-codex', 'openrouter/mystery-1'];
const TOOLS = ['Read', 'Bash', 'Edit', 'Grep', 'Write', 'mcp__dispatch__report_status'];
const OUTCOMES = ['idle', 'idle', 'idle', 'idle', 'needs_help', 'scheduled', 'error', 'exit'];
const projects = Array.from({ length: 12 }, uuid);
const threads = Array.from({ length: Math.round(320 * Math.sqrt(scale)) }, () => ({ id: uuid(), project: pick(projects), provider: pick(PROVIDERS), session: uuid() }));
const DAYS = 120;
const END = Date.parse('2026-11-28T12:00:00.000Z');
const START = END - DAYS * 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const tokens = () => (chance(0.1) ? 0 : int(chance(0.1) ? 2_000_000 : 30_000));
const dollars = () => Math.round(next() * 300_000) / 100_000;

// The turns, oldest first, as a real ledger grows.
const turns = [];
for (let i = 0; i < TURNS; i++) {
  const surface = pick(SURFACES);
  const thread = pick(threads);
  const started = START + Math.floor((i + next()) * ((END - START) / TURNS));
  const seconds = chance(0.02) ? 9 * 3600 : int(1200) + 1;
  const legacy = i < TURNS * 0.1; // the oldest tenth is from before the ledger
  const interrupted = chance(0.03);
  const shape = legacy ? 'legacy' : pick(['usage', 'usage', 'usage', 'usage', 'usage', 'dollars', 'dollars', 'dollars', 'costFact', 'costFact', 'costOnly', 'silent']);
  turns.push({
    id: uuid(), surface, legacy, shape, facts: [],
    terminal_id: surface === 'thread' || surface === 'scheduled' ? thread.id : surface === 'assist' ? `assist:${int(3)}` : surface,
    project_id: thread.project, provider: thread.provider, session: thread.session, model: pick(MODELS),
    started_at: iso(started), ended_at: iso(interrupted ? started : started + seconds * 1000),
    outcome: interrupted ? 'interrupted' : pick(OUTCOMES), duration_ms: interrupted ? null : seconds * 1000,
    fast: pick([null, null, 0, 0, 1]),
  });
}
// The newest turn of a few threads is still open.
for (const t of turns.slice(-6)) if (!t.legacy) { t.ended_at = null; t.outcome = null; t.duration_ms = null; t.terminal_id = uuid(); }

// The facts: one usage fact (or one cost fact) for each turn that reported, then the rest at random.
const usageFact = (t) => ({ kind: 'usage', model: chance(0.15) ? pick(MODELS) : t.model, input: tokens(), output: tokens(), cache_read: tokens(), cache_create: tokens(),
  reported: t.shape === 'dollars' ? dollars() : null, coverage: chance(0.05) ? 'partial' : 'reported' });
const withFacts = turns.filter((t) => t.shape !== 'legacy' && t.shape !== 'silent');
let made = 0;
for (const t of withFacts) {
  if (t.shape === 'costOnly' || t.shape === 'costFact') { t.facts.push({ kind: 'cost', model: '', reported: dollars() }); made++; }
  if (t.shape !== 'costOnly') { t.facts.push(usageFact(t)); made++; }
}
while (made < FACTS) {
  const t = pick(withFacts);
  const roll = next();
  if (roll < 0.012) t.facts.push({ kind: 'compaction', model: '' });
  else if (roll < 0.42) t.facts.push({ kind: 'tool', model: t.model, tool_name: chance(0.9) ? pick(TOOLS) : null });
  else if (t.shape === 'costOnly') continue;
  else t.facts.push(usageFact(t));
  made++;
}

const file = path.join(home, 'bench.db');
const db = new Database(file);
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
initSchema(db);
const insertTurn = db.prepare(`INSERT INTO usage_turns
  (id, terminal_id, project_id, provider, model, role, started_at, ended_at, outcome,
   input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, messages, tool_calls, cost_usd, reported_cost_usd,
   telemetry_version, coverage, transport, external_session_id, duration_ms, surface, fast)
  VALUES (@id, @terminal_id, @project_id, @provider, @model, 'agent', @started_at, @ended_at, @outcome,
   @input, @output, @cache_read, @cache_create, @messages, @tool_calls, @cost_usd, @reported_cost_usd,
   @version, @coverage, @transport, @session, @duration_ms, @surface, @fast)`);
const insertFact = db.prepare(`INSERT INTO usage_facts
  (id, turn_id, terminal_id, provider, external_session_id, event_id, kind, model, source, parser_version, coverage, observed_at,
   input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, tool_calls, reported_cost_usd)
  VALUES (@id, @turn_id, @terminal_id, @provider, @session, @event_id, @kind, @model, 'structured', 1, @coverage, @observed_at,
   @input, @output, @cache_read, @cache_create, @tool_calls, @reported)`);
// The name of a tool is in the side table (db/telemetry.ts initFactTools).
const insertToolName = db.prepare('INSERT INTO usage_fact_tools (fact_id, tool_name) VALUES (?, ?)');
const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
db.transaction(() => {
  for (const t of turns) {
    const base = { id: t.id, terminal_id: t.terminal_id, project_id: t.project_id, provider: t.provider, model: t.model, started_at: t.started_at,
      ended_at: t.ended_at, outcome: t.outcome, session: t.session, duration_ms: t.duration_ms, surface: t.surface, fast: t.fast };
    if (t.legacy) {
      // A row from before the ledger: the figures are on the turn, with and without dollars.
      insertTurn.run({ ...base, input: tokens(), output: tokens(), cache_read: tokens(), cache_create: tokens(), messages: chance(0.2) ? 0 : int(8) + 1,
        tool_calls: int(6), cost_usd: chance(0.3) ? dollars() : 0, reported_cost_usd: null, version: 0, coverage: 'missing', transport: 'legacy', surface: 'thread', duration_ms: null });
      continue;
    }
    // The projection of the facts on the turn, as db/telemetry.ts refreshTurn keeps it.
    const counted = t.facts.filter((f) => f.kind !== 'compaction');
    const usage = t.facts.filter((f) => f.kind === 'usage');
    const reported = counted.filter((f) => f.reported != null);
    insertTurn.run({ ...base, input: sum(usage, (f) => f.input), output: sum(usage, (f) => f.output), cache_read: sum(usage, (f) => f.cache_read), cache_create: sum(usage, (f) => f.cache_create),
      messages: usage.length, tool_calls: t.facts.filter((f) => f.kind === 'tool').length,
      cost_usd: sum(reported, (f) => f.reported), reported_cost_usd: reported.length ? sum(reported, (f) => f.reported) : null,
      version: 1, transport: pick(['structured', 'structured', 'pty', 'runner']),
      coverage: !usage.length ? pick(['missing', 'missing', 'unsupported']) : usage.some((f) => f.coverage === 'partial') ? 'partial' : 'reported' });
    for (const f of t.facts) {
      const id = uuid();
      insertFact.run({ id, turn_id: t.id, terminal_id: t.terminal_id, provider: t.provider, session: t.session, event_id: `msg_${uuid()}`,
        kind: f.kind, model: f.model, coverage: f.coverage ?? 'reported', observed_at: t.started_at,
        input: f.input ?? 0, output: f.output ?? 0, cache_read: f.cache_read ?? 0, cache_create: f.cache_create ?? 0,
        tool_calls: f.kind === 'tool' ? 1 : 0, reported: f.reported ?? null });
      if (f.tool_name) insertToolName.run(id, f.tool_name);
    }
  }
})();
db.pragma('wal_checkpoint(TRUNCATE)');

const count = (sql) => db.prepare(sql).get().n;
const busiest = db.prepare(`SELECT terminal_id AS id, COUNT(*) AS n FROM usage_turns WHERE surface IN ('thread','scheduled') GROUP BY terminal_id ORDER BY n DESC LIMIT 1`).get();
const from = iso(END - 30 * 86_400_000);
// The compare period of the Usage view: the 30 days before `from`.
const compare = { from: iso(END - 60 * 86_400_000), to: from };

function time(fn) {
  fn(); fn(); // the page cache and the statement compiler are warm
  const times = [];
  for (let i = 0; i < RUNS; i++) { const t0 = performance.now(); fn(); times.push(performance.now() - t0); }
  times.sort((a, b) => a - b);
  return { meanMs: +(times.reduce((a, b) => a + b, 0) / RUNS).toFixed(2), medianMs: +times[RUNS >> 1].toFixed(2), maxMs: +times[RUNS - 1].toFixed(2) };
}

const all = summary(db, {});
const out = {
  ledger: {
    turns: count('SELECT COUNT(*) AS n FROM usage_turns'), legacyTurns: count('SELECT COUNT(*) AS n FROM usage_turns WHERE telemetry_version=0'),
    facts: count('SELECT COUNT(*) AS n FROM usage_facts'),
    factsByKind: Object.fromEntries(db.prepare('SELECT kind, COUNT(*) AS n FROM usage_facts GROUP BY kind').all().map((r) => [r.kind, r.n])),
    fileMb: +(fs.statSync(file).size / 1048576).toFixed(1),
  },
  runs: RUNS,
  'summary({})': time(() => summary(db, {})),
  'summary({from}) [the last 30 days]': time(() => summary(db, { from })),
  [`summary({terminalId}) [${busiest.n} turns]`]: time(() => summary(db, { terminalId: busiest.id })),
  'records()': time(() => records(db)),
  // The clock of the Overview is the end of the generated ledger, so each run reads the same turns.
  ...(overview ? {
    'overview({from}) [the last 30 days]': time(() => overview(db, { from }, new Date(END))),
    'overview({}) [all time]': time(() => overview(db, {}, new Date(END))),
    // The two reads of the facts that the Overview makes: the cost of each thread, and the tools by name.
    ...(typeof blendedCostByThread === 'function' ? {
      'overview part: blendedCostByThread({}) [all time]': time(() => blendedCostByThread(db, {})),
      'overview part: blendedCostByThread({from})': time(() => blendedCostByThread(db, { from })),
    } : {}),
    'overview part: top({tool, limit: -1}) [all time]': time(() => top(db, { dimension: 'tool', limit: -1 })),
  } : {}),
  // The Usage view: its payload, the summary of its compare period, the series of its main chart
  // (each metric by harness; cost and tokens also by model, the two slowest splits), and its top tools.
  ...(usageView ? {
    'usageView({from}) [the last 30 days]': time(() => usageView(db, { from })),
    'usageView({}) [all time]': time(() => usageView(db, {})),
    'usageView({from, surface: all})': time(() => usageView(db, { from, surface: 'all' })),
    'summary(compare) [the 30 days before]': time(() => summary(db, compare)),
    ...Object.fromEntries(['turns', 'toolCalls', 'workSeconds', 'tokens', 'cost'].flatMap((metric) => [
      [`series({from, ${metric}, provider})`, time(() => series(db, { from, metric, groupBy: 'provider' }))],
      [`series({${metric}, provider}) [all time]`, time(() => series(db, { metric, groupBy: 'provider' }))],
    ])),
    'series({from, tokens, model})': time(() => series(db, { from, metric: 'tokens', groupBy: 'model' })),
    'series({from, cost, model})': time(() => series(db, { from, metric: 'cost', groupBy: 'model' })),
    'series({cost, model}) [all time]': time(() => series(db, { metric: 'cost', groupBy: 'model' })),
    'series({from, cost, surface, surface: all})': time(() => series(db, { from, metric: 'cost', groupBy: 'surface', surface: 'all' })),
    'top({from, tool})': time(() => top(db, { from, dimension: 'tool' })),
    'top({tool}) [all time]': time(() => top(db, { dimension: 'tool' })),
  } : {}),
  // The Threads view: the list (each sort reads the same turns; `cost` is the default), and the busiest thread.
  ...(threadsList ? {
    'threads({}) [all time, the list]': time(() => threadsList(db, {}, new Date(END))),
    'threads({from}) [the last 30 days, the list]': time(() => threadsList(db, { from }, new Date(END))),
    'threads({sort: waited, limit: 200}) [all time]': time(() => threadsList(db, { sort: 'waited', limit: 200 }, new Date(END))),
    [`thread(id, {}) [all time, ${busiest.n} turns]`]: time(() => threadDetail(db, busiest.id, {}, new Date(END))),
    'thread(id, {from}) [the last 30 days]': time(() => threadDetail(db, busiest.id, { from }, new Date(END))),
  } : {}),
  // How SQLite reads the facts for summary({}). A build from before the one-pass summary has no such function.
  factPlan: typeof summaryFactPlan === 'function' ? summaryFactPlan(db, {}) : null,
  // A change of these figures between two runs of this script is a change of the answer, not of the speed.
  check: { turns: all.turns, totalTokens: all.totalTokens, costUsd: +all.costUsd.toFixed(4), costEstimatedUsd: +all.costEstimatedUsd.toFixed(4), compactions: all.compactions, fastTurns: all.fastTurns,
    workSeconds: all.workSeconds ?? null, toolCalls: all.toolCalls ?? null,
    // The cost of every surface: the Cost tile of the Usage view. It is `overviewCheck.allTimeCostUsd`, the Cost tile of the Overview.
    everySurfaceCostUsd: all.everySurface ? +all.everySurface.costUsd.toFixed(4) : null },
};
if (usageView) {
  const u = usageView(db, {});
  const usd = (rows) => +rows.reduce((n, row) => n + row.costUsd, 0).toFixed(4);
  // The cost rows hold every surface: they add up to the cost of every surface of the summary (`check.everySurfaceCostUsd`).
  out.usageCheck = {
    coverageRows: u.coverage.length, coverageTurns: u.coverage.reduce((n, row) => n + row.measured + row.partial + row.noUsage, 0),
    outcomes: u.outcomes, turnLength: u.turnLength, toolCallsPerTurn: u.toolCallsPerTurn, fast: u.fast,
    models: u.costByModel.length, projects: u.costByProject.length, costByModelUsd: usd(u.costByModel), costByProjectUsd: usd(u.costByProject),
    noPriceModels: u.costByModel.filter((row) => row.noPrice).map((row) => row.key),
  };
}
if (overview) {
  const o = overview(db, { from }, new Date(END));
  const everything = overview(db, {}, new Date(END));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  out.overviewCheck = {
    headline: o.headline, tiles: { ...o.tiles, cost: { value: +o.tiles.cost.value.toFixed(4), estimatedUsd: +o.tiles.cost.estimatedUsd.toFixed(4), previous: +o.tiles.cost.previous.toFixed(4) } },
    insights: o.insights.map((i) => `${i.id} ${i.score.toFixed(3)}`), allTimeCostUsd: +everything.tiles.cost.value.toFixed(4),
    allTimeInsights: everything.insights.map((i) => `${i.id} ${i.score.toFixed(3)}`),
    // A build from before the coverage of the Overview has no such figure.
    coverage: o.coverage ?? null, allTimeCoverage: everything.coverage ?? null,
    coverageIsOfSummary: o.coverage ? same(o.coverage, summary(db, { from, to: new Date(END).toISOString() }).coverage) && same(everything.coverage, summary(db, { to: new Date(END).toISOString() }).coverage) : null,
  };
}
if (threadsList) {
  const t = threadsList(db, {}, new Date(END));
  const one = threadDetail(db, busiest.id, {}, new Date(END));
  out.threadsCheck = {
    tiles: t.tiles, total: t.total, topShare: t.topShare && { threads: t.topShare.threads, share: +t.topShare.share.toFixed(6) },
    first: t.rows[0] && { terminalId: t.rows[0].terminalId, costUsd: t.rows[0].costUsd === null ? null : +t.rows[0].costUsd.toFixed(4), turns: t.rows[0].turns, waits: t.rows[0].waits },
    noPriceRows: t.rows.filter((row) => row.costUsd === null).length,
    thread: { turns: one.thread.turns, marks: one.marks.length, marksTruncated: one.marksTruncated, rangeShare: one.rangeShare === null ? null : +one.rangeShare.toFixed(6), models: one.models.length, coverage: one.coverage },
  };
}
console.log(JSON.stringify(out, null, 2));

db.close();
fs.rmSync(home, { recursive: true, force: true });
