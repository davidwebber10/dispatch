import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AnalyticsView, loadAnalyticsTab } from './AnalyticsView';
import { api, usageApi } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { CP_FIXTURE } from './controlPlaneFixture';
import { overviewFixture } from './overviewFixture';
import { EMPTY_USAGE, usageSummary, usageView } from './usageFixture';
import { resetUsageChartChoice } from './UsageAnalytics';
import { threadFixture, threadsFixture } from './threadsFixture';
import { useProjects } from '../../stores/projects';
import { pickOption, selectedText } from '../../test/select';

// The Project and Provider filters are the shared FilterBar (2026-11-07): open Filters, wait for
// the provider to be offered, pick it; the pick then shows as a pill.
/** The name that the app shows for a harness id: the filter row lists the harnesses by it. */
const HARNESS_NAME: Record<string, string> = { codex: 'Codex', 'claude-code': 'Claude Code' };
async function pickProvider(id: string) {
  const filters = screen.getByRole('button', { name: /^Filters/ });
  if (filters.getAttribute('aria-expanded') !== 'true') fireEvent.click(filters);
  const group = await screen.findByRole('group', { name: 'Provider filter' });
  fireEvent.click(await within(group).findByRole('button', { name: HARNESS_NAME[id] ?? id }));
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
  vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(EMPTY_USAGE);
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
    if (path === '/api/analytics/usage') return json(EMPTY_USAGE);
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
    resetUsageChartChoice();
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
   * The "partial" mark (redesign spec, section 6): a figure that is made from usage says so when
   * some usage is missing, partial, or has no known list price. It was on the EQUIV API VALUE
   * tile; that tile is gone, and the mark is on COST, which the same rule makes partial.
   */
  it('marks COST as partial when some tokens are unvalued', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, costUsd: 12.3456, apiValueUsd: 12.3456, valueIsPartial: true } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$12.35');
    expect(tile.textContent).toContain('partial');
    expect(within(tile).getByText('partial').getAttribute('title')).toMatch(/missing, partial, or has no known list price/);
  });

  it('shows COST unmarked when every token in the range is valued, and a small cost is not shown as zero', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, costUsd: 0.0024, apiValueUsd: 0.0024, valueIsPartial: false } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$0.0024');
    expect(tile.textContent).not.toContain('partial');
  });

  /*
   * COST is the one dollar tile: the dollars the harnesses reported, plus a list-price
   * estimate for usage that has no reported dollars. The estimated part is marked.
   */
  it('shows COST, and marks the estimated part', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 40, costUsd: 27.01, costEstimatedUsd: 20, reportedCostUsd: 7.01 } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$27.01');
    expect(within(tile).getByText('includes $20.00 estimated')).toBeTruthy();
    expect(tile.getAttribute('title')).toMatch(/includes \$20\.00 estimated \(\$7\.01 reported\)/i);
    // The notional list-price figure has no tile of its own.
    expect(screen.queryByText('EQUIV API VALUE')).toBeNull();
  });

  it('shows COST with no estimate mark when the harnesses reported every dollar', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 900, apiValueUsd: 40, costUsd: 7.01, costEstimatedUsd: 0, reportedCostUsd: 7.01 } as any);
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('COST')).toBeTruthy());
    const tile = screen.getByText('COST').parentElement!;
    expect(tile.textContent).toContain('$7.01');
    expect(tile.textContent).not.toMatch(/estimated/);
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
    // The coverage strip states their share, and its list states their number.
    await waitFor(() => expect(screen.getByTestId('usage-coverage-text').textContent).toBe('60% of turns measured · 0% partial · 40% no usage reported'));
    fireEvent.click(screen.getByRole('button', { name: 'See what is missing' }));
    expect(screen.getByText(/4 turns reported no usage/i).textContent).toMatch(/They are not turns that used nothing\.$/);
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
    vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(EMPTY_USAGE);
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
    await waitFor(() => expect(within(group).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['All providers', 'Claude Code']));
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
      expect(after.some((u) => u.startsWith('/api/analytics/usage') && u.includes('provider=codex'))).toBe(true);
      // The summary of the compare period has the filter also.
      expect(after.some((u) => u.startsWith('/api/analytics/summary') && u.includes('to=') && u.includes('provider=codex'))).toBe(true);
    });
    // The option list stays unfiltered, or picking one provider would strand the
    // reader with no way back to another.
    // The option list is the shell's request (tokens by provider). The main chart of the Usage view
    // also groups by provider, and that request has the filter, as each request of the view has.
    const optionRequests = calls.slice(before).filter((u) => u.includes('metric=tokens') && u.includes('groupBy=provider'));
    expect(optionRequests.length).toBeGreaterThan(0);
    expect(optionRequests.every((u) => !u.includes('provider=codex'))).toBe(true);
  });

  // A provider whose turns never report usage (a PTY provider such as Grok) must
  // not read as a measured zero once the filter reaches the daemon.
  it('reads as "reported no usage", not zero, when every turn in scope reported nothing', async () => {
    mockFetch({ summary: { turns: 4, threads: 1, totalTokens: 0, outputTokens: 0, unreportedTurns: 4 }, providers: ['grok'] });
    render(<AnalyticsView />);

    await waitFor(() => expect(screen.getByTestId('usage-coverage-text').textContent).toBe('0% of turns measured · 0% partial · 100% no usage reported'));
    fireEvent.click(screen.getByRole('button', { name: 'See what is missing' }));
    expect(screen.getByText(/4 turns reported no usage/i)).toBeTruthy();
    const tile = screen.getByText('OUTPUT TOKENS').parentElement!;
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
      expect(after.some((u) => u.startsWith('/api/analytics/usage') && u.includes('provider=codex'))).toBe(true);
      expect(after.some((u) => u.startsWith('/api/analytics/series') && u.includes('metric=turns') && u.includes('from=') && u.includes('provider=codex'))).toBe(true);
    });
    expect(providerPill()).toContain('ProviderCodex');
    // The colour-domain queries read the whole table. They are deliberately left
    // out of the live refresh: re-pulling them on every closed turn would cost
    // more than it buys, and a domain that never shrinks is the property at stake.
    expect(calls.slice(before).some((u) => u.includes('groupBy=model') && !u.includes('from='))).toBe(false);
    expect(calls.slice(before).some((u) => u.startsWith('/api/analytics/series') && !u.includes('from='))).toBe(false);
    // The all-time records are on the Overview: the Usage view does not ask for them.
    expect(calls.some((u) => u.startsWith('/api/analytics/records'))).toBe(false);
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

  // The length of a turn is a median: a turn left open for days does not move it. The chart of the
  // median for each day is gone; the block TURN LENGTH has the median of the range.
  it('shows the turn length as a block of its own, and names it a median', async () => {
    stub({ ...EMPTY, turns: 3, totalTokens: 400 });
    vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usageView({ turnLength: { turns: 3, medianSeconds: 42, buckets: [3, 0, 0, 0, 0] } }));
    render(<AnalyticsView />);
    await waitFor(() => expect(screen.getByText('TURN LENGTH')).toBeTruthy());
    expect(screen.getByText('median 42s')).toBeTruthy();
    expect(screen.queryByText(/AVG TURN DURATION/i)).toBeNull();
    expect(screen.queryByText(/mean per day/i)).toBeNull();
  });
});

describe('AnalyticsView · the view switch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    useAnalyticsFeed.setState({ rev: 0 });
    resetUsageChartChoice();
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
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());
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
    expect(screen.queryByText('OUTPUT TOKENS')).toBeNull();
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
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());

    await pickProvider('codex');
    pickOption('Range', 'Last 7 days');
    // The Usage view asks for the summary of the range, and for the summary of the compare period after it.
    await waitFor(() => expect(summary).toHaveBeenLastCalledWith({ from: expect.any(String), to: expect.any(String), provider: 'codex' }));
    const sevenDays = (summary.mock.lastCall![0] as { to: string }).to;
    expect(summary).toHaveBeenCalledWith({ from: sevenDays, provider: 'codex' });

    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    await screen.findByText('THREADS ACTIVE');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
    expect(threads).toHaveBeenLastCalledWith({ from: sevenDays, provider: 'codex', sort: 'cost', limit: 50 });
    expect(providerPill()).toContain('ProviderCodex');
    expect(selectedText('Range')).toBe('Last 7 days');
    expect(screen.queryByText('OUTPUT TOKENS')).toBeNull();

    // A filter change in the Threads view reaches the daemon.
    pickOption('Range', 'All time');
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ provider: 'codex', sort: 'cost', limit: 50 }));

    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());
    expect(summary).toHaveBeenLastCalledWith({ provider: 'codex' });
    expect(providerPill()).toContain('ProviderCodex');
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
    expect(screen.queryByText('OUTPUT TOKENS')).toBeNull();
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
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());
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
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());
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
    await waitFor(() => expect(screen.getByText('OUTPUT TOKENS')).toBeTruthy());
    // The Usage view asks for the summary of the range, and for the summary of the compare period after it.
    expect(summary).toHaveBeenCalledWith({ from: sevenDays, provider: 'codex' });
    expect(summary).toHaveBeenLastCalledWith({ from: expect.any(String), to: sevenDays, provider: 'codex' });
    expect(providerPill()).toContain('ProviderCodex');
    expect(selectedText('Range')).toBe('Last 7 days');

    const before = overview.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('overview-headline');
    await waitFor(() => expect(overview.mock.calls.length).toBeGreaterThan(before));
    expect(overview).toHaveBeenLastCalledWith({ from: sevenDays, provider: 'codex' });
    expect(providerPill()).toContain('ProviderCodex');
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
    expect(providerPill()).toContain('ProviderCodex');
    expect(selectedText('Range')).toBe('Last 7 days');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('control-plane');
    expect(screen.queryByText('OUTPUT TOKENS')).toBeNull();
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

/*
 * The views are one design (spec 2026-11-28-analytics-redesign-design.md, section 1): an insight of
 * the Overview goes to the place that explains it, and a row of Usage opens Threads with that
 * filter set. The shell owns the view and the filters, so it does the move: `goTo`.
 */
describe('AnalyticsView · the links between the views', () => {
  const realScroll = Element.prototype.scrollIntoView;
  const realSessions = useProjects.getState().sessions;
  let scrolled: Element[] = [];
  beforeEach(() => {
    vi.restoreAllMocks();
    useAnalyticsFeed.setState({ rev: 0 });
    resetUsageChartChoice();
    localStorage.removeItem('dispatch:analytics-view');
    scrolled = [];
    Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { scrolled.push(this); };
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    window.innerWidth = 1024;
    Element.prototype.scrollIntoView = realScroll;
    useProjects.setState({ sessions: realSessions });
  });

  const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed');
  const sortChip = (name: string) => within(screen.getByRole('group', { name: 'Sort the threads' })).getByRole('button', { name });
  /** Each view has data: the Overview of the design mock, the Usage view of 2,534 turns, six threads. */
  function stubAll() {
    stub(usageSummary() as any, [{ day: localDay(), key: 'claude-code', value: 5 }, { day: localDay(), key: 'codex', value: 3 }]);
    vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usageView());
    return {
      overview: vi.spyOn(api, 'analyticsOverview').mockResolvedValue(overviewFixture()),
      threads: vi.spyOn(api, 'analyticsThreads').mockResolvedValue(threadsFixture()),
      thread: vi.spyOn(api, 'analyticsThread').mockResolvedValue(threadFixture()),
      summary: vi.mocked(api.analyticsSummary),
    };
  }

  it('the waits insight opens Threads in the order of the waits, and stores the view', async () => {
    const { threads, thread } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'See the threads that waited' }));
    await screen.findByText('THREADS ACTIVE');
    expect(pressed('Threads')).toBe('true');
    expect(pressed('Overview')).toBe('false');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
    expect(threads).toHaveBeenCalledWith({ from: expect.any(String), sort: 'waited', limit: 50 });
    expect(threads).not.toHaveBeenCalledWith(expect.objectContaining({ sort: 'cost' }));
    expect(sortChip('Waited for you').getAttribute('aria-pressed')).toBe('true');
    expect(thread).not.toHaveBeenCalled();
    expect(screen.queryByTestId('applied-filters')).toBeNull();
  });

  it('the cost insight opens Threads in the order of the cost, with the detail of that thread open', async () => {
    const { threads, thread } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'See where the cost went' }));
    const box = await screen.findByTestId('thread-detail');
    expect(threads).toHaveBeenCalledWith({ from: expect.any(String), sort: 'cost', limit: 50 });
    expect(thread).toHaveBeenCalledWith('t1', { from: expect.any(String) });
    expect(within(box).getByRole('button', { name: 'Open the thread' })).toBeTruthy();
  });

  it('the longest run opens its thread in Threads', async () => {
    const { thread } = stubAll();
    thread.mockResolvedValue(threadFixture({ thread: threadsFixture().rows[3] }));
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Open this thread in Threads' }));
    await screen.findByTestId('thread-detail');
    expect(thread).toHaveBeenCalledWith('t4', { from: expect.any(String) });
    expect(sortChip('Cost').getAttribute('aria-pressed')).toBe('true');
  });

  it('a link is used one time: a later visit to Threads opens in the order of the cost, with no thread open', async () => {
    const { threads, thread } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'See where the cost went' }));
    await screen.findByTestId('thread-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    fireEvent.click(await screen.findByRole('button', { name: 'See the threads that waited' }));
    await screen.findByText('THREADS ACTIVE');
    expect(sortChip('Waited for you').getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('thread-detail')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await screen.findByText('OUTPUT TOKENS');
    const calls = threads.mock.calls.length;
    const details = thread.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    await screen.findByText('THREADS ACTIVE');
    await waitFor(() => expect(threads.mock.calls.length).toBeGreaterThan(calls));
    expect(threads).toHaveBeenLastCalledWith({ from: expect.any(String), sort: 'cost', limit: 50 });
    expect(sortChip('Cost').getAttribute('aria-pressed')).toBe('true');
    expect(thread.mock.calls.length).toBe(details);
    expect(screen.queryByTestId('thread-detail')).toBeNull();
  });

  it('the asked insight opens Usage and brings "How turns end" into view', async () => {
    stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'See how turns end' }));
    await screen.findByText('HOW TURNS END');
    expect(pressed('Usage')).toBe('true');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('usage');
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0].getAttribute('data-anchor')).toBe('ends');
    expect(scrolled[0].textContent).toContain('HOW TURNS END');
    // A later manual visit to Usage does not move the page.
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByTestId('overview-headline');
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await screen.findByText('HOW TURNS END');
    expect(scrolled).toHaveLength(1);
  });

  it('a project row of Usage sets the Project filter, opens Threads, and a later filter change still works', async () => {
    localStorage.setItem('dispatch:analytics-view', 'usage');
    useProjects.setState({ sessions: [{ id: 'p-store', name: 'Storefront' }, { id: 'p-ops', name: 'Ops console' }] as any });
    const { threads, summary } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Storefront. See its threads.' }));
    await screen.findByText('THREADS ACTIVE');
    expect(pressed('Threads')).toBe('true');
    expect(localStorage.getItem('dispatch:analytics-view')).toBe('threads');
    expect(threads).toHaveBeenLastCalledWith({ from: expect.any(String), projectId: 'p-store', sort: 'cost', limit: 50 });
    // The filter of the link is in the filter row, as a filter that the reader set.
    expect(screen.getByTestId('applied-filters').textContent).toContain('ProjectStorefront');

    // The reader changes the filters after: each change reaches the daemon.
    pickOption('Range', 'All time');
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ projectId: 'p-store', sort: 'cost', limit: 50 }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Project filter' }));
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ sort: 'cost', limit: 50 }));
    expect(screen.queryByTestId('applied-filters')).toBeNull();

    // The filter does not come back with a change of view.
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await screen.findByText('OUTPUT TOKENS');
    expect(summary).toHaveBeenLastCalledWith({});
    expect(selectedText('Range')).toBe('All time');
  });

  it('a harness row of Usage sets the Provider filter and opens Threads; the project filter stays', async () => {
    localStorage.setItem('dispatch:analytics-view', 'usage');
    useProjects.setState({ sessions: [{ id: 'p-store', name: 'Storefront' }] as any });
    const { threads } = stubAll();
    render(<AnalyticsView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Storefront. See its threads.' }));
    await screen.findByText('THREADS ACTIVE');
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Codex · Pretty. See its threads.' }));
    await screen.findByText('THREADS ACTIVE');
    await waitFor(() => expect(threads).toHaveBeenLastCalledWith({ from: expect.any(String), projectId: 'p-store', provider: 'codex', sort: 'cost', limit: 50 }));
    const pills = screen.getByTestId('applied-filters').textContent;
    expect(pills).toContain('ProjectStorefront');
    expect(pills).toContain('ProviderCodex');
  });

  it('on a desktop the header has a coverage chip that opens the coverage strip of Usage', async () => {
    window.innerWidth = 1280;
    const { summary, overview } = stubAll();
    render(<AnalyticsView />);
    // The fixture: 1,698 of 2,534 turns measured.
    const chip = await screen.findByRole('button', { name: '67% measured. See the coverage in Usage.' });
    expect(chip.textContent).toBe('67% measured');
    // The coverage is in the Overview payload: the chip makes no request, and the Overview asks for no summary.
    expect(overview).toHaveBeenCalledTimes(1);
    expect(summary).not.toHaveBeenCalled();
    fireEvent.click(chip);
    await screen.findByTestId('usage-coverage');
    expect(pressed('Usage')).toBe('true');
    await waitFor(() => expect(scrolled).toHaveLength(1));
    expect(scrolled[0]).toBe(screen.getByTestId('usage-coverage'));
    // The chip is of the Overview: the Usage view has the strip.
    expect(screen.queryByRole('button', { name: /measured\. See the coverage in Usage\./ })).toBeNull();
  });

  it('the coverage chip follows the filters, and is absent with no turn', async () => {
    window.innerWidth = 1280;
    const { summary, overview } = stubAll();
    render(<AnalyticsView />);
    await screen.findByRole('button', { name: '67% measured. See the coverage in Usage.' });
    const base = overviewFixture();
    overview.mockResolvedValue({ ...base, headline: { ...base.headline, turns: 4 }, coverage: { reported: 1, partial: 1, missing: 2, unsupported: 0 } });
    await pickProvider('codex');
    await waitFor(() => expect(overview).toHaveBeenLastCalledWith({ from: expect.any(String), provider: 'codex' }));
    await screen.findByRole('button', { name: '25% measured. See the coverage in Usage.' });
    // No thread turn in the range (the cost of another surface keeps the view on screen): no chip.
    overview.mockResolvedValue({ ...base, headline: { ...base.headline, turns: 0 }, coverage: { reported: 0, partial: 0, missing: 0, unsupported: 0 } });
    pickOption('Range', 'Last 7 days');
    await waitFor(() => expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull());
    expect(summary).not.toHaveBeenCalled();
  });

  it('the coverage chip is of the payload on screen: it goes with the Overview view, and a later visit shows no old figure', async () => {
    window.innerWidth = 1280;
    const { overview } = stubAll();
    render(<AnalyticsView />);
    await screen.findByRole('button', { name: '67% measured. See the coverage in Usage.' });
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    await screen.findByText('THREADS ACTIVE');
    expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull();
    // Back in the Overview, the answer does not come yet: there is no chip with the figure of the visit before.
    let finish: (payload: ReturnType<typeof overviewFixture>) => void = () => { /* set below */ };
    overview.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));
    await screen.findByText('Loading analytics…');
    expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull();
    await act(async () => { finish(overviewFixture({ coverage: { reported: 1, partial: 0, missing: 1, unsupported: 0 } })); });
    await screen.findByRole('button', { name: '50% measured. See the coverage in Usage.' });
  });

  it('the coverage chip is absent when the first answer fails, and for a daemon that sends no coverage', async () => {
    window.innerWidth = 1280;
    const { overview, summary } = stubAll();
    overview.mockRejectedValue(new Error('no route'));
    const first = render(<AnalyticsView />);
    await screen.findByText(/Analytics unavailable/);
    expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull();
    first.unmount();
    const { coverage: _none, ...old } = overviewFixture();
    overview.mockResolvedValue(old as ReturnType<typeof overviewFixture>);
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull();
    expect(summary).not.toHaveBeenCalled();
  });

  it('on a phone there is no coverage chip, and no request for it', async () => {
    window.innerWidth = 390;
    const { summary } = stubAll();
    render(<AnalyticsView />);
    await screen.findByTestId('overview-headline');
    expect(screen.queryByRole('button', { name: /See the coverage in Usage/ })).toBeNull();
    expect(summary).not.toHaveBeenCalled();
  });

  it('the caption of the tile change follows the range of the filter row, in each view', async () => {
    window.innerWidth = 1280;
    stubAll();
    render(<AnalyticsView />);
    expect((await screen.findByTestId('overview-change-note')).textContent).toBe('Change is against the 30 days before.');
    pickOption('Range', 'Last 7 days');
    await waitFor(() => expect(screen.getByTestId('overview-change-note').textContent).toBe('Change is against the 7 days before.'));
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    expect((await screen.findByTestId('usage-change-note')).textContent).toBe('Change is against the 7 days before.');
    fireEvent.click(screen.getByRole('button', { name: 'Threads' }));
    expect((await screen.findByTestId('threads-change-note')).textContent).toBe('Change is against the 7 days before.');
    pickOption('Range', 'All time');
    await waitFor(() => expect(screen.queryByTestId('threads-change-note')).toBeNull());
  });

  it('the cost tile of the Overview and of Usage hold one explanation: every surface', async () => {
    stubAll();
    render(<AnalyticsView />);
    const overviewTitle = (await screen.findByText('COST')).parentElement!.getAttribute('title')!;
    expect(overviewTitle).toContain('It holds every surface: threads, scheduled runs, Chat, memory questions, voice and plugin assist.');
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    await screen.findByText('OUTPUT TOKENS');
    const usageTitle = screen.getByText('COST').parentElement!.getAttribute('title')!;
    expect(usageTitle).toContain('It holds every surface: threads, scheduled runs, Chat, memory questions, voice and plugin assist.');
  });
});
