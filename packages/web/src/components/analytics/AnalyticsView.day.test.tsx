import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// A fixed zone, so a test can state the exact instants of a local day. Each test file has its own process.
process.env.TZ = 'America/New_York';

import { AnalyticsView } from './AnalyticsView';
import { api, usageApi } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { CP_FIXTURE } from './controlPlaneFixture';
import { overviewFixture } from './overviewFixture';
import { usageSummary, usageView } from './usageFixture';
import { resetUsageChartChoice } from './UsageAnalytics';
import { threadFixture, threadsFixture } from './threadsFixture';
import { fmtDayShort, localDayStart } from './parts';
import { pickOption, selectedText } from '../../test/select';

/*
 * A day of the main chart of Usage opens the threads of that ONE local day (the Threads view).
 * The shell (AnalyticsView) owns the day, as it owns the filters: it shows the day as a chip in
 * the filter row, and gives the Threads view the two local midnights of the day as `from` and `to`.
 *
 * The clock: 2026-11-28 12:00 in New York (UTC-5). The last 30 days start on Oct 30 (UTC-4: the
 * clocks went back on Nov 1).
 */
const NOW = '2026-11-28T17:00:00.000Z';
const RANGE_FROM = '2026-10-30T04:00:00.000Z';
const DAY = '2026-11-12';
const DAY_FROM = '2026-11-12T05:00:00.000Z';
const DAY_TO = '2026-11-13T05:00:00.000Z';
const dayName = (y: number, m: number, d: number) => new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const NOV_12 = dayName(2026, 11, 12);

function stubAll() {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' } as any);
  return {
    summary: vi.spyOn(api, 'analyticsSummary').mockResolvedValue(usageSummary()),
    // The days of the chart: Nov 1 (a day of 25 hours in New York), Nov 12 and Nov 27.
    series: vi.spyOn(api, 'analyticsSeries').mockResolvedValue([
      { day: '2026-11-01', key: 'claude-code', value: 4 }, { day: DAY, key: 'claude-code', value: 5 },
      { day: DAY, key: 'codex', value: 3 }, { day: '2026-11-27', key: 'codex', value: 2 },
    ]),
    top: vi.spyOn(api, 'analyticsTop').mockResolvedValue([]),
    usage: vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usageView()),
    overview: vi.spyOn(api, 'analyticsOverview').mockResolvedValue(overviewFixture()),
    controlPlane: vi.spyOn(api, 'analyticsControlPlane').mockResolvedValue(CP_FIXTURE),
    threads: vi.spyOn(api, 'analyticsThreads').mockResolvedValue(threadsFixture()),
    thread: vi.spyOn(api, 'analyticsThread').mockResolvedValue(threadFixture()),
  };
}
const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');
const chip = () => screen.queryByTestId('day-chip');
/** Open the Usage view, and select a day of its chart. */
async function openDay(name = NOV_12) {
  render(<AnalyticsView />);
  fireEvent.click(await screen.findByRole('button', { name: `${name}. See its threads.` }));
  await screen.findByText('THREADS ACTIVE');
}

describe('the local day helpers', () => {
  it('localDayStart gives the local midnight of a day, and of the days after it', () => {
    expect(localDayStart(DAY).toISOString()).toBe(DAY_FROM);
    expect(localDayStart(DAY, 1).toISOString()).toBe(DAY_TO);
    // The clocks change: the day of Nov 1 has 25 hours, and the day of Mar 8 has 23.
    expect([localDayStart('2026-11-01').toISOString(), localDayStart('2026-11-01', 1).toISOString()]).toEqual(['2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z']);
    expect([localDayStart('2026-03-08').toISOString(), localDayStart('2026-03-08', 1).toISOString()]).toEqual(['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']);
    // The end of a month and of a year.
    expect(localDayStart('2026-12-31', 1).toISOString()).toBe('2027-01-01T05:00:00.000Z');
  });

  it('fmtDayShort names a local day with no year, and does not move it to another day', () => {
    expect(fmtDayShort(DAY)).toBe(NOV_12);
    expect(fmtDayShort('2026-01-01')).toBe(dayName(2026, 1, 1));
  });
});

describe('AnalyticsView · a day of the Usage chart opens the threads of that day', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
    useAnalyticsFeed.setState({ rev: 0 });
    resetUsageChartChoice();
    localStorage.setItem('dispatch:analytics-view', 'usage');
  });
  afterEach(() => { vi.useRealTimers(); window.innerWidth = 1024; });

  it('shows the Threads view for that ONE local day: `from` and `to` are its two local midnights', async () => {
    const { threads, thread } = stubAll();
    await openDay();
    expect(pressed('Threads')).toBe('true');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
    expect(threads).toHaveBeenLastCalledWith({ from: DAY_FROM, to: DAY_TO, sort: 'cost', limit: 50 });
    // The list was never asked for with the range of the select.
    expect(threads).not.toHaveBeenCalledWith(expect.objectContaining({ from: RANGE_FROM }));
    // The detail of a thread is of the same day.
    fireEvent.click(document.querySelector<HTMLElement>('[data-thread="t1"]')!);
    await waitFor(() => expect(thread).toHaveBeenLastCalledWith('t1', { from: DAY_FROM, to: DAY_TO }));
  });

  it('keeps the Range select as it is, and shows the day as a chip with a clear control', async () => {
    stubAll();
    await openDay();
    expect(selectedText('Range')).toBe('Last 30 days');
    expect(chip()!.textContent).toBe(`Day: ${NOV_12}`);
    const clear = within(chip()!).getByRole('button', { name: 'Clear the day' });
    expect(clear.tagName).toBe('BUTTON');
    // The chip is in the filter row.
    expect(chip()!.closest('[data-filterbar-row]')).not.toBeNull();
    // The tile that compares with a period before compares with the day before.
    expect(screen.getByTestId('threads-change-note').textContent).toBe('Change is against the day before.');
  });

  it('a day of 25 hours ends at the next local midnight', async () => {
    const { threads } = stubAll();
    await openDay(dayName(2026, 11, 1));
    expect(threads).toHaveBeenLastCalledWith({ from: '2026-11-01T04:00:00.000Z', to: '2026-11-02T05:00:00.000Z', sort: 'cost', limit: 50 });
  });

  it('the day goes when the owner clears it: the Threads view shows the range of the select again', async () => {
    const { threads } = stubAll();
    await openDay();
    fireEvent.click(screen.getByRole('button', { name: 'Clear the day' }));
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ from: RANGE_FROM, sort: 'cost', limit: 50 }));
    expect(chip()).toBeNull();
    expect(pressed('Threads')).toBe('true');
    expect(selectedText('Range')).toBe('Last 30 days');
    await waitFor(() => expect(screen.getByTestId('threads-change-note').textContent).toBe('Change is against the 30 days before.'));
  });

  it('the day goes when the owner changes the Range select', async () => {
    const { threads } = stubAll();
    await openDay();
    pickOption('Range', 'Last 7 days');
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ from: '2026-11-22T05:00:00.000Z', sort: 'cost', limit: 50 }));
    expect(chip()).toBeNull();
    expect(pressed('Threads')).toBe('true');
  });

  it('the day goes when the owner leaves Threads through the view switch, and no other view receives it', async () => {
    const stubs = stubAll();
    await openDay();
    expect(chip()).not.toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('overview-headline');
    expect(chip()).toBeNull();
    expect(stubs.overview).toHaveBeenLastCalledWith({ from: RANGE_FROM });
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await screen.findByText('OUTPUT TOKENS');
    fireEvent.click(screen.getByRole('button', { name: 'Control Plane' }));
    await screen.findByText('AGENTS STARTED');
    expect(stubs.controlPlane).toHaveBeenLastCalledWith({ from: RANGE_FROM });

    // Back in Threads: the range of the select, and no chip.
    const before = stubs.threads.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    await screen.findByText('THREADS ACTIVE');
    await waitFor(() => expect(stubs.threads.mock.calls.length).toBeGreaterThan(before));
    expect(stubs.threads).toHaveBeenLastCalledWith({ from: RANGE_FROM, sort: 'cost', limit: 50 });
    expect(chip()).toBeNull();

    // No request of another view, and no request of the shell, has an instant of the day.
    for (const name of ['summary', 'series', 'top', 'usage', 'overview', 'controlPlane'] as const) {
      const sent = JSON.stringify(stubs[name].mock.calls);
      expect(sent.includes(DAY_FROM) || sent.includes(DAY_TO), name).toBe(false);
    }
  });

  it('a choice of Threads in the view switch, when Threads is on screen, keeps the day', async () => {
    const { threads } = stubAll();
    await openDay();
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    expect(chip()!.textContent).toBe(`Day: ${NOV_12}`);
    expect(threads).toHaveBeenLastCalledWith({ from: DAY_FROM, to: DAY_TO, sort: 'cost', limit: 50 });
  });

  it('a link with no day opens Threads with the range of the select, and no chip', async () => {
    const { threads } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Codex · Pretty. See its threads.' }));
    await screen.findByText('THREADS ACTIVE');
    expect(chip()).toBeNull();
    expect(threads).toHaveBeenLastCalledWith({ from: RANGE_FROM, provider: 'codex', sort: 'cost', limit: 50 });
  });

  it('on a phone the filter row wraps, so the chip never makes the page wider', async () => {
    window.innerWidth = 390;
    stubAll();
    await openDay();
    expect(chip()!.textContent).toBe(`Day: ${NOV_12}`);
    expect((chip()!.closest('[data-filterbar-row]') as HTMLElement).style.flexWrap).toBe('wrap');
  });
});
