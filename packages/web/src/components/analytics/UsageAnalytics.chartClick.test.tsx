import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

/*
 * A click on a day of the main chart of Usage opens the threads of that day.
 *
 * jsdom has no layout, so Recharts draws no bar there. This file puts a stand-in in the place of
 * the chart: it keeps the properties that the view gives to the chart. A test then calls `onClick`
 * with the state that Recharts gives to it (the day under the pointer is `activeLabel`), as
 * Recharts does for a click. A real browser was used to check what Recharts gives (see the
 * comment at the chart in UsageAnalytics.tsx).
 */
const chart = vi.hoisted(() => ({ props: null as Record<string, any> | null }));
vi.mock('recharts', async (importOriginal) => {
  const real = await importOriginal<typeof import('recharts')>();
  return {
    ...real,
    ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
    BarChart: (props: Record<string, any>) => { chart.props = props; return <div data-testid="bar-chart" />; },
  };
});

import { UsageAnalytics, resetUsageChartChoice } from './UsageAnalytics';
import { api, usageApi } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { TOP_TOOLS, usageSummary, usageView } from './usageFixture';

const FROM = '2026-10-30T00:00:00.000Z';
function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function stub() {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
  vi.spyOn(api, 'analyticsSummary').mockResolvedValue(usageSummary());
  vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usageView());
  vi.spyOn(api, 'analyticsTop').mockResolvedValue(TOP_TOOLS);
  // Two days ago and today have a point. Yesterday has none: its row of the chart holds zero.
  vi.spyOn(api, 'analyticsSeries').mockResolvedValue([{ day: localDay(2), key: 'claude-code', value: 5 }, { day: localDay(), key: 'codex', value: 3 }]);
}
async function show(goTo?: ReturnType<typeof vi.fn>) {
  render(<UsageAnalytics from={FROM} days={30} projectId="" provider="" filtered={false} goTo={goTo} />);
  await screen.findByTestId('bar-chart');
  await waitFor(() => expect(chart.props?.data?.length).toBeGreaterThan(0));
  return chart.props!;
}

describe('UsageAnalytics · a click on a day of the main chart', () => {
  beforeEach(() => { vi.restoreAllMocks(); useAnalyticsFeed.setState({ rev: 0 }); resetUsageChartChoice(); chart.props = null; });

  it('goes to Threads with the day under the pointer', async () => {
    const goTo = vi.fn();
    stub();
    const props = await show(goTo);
    props.onClick({ activeLabel: localDay(2), isTooltipActive: true });
    expect(goTo).toHaveBeenCalledTimes(1);
    expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', day: localDay(2) });
    props.onClick({ activeLabel: localDay(), isTooltipActive: true });
    expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', day: localDay() });
  });

  it('does nothing for a click outside the days, and for a day with no data', async () => {
    const goTo = vi.fn();
    stub();
    const props = await show(goTo);
    // The row of yesterday is in the chart, with zero for each series.
    expect(props.data.map((row: { day: string }) => row.day)).toContain(localDay(1));
    props.onClick({ activeLabel: undefined, isTooltipActive: false });
    props.onClick({ activeLabel: localDay(), isTooltipActive: false });
    props.onClick({ activeLabel: localDay(1), isTooltipActive: true });
    props.onClick({});
    props.onClick(null);
    expect(goTo).not.toHaveBeenCalled();
  });

  /*
   * Recharts gives `onClick` the day that its pointer state holds. By default it brings that
   * state up to date one frame after a move of the pointer. A tap on a phone is a move and a
   * click in the same frame: the click then got the day of the tap before it, or no day. With no
   * throttled event, the state is up to date when the click comes.
   */
  it('asks Recharts for a pointer state that is up to date at the click, and shows a pointer cursor', async () => {
    stub();
    const props = await show(vi.fn());
    expect(props.throttledEvents).toEqual([]);
    expect(props.style).toEqual({ cursor: 'pointer' });
  });

  it('with nowhere to go, the chart takes no click and is as it was', async () => {
    stub();
    const props = await show();
    expect(props.onClick).toBeUndefined();
    expect(props.throttledEvents).toBeUndefined();
    expect(props.style).toBeUndefined();
  });
});
