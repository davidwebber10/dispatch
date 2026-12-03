/**
 * The Usage view payload: GET /api/analytics/usage.
 *
 * Types only, with no imports, so the web client imports this file directly
 * (packages/web/src/api/types.ts re-exports it) and the two sides cannot drift.
 * The rules behind each figure are at the top of analytics/usage-view.ts.
 *
 * Privacy: counts, ids, the names of the owner's own projects, model names, dollars.
 * Never the text of a message.
 */

/** The turns of one harness on one transport, by usage coverage. The three counts add up to its turns. */
export interface UsageCoverageRow {
  /** The harness: `claude-code`, `codex`, ... */
  provider: string;
  /** `structured` (Pretty), `pty` (terminal), `runner` (a run of a schedule), `legacy` (a turn from before the ledger). */
  transport: string;
  /** Turns with reported usage. */
  measured: number;
  /** Turns with a part of their usage. */
  partial: number;
  /** Turns with no usage: none arrived, or the transport reports none. */
  noUsage: number;
}

/** How the turns of the range ended, by the one rule of the screen (analytics/queries.ts turnEnd). The five counts add up to the turns. */
export interface UsageOutcomes {
  /** The turn came to its end (`idle`, `scheduled`). */
  finished: number;
  /** The turn ended with a question for the owner (`needs_help`). */
  asked: number;
  /** The turn failed (`error`). */
  error: number;
  /** The turn was cut: a restart (`interrupted`), or the end of the harness process (`exit`). */
  interrupted: number;
  /** An end that the rule does not know. */
  other: number;
}

export interface UsageTurnLength {
  /** The turns that have a length. An interrupted turn has none. */
  turns: number;
  /** The median length in whole seconds. null: no turn has a length. */
  medianSeconds: number | null;
  /** Five counts: under 1 minute, 1 to 10 minutes, 10 to 60 minutes, 1 to 6 hours, over 6 hours. */
  buckets: number[];
}

/** The blended dollars of one model or one project. */
export interface UsageCostRow {
  key: string;
  /** The name of the project, or the model id. */
  label: string;
  /** The dollars that the harness reported, plus the list-price estimate for usage with no reported dollars. */
  costUsd: number;
  /** True when a part of the usage has no reported dollars and no list price: `costUsd` does not hold it. */
  noPrice: boolean;
}

export interface UsageView {
  /** The largest number of turns first. */
  coverage: UsageCoverageRow[];
  outcomes: UsageOutcomes;
  turnLength: UsageTurnLength;
  /** The median number of tool calls of a turn, over the turns that reported usage or a tool call. null: no such turn. */
  toolCallsPerTurn: { turns: number; median: number | null };
  /** `known`: the turns whose speed is known. `fast`: the ones of them that ran in fast mode. */
  fast: { known: number; fast: number };
  /** Every model of the range, the largest cost first, for EVERY surface: the rows add up to `summary().everySurface.costUsd` (the Cost tile). */
  costByModel: UsageCostRow[];
  /**
   * Every project of the range, the largest cost first, for EVERY surface: the rows add up to
   * `summary().everySurface.costUsd`. The row with the key '' holds the cost of the turns with no
   * project (Chat, voice, plugin calls).
   */
  costByProject: UsageCostRow[];
}
