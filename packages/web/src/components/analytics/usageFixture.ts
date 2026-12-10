import type { AnalyticsSummary, AnalyticsTopRow, UsageView } from '../../api/types';

/*
 * Payloads in the real shapes, shared by the Usage view tests. The counts are those of the design
 * mock (spec 2026-11-28-analytics-redesign-design.md, section 3); the dollars are made up.
 */

/** The summary of the range: 2,534 thread turns. */
export function usageSummary(over: Partial<AnalyticsSummary> = {}): AnalyticsSummary {
  return {
    turns: 2534, threads: 79,
    inputTokens: 10_000_000, outputTokens: 41_200_000, cacheReadTokens: 1_920_000_000, cacheCreateTokens: 28_800_000, totalTokens: 2_000_000_000,
    unreportedTurns: 329,
    costUsd: 2610, costEstimatedUsd: 1140, reportedCostUsd: 1470, apiValueUsd: 9000, valueIsPartial: true,
    coverage: { reported: 1698, partial: 507, missing: 300, unsupported: 29 },
    pricingVersion: 'test', compactions: 41, fastTurns: 30, workSeconds: 630_000, toolCalls: 22_964,
    bySurface: {
      thread: { turns: 2500, tokens: 1_990_000_000, costUsd: 2589 },
      scheduled: { turns: 34, tokens: 10_000_000, costUsd: 21 },
      chat: { turns: 120, tokens: 30_000_000, costUsd: 164 },
      voice: { turns: 9, tokens: 400_000, costUsd: 38 },
      assist: { turns: 40, tokens: 900_000, costUsd: 7 },
    },
    // Every surface: the total of the five rows above. The thread surfaces are $2,610 of it.
    everySurface: { costUsd: 2819, costEstimatedUsd: 1200, reportedCostUsd: 1619, costIsPartial: true },
    ...over,
  };
}

/** The summary of the compare period: the period of the same length before the range. */
export function previousSummary(over: Partial<AnalyticsSummary> = {}): AnalyticsSummary {
  return usageSummary({
    turns: 3128, threads: 64, outputTokens: 36_800_000, costUsd: 2900, costEstimatedUsd: 900, workSeconds: 520_000, toolCalls: 21_664,
    everySurface: { costUsd: 3100, costEstimatedUsd: 950, reportedCostUsd: 2150, costIsPartial: true }, ...over,
  });
}

export function usageView(over: Partial<UsageView> = {}): UsageView {
  return {
    coverage: [
      { provider: 'claude-code', transport: 'pty', measured: 1100, partial: 400, noUsage: 260 },
      { provider: 'claude-code', transport: 'structured', measured: 480, partial: 13, noUsage: 0 },
      { provider: 'codex', transport: 'pty', measured: 100, partial: 60, noUsage: 22 },
      { provider: 'codex', transport: 'structured', measured: 18, partial: 34, noUsage: 13 },
      { provider: 'opencode', transport: 'structured', measured: 0, partial: 0, noUsage: 34 },
    ],
    outcomes: { finished: 2219, asked: 275, error: 20, interrupted: 20, other: 0 },
    turnLength: { turns: 2500, medianSeconds: 28, buckets: [1640, 680, 150, 25, 5] },
    toolCallsPerTurn: { turns: 2205, median: 4 },
    fast: { known: 500, fast: 30 },
    costByModel: [
      { key: 'claude-opus-5-5', label: 'claude-opus-5-5', costUsd: 1210, noPrice: false },
      { key: 'claude-fable-5-2', label: 'claude-fable-5-2', costUsd: 790, noPrice: false },
      { key: 'claude-fable-5-1', label: 'claude-fable-5-1', costUsd: 420, noPrice: false },
      { key: 'claude-sonnet-5-5', label: 'claude-sonnet-5-5', costUsd: 120, noPrice: false },
      { key: 'claude-haiku-5', label: 'claude-haiku-5', costUsd: 61, noPrice: false },
      { key: 'x-small-1', label: 'x-small-1', costUsd: 6, noPrice: false },
      { key: '', label: '', costUsd: 3, noPrice: false },
      { key: 'gpt-6-astra', label: 'gpt-6-astra', costUsd: 0, noPrice: true },
    ],
    costByProject: [
      { key: 'p-store', label: 'Storefront', costUsd: 1575, noPrice: false },
      { key: 'p-ops', label: 'Ops console', costUsd: 702, noPrice: false },
      { key: 'p-data', label: 'Data platform', costUsd: 188, noPrice: false },
      { key: 'p-dispatch', label: 'Dispatch', costUsd: 96, noPrice: false },
      { key: 'p-five', label: 'Forecasts', costUsd: 49, noPrice: true },
    ],
    ...over,
  };
}

export const EMPTY_USAGE: UsageView = {
  coverage: [], outcomes: { finished: 0, asked: 0, error: 0, interrupted: 0, other: 0 },
  turnLength: { turns: 0, medianSeconds: null, buckets: [0, 0, 0, 0, 0] },
  toolCallsPerTurn: { turns: 0, median: null }, fast: { known: 0, fast: 0 }, costByModel: [], costByProject: [],
};

export const TOP_TOOLS: AnalyticsTopRow[] = [
  { key: 'Bash', label: 'Bash', value: 9518 },
  { key: 'Read', label: 'Read', value: 1290 },
  { key: 'mcp__dispatch__report_status', label: 'mcp__dispatch__report_status', value: 491 },
];
