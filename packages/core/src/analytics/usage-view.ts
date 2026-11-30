import type Database from 'better-sqlite3';
import {
  ALL_SURFACES, COVERAGE_SQL, TURN_END, TURN_END_CODE_SQL, TURN_ENDS, TURN_HAS_LENGTH_SQL, TURN_SECONDS_SQL, WORK_CAP_SECONDS,
  addTokens, ascending, blendedTotals, entry, listValueUsd, measure, newTokens, where,
} from './queries.js';
import type { FactPass, Measured, Range, TokenSums } from './queries.js';
import type { UsageCostRow, UsageCoverageRow, UsageView } from './usage-view-types.js';

/*
 * The Usage view of the Analytics screen: GET /api/analytics/usage. One payload for each refresh
 * of the page, for what `summary()`, `series()` and `top()` (queries.ts) do not give.
 *
 * THE DEFINITIONS. They are the contract of the payload (usage-view-types.ts).
 *
 * - The turns: the closed turns of the range, by the one rule of `Range` (queries.ts `where`):
 *   the dates, the project, the provider, and the surface (no surface is the thread turns,
 *   `surface: 'all'` is every surface, a name is that surface). Each figure below is of those turns.
 * - Coverage: the turns by harness (`provider`) and `transport`, in three counts. The coverage of
 *   a turn is the rule of `summary().coverage` (COVERAGE_SQL): `reported` is measured, `partial`
 *   is partial, and `missing` and `unsupported` are no usage. The rows add up to that summary.
 * - Outcomes: how each turn ended, by the one rule of the screen (queries.ts turnEnd): finished,
 *   asked, error, interrupted, and other for an end that the rule does not know.
 * - The turn length: the median and five groups, over the turns that have a length
 *   (TURN_HAS_LENGTH_SQL and TURN_SECONDS_SQL: the turns and the lengths of the `duration` metric
 *   of `series()`). The median of an even number of turns is the mean of the two middle turns.
 *   The groups: under 60 s; 60 s to under 600 s; 600 s to under 3,600 s; 3,600 s to 6 hours; over
 *   6 hours (the cap of the work time: such a turn was left open).
 * - Tool calls for each turn: the median of the tool calls of a turn, over the turns that
 *   reported usage (coverage `reported` or `partial`) or a tool call. A turn that reported
 *   nothing is not a turn with 0 tool calls: it is left out.
 * - Fast mode: the turns whose speed is known (`fast` is not NULL), and the ones in fast mode.
 * - Cost by model and by project: the blended dollars of EVERY surface of the dates, project and
 *   provider of the range, whatever `Range.surface` says: a cost figure of the screen always
 *   holds every surface (threads, runs of a schedule, Chat, voice, plugin assist), and the counts
 *   above are of the turns of the range. The rule is the rule of `summary().costUsd`: the dollars
 *   that the harness reported first, the list-price estimate otherwise. The rows of each list add
 *   up to `summary().everySurface.costUsd`, the Cost tile. The cost of a turn with no project
 *   (Chat, voice, a plugin call) is ONE row with the key ''. A cost fact that names no model
 *   belongs to the model of its turn.
 *   `noPrice`: a part of the usage of the row has no reported dollars and no list price, so the
 *   cost of that part is not known. A project or a model with no usage row has no cost row.
 *
 * SPEED. This runs on each refresh, and it is synchronous. It reads the turns of the range one
 * time (one row for each turn: the two medians need each value) and their facts one time
 * (`measure`, the read of `summary()`, with the project as the key: the same rows give the cost
 * by project and by model). scripts/bench-analytics-summary.mjs gives the times.
 */

/** The facts by project. The key is not a surface: the read takes the surfaces of the range that it is given (the caller asks for every surface). */
const BY_PROJECT: FactPass = { key: 't.project_id', perTurn: false, ownKey: true, costModelOfTurn: true };

const COVERAGE = { measured: 0, partial: 1, noUsage: 2 };
/** The upper ends of the first three groups of the turn length, in seconds. The fourth group ends at the work cap. */
const LENGTH_ENDS = [60, 600, 3600];

/** The median of a list of numbers. The list is sorted in place. null: the list is empty. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const mid = values.length >> 1;
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}

const total = (t: TokenSums): number => t.input + t.output + t.cache_read + t.cache_create;
/** True when a part of these tokens (the tokens with no reported dollars, by model) has no list price. */
function hasNoPrice(byModel: Map<string, TokenSums> | undefined): boolean {
  if (!byModel) return false;
  for (const [model, tokens] of byModel) if (total(tokens) > 0 && listValueUsd(model, tokens) === null) return true;
  return false;
}
/** The largest cost first; of two rows with the same cost, the one with no price, then the key. */
const byCost = (a: UsageCostRow, b: UsageCostRow): number =>
  b.costUsd - a.costUsd || Number(b.noPrice) - Number(a.noPrice) || ascending(a.key, b.key);

/** The blended dollars of what `measure` read with BY_PROJECT, by project and by model. */
function costRows(db: Database.Database, measured: Measured): { costByModel: UsageCostRow[]; costByProject: UsageCostRow[] } {
  const projects = [...measured.reportedBySurface.keys()].sort(ascending);
  const blended = blendedTotals(measured, projects, () => true);
  const name = db.prepare('SELECT name FROM sessions WHERE id = ?').pluck();
  const costByProject = projects.map((key): UsageCostRow => ({
    key, label: (name.get(key) as string | null | undefined) || key,
    costUsd: blended.byKey.get(key) ?? 0, noPrice: hasNoPrice(measured.unreported.get(key)),
  }));

  // The tokens with no reported dollars of each model, over the projects: they are priced by model, as the summary prices them.
  const unreported = new Map<string, TokenSums>();
  for (const byModel of measured.unreported.values()) {
    for (const [model, tokens] of byModel) addTokens(entry(unreported, model, newTokens), tokens);
  }
  const reported = new Map<string, number>();
  for (const byModel of measured.reportedByModel.values()) {
    for (const [model, usd] of byModel) reported.set(model, (reported.get(model) ?? 0) + usd);
  }
  const costByModel = [...reported.keys()].sort(ascending).map((key): UsageCostRow => {
    const tokens = unreported.get(key);
    const estimate = tokens ? listValueUsd(key, tokens) : 0;
    return { key, label: key, costUsd: reported.get(key)! + (estimate ?? 0), noPrice: estimate === null && total(tokens!) > 0 };
  });
  return { costByModel: costByModel.sort(byCost), costByProject: costByProject.sort(byCost) };
}

export function usageView(db: Database.Database, r: Range): UsageView {
  const w = where(r);
  const coverage = new Map<string, UsageCoverageRow>();
  const outcomes: number[] = TURN_ENDS.map(() => 0);
  const buckets = [0, 0, 0, 0, 0];
  const lengths: number[] = [];
  const toolCalls: number[] = [];
  const fast = { known: 0, fast: 0 };

  /*
   * The ONE read of the turns. The coverage and the outcome come as a code: a text column costs
   * more than a number for each row. `+surface` is in `where`: the plan is the plan of a range.
   */
  const rows = db.prepare(`SELECT provider, transport,
      CASE ${COVERAGE_SQL} WHEN 'reported' THEN ${COVERAGE.measured} WHEN 'partial' THEN ${COVERAGE.partial} ELSE ${COVERAGE.noUsage} END AS coverage,
      ${TURN_END_CODE_SQL} AS outcome,
      fast, tool_calls,
      CASE WHEN ${TURN_HAS_LENGTH_SQL} THEN ${TURN_SECONDS_SQL} END AS seconds
    FROM usage_turns WHERE ${w.sql}`).raw().all(...w.params) as [string, string, number, number, number | null, number, number | null][];

  for (const [provider, transport, covered, outcome, speed, tools, seconds] of rows) {
    const row = entry(coverage, `${provider}\u0000${transport}`, (): UsageCoverageRow => ({ provider, transport, measured: 0, partial: 0, noUsage: 0 }));
    if (covered === COVERAGE.measured) row.measured += 1;
    else if (covered === COVERAGE.partial) row.partial += 1;
    else row.noUsage += 1;

    outcomes[outcome] += 1;
    if (speed !== null) { fast.known += 1; if (speed === 1) fast.fast += 1; }
    if (covered !== COVERAGE.noUsage || tools > 0) toolCalls.push(tools);
    if (seconds !== null) {
      lengths.push(seconds);
      // The length is a float (the ledger computes it from two instants): the groups compare whole milliseconds.
      const length = Math.round(seconds * 1000) / 1000;
      const group = LENGTH_ENDS.findIndex((end) => length < end);
      buckets[group >= 0 ? group : length <= WORK_CAP_SECONDS ? 3 : 4] += 1;
    }
  }

  const medianSeconds = median(lengths);
  const turnsOf = (row: UsageCoverageRow): number => row.measured + row.partial + row.noUsage;
  return {
    coverage: [...coverage.values()].sort((a, b) => turnsOf(b) - turnsOf(a) || ascending(a.provider, b.provider) || ascending(a.transport, b.transport)),
    outcomes: { finished: outcomes[TURN_END.finished], asked: outcomes[TURN_END.asked], error: outcomes[TURN_END.error], interrupted: outcomes[TURN_END.interrupted], other: outcomes[TURN_END.other] },
    turnLength: { turns: lengths.length, medianSeconds: medianSeconds === null ? null : Math.round(medianSeconds), buckets },
    toolCallsPerTurn: { turns: toolCalls.length, median: median(toolCalls) },
    fast,
    // Every surface: a cost figure of the screen always holds them all.
    ...costRows(db, measure(db, { ...r, surface: ALL_SURFACES }, BY_PROJECT)),
  };
}
