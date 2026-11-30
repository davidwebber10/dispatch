/**
 * The Overview analytics payload: GET /api/analytics/overview.
 *
 * Types only, with no imports, so the web client imports this file directly
 * (packages/web/src/api/types.ts re-exports it) and the two sides cannot drift.
 * The rules behind each figure are at the top of analytics/overview.ts.
 *
 * Privacy: counts, ids, the labels of the owner's own threads, model and tool names, dollars.
 * Never the text of a message.
 */

export interface OverviewRange {
  /** null: all time. */
  from: string | null;
  to: string;
  /** The number of local days that the range covers. null: all time. */
  days: number | null;
}

export interface OverviewHeadline {
  /** Agent work: the sum of the turn lengths, each one capped at 6 hours. */
  workSeconds: number;
  /**
   * The active days of the range. An active day is a local day with a closed turn of ANY surface
   * that passes the project and provider filters: the day set of the streak and of the calendar.
   */
  activeDays: number;
  rangeDays: number | null;
  /** The run of active days that ends today or yesterday: all time, every surface, with the filters. */
  currentStreak: number;
  /** The longest run of active days: all time, every surface, with the filters. (`records.bestStreak` has no filter.) */
  bestStreak: number;
  /** Thread turns of the range. */
  turns: number;
  threads: number;
  projects: number;
}

export interface OverviewTiles {
  work: { value: number; previous: number | null };
  /** The blended dollars of every surface. `estimatedUsd` is the part that is a list-price estimate. */
  cost: { value: number; estimatedUsd: number; previous: number | null };
  /** `share`: the part of the thread turns that ended with a question for the owner. null: no turns. */
  asked: { share: number | null; previousShare: number | null; asked: number; turns: number };
  /** The largest number of thread turns open at the same instant, and the instant of the first peak. */
  peak: { value: number; at: string | null };
}

export type OverviewVersusKey = 'workSeconds' | 'threads' | 'toolCalls' | 'turns' | 'asked';
export interface OverviewVersusRow { key: OverviewVersusKey; value: number; previous: number | null }

export interface OverviewRecords {
  busiestDay: { day: string; turns: number } | null;
  /** `days`: the local days from the first turn of the thread to its last turn, both included. */
  longestThread: { terminalId: string; label: string; turns: number; days: number } | null;
  longestTurnSeconds: number;
  mostToolsInTurn: number;
  /** The longest run of days with a closed turn of any surface: all time, NO filter. */
  bestStreak: number;
  peakConcurrency: number;
  workSeconds: number;
  toolCalls: number;
}

/** `score` ranks the candidates (analytics/overview.ts states the rule of each). */
export type OverviewInsight =
  | { id: 'waits'; score: number; count: number; medianSeconds: number; p90Seconds: number;
      topThread: { terminalId: string; label: string; waits: number } | null }
  | { id: 'asked'; score: number; share: number; previousShare: number; asked: number; turns: number }
  | { id: 'longestRun'; score: number; seconds: number; toolCalls: number; terminalId: string; label: string;
      provider: string; startedAt: string }
  | { id: 'costShare'; score: number; share: number; costUsd: number; totalUsd: number; terminalId: string;
      label: string; nextShare: number | null }
  | { id: 'busyHour'; score: number; hour: number; share: number; outsideShare: number }
  | { id: 'topTool'; score: number; name: string; calls: number; share: number; totalCalls: number };

export type OverviewInsightId = OverviewInsight['id'];

export interface OverviewAnalytics {
  range: OverviewRange;
  /** The period of the same length that ends at `range.from`. null: all time. */
  compare: { from: string; to: string } | null;
  headline: OverviewHeadline;
  tiles: OverviewTiles;
  /** Five rows, in the order of OverviewVersusKey. */
  versus: OverviewVersusRow[];
  /** 7 rows (Sunday to Saturday) of 24 local hours: thread turns that started in the 90 days before `range.to`. */
  heatmap: number[][];
  /**
   * Turns of every surface, with the filters, for each local day of 26 whole weeks: a day with a
   * count is an active day. `start` is the Sunday of the first week; the last week is the current
   * week, so the days after today hold 0.
   */
  calendar: { start: string; values: number[] };
  /** All time. The filters do not apply. */
  records: OverviewRecords;
  /** At most 4, the highest score first. */
  insights: OverviewInsight[];
  /**
   * The usage coverage of the thread turns of the range, with the filters: the number of turns of
   * each kind, by the rule of `Summary.coverage` (analytics/queries.ts). The header chip of the
   * Overview view shows it; the coverage strip of the Usage view shows the figure of the summary.
   */
  coverage: { reported: number; partial: number; missing: number; unsupported: number };
}
