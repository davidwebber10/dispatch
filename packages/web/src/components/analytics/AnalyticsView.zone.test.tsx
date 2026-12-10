import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// The BROWSER runs in Los Angeles. The DAEMON runs in Indianapolis (its zone comes from
// GET /api/analytics/tracking). Each test file has its own process, so this zone holds for the file.
process.env.TZ = 'America/Los_Angeles';

import { AnalyticsView } from './AnalyticsView';
import { api, usageApi } from '../../api/client';
import { CP_FIXTURE } from './controlPlaneFixture';
import { overviewFixture } from './overviewFixture';
import { usageSummary, usageView } from './usageFixture';
import { pivot, resetUsageChartChoice } from './UsageAnalytics';
import { threadFixture, threadsFixture } from './threadsFixture';
import { dayRange, fmtDayShort, localDayStart, localDayString, startOfLocalDay } from './parts';

/*
 * The date bug of 4.16.1 (review of b2e8e3cf, open point 2): "A browser in a different time zone
 * from the daemon can show day counts that differ by one." The daemon puts each turn on a day of
 * ITS clock (SQLite `localtime`). The views must use that clock too, not the browser's: for the
 * range, today, the calendar and the day of the Threads view.
 *
 * The clock: 2026-11-29 06:30 UTC. In Indianapolis (UTC-5) that is Sunday Nov 29, 01:30. In Los
 * Angeles (UTC-8) it is still Saturday Nov 28, 22:30. The daemon's today is Nov 29.
 */
const DAEMON = 'America/Indianapolis';
const NOW = '2026-11-29T06:30:00.000Z';
/** Midnight of Nov 29 in Indianapolis, and the start of the last 30 days there (Oct 31, still daylight time). */
const DAEMON_TODAY = '2026-11-29';
const DAEMON_MIDNIGHT = '2026-11-29T05:00:00.000Z';
const RANGE_FROM = '2026-10-31T04:00:00.000Z';
/** A day of the Usage chart, and its two midnights in Indianapolis. */
const DAY = '2026-11-12';
const DAY_FROM = '2026-11-12T05:00:00.000Z';
const DAY_TO = '2026-11-13T05:00:00.000Z';

function stubAll() {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z', timeZone: DAEMON } as any);
  // The calendar as the daemon sends it: whole weeks from a Sunday, through ITS today (Sunday Nov 29).
  const overview = overviewFixture();
  overview.calendar = { ...overview.calendar, start: '2026-11-22', values: [1, 2, 3, 0, 4, 5, 6, 7] };
  return {
    summary: vi.spyOn(api, 'analyticsSummary').mockResolvedValue(usageSummary()),
    series: vi.spyOn(api, 'analyticsSeries').mockResolvedValue([
      { day: DAY, key: 'claude-code', value: 5 }, { day: DAEMON_TODAY, key: 'codex', value: 2 },
    ]),
    top: vi.spyOn(api, 'analyticsTop').mockResolvedValue([]),
    usage: vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usageView()),
    overview: vi.spyOn(api, 'analyticsOverview').mockResolvedValue(overview),
    controlPlane: vi.spyOn(api, 'analyticsControlPlane').mockResolvedValue(CP_FIXTURE),
    threads: vi.spyOn(api, 'analyticsThreads').mockResolvedValue(threadsFixture()),
    thread: vi.spyOn(api, 'analyticsThread').mockResolvedValue(threadFixture()),
  };
}

describe('the day helpers on the clock of the daemon', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) }); });
  afterEach(() => { vi.useRealTimers(); });

  it('today, the midnight of a day and the start of a range are those of the daemon zone', () => {
    expect(localDayString(new Date(NOW), DAEMON)).toBe(DAEMON_TODAY);
    expect(startOfLocalDay(0, DAEMON).toISOString()).toBe(DAEMON_MIDNIGHT);
    expect(startOfLocalDay(29, DAEMON).toISOString()).toBe(RANGE_FROM);
    expect([localDayStart(DAY, 0, DAEMON).toISOString(), localDayStart(DAY, 1, DAEMON).toISOString()]).toEqual([DAY_FROM, DAY_TO]);
    // The clocks change in Indianapolis on Nov 1: a day of 25 hours.
    expect([localDayStart('2026-11-01', 0, DAEMON).toISOString(), localDayStart('2026-11-01', 1, DAEMON).toISOString()])
      .toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
  });

  it('the days of a range and the name of a day do not depend on any clock', () => {
    expect(dayRange('2026-10-31', '2026-11-02')).toEqual(['2026-10-31', '2026-11-01', '2026-11-02']);
    expect(dayRange('2026-12-31', '2027-01-01')).toEqual(['2026-12-31', '2027-01-01']);
    expect(fmtDayShort('2026-11-29')).toBe(new Date(Date.UTC(2026, 10, 29)).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }));
  });

  it("the chart of a range ends with the daemon's today, not the browser's", () => {
    const from = startOfLocalDay(6, DAEMON).toISOString();
    const { rows } = pivot([{ day: '2026-11-24', key: 'a', value: 1 }], (p) => p.key, from, undefined, DAEMON);
    expect(rows.map((r) => r.day)).toEqual(['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', DAEMON_TODAY]);
  });
});

describe('AnalyticsView · the browser and the daemon are in different zones', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    resetUsageChartChoice();
    try { localStorage.clear(); } catch { /* none */ }
  });
  afterEach(() => { vi.useRealTimers(); });

  it('asks for the last 30 days of the daemon', async () => {
    const s = stubAll();
    render(<AnalyticsView />);
    await waitFor(() => expect(s.overview).toHaveBeenCalled());
    expect(s.overview.mock.calls.at(-1)![0]).toMatchObject({ from: RANGE_FROM });
  });

  it("the calendar of the Overview ends with the daemon's today", async () => {
    stubAll();
    render(<AnalyticsView />);
    const grid = await screen.findByTestId('overview-calendar');
    const days = [...grid.querySelectorAll('[data-day]')].map((c) => c.getAttribute('data-day'));
    expect(days.at(-1)).toBe(DAEMON_TODAY);
    expect(days).toHaveLength(8);
  });

  it('a day of the Usage chart opens the threads of that day on the clock of the daemon', async () => {
    const s = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    const name = fmtDayShort(DAY);
    fireEvent.click(await screen.findByRole('button', { name: `${name}. See its threads.` }));
    await waitFor(() => expect(s.threads).toHaveBeenCalled());
    expect(s.threads.mock.calls.at(-1)![0]).toMatchObject({ from: DAY_FROM, to: DAY_TO });
    expect(within(screen.getByTestId('day-chip')).getByText(new RegExp(name))).toBeTruthy();
  });
});
