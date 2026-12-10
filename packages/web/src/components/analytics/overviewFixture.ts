import type { OverviewAnalytics, OverviewInsight } from '../../api/types';

/*
 * A payload in the real shape, shared by the Overview view tests. The figures are those of the
 * design mock (spec 2026-11-28-analytics-redesign-design.md). The calendar ends with the current
 * week, as the daemon sends it, so the fixture makes its start from today.
 */

const p = (n: number) => String(n).padStart(2, '0');
const dayString = (d: Date) => `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;

/** The Sunday of the first of the 26 weeks that end with the current week. */
export function fixtureCalendarStart(today = new Date()): Date {
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  d.setDate(d.getDate() - d.getDay() - 25 * 7);
  return d;
}
/** The number of days from the start of the calendar to today, today included. */
export function fixtureCalendarDays(today = new Date()): number {
  return 25 * 7 + today.getDay() + 1;
}

export const INSIGHT: { [K in OverviewInsight['id']]: Extract<OverviewInsight, { id: K }> } = {
  waits: { id: 'waits', score: 4.43, count: 854, medianSeconds: 102, p90Seconds: 1560, topThread: { terminalId: 't1', label: 'Storefront rebuild', waits: 120 } },
  asked: { id: 'asked', score: 4.35, share: 0.11, previousShare: 0.17, asked: 275, turns: 2534 },
  longestRun: { id: 'longestRun', score: 2.83, seconds: 17_940, toolCalls: 1436, terminalId: 't4', label: 'Forecast model', provider: 'codex', startedAt: '2026-11-13T15:00:00.000Z' },
  costShare: { id: 'costShare', score: 2.44, share: 0.44, costUsd: 1120, totalUsd: 2610, terminalId: 't1', label: 'Storefront rebuild', nextShare: 0.27 },
  busyHour: { id: 'busyHour', score: 0.12, hour: 16, share: 0.12, outsideShare: 0.43 },
  topTool: { id: 'topTool', score: 0.55, name: 'Bash', calls: 9518, share: 0.55, totalCalls: 17_305 },
};

export function overviewFixture(overrides: Partial<OverviewAnalytics> = {}): OverviewAnalytics {
  const heatmap = Array.from({ length: 7 }, (_, weekday) => Array.from({ length: 24 }, (_, hour) => (weekday * 7 + hour * 3) % 40));
  heatmap[1][16] = 181;   // Monday 16:00: the busiest hour
  heatmap[0][3] = 0;
  heatmap[2][9] = 1;
  const values = Array(182).fill(0) as number[];
  const days = fixtureCalendarDays();
  for (let i = 0; i < days; i += 3) values[i] = 1 + (i % 7);
  values[days - 1] = 5;   // today
  return {
    range: { from: '2026-10-30T00:00:00.000Z', to: '2026-11-28T12:00:00.000Z', days: 30 },
    compare: { from: '2026-09-30T12:00:00.000Z', to: '2026-10-30T00:00:00.000Z' },
    headline: { workSeconds: 630_000, activeDays: 28, rangeDays: 30, currentStreak: 3, bestStreak: 20, turns: 2534, threads: 79, projects: 11 },
    tiles: {
      work: { value: 630_000, previous: 520_000 },
      cost: { value: 2610, estimatedUsd: 1140, previous: 2300 },
      asked: { share: 0.1085, previousShare: 0.17, asked: 275, turns: 2534 },
      peak: { value: 7, at: '2026-11-28T05:05:00.000Z' },
    },
    versus: [
      { key: 'workSeconds', value: 630_000, previous: 520_000 },
      { key: 'threads', value: 79, previous: 64 },
      { key: 'toolCalls', value: 22_964, previous: 21_664 },
      { key: 'turns', value: 2534, previous: 3128 },
      { key: 'asked', value: 275, previous: 529 },
    ],
    heatmap,
    calendar: { start: dayString(fixtureCalendarStart()), values },
    records: {
      busiestDay: { day: '2026-10-12', turns: 459 },
      longestThread: { terminalId: 't1', label: 'Storefront rebuild', turns: 1474, days: 18 },
      longestTurnSeconds: 17_940, mostToolsInTurn: 1436, bestStreak: 20, peakConcurrency: 7, workSeconds: 1_324_800, toolCalls: 48_211,
    },
    insights: [INSIGHT.waits, INSIGHT.asked, INSIGHT.longestRun, INSIGHT.costShare],
    // 1,698 of the 2,534 turns measured: 67%. The figures of the summary of the Usage fixture.
    coverage: { reported: 1698, partial: 507, missing: 300, unsupported: 29 },
    ...overrides,
  };
}

/** A payload with no turn at all: what the daemon sends for an empty ledger. */
export function emptyOverview(): OverviewAnalytics {
  const base = overviewFixture();
  return {
    ...base,
    headline: { workSeconds: 0, activeDays: 0, rangeDays: 30, currentStreak: 0, bestStreak: 0, turns: 0, threads: 0, projects: 0 },
    tiles: { work: { value: 0, previous: 0 }, cost: { value: 0, estimatedUsd: 0, previous: 0 }, asked: { share: null, previousShare: null, asked: 0, turns: 0 }, peak: { value: 0, at: null } },
    versus: base.versus.map((row) => ({ ...row, value: 0, previous: 0 })),
    heatmap: Array.from({ length: 7 }, () => Array(24).fill(0)),
    calendar: { start: base.calendar.start, values: Array(182).fill(0) },
    records: { busiestDay: null, longestThread: null, longestTurnSeconds: 0, mostToolsInTurn: 0, bestStreak: 0, peakConcurrency: 0, workSeconds: 0, toolCalls: 0 },
    insights: [],
    coverage: { reported: 0, partial: 0, missing: 0, unsupported: 0 },
  };
}
