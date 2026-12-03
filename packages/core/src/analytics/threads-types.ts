/**
 * The Threads analytics payloads: GET /api/analytics/threads and GET /api/analytics/threads/:terminalId.
 *
 * Types only, with no imports, so the web client imports this file directly
 * (packages/web/src/api/types.ts re-exports it) and the two sides cannot drift.
 * The rules behind each figure are at the top of analytics/threads.ts.
 *
 * Privacy: counts, ids, the labels of the owner's own threads and projects, model names, dollars.
 * Never the text of a message.
 */

/** The orders of the list. Each one is descending; `lastAt`, then the thread id, break a tie. */
export type ThreadsSort = 'cost' | 'turns' | 'workSeconds' | 'asked' | 'waited' | 'lastAt';

/** One thread: its thread turns of the range. */
export interface ThreadRow {
  terminalId: string;
  /** The label of the thread. The id when the thread is gone. */
  label: string;
  /** The project and the provider of the newest turn of the thread in the range. */
  projectId: string;
  /** The name of the project. The id when the project is gone. */
  projectName: string;
  provider: string;
  /**
   * The blended dollars: the dollars that the harness reported first, the list estimate
   * otherwise. null: "no price", the thread has tokens, no dollars for them and no list price.
   */
  costUsd: number | null;
  /** The part of `costUsd` that is a list estimate. */
  costEstimatedUsd: number;
  turns: number;
  toolCalls: number;
  /** Agent work: the sum of the turn lengths, each one capped at 6 hours. */
  workSeconds: number;
  /** Turns that ended with a question for the owner (`needs_help`). */
  asked: number;
  /** `asked` against `turns`. 0 with no turn. */
  askedShare: number;
  /** The median wait for the owner. null: no wait. */
  medianWaitSeconds: number | null;
  /** The number of waits (the wait rule of analytics/overview.ts). */
  waits: number;
  /** The start of the first and of the newest turn in the range. null only in the detail of a thread with no turn in the range. */
  firstAt: string | null;
  lastAt: string | null;
  /** The thread is archived or gone: the app cannot open it. */
  archived: boolean;
}

export interface ThreadsTiles {
  /** Threads with a turn in the range. `previous`: the same for the compare period; null with no `from`. */
  active: { value: number; previous: number | null };
  /** Active threads whose first turn of all time is in the range. */
  started: number;
  /** The other active threads. */
  continued: number;
  /** The median thread of the range: its turns, and the median agent work. null: no thread. */
  median: { turns: number; workSeconds: number } | null;
  /**
   * Threads that wait for the owner at this instant, and the longest of these waits. It is about now,
   * not about the range: the newest turn of the thread asked, and the app shows the thread as a
   * question for the owner (its status is `needs_input`, it is not archived, and the owner did not
   * mark it complete or resting). analytics/threads.ts states the rule.
   */
  waitingNow: { count: number; longestSeconds: number | null };
}

export interface ThreadsAnalytics {
  tiles: ThreadsTiles;
  /** Threads in the range: the length of the whole list, not of `rows`. */
  total: number;
  /**
   * The share of the cost of the range that the most expensive threads hold (3 at most). The cost
   * of the range is the blended dollars of EVERY surface (the Cost tile of the screen). null: that cost is 0.
   */
  topShare: { threads: number; share: number } | null;
  /** One page of the list, in the order of the request. */
  rows: ThreadRow[];
  /** Each provider that has a thread turn, all time and with no filter, in rising order: the domain of the colour scale. */
  providers: string[];
}

/**
 * How a turn ended, by the one rule of the screen (analytics/queries.ts turnEnd): `finished`
 * (`idle`, `scheduled`), `asked` (`needs_help`), `error`, `interrupted` (`interrupted`, `exit`),
 * and `other` for an end that the rule does not know. The keys of UsageOutcomes are the same words.
 */
export type ThreadMarkOutcome = 'finished' | 'asked' | 'error' | 'interrupted' | 'other';

export interface ThreadMark {
  startedAt: string;
  outcome: ThreadMarkOutcome;
  /** The length of the turn. null: the turn has no length. */
  seconds: number | null;
}

export interface ThreadAnalytics {
  /** The row of the thread, for the range. */
  thread: ThreadRow;
  /**
   * The share of the cost of the range that this thread holds. The cost of the range is the
   * blended dollars of EVERY surface: the share of the `costShare` insight of the Overview.
   * null: that cost is 0, or the thread has no price.
   */
  rangeShare: number | null;
  /** The models of the thread in the range, the one with the most tokens first. */
  models: string[];
  /** The turns of the thread in the range, by the coverage of their usage. */
  coverage: { reported: number; partial: number; missing: number; unsupported: number };
  /** The turns of the thread in the range, the oldest first: the newest 600 at most. */
  marks: ThreadMark[];
  /** True when the thread has more turns in the range than `marks` holds. */
  marksTruncated: boolean;
}
