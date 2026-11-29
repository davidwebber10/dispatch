import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AnalyticsView, loadAnalyticsTab } from './AnalyticsView';
import { api } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { CP_FIXTURE } from './controlPlaneFixture';
import { overviewFixture } from './overviewFixture';
import { threadsFixture } from './threadsFixture';
import { pickOption, selectedText } from '../../test/select';

// The Project and Provider filters are the shared FilterBar (2026-11-07): open Filters, wait for
// the provider to be offered, pick it; the pick then shows as a pill.
async function pickProvider(name: string) {
  const filters = screen.getByRole('button', { name: /^Filters/ });
  if (filters.getAttribute('aria-expanded') !== 'true') fireEvent.click(filters);
  const group = await screen.findByRole('group', { name: 'Provider filter' });
  fireEvent.click(await within(group).findByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
}
const providerPill = () => screen.queryByTestId('applied-filters')?.textContent ?? '';


const EMPTY = {
  turns: 0, threads: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
  cacheCreateTokens: 0, totalTokens: 0,
  unreportedTurns: 0,
  apiValueUsd: 0, valueIsPartial: false,
};

function stub(summary = EMPTY, points: any[] = []) {
  vi.spyOn(api, 'analyticsSummary').mockResolvedValue(summary as any);
  vi.spyOn(api, 'analyticsSeries').mockResolvedValue(points as any);
  vi.spyOn(api, 'analyticsTop').mockResolvedValue([] as any);
  vi.spyOn(api, 'analyticsRecords').mockResolvedValue({
    totalTokens: summary.totalTokens, totalTurns: summary.turns, busiestDay: null,
    busiestDayTokens: 0, topModel: null, activeDays: 0, longestTurnSeconds: 0,
  } as any);
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({
    trackingStartedAt: '2026-08-13T00:00:00.000Z',
  } as any);
}

/** The local day string the query layer produces: date(started_at, 'localtime'). */
function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * The real `api` client over a fake `fetch`, so a test can read the URL the view
 * actually requested. Returns the list of requested URLs, in order.
 */
function mockFetch(overrides: { summary?: Record<string, unknown>; providers?: string[] } = {}): string[] {
  const calls: string[] = [];
  const json = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => data } as unknown as Response);
  vi.stubGlobal('fetch', vi.fn((input: unknown) => {
    const url = String(input);
    calls.push(url);
    const path = url.split('?')[0];
    if (path === '/api/analytics/summary') return json({ ...EMPTY, turns: 2, threads: 1, totalTokens: 500, ...overrides.summary });
    if (path === '/api/analytics/series') {
      return json(url.includes('groupBy=provider')
        ? (overrides.providers ?? ['codex']).map((key) => ({ day: localDay(), key, value: 500 }))
        : []);
    }
    if (path === '/api/analytics/top') return json([]);
    if (path === '/api/analytics/records') {
      return json({
        totalTokens: 500, totalTurns: 2, busiestDay: null, busiestDayTokens: 0,
        topModel: null, activeDays: 1, longestTurnSeconds: 9,
      });
    }
    if (path === '/api/analytics/tracking') {
      return json({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
    }
    return json({});
  }));
  return calls;
}

describe('AnalyticsView', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAnalyticsFeed.setState({ rev: 0 });
    // These tests read the Usage view through the shell. A first visit opens Overview, so the
    // reader's stored choice is Usage here.
    localStorage.setItem('dispatch:analytics-view', 'usage');
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('explains an empty table instead of showing zeroes as if they were measured', async () => {
    stub();
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText(/No turns recorded yet/i)).toBeTruthy());
    // The history import is gone by decision — the empty state may not offer it.
    expect(screen.queryByRole('button', { name: /Import history/i })).toBeNull();
  });

  it('shows totals once data exists', async () => {
    stub({ ...EMPTY, turns: 12, threads: 3, totalTokens: 1_500_000, outputTokens: 40_000 });
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('12')).toBeTruthy());
  });

  /*
   * The "equivalent API value" tile (spec section 4): tokens are the headline,
   * the dollar figure is secondary and NOTIONAL — and when tokens exist that
   * carry no price and no provider-reported cost, the figure must say it is
   * partial rather than silently understate.
   */
  it('shows the equivalent API value with a partial badge when some tokens are unvalued', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 12.3456, valueIsPartial: true } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('EQUIV API VALUE')).toBeTruthy());
    const tile = screen.getByText('EQUIV API VALUE').parentElement!;
    expect(tile.textContent).toContain('$12.35');
    expect(tile.textContent).toContain('partial');
  });

  it('shows the value unbadged when every token in the range is valued', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 0.0024, valueIsPartial: false } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('EQUIV API VALUE')).toBeTruthy());
    const tile = screen.getByText('EQUIV API VALUE').parentElement!;
    expect(tile.textContent).toContain('$0.0024');
    expect(tile.textContent).not.toContain('partial');
  });

  /*
   * COST is the first dollar tile: the dollars the harnesses reported, plus a list-price
   * estimate for usage that has no reported dollars. The estimated part is marked.
   */
  it('shows COST as the first dollar tile, and marks the estimated part', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 40, costUsd: 27.01, costEstimatedUsd: 20, reportedCostUsd: 7.01 } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$27.01');
    const mark = within(tile).getByText('est.');
    expect(mark.getAttribute('title')).toMatch(/includes \$20\.00 estimated/i);
    expect(tile.getAttribute('title')).toMatch(/includes \$20\.00 estimated/i);
    // The order of the two dollar tiles.
    const cost = screen.getByText('COST');
    const value = screen.getByText('EQUIV API VALUE');
    expect(cost.compareDocumentPosition(value) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(value.parentElement!.textContent).toContain('$40.00');
  });

  it('shows COST with no estimate mark when the harnesses reported every dollar', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 40, costUsd: 7.01, costEstimatedUsd: 0, reportedCostUsd: 7.01 } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$7.01');
    expect(within(tile).queryByText('est.')).toBeNull();
    expect(tile.getAttribute('title')).not.toMatch(/estimated \(/i);
  });

  it('shows a dash for COST when no turn reported usage', async () => {
    stub({ ...EMPTY, turns: 2, unreportedTurns: 2, costUsd: 0, costEstimatedUsd: 0, reportedCostUsd: null } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    expect(screen.getByText('COST').parentElement!.textContent).toContain('—');
  });

  // unreportedTurns counts turns where no usage frame was ever seen. Those turns
  // really did consume tokens; we never got a count. It must never read as a
  // measured zero.
  it('reports turns that never reported usage, rather than counting them as zero', async () => {
    stub({ ...EMPTY, turns: 10, unreportedTurns: 4, totalTokens: 900 } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText(/4 turns reported no usage/i)).toBeTruthy());
  });

  // A day with no turns must look different from a quiet day, so the heatmap
  // paints it in the surface colour and gives it no title.
  it('paints an activity calendar where a day with no turns carries no title', async () => {
    vi.spyOn(api, 'analyticsSummary').mockResolvedValue({ ...EMPTY, turns: 6, totalTokens: 5000 } as any);
    vi.spyOn(api, 'analyticsTop').mockResolvedValue([] as any);
    vi.spyOn(api, 'analyticsRecords').mockResolvedValue({
      totalTokens: 5000, totalTurns: 6, busiestDay: localDay(), busiestDayTokens: 5000,
      topModel: 'claude-opus-5', activeDays: 1, longestTurnSeconds: 42,
    } as any);
    vi.spyOn(api, 'analyticsTracking').mockResolvedValue({
      trackingStartedAt: '2026-08-13T00:00:00.000Z',
    } as any);
    vi.spyOn(api, 'analyticsSeries').mockImplementation(async (o: any) => (
      o.metric === 'tokens' && o.groupBy === 'none'
        ? [{ day: localDay(), key: '', value: 5000 }] as any
        : [] as any
    ));

    const { container } = render(<AnalyticsView />);
    await waitFor(() => expect(container.querySelector('[data-day]')).toBeTruthy());
    const busy = container.querySelector(`[data-day="${localDay()}"]`)!;
    const quiet = container.querySelector(`[data-day="${localDay(3)}"]`)!;
    expect(busy.getAttribute('title')).toMatch(/tokens/i);
    expect(quiet.getAttribute('title')).toBe('');
  });

  // jsdom has no layout, so Recharts measures 0x0 and draws no marks. The value
  // of this test is that the chart JSX mounts at all: a bad prop or a missing
  // import would throw here.
  it('mounts the charts when the range holds data', async () => {
    stub(
      { ...EMPTY, turns: 4, threads: 2, totalTokens: 8000, outputTokens: 900 },
      [{ day: localDay(1), key: 'claude-opus-5', value: 5000 }, { day: localDay(), key: 'gpt-5-codex', value: 3000 }],
    );
    const { container } = render(<AnalyticsView />);
    await waitFor(() => expect(container.querySelectorAll('.recharts-responsive-container').length).toBeGreaterThan(0));
  });

  it('offers a provider filter built from the providers present in the data', async () => {
    vi.spyOn(api, 'analyticsSummary').mockResolvedValue({ ...EMPTY, turns: 3, totalTokens: 700 } as any);
    vi.spyOn(api, 'analyticsTop').mockResolvedValue([] as any);
    vi.spyOn(api, 'analyticsRecords').mockResolvedValue({
      totalTokens: 700, totalTurns: 3, busiestDay: null, busiestDayTokens: 0,
      topModel: null, activeDays: 1, longestTurnSeconds: 0,
    } as any);
    vi.spyOn(api, 'analyticsTracking').mockResolvedValue({
      trackingStartedAt: '2026-08-13T00:00:00.000Z',
    } as any);
    vi.spyOn(api, 'analyticsSeries').mockImplementation(async (o: any) => (
      o.groupBy === 'provider'
        ? [{ day: localDay(), key: 'claude-code', value: 700 }] as any
        : [] as any
    ));

    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Filters' }));
    const group = screen.getByRole('group', { name: 'Provider filter' });
    await waitFor(() => expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['All providers', 'claude-code']));
  });

  // The daemon filters by provider itself (routes/analytics.ts reads `provider`
  // and binds it as a SQL parameter), so the filter must reach the wire. A view
  // that filtered client-side would leave the URL unchanged.
  it('sends the provider filter to the daemon on every filtered route', async () => {
    const calls = mockFetch({ providers: ['codex'] });
    render(<AnalyticsView />);

    await screen.findByRole('button', { name: 'Filters' });
    await waitFor(() => expect(calls.some((u) => u.includes('groupBy=provider'))).toBe(true));
    // Nothing is filtered until the reader asks for it.
    expect(calls.some((u) => u.includes('provider='))).toBe(false);

    // Only requests made AFTER the pick prove anything. Judging the whole
    // list would pass on the first, unfiltered batch alone.
    const before = calls.length;
    await pickProvider('codex');

    await waitFor(() => {
      const after = calls.slice(before);
      expect(after.some((u) => u.startsWith('/api/analytics/summary') && u.includes('provider=codex'))).toBe(true);
      expect(after.some((u) => u.startsWith('/api/analytics/series') && u.includes('provider=codex'))).toBe(true);
      expect(after.some((u) => u.startsWith('/api/analytics/top') && u.includes('provider=codex'))).toBe(true);
    });
    // The option list stays unfiltered, or picking one provider would strand the
    // reader with no way back to another.
    const optionRequests = calls.slice(before).filter((u) => u.includes('groupBy=provider'));
    expect(optionRequests.length).toBeGreaterThan(0);
    expect(optionRequests.every((u) => !u.includes('provider=codex'))).toBe(true);
  });

  // A provider whose turns never report usage (a PTY provider such as Grok) must
  // not read as a measured zero once the filter reaches the daemon.
  it('reads as "reported no usage", not zero, when every turn in scope reported nothing', async () => {
    mockFetch({ summary: { turns: 4, threads: 1, totalTokens: 0, outputTokens: 0, unreportedTurns: 4 }, providers: ['grok'] });
    render(<AnalyticsView />);

    await waitFor(() => expect(screen.getByText(/4 turns reported no usage/i)).toBeTruthy());
    const tile = screen.getByText('TOTAL TOKENS').parentElement!;
    expect(tile.textContent).toContain('—');
    expect(tile.textContent).not.toContain('0');
  });

  // The daemon broadcasts `analytics-dirty` when a turn closes; App.tsx fans it
  // out to the store this reads. The page must FOLLOW the work without losing
  // what the reader selected — and with no timer anywhere.
  it('re-fetches when the daemon reports new data, and keeps the reader\'s filters', async () => {
    const calls = mockFetch({ providers: ['codex'] });
    render(<AnalyticsView />);

    await screen.findByRole('button', { name: 'Filters' });
    await pickProvider('codex');
    await waitFor(() => expect(calls.some((u) => u.includes('provider=codex'))).toBe(true));

    const before = calls.length;
    act(() => { useAnalyticsFeed.getState().applyEvent({ type: 'analytics-dirty' }); });

    await waitFor(() => {
      const after = calls.slice(before);
      expect(after.some((u) => u.startsWith('/api/analytics/summary') && u.includes('provider=codex'))).toBe(true);
      expect(after.some((u) => u.startsWith('/api/analytics/records'))).toBe(true);
    });
    expect(providerPill()).toContain('Providercodex');
    // The colour-domain queries read the whole table. They are deliberately left
    // out of the live refresh: re-pulling them on every closed turn would cost
    // more than it buys, and a domain that never shrinks is the property at stake.
    expect(calls.slice(before).some((u) => u.includes('groupBy=model') && !u.includes('from='))).toBe(false);
  });

  // /api/analytics/records takes no range, so a quiet 30 days must not hide a
  // reader's all-time facts behind an empty state that is only true of the window.
  it('keeps the all-time records visible when the filtered range is empty', async () => {
    stub();
    vi.spyOn(api, 'analyticsRecords').mockResolvedValue({
      totalTokens: 4_000_000, totalTurns: 900, busiestDay: '2026-07-02', busiestDayTokens: 300_000,
      topModel: 'claude-opus-5', activeDays: 40, longestTurnSeconds: 300,
    } as any);

    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText(/No turns recorded yet/i)).toBeTruthy());
    expect(screen.getByText(/PERSONAL RECORDS/i)).toBeTruthy();
    expect(screen.getByText('900 turns')).toBeTruthy();
  });

  /*
   * The history import is gone by decision: analytics records live from the
   * tracking start, and nothing else. The HISTORY block states the floor and
   * offers no controls — a surviving button would quietly re-grow the feature.
   */
  it('states the recording floor and offers no import controls', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Import history/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove imported history/i })).toBeNull();
  });

  /*
   * The notice of the one-time correction of older numbers (core analytics/repair-resume.ts):
   * one muted line in the HISTORY panel. Nothing when there was nothing to correct.
   */
  describe('the repair notice in the HISTORY panel', () => {
    const withRepair = (repair: unknown) => {
      stub({ ...EMPTY, turns: 3, totalTokens: 10 });
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z', repair } as any);
    };
    const historyPanel = () => screen.getByText('HISTORY').parentElement!;

    it('says what Dispatch corrected, and when', async () => {
      withRepair({ state: 'done', ranAt: '2026-11-28T12:00:00.000Z', turns: 5, outputTokensRemoved: 90_000_000, costUsdRemoved: 20_000 });
      render(<AnalyticsView />);
      await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
      const date = new Date('2026-11-28T12:00:00.000Z').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      const line = within(historyPanel()).getByText(/corrected/);
      expect(line.textContent).toBe(`On ${date} Dispatch corrected 5 turns that counted a resumed thread more than one time. Totals before that date are now lower.`);
    });

    it('says one turn for one turn', async () => {
      withRepair({ state: 'done', ranAt: '2026-11-28T12:00:00.000Z', turns: 1 });
      render(<AnalyticsView />);
      await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
      expect(within(historyPanel()).getByText(/corrected/).textContent).toContain('corrected 1 turn that counted');
    });

    it('says that older numbers can be too high when the correction failed', async () => {
      withRepair({ state: 'failed', error: 'disk failed' });
      render(<AnalyticsView />);
      await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
      expect(within(historyPanel()).getByText('Dispatch could not correct older numbers. Totals before this update can be too high.')).toBeTruthy();
    });

    it('shows nothing when there was nothing to correct, or the daemon sends no state', async () => {
      withRepair({ state: 'none' });
      const first = render(<AnalyticsView />);
      await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
      expect(historyPanel().textContent).not.toMatch(/correct/i);
      first.unmount();
      withRepair(undefined);
      render(<AnalyticsView />);
      await waitFor(() => expect(screen.getByText(/Analytics started/i)).toBeTruthy());
      expect(historyPanel().textContent).not.toMatch(/correct/i);
    });
  });

  it('charts turn duration as its own chart, in seconds, and names it a median', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 400 }, [{ day: localDay(), key: '', value: 42 }]);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText(/MEDIAN TURN DURATION · SECONDS/i)).toBeTruthy());
    expect(screen.getByText(/median per day/i)).toBeTruthy();
    expect(screen.queryByText(/AVG TURN DURATION/i)).toBeNull();
    expect(screen.queryByText(/mean per day/i)).toBeNull();
  });
});

describe('AnalyticsView · the view switch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAnalyticsFeed.setState({ rev: 0 });
    localStorage.removeItem('dispatch:analytics-view');
  });
  afterEach(() => { vi.unstubAllGlobals(); window.innerWidth = 1024; });

  const stubOverview = () => vi.spyOn(api, 'analyticsOverview').mockResolvedValue(overviewFixture());
  const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');

  // W1-G (2026-11-09): the view of the coordinator carries the coordinator name from Settings.
  it('the view of the coordinator is named by the coordinator name setting', async () => {
    const { useSettings } = await import('../../stores/settings');
    const before = useSettings.getState().coordinatorName;
    useSettings.setState({ coordinatorName: 'Houston' });
    localStorage.setItem('dispatch:analytics-view', 'usage');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Houston' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Control Plane' })).toBeNull();
    useSettings.setState({ coordinatorName: before });
  });

  it('has four choices in the order Overview, Usage, Threads, Control Plane', async () => {
    stub();
    stubOverview();
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    const group = screen.getByRole('group', { name: 'Analytics view' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['Overview', 'Usage', 'Threads', 'Control Plane']);
  });

  it('keeps a stored Threads choice, and shows the Threads view', async () => {
    localStorage.setItem('dispatch:analytics-view', 'threads');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    const overview = stubOverview();
    const threads = vi.spyOn(api, 'analyticsThreads').mockResolvedValue(threadsFixture());
    render(<AnalyticsView />);
    await screen.findByText('THREADS ACTIVE');
    expect(pressed('Threads')).toBe('true');
    expect(pressed('Usage')).toBe('false');
    expect(pressed('Overview')).toBe('false');
    expect(screen.queryByTestId('overview-headline')).toBeNull();
    expect(screen.queryByText('TOTAL TOKENS')).toBeNull();
    expect(overview).not.toHaveBeenCalled();
    // The default range of the page reaches the daemon.
    expect(threads).toHaveBeenCalledWith({ from: expect.any(String), sort: 'cost', limit: 50 });
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
  });

  it('stores the Threads choice, and a change of view to Threads and back does not reset a filter', async () => {
    localStorage.setItem('dispatch:analytics-view', 'usage');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 }, [{ day: localDay(), key: 'codex', value: 5 }]);
    const threads = vi.spyOn(api, 'analyticsThreads').mockResolvedValue(threadsFixture());
    const summary = vi.mocked(api.analyticsSummary);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());

    await pickProvider('codex');
    pickOption('Range', 'Last 7 days');
    await waitFor(() => expect(summary).toHaveBeenLastCalledWith({ from: expect.any(String), provider: 'codex' }));
    const sevenDays = (summary.mock.lastCall![0] as { from: string }).from;

    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    await screen.findByText('THREADS ACTIVE');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
    expect(threads).toHaveBeenLastCalledWith({ from: sevenDays, provider: 'codex', sort: 'cost', limit: 50 });
    expect(providerPill()).toContain('Providercodex');
    expect(selectedText('Range')).toBe('Last 7 days');
    expect(screen.queryByText('TOTAL TOKENS')).toBeNull();

    // A filter change in the Threads view reaches the daemon.
    pickOption('Range', 'All time');
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ provider: 'codex', sort: 'cost', limit: 50 }));

    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());
    expect(summary).toHaveBeenLastCalledWith({ provider: 'codex' });
    expect(providerPill()).toContain('Providercodex');
    expect(selectedText('Range')).toBe('All time');
  });

  it('opens Overview on a first visit', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    const overview = stubOverview();
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    expect(pressed('Overview')).toBe('true');
    expect(pressed('Usage')).toBe('false');
    expect(pressed('Control Plane')).toBe('false');
    expect(screen.queryByText('TOTAL TOKENS')).toBeNull();
    // The default range of the page reaches the daemon.
    expect(overview).toHaveBeenCalledWith({ from: expect.any(String) });
    // A first visit stores nothing: only a choice is stored.
    expect(localStorage.getItem('dispatch:analytics-view')).toBeNull();
  });

  it('keeps a stored Usage choice', async () => {
    localStorage.setItem('dispatch:analytics-view', 'usage');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    const overview = stubOverview();
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());
    expect(pressed('Usage')).toBe('true');
    expect(pressed('Overview')).toBe('false');
    expect(screen.queryByTestId('overview-headline')).toBeNull();
    expect(overview).not.toHaveBeenCalled();
  });

  it('keeps a stored Overview choice, and stores a new choice', async () => {
    localStorage.setItem('dispatch:analytics-view', 'overview');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 });
    stubOverview();
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('usage');
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('overview-headline');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('overview');
  });

  it('a change of view does not reset a filter: Overview, then Usage, then Overview again', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 10 }, [{ day: localDay(), key: 'codex', value: 5 }]);
    const overview = stubOverview();
    const summary = vi.mocked(api.analyticsSummary);
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');

    await pickProvider('codex');
    pickOption('Range', 'Last 7 days');
    await waitFor(() => expect(overview).toHaveBeenLastCalledWith({ from: expect.any(String), provider: 'codex' }));
    const sevenDays = (overview.mock.lastCall![0] as { from: string }).from;

    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await waitFor(() => expect(screen.getByText('TOTAL TOKENS')).toBeTruthy());
    expect(summary).toHaveBeenLastCalledWith({ from: sevenDays, provider: 'codex' });
    expect(providerPill()).toContain('Providercodex');
    expect(selectedText('Range')).toBe('Last 7 days');

    const before = overview.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('overview-headline');
    await waitFor(() => expect(overview.mock.calls.length).toBeGreaterThan(before));
    expect(overview).toHaveBeenLastCalledWith({ from: sevenDays, provider: 'codex' });
    expect(providerPill()).toContain('Providercodex');
    expect(selectedText('Range')).toBe('Last 7 days');
  });

  it('switches to Control Plane, keeps every filter, and remembers the choice', async () => {
    localStorage.setItem('dispatch:analytics-view', 'usage');
    stub({ ...EMPTY, turns: 3, totalTokens: 10 }, [{ day: localDay(), key: 'codex', value: 5 }]);
    const cp = vi.spyOn(api, 'analyticsControlPlane').mockResolvedValue(CP_FIXTURE);
    render(<AnalyticsView />);

    await screen.findByRole('button', { name: 'Filters' });
    await pickProvider('codex');
    pickOption('Range', 'Last 7 days');

    fireEvent.click(screen.getByRole('button', { name: 'Control Plane' }));

    await waitFor(() => expect(screen.getByText('AGENTS STARTED')).toBeTruthy());
    expect(cp).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'codex', from: expect.any(String) }));
    expect(providerPill()).toContain('Providercodex');
    expect(selectedText('Range')).toBe('Last 7 days');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('control-plane');
    expect(screen.queryByText('TOTAL TOKENS')).toBeNull();
  });

  it('reopens the view the reader chose last', async () => {
    localStorage.setItem('dispatch:analytics-view', 'control-plane');
    stub();
    vi.spyOn(api, 'analyticsControlPlane').mockResolvedValue(CP_FIXTURE);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('AGENTS STARTED')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Control Plane' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('opens Overview for no stored view and for an unknown stored view; a stored view wins', () => {
    expect(loadAnalyticsTab()).toBe('overview');
    localStorage.setItem('dispatch:analytics-view', 'nonsense');
    expect(loadAnalyticsTab()).toBe('overview');
    for (const view of ['overview', 'usage', 'threads', 'control-plane']) {
      localStorage.setItem('dispatch:analytics-view', view);
      expect(loadAnalyticsTab()).toBe(view);
    }
  });

  it('on a phone the switch has the full width, and it scrolls sideways when the names do not fit', async () => {
    window.innerWidth = 390;
    stub();
    stubOverview();
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    const group = screen.getByRole('group', { name: 'Analytics view' });
    expect(group.style.display).toBe('flex');
    expect(group.style.overflowX).toBe('auto');
    // Each name keeps its own width at least: a long coordinator name does not squeeze the others.
    for (const button of within(group).getAllByRole('button')) {
      expect(button.style.flex).toBe('1 0 auto');
      expect(button.style.whiteSpace).toBe('nowrap');
    }
    // The page does not scroll sideways.
    expect((group.closest('[data-analytics-page]') as HTMLElement).style.overflowX).toBe('hidden');
  });
});
