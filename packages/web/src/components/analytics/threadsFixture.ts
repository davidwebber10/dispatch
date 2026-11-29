import type { ThreadAnalytics, ThreadMark, ThreadRow, ThreadsAnalytics } from '../../api/types';

/*
 * Payloads in the real shape, shared by the Threads view tests. The figures are those of the
 * design mock (spec 2026-11-28-analytics-redesign-design.md, section 4).
 */

const row = (o: Partial<ThreadRow> & { terminalId: string; label: string }): ThreadRow => ({
  projectId: 'p1', projectName: 'Storefront', provider: 'claude-code', costUsd: 0, costEstimatedUsd: 0, turns: 1, toolCalls: 0,
  workSeconds: 60, asked: 0, askedShare: 0, medianWaitSeconds: null, waits: 0,
  firstAt: '2026-10-09T15:00:00.000Z', lastAt: '2026-10-27T15:00:00.000Z', archived: false, ...o,
});

export const THREAD_ROWS: ThreadRow[] = [
  row({ terminalId: 't1', label: 'Storefront rebuild', costUsd: 1120, costEstimatedUsd: 300, turns: 1474, toolCalls: 7076, workSeconds: 162_360, asked: 212, askedShare: 212 / 1474, medianWaitSeconds: 84, waits: 200 }),
  row({ terminalId: 't2', label: 'Ops general', projectId: 'p2', projectName: 'Ops console', costUsd: 702, turns: 906, toolCalls: 4841, workSeconds: 95_040, asked: 82, askedShare: 82 / 906, medianWaitSeconds: 192, waits: 80, lastAt: '2026-11-19T15:00:00.000Z' }),
  row({ terminalId: 't3', label: 'Catalog sync', costUsd: 455, turns: 661, toolCalls: 2042, workSeconds: 60_840, asked: 73, askedShare: 73 / 661, medianWaitSeconds: 54, waits: 70, lastAt: '2026-11-19T15:00:00.000Z' }),
  row({ terminalId: 't4', label: 'Forecast model', projectId: 'p3', projectName: 'Forecasts', provider: 'codex', costUsd: null, turns: 214, toolCalls: 6120, workSeconds: 78_120, asked: 6, askedShare: 6 / 214, medianWaitSeconds: 2460, waits: 6, lastAt: '2026-11-15T15:00:00.000Z' }),
  row({ terminalId: 't5', label: 'Nightly cost check', projectId: 'p4', projectName: 'Data platform', costUsd: 96, turns: 255, toolCalls: 808, workSeconds: 16_560, asked: 15, askedShare: 15 / 255, medianWaitSeconds: 720, waits: 15, lastAt: '2026-10-09T15:00:00.000Z', archived: true }),
  row({ terminalId: 't6', label: 'Local model test', projectId: 'p5', projectName: 'Dispatch', provider: 'opencode', costUsd: 9.15, turns: 34, toolCalls: 61, workSeconds: 1440, lastAt: '2026-11-07T15:00:00.000Z' }),
];

export function threadsFixture(over: Partial<ThreadsAnalytics> = {}): ThreadsAnalytics {
  return {
    tiles: {
      active: { value: 79, previous: 64 }, started: 52, continued: 27,
      median: { turns: 9, workSeconds: 3960 }, waitingNow: { count: 3, longestSeconds: 7800 },
    },
    total: 79,
    topShare: { threads: 3, share: 0.8 },
    rows: THREAD_ROWS,
    providers: ['claude-code', 'codex', 'opencode'],
    ...over,
  };
}

export function emptyThreads(): ThreadsAnalytics {
  return {
    tiles: { active: { value: 0, previous: 0 }, started: 0, continued: 0, median: null, waitingNow: { count: 0, longestSeconds: null } },
    total: 0, topShare: null, rows: [], providers: [],
  };
}

/** 30 marks: 25 finished, 3 that asked, 1 error, 1 interrupted. */
export const THREAD_MARKS: ThreadMark[] = Array.from({ length: 30 }, (_, i): ThreadMark => ({
  startedAt: new Date(Date.parse('2026-10-09T15:00:00.000Z') + i * 3_600_000).toISOString(),
  outcome: i === 11 ? 'error' : i === 22 ? 'interrupted' : i % 8 === 3 ? 'needs_help' : 'idle',
  seconds: i === 22 ? null : 60 + i,
}));

export function threadFixture(over: Partial<ThreadAnalytics> = {}): ThreadAnalytics {
  return {
    thread: THREAD_ROWS[0],
    rangeShare: 0.44,
    models: ['claude-opus-5-5', 'claude-fable-5-1'],
    coverage: { reported: 1386, partial: 60, missing: 28, unsupported: 0 },
    marks: THREAD_MARKS,
    marksTruncated: false,
    ...over,
  };
}
