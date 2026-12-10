import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { UsageAnalytics, resetUsageChartChoice } from './UsageAnalytics';
import { api, usageApi } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import type { AnalyticsSummary, AnalyticsTopRow, UsageView } from '../../api/types';
import { EMPTY_USAGE, TOP_TOOLS, previousSummary, usageSummary, usageView } from './usageFixture';

/*
 * The Usage view of the Analytics screen (spec 2026-11-28-analytics-redesign-design.md, section 3):
 * what the work used. The view asks for the summary of the range and of the compare period, the
 * Usage payload, the series of the one main chart, and the top tools.
 */

const FROM = '2026-10-30T00:00:00.000Z';

function localDay(offsetDays = 0): string {
  const d = new Date();
  d.setDate(d.getDate() - offsetDays);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

interface Stubs { summary?: AnalyticsSummary; previous?: AnalyticsSummary; usage?: UsageView; tools?: AnalyticsTopRow[] }
function stub({ summary = usageSummary(), previous = previousSummary(), usage = usageView(), tools = TOP_TOOLS }: Stubs = {}) {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
  vi.spyOn(api, 'analyticsRecords');
  return {
    // A range with a `to` is the compare period.
    summary: vi.spyOn(api, 'analyticsSummary').mockImplementation(async (r) => (r.to ? previous : summary)),
    usage: vi.spyOn(usageApi, 'analyticsUsage').mockResolvedValue(usage),
    top: vi.spyOn(api, 'analyticsTop').mockResolvedValue(tools),
    series: vi.spyOn(api, 'analyticsSeries').mockImplementation(async (o) => (o.groupBy === 'provider'
      ? [{ day: localDay(1), key: 'claude-code', value: 5 }, { day: localDay(), key: 'codex', value: 3 }]
      : [{ day: localDay(), key: o.groupBy === 'surface' ? 'voice' : 'k1', value: 2 }])),
  };
}
const show = (props: Partial<Parameters<typeof UsageAnalytics>[0]> = {}) =>
  render(<UsageAnalytics from={FROM} days={30} projectId="" provider="" filtered={false} {...props} />);
const ready = () => screen.findByTestId('usage-tiles');
/** The panel of a block, found by its visible title. */
const block = (title: string) => screen.getByText(title).parentElement!.parentElement!;
const tile = (label: string) => screen.getByText(label).parentElement!;
/** The rows of a ranked block: label and value text. */
const rankRows = (title: string) => [...block(title).querySelectorAll('[data-rank-row]')]
  .map((row) => [row.querySelector('[data-part="label"]')!.textContent, row.querySelector('[data-part="value"]')!.textContent]);
const barWidth = (title: string, key: string) => (block(title).querySelector(`[data-rank-row="${key}"] [data-part="bar"]`) as HTMLElement).style.width;
const records = (title: string) => [...block(title).querySelectorAll('[data-fact]')].map((row) => [row.children[0].textContent, row.children[1].textContent]);

describe('UsageAnalytics', () => {
  beforeEach(() => { vi.restoreAllMocks(); useAnalyticsFeed.setState({ rev: 0 }); resetUsageChartChoice(); });
  afterEach(() => { window.innerWidth = 1024; });

  describe('the coverage strip', () => {
    it('shows one bar with three parts and one sentence, from the coverage of the summary', async () => {
      stub();
      show();
      await ready();
      const strip = screen.getByTestId('usage-coverage');
      expect(within(strip).getByTestId('usage-coverage-text').textContent).toBe('67% of turns measured · 20% partial · 13% no usage reported');
      const part = (name: string) => (strip.querySelector(`[data-part="${name}"]`) as HTMLElement).style.width;
      expect([part('measured'), part('partial'), part('noUsage')]).toEqual(['67%', '20%', '13%']);
      // The bar has a text alternative.
      expect(strip.querySelector('[role="img"]')!.getAttribute('aria-label')).toBe('67% of turns measured, 20% partial, 13% no usage reported');
    });

    it('the three percents add up to 100', async () => {
      stub({ summary: usageSummary({ turns: 3, coverage: { reported: 1, partial: 1, missing: 1, unsupported: 0 } }) });
      show();
      await ready();
      expect(screen.getByTestId('usage-coverage-text').textContent).toBe('34% of turns measured · 33% partial · 33% no usage reported');
    });

    it('opens a table by harness and transport in place, and closes it again', async () => {
      stub();
      show();
      await ready();
      const strip = screen.getByTestId('usage-coverage');
      const control = within(strip).getByRole('button', { name: 'See what is missing' });
      expect(control.getAttribute('aria-expanded')).toBe('false');
      expect(screen.queryByTestId('usage-coverage-table')).toBeNull();

      fireEvent.click(control);
      expect(control.getAttribute('aria-expanded')).toBe('true');
      const table = within(strip).getByTestId('usage-coverage-table');
      expect([...table.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Harness and transport', 'Measured', 'Partial', 'No usage']);
      expect([...table.querySelectorAll('tbody tr')].map((tr) => [...tr.querySelectorAll('td')].map((td) => td.textContent))).toEqual([
        ['Claude Code · terminal', '1,100', '400', '260'],
        ['Claude Code · Pretty', '480', '13', '0'],
        ['Codex · terminal', '100', '60', '22'],
        ['Codex · Pretty', '18', '34', '13'],
        ['OpenCode · Pretty', '0', '0', '34'],
      ]);
      // Turns with no usage are not turns that used nothing.
      expect(within(strip).getByText(/329 turns reported no usage/).textContent)
        .toBe('329 turns reported no usage. Their tokens and cost are not in the totals. They are not turns that used nothing.');

      fireEvent.click(control);
      expect(screen.queryByTestId('usage-coverage-table')).toBeNull();
    });

    it('names a run of a schedule and a turn from before the ledger, and a harness that it does not know', async () => {
      stub({ usage: usageView({ coverage: [
        { provider: 'claude-code', transport: 'runner', measured: 3, partial: 0, noUsage: 0 },
        { provider: 'claude-code', transport: 'legacy', measured: 0, partial: 2, noUsage: 1 },
        { provider: 'new-harness', transport: 'structured', measured: 1, partial: 0, noUsage: 0 },
      ] }) });
      show();
      await ready();
      fireEvent.click(screen.getByRole('button', { name: 'See what is missing' }));
      expect([...screen.getByTestId('usage-coverage-table').querySelectorAll('tbody tr td:first-child')].map((td) => td.textContent))
        .toEqual(['Claude Code · scheduled run', 'Claude Code · old turns', 'new-harness · Pretty']);
    });

    it('a daemon that sends no coverage: the turns with no reported usage are the third part', async () => {
      stub({ summary: usageSummary({ turns: 10, unreportedTurns: 4, coverage: undefined }) });
      show();
      await ready();
      expect(screen.getByTestId('usage-coverage-text').textContent).toBe('60% of turns measured · 0% partial · 40% no usage reported');
    });
  });

  describe('the six tiles', () => {
    it('show each value with its change against the compare period', async () => {
      stub();
      show();
      await ready();
      expect([...screen.getByTestId('usage-tiles').children].map((el) => el.firstElementChild!.textContent))
        .toEqual(['COST', 'OUTPUT TOKENS', 'AGENT WORK', 'TURNS', 'TOOL CALLS', 'THREADS']);
      // The mark and the percent only: the words "against the period before" took three lines in a row of six tiles.
      expect(tile('COST').textContent).toBe('COST$2,819partial▼ 9%includes $1,200 estimated');
      expect(tile('OUTPUT TOKENS').textContent).toBe('OUTPUT TOKENS41.2Mpartial▲ 12%');
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK175 h▲ 21%');
      expect(tile('TURNS').textContent).toBe('TURNS2,534▼ 19%');
      expect(tile('TOOL CALLS').textContent).toBe('TOOL CALLS22,964partial▲ 6%');
      expect(tile('THREADS').textContent).toBe('THREADS79▲ 23%');
    });

    it('the change says what it is against in its title and its accessible name, and ONE caption under the row says it in words', async () => {
      stub();
      show();
      await ready();
      const turns = within(tile('TURNS')).getByRole('img', { name: 'Down 19% against the 30 days before' });
      expect(turns.getAttribute('title')).toBe('▼ 19% against the 30 days before');
      expect(within(tile('AGENT WORK')).getByRole('img', { name: 'Up 21% against the 30 days before' })).toBeTruthy();
      const note = screen.getByTestId('usage-change-note');
      expect(note.textContent).toBe('Change is against the 30 days before.');
      // The caption is under the row of tiles, not in a tile.
      expect(note.previousElementSibling).toBe(screen.getByTestId('usage-tiles'));
      expect(screen.getByTestId('usage-tiles').textContent).not.toContain('before');
    });

    it('the caption follows the range', async () => {
      stub();
      show({ days: 7 });
      await ready();
      expect(screen.getByTestId('usage-change-note').textContent).toBe('Change is against the 7 days before.');
      expect(within(tile('TURNS')).getByRole('img', { name: 'Down 19% against the 7 days before' })).toBeTruthy();
    });

    /*
     * Cost means one thing on the screen: the Cost tile is the blended cost of EVERY surface, the
     * figure of the Cost tile of the Overview and the total of "By surface · cost". The daemon
     * gives it as `everySurface` of the summary (core cost-one-meaning.test.ts holds the two
     * tiles together). The other five tiles stay thread turns.
     */
    it('COST is the cost of every surface: the total of "By surface · cost", and its title says so', async () => {
      stub();
      show();
      await ready();
      expect(tile('COST').textContent).toContain('$2,819');
      const rows = usageSummary().bySurface!;
      expect(Object.values(rows).reduce((n, row) => n + row!.costUsd, 0)).toBe(2819);
      expect(rankRows('BY SURFACE · COST').map(([, value]) => value)).toEqual(['$2,589', '$21.00', '$164', '$38.00', '$7.00']);
      expect(tile('COST').getAttribute('title')).toBe(
        'Dollars that the harnesses reported, plus an estimate at API list prices for usage with no reported dollars. '
        + 'It holds every surface: threads, scheduled runs, Chat, memory questions, voice and plugin assist. Includes $1,200 estimated ($1,619 reported). Not an account invoice. '
        + 'The other tiles of this view count the turns of your threads.');
      // The cost of the thread turns ($2,610) stays the figure of the ratio with their work: 175 hours.
      expect(records('EFFICIENCY')[0]).toEqual(['Cost for each hour of agent work', '$14.91']);
    });

    it('COST of a daemon from before the figure of every surface is the cost of the thread turns, and its title says so', async () => {
      stub({ summary: usageSummary({ everySurface: undefined }), previous: previousSummary({ everySurface: undefined }) });
      show();
      await ready();
      expect(tile('COST').textContent).toBe('COST$2,610partial▼ 10%includes $1,140 estimated');
      expect(tile('COST').getAttribute('title')).toMatch(/^Dollars that the harnesses reported for the turns of your threads, plus an estimate/);
    });

    it('ask for the compare period: the period of the same length that ends at the start of the range', async () => {
      const { summary } = stub();
      const before = Date.now();
      show({ projectId: 'p1', provider: 'codex' });
      await ready();
      const after = Date.now();
      expect(summary).toHaveBeenCalledWith({ from: FROM, projectId: 'p1', provider: 'codex' });
      const compare = summary.mock.calls.map(([r]) => r).find((r) => r.to)!;
      expect(compare).toEqual({ from: expect.any(String), to: FROM, projectId: 'p1', provider: 'codex' });
      // The same length: from the start of the range back by the time from that start to now.
      const length = Date.parse(FROM) - Date.parse(compare.from!);
      expect(length).toBeGreaterThanOrEqual(before - Date.parse(FROM));
      expect(length).toBeLessThanOrEqual(after - Date.parse(FROM));
    });

    it('all time has no compare period and no change line', async () => {
      const { summary } = stub();
      show({ from: undefined, days: null });
      await ready();
      expect(summary).toHaveBeenCalledTimes(1);
      expect(summary).toHaveBeenCalledWith({});
      expect(tile('COST').textContent).toBe('COST$2,819partialincludes $1,200 estimated');
      expect(screen.queryByTestId('usage-change-note')).toBeNull();
      expect(tile('OUTPUT TOKENS').textContent).toBe('OUTPUT TOKENS41.2Mpartial');
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK175 h');
      expect(tile('TURNS').textContent).toBe('TURNS2,534');
      expect(tile('TOOL CALLS').textContent).toBe('TOOL CALLS22,964partial');
      expect(tile('THREADS').textContent).toBe('THREADS79');
    });

    it('says when the period before had none, and when there is no change', async () => {
      stub({ previous: previousSummary({ turns: 0, threads: 79, workSeconds: 0, toolCalls: 0, outputTokens: 0, costUsd: 0, costEstimatedUsd: 0 }) });
      show();
      await ready();
      expect(tile('TURNS').textContent).toBe('TURNS2,534new');
      expect(within(tile('TURNS')).getByText('new').getAttribute('title')).toBe('None in the 30 days before.');
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK175 hnew');
      expect(tile('THREADS').textContent).toBe('THREADS79no change');
      expect(within(tile('THREADS')).getByText('no change').getAttribute('title')).toBe('No change against the 30 days before.');
    });

    it('COST has no caption for an estimate when the harnesses reported each dollar, and no partial mark when each token has a value', async () => {
      stub({ summary: usageSummary({ costUsd: 7.01, costEstimatedUsd: 0, reportedCostUsd: 7.01, valueIsPartial: false, coverage: { reported: 2534, partial: 0, missing: 0, unsupported: 0 }, unreportedTurns: 0,
        everySurface: { costUsd: 7.01, costEstimatedUsd: 0, reportedCostUsd: 7.01, costIsPartial: false } }) });
      show({ from: undefined, days: null });
      await ready();
      expect(tile('COST').textContent).toBe('COST$7.01');
      expect(tile('COST').getAttribute('title')).toBe('Dollars that the harnesses reported. It holds every surface: threads, scheduled runs, Chat, memory questions, voice and plugin assist. Not an account invoice. The other tiles of this view count the turns of your threads.');
      expect(tile('OUTPUT TOKENS').textContent).toBe('OUTPUT TOKENS41.2M');
      expect(tile('TOOL CALLS').textContent).toBe('TOOL CALLS22,964');
    });

    it('a range where no turn reported usage shows a dash, not a zero', async () => {
      stub({ summary: usageSummary({ turns: 4, threads: 1, unreportedTurns: 4, outputTokens: 0, totalTokens: 0, costUsd: 0, costEstimatedUsd: 0, reportedCostUsd: null, toolCalls: 0, workSeconds: 120,
        coverage: { reported: 0, partial: 0, missing: 4, unsupported: 0 }, everySurface: { costUsd: 0, costEstimatedUsd: 0, reportedCostUsd: 0, costIsPartial: true } }) });
      show({ from: undefined, days: null });
      await ready();
      expect(tile('COST').textContent).toBe('COST—');
      expect(tile('OUTPUT TOKENS').textContent).toBe('OUTPUT TOKENS—');
      expect(tile('TOOL CALLS').textContent).toBe('TOOL CALLS—');
      // What needs no usage is a real figure.
      expect(tile('TURNS').textContent).toBe('TURNS4');
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK2 min');
    });
  });

  describe('the one main chart', () => {
    const lastSeries = (series: ReturnType<typeof stub>['series']) => series.mock.calls.map(([o]) => o).filter((o) => o.from === FROM).at(-1);

    it('opens on turns by harness, and has one metric switch and one split', async () => {
      const { series } = stub();
      show();
      await ready();
      const chart = screen.getByTestId('usage-chart');
      expect(within(within(chart).getByRole('radiogroup', { name: 'Metric' })).getAllByRole('radio').map((r) => r.textContent))
        .toEqual(['Cost', 'Tokens', 'Work time', 'Turns', 'Tool calls']);
      expect(within(within(chart).getByRole('radiogroup', { name: 'Split' })).getAllByRole('radio').map((r) => r.textContent))
        .toEqual(['By harness', 'By model', 'By project', 'By surface']);
      expect(within(chart).getByRole('radio', { name: 'Turns' }).getAttribute('aria-checked')).toBe('true');
      expect(within(chart).getByRole('radio', { name: 'By harness' }).getAttribute('aria-checked')).toBe('true');
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'turns', groupBy: 'provider' }));
      // One chart, not four.
      await waitFor(() => expect(document.querySelectorAll('.recharts-responsive-container')).toHaveLength(1));
    });

    it('asks for the metric of each choice', async () => {
      const { series } = stub();
      show();
      await ready();
      for (const [name, metric] of [['Cost', 'cost'], ['Tokens', 'tokens'], ['Work time', 'workSeconds'], ['Tool calls', 'toolCalls'], ['Turns', 'turns']]) {
        fireEvent.click(screen.getByRole('radio', { name }));
        // Cost is asked for with every surface: a cost figure always holds them all.
        await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric, groupBy: 'provider', ...(metric === 'cost' ? { surface: 'all' } : {}) }));
      }
    });

    it('asks for the group of each split; by surface asks for every surface, and the other splits name no surface', async () => {
      const { series } = stub();
      show({ projectId: 'p1' });
      await ready();
      fireEvent.click(screen.getByRole('radio', { name: 'By model' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, projectId: 'p1', metric: 'turns', groupBy: 'model' }));
      fireEvent.click(screen.getByRole('radio', { name: 'By project' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, projectId: 'p1', metric: 'turns', groupBy: 'project' }));
      fireEvent.click(screen.getByRole('radio', { name: 'By surface' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, projectId: 'p1', metric: 'turns', groupBy: 'surface', surface: 'all' }));
      fireEvent.click(screen.getByRole('radio', { name: 'By harness' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, projectId: 'p1', metric: 'turns', groupBy: 'provider' }));
    });

    /*
     * Review A2: a cost figure always holds EVERY surface, so the cost chart adds up to the Cost
     * tile with each split. The counts (turns, tool calls, work time, tokens) are of the thread
     * turns; only the split by surface counts the other surfaces, and a line says so.
     */
    it('the cost chart asks for every surface with each split; a count asks for it only by surface', async () => {
      const { series } = stub();
      show();
      await ready();
      fireEvent.click(screen.getByRole('radio', { name: 'Cost' }));
      for (const [name, groupBy] of [['By harness', 'provider'], ['By model', 'model'], ['By project', 'project'], ['By surface', 'surface']]) {
        fireEvent.click(screen.getByRole('radio', { name }));
        await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'cost', groupBy, surface: 'all' }));
      }
      fireEvent.click(screen.getByRole('radio', { name: 'Turns' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'turns', groupBy: 'surface', surface: 'all' }));
      fireEvent.click(screen.getByRole('radio', { name: 'By model' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'turns', groupBy: 'model' }));
    });

    it('a count that is split by surface says that it also counts the other surfaces; cost and the other splits do not', async () => {
      const { series } = stub();
      show();
      await ready();
      const NOTE = 'This split also counts Chat turns, memory questions, voice sessions and plugin calls.';
      const chart = () => screen.getByTestId('usage-chart');
      await waitFor(() => expect(lastSeries(series)).toMatchObject({ groupBy: 'provider' }));
      expect(within(chart()).queryByText(NOTE)).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: 'By surface' }));
      expect(await within(chart()).findByText(NOTE)).toBeTruthy();
      fireEvent.click(screen.getByRole('radio', { name: 'Tool calls' }));
      await waitFor(() => expect(lastSeries(series)).toMatchObject({ metric: 'toolCalls', groupBy: 'surface' }));
      expect(within(chart()).getByText(NOTE)).toBeTruthy();
      // Cost holds every surface with each split: it needs no such line.
      fireEvent.click(screen.getByRole('radio', { name: 'Cost' }));
      await waitFor(() => expect(within(chart()).queryByText(NOTE)).toBeNull());
    });

    it('a change of the metric asks for the series only, not for the summary again', async () => {
      const { series, summary, usage } = stub();
      show();
      await ready();
      await waitFor(() => expect(lastSeries(series)).toBeTruthy());
      const before = { summary: summary.mock.calls.length, usage: usage.mock.calls.length };
      fireEvent.click(screen.getByRole('radio', { name: 'Cost' }));
      await waitFor(() => expect(lastSeries(series)).toMatchObject({ metric: 'cost' }));
      expect({ summary: summary.mock.calls.length, usage: usage.mock.calls.length }).toEqual(before);
    });

    it('remembers the metric and the split for the session: the view opens with them the next time', async () => {
      const { series } = stub();
      const first = show();
      await ready();
      fireEvent.click(screen.getByRole('radio', { name: 'Cost' }));
      fireEvent.click(screen.getByRole('radio', { name: 'By project' }));
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'cost', groupBy: 'project', surface: 'all' }));
      first.unmount();
      series.mockClear();

      show();
      await ready();
      expect(screen.getByRole('radio', { name: 'Cost' }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('radio', { name: 'By project' }).getAttribute('aria-checked')).toBe('true');
      await waitFor(() => expect(lastSeries(series)).toEqual({ from: FROM, metric: 'cost', groupBy: 'project', surface: 'all' }));
      // No storage key holds the choice.
      expect(Object.keys(localStorage).filter((key) => /usage|chart|metric|split/i.test(key))).toEqual([]);
    });

    it('says so when the range has no point for the chart', async () => {
      const { series } = stub();
      series.mockResolvedValue([]);
      show();
      await ready();
      expect(await within(screen.getByTestId('usage-chart')).findByText('No turns in this range.')).toBeTruthy();
    });
  });

  describe('the ranked blocks', () => {
    it('by harness: the turns of each harness and transport, the largest first', async () => {
      stub();
      show();
      await ready();
      expect(rankRows('BY HARNESS · TURNS')).toEqual([
        ['Claude Code · terminal', '1,760'], ['Claude Code · Pretty', '493'], ['Codex · terminal', '182'], ['Codex · Pretty', '65'], ['OpenCode · Pretty', '34'],
      ]);
      expect(barWidth('BY HARNESS · TURNS', 'claude-code pty')).toBe('100%');
      expect(barWidth('BY HARNESS · TURNS', 'claude-code structured')).toBe('28%');
    });

    it('by harness: more than six rows are the first five and one row for the rest', async () => {
      const coverage = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((provider, i) => ({ provider, transport: 'structured', measured: 70 - i * 10, partial: 0, noUsage: 0 }));
      stub({ usage: usageView({ coverage }) });
      show();
      await ready();
      expect(rankRows('BY HARNESS · TURNS')).toEqual([['a · Pretty', '70'], ['b · Pretty', '60'], ['c · Pretty', '50'], ['d · Pretty', '40'], ['e · Pretty', '30'], ['2 more', '30']]);
    });

    it('by model: the cost of each model; a model with no list price says "no price", never $0', async () => {
      stub();
      show();
      await ready();
      expect(rankRows('BY MODEL · COST')).toEqual([
        ['claude-opus-5-5', '$1,210'], ['claude-fable-5-2', '$790'], ['claude-fable-5-1', '$420'], ['claude-sonnet-5-5', '$120'], ['claude-haiku-5', '$61.00'],
        ['gpt-6-astra', 'no price'], ['2 more', '$9.00'],
      ]);
      expect(block('BY MODEL · COST').textContent).not.toContain('$0');
      expect(barWidth('BY MODEL · COST', 'gpt-6-astra')).toBe('0%');
      expect(block('BY MODEL · COST').querySelector('[data-rank-row="gpt-6-astra"]')!.getAttribute('title'))
        .toBe('This usage has no reported dollars and no list price. Its cost is not known.');
    });

    it('by model: a model with no name is "unknown", and six models have six rows', async () => {
      stub({ usage: usageView({ costByModel: usageView().costByModel.filter((row) => row.key !== 'x-small-1' && !row.noPrice) }) });
      show();
      await ready();
      expect(rankRows('BY MODEL · COST').map(([label]) => label)).toEqual(['claude-opus-5-5', 'claude-fable-5-2', 'claude-fable-5-1', 'claude-sonnet-5-5', 'claude-haiku-5', 'unknown']);
    });

    it('by project: the cost of each project; a project with a part that has no price says so in its title', async () => {
      stub();
      show();
      await ready();
      expect(rankRows('BY PROJECT · COST')).toEqual([['Storefront', '$1,575'], ['Ops console', '$702'], ['Data platform', '$188'], ['Dispatch', '$96.00'], ['Forecasts', '$49.00']]);
      expect(block('BY PROJECT · COST').querySelector('[data-rank-row="p-five"]')!.getAttribute('title'))
        .toBe('A part of this usage has no reported dollars and no list price. That part is not in this figure.');
      expect(block('BY PROJECT · COST').querySelector('[data-rank-row="p-store"]')!.getAttribute('title')).toBeNull();
    });

    // Review A2: the cost of Chat, voice and plugin calls belongs to no project. It is one row, so the list adds up to the Cost tile.
    it('by project: the cost of no project is one row with a name, and it is not a link', async () => {
      const rows = [{ key: 'p-store', label: 'Storefront', costUsd: 80, noPrice: false }, { key: '', label: '', costUsd: 20, noPrice: false }];
      stub({ usage: usageView({ costByProject: rows }) });
      show({ goTo: vi.fn() });
      await ready();
      expect(rankRows('BY PROJECT · COST')).toEqual([['Storefront', '$80.00'], ['No project (Chat, voice, plugins)', '$20.00']]);
      expect(within(block('BY PROJECT · COST')).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Storefront. See its threads.']);
    });

    it('an empty list says that there is no usage', async () => {
      stub({ usage: usageView({ costByModel: [], costByProject: [], coverage: [] }) });
      show();
      await ready();
      expect(within(block('BY MODEL · COST')).getByText('No usage in this range.')).toBeTruthy();
      expect(within(block('BY PROJECT · COST')).getByText('No usage in this range.')).toBeTruthy();
      expect(within(block('BY HARNESS · TURNS')).getByText('No turns in this range.')).toBeTruthy();
    });
  });

  describe('by surface', () => {
    it('shows the cost of every surface, with the note about voice when a voice row exists', async () => {
      stub();
      show();
      await ready();
      expect(rankRows('BY SURFACE · COST')).toEqual([['Threads', '$2,589'], ['Scheduled runs', '$21.00'], ['Chat', '$164'], ['Voice', '$38.00'], ['Plugin assist', '$7.00']]);
      expect(within(block('BY SURFACE · COST')).getByText('Voice is real API spend. The other rows are plan usage at list price.')).toBeTruthy();
    });

    it('has no note when there is no voice row', async () => {
      const base = usageSummary();
      stub({ summary: usageSummary({ bySurface: { thread: base.bySurface!.thread, chat: base.bySurface!.chat } }) });
      show();
      await ready();
      expect(rankRows('BY SURFACE · COST')).toEqual([['Threads', '$2,589'], ['Chat', '$164']]);
      expect(screen.queryByText(/Voice is real API spend/)).toBeNull();
    });

    it('names the turns that a memory question started "Memory questions", after Chat', async () => {
      const base = usageSummary();
      stub({ summary: usageSummary({ bySurface: { chat: base.bySurface!.chat, memory: { turns: 3, tokens: 90_000, costUsd: 4 } } }) });
      show();
      await ready();
      expect(rankRows('BY SURFACE · COST')).toEqual([['Chat', '$164'], ['Memory questions', '$4.00']]);
    });
  });

  describe('how turns end', () => {
    it('shows the count and the percent of each end', async () => {
      stub();
      show();
      await ready();
      expect(rankRows('HOW TURNS END')).toEqual([['Finished', '2,219 · 87.6%'], ['Asked you', '275 · 10.9%'], ['Error', '20 · 0.8%'], ['Interrupted', '20 · 0.8%']]);
    });

    // An end that the rule of the screen does not know (core queries.ts turnEnd) is "Other": a row only when there is one.
    it('adds a row "Other" for turns that ended in a way that is not known, and the percents are of all the turns', async () => {
      stub({ usage: usageView({ outcomes: { finished: 6, asked: 2, error: 0, interrupted: 1, other: 1 } }) });
      show();
      await ready();
      expect(rankRows('HOW TURNS END')).toEqual([['Finished', '6 · 60.0%'], ['Asked you', '2 · 20.0%'], ['Error', '0 · 0.0%'], ['Interrupted', '1 · 10.0%'], ['Other', '1 · 10.0%']]);
    });

    it('shows no percent when there is no turn', async () => {
      stub({ usage: usageView({ outcomes: { finished: 0, asked: 0, error: 0, interrupted: 0, other: 0 } }) });
      show();
      await ready();
      expect(rankRows('HOW TURNS END')).toEqual([['Finished', '0'], ['Asked you', '0'], ['Error', '0'], ['Interrupted', '0']]);
    });
  });

  describe('the turn length', () => {
    it('gives the median as text and five rows', async () => {
      stub();
      show();
      await ready();
      expect(within(block('TURN LENGTH')).getByText('median 28s')).toBeTruthy();
      expect(rankRows('TURN LENGTH')).toEqual([['under 1 min', '1,640'], ['1 to 10 min', '680'], ['10 to 60 min', '150'], ['1 to 6 h', '25'], ['over 6 h', '5']]);
      // A median, never a mean.
      expect(block('TURN LENGTH').textContent).not.toMatch(/mean|avg|average/i);
    });

    it('says so when no turn has a length', async () => {
      stub({ usage: usageView({ turnLength: { turns: 0, medianSeconds: null, buckets: [0, 0, 0, 0, 0] } }) });
      show();
      await ready();
      expect(within(block('TURN LENGTH')).getByText('No turn in this range has a length.')).toBeTruthy();
      expect(block('TURN LENGTH').querySelectorAll('[data-rank-row]')).toHaveLength(0);
    });
  });

  describe('the tools', () => {
    it('lists the tools that the agents use most, from the top list by tool', async () => {
      const { top } = stub();
      show({ provider: 'codex' });
      await ready();
      expect(top).toHaveBeenCalledWith({ from: FROM, provider: 'codex', dimension: 'tool' });
      // A tool of an MCP server reads "tool (server)"; the raw name is the title of its row.
      expect(rankRows('TOOLS YOUR AGENTS USE MOST')).toEqual([['Bash', '9,518'], ['Read', '1,290'], ['report_status (dispatch)', '491']]);
      const row = (key: string) => block('TOOLS YOUR AGENTS USE MOST').querySelector(`[data-rank-row="${key}"]`)!;
      expect(row('mcp__dispatch__report_status').getAttribute('title')).toBe('mcp__dispatch__report_status');
      expect(row('Bash').getAttribute('title')).toBeNull();
    });

    it('says from which release the names are recorded when no name is there', async () => {
      stub({ tools: [] });
      show();
      await ready();
      expect(within(block('TOOLS YOUR AGENTS USE MOST')).getByText('Dispatch records the names of tools from release 4.16.0 on.')).toBeTruthy();
    });
  });

  describe('the efficiency list', () => {
    it('shows each figure as a label and a value', async () => {
      stub();
      show();
      await ready();
      expect(records('EFFICIENCY')).toEqual([
        ['Cost for each hour of agent work', '$14.91'],
        ['Tokens read from cache', '96%'],
        ['Tool calls for each turn (median)', '4'],
        ['Compactions', '41'],
        ['Turns in fast mode', '6%'],
      ]);
    });

    // The median of an even number of turns can be one half: a count of tool calls is a whole number.
    it('shows the median of the tool calls as a whole number: one half rounds up', async () => {
      stub({ usage: usageView({ toolCallsPerTurn: { turns: 2204, median: 3.5 } }) });
      show();
      await ready();
      expect(records('EFFICIENCY')[2]).toEqual(['Tool calls for each turn (median)', '4']);
    });

    it('hides the fast mode row when the speed is known for no turn', async () => {
      stub({ usage: usageView({ fast: { known: 0, fast: 0 } }) });
      show();
      await ready();
      expect(records('EFFICIENCY').map(([label]) => label)).toEqual(['Cost for each hour of agent work', 'Tokens read from cache', 'Tool calls for each turn (median)', 'Compactions']);
    });

    it('shows a dash for a figure that cannot be made', async () => {
      stub({ summary: usageSummary({ workSeconds: 0, totalTokens: 0, cacheReadTokens: 0, compactions: undefined }), usage: usageView({ toolCallsPerTurn: { turns: 0, median: null } }) });
      show();
      await ready();
      expect(records('EFFICIENCY').slice(0, 4)).toEqual([
        ['Cost for each hour of agent work', '—'], ['Tokens read from cache', '—'], ['Tool calls for each turn (median)', '—'], ['Compactions', '—'],
      ]);
    });
  });

  describe('what is not on the Usage view', () => {
    it('has no activity calendar and no personal records: they are on the Overview', async () => {
      stub();
      const { container } = show();
      await ready();
      expect(container.querySelector('[data-day]')).toBeNull();
      expect(screen.queryByText(/PERSONAL RECORDS/i)).toBeNull();
      expect(screen.queryByText(/ACTIVITY · LAST/i)).toBeNull();
      expect(api.analyticsRecords).not.toHaveBeenCalled();
      // The three old charts and the duration chart are one chart now.
      expect(screen.queryByText(/TOKENS OVER TIME|TURNS PER DAY|MEDIAN TURN DURATION/)).toBeNull();
    });
  });

  /*
   * Review C4: the one fetch rule of the views (useAnalyticsFetch). The feed reports new data each
   * time a turn closes; a request that is in flight is not asked for a second time.
   */
  describe('the fetch rule', () => {
    const bump = () => act(() => { useAnalyticsFeed.setState({ rev: useAnalyticsFeed.getState().rev + 1 }); });

    it('while the requests of the view are in flight, reports of new data start no second set; one more set runs when they end', async () => {
      const { summary, usage, series } = stub();
      const finish: ((value: UsageView) => void)[] = [];
      usage.mockImplementation(() => new Promise<UsageView>((resolve) => { finish.push(resolve); }));
      const points: ((value: never[]) => void)[] = [];
      series.mockImplementation((o) => (o.from === FROM ? new Promise((resolve) => { points.push(resolve as (value: never[]) => void); }) : Promise.resolve([])));
      show();
      await waitFor(() => expect(usage).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(points).toHaveLength(1));
      const summaries = summary.mock.calls.length;
      bump(); bump(); bump();
      expect(usage).toHaveBeenCalledTimes(1);
      expect(summary.mock.calls.length).toBe(summaries);
      expect(points).toHaveLength(1);
      await act(async () => { finish[0](usageView()); points[0]([]); });
      await ready();
      // One more set for the three reports: the payload, the two summaries, and the series of the chart.
      await waitFor(() => expect(usage).toHaveBeenCalledTimes(2));
      expect(summary.mock.calls.length).toBe(summaries * 2);
      await waitFor(() => expect(points).toHaveLength(2));
      await act(async () => { finish[1](usageView()); points[1]([]); });
      expect(usage).toHaveBeenCalledTimes(2);
      expect(points).toHaveLength(2);
    });

    it('a slow answer for an old filter that arrives after the answer for the new filter does not replace it', async () => {
      const { summary } = stub();
      const finish = new Map<string, (value: AnalyticsSummary) => void>();
      summary.mockImplementation((r) => (r.to ? Promise.resolve(previousSummary()) : new Promise<AnalyticsSummary>((resolve) => { finish.set(r.provider ?? '', resolve); })));
      const view = show();
      await waitFor(() => expect(finish.has('')).toBe(true));
      view.rerender(<UsageAnalytics from={FROM} days={30} projectId="" provider="codex" filtered />);
      await waitFor(() => expect(finish.has('codex')).toBe(true));
      await act(async () => { finish.get('codex')!(usageSummary({ turns: 77 })); });
      await ready();
      expect(tile('TURNS').textContent).toContain('77');
      await act(async () => { finish.get('')!(usageSummary({ turns: 999 })); });
      expect(tile('TURNS').textContent).toContain('77');
      expect(tile('TURNS').textContent).not.toContain('999');
    });
  });

  describe('states', () => {
    it('shows a loading line, then the view', async () => {
      stub();
      show();
      expect(screen.getByText('Loading analytics…')).toBeTruthy();
      await ready();
      expect(screen.queryByText('Loading analytics…')).toBeNull();
    });

    it('shows the error when the first load fails', async () => {
      // The summary is the request that the view cannot do without (the Usage payload fails on its own: see below).
      const { summary } = stub();
      summary.mockRejectedValue(new Error('daemon down'));
      show();
      expect(await screen.findByText('Analytics unavailable: daemon down')).toBeTruthy();
    });

    /*
     * Review D1. The Usage payload (GET /api/analytics/usage) is newer than the summary. A daemon
     * from before it answers 404: that request then fails on its own. The tiles, the chart and
     * the blocks of the summary still show, and each block that needs the payload says so.
     */
    it('a daemon with no Usage payload still shows the tiles, the chart and the blocks of the summary; the other blocks say that they are not available', async () => {
      const { usage } = stub();
      usage.mockRejectedValue(new Error('HTTP 404'));
      show();
      await ready();
      const NOT_AVAILABLE = 'Not available. This daemon is from an older release.';
      expect(screen.queryByText(/Analytics unavailable/)).toBeNull();
      expect(tile('TURNS').textContent).toContain('2,534');
      expect(tile('COST').textContent).toContain('$2,819');
      expect(screen.getByTestId('usage-coverage-text').textContent).toBe('67% of turns measured · 20% partial · 13% no usage reported');
      await waitFor(() => expect(document.querySelectorAll('.recharts-responsive-container')).toHaveLength(1));
      expect(rankRows('BY SURFACE · COST')).toHaveLength(5);
      expect(rankRows('TOOLS YOUR AGENTS USE MOST')).toHaveLength(3);
      for (const title of ['BY HARNESS · TURNS', 'BY MODEL · COST', 'BY PROJECT · COST', 'HOW TURNS END', 'TURN LENGTH']) {
        expect(within(block(title)).getByText(NOT_AVAILABLE), title).toBeTruthy();
        expect(block(title).querySelector('[data-rank-row]'), title).toBeNull();
      }
      // The efficiency figures of the summary are there; the two of the payload are not.
      expect(records('EFFICIENCY')).toEqual([
        ['Cost for each hour of agent work', '$14.91'], ['Tokens read from cache', '96%'], ['Tool calls for each turn (median)', '—'], ['Compactions', '41'],
      ]);
      // The list of the coverage strip needs the payload also.
      fireEvent.click(screen.getByRole('button', { name: 'See what is missing' }));
      expect(screen.queryByTestId('usage-coverage-table')).toBeNull();
      expect(within(screen.getByTestId('usage-coverage')).getByText(NOT_AVAILABLE)).toBeTruthy();
    });

    it('the Usage payload comes back with a later refresh', async () => {
      const { usage } = stub();
      usage.mockRejectedValueOnce(new Error('HTTP 500'));
      show();
      await ready();
      expect(block('HOW TURNS END').querySelector('[data-rank-row]')).toBeNull();
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(rankRows('HOW TURNS END')).toHaveLength(4));
      expect(rankRows('BY HARNESS · TURNS').length).toBeGreaterThan(0);
    });

    it('keeps the last data on screen when a refresh fails, and shows the error', async () => {
      const { summary } = stub();
      show();
      await ready();
      summary.mockRejectedValue(new Error('daemon down'));
      act(() => { useAnalyticsFeed.getState().applyEvent({ type: 'analytics-dirty' }); });
      expect(await screen.findByText('daemon down')).toBeTruthy();
      expect(tile('TURNS').textContent).toContain('2,534');
    });

    it('asks again when the daemon reports new data and when a filter changes', async () => {
      const { summary, usage, top } = stub();
      const view = show();
      await ready();
      const before = usage.mock.calls.length;
      act(() => { useAnalyticsFeed.getState().applyEvent({ type: 'analytics-dirty' }); });
      await waitFor(() => expect(usage.mock.calls.length).toBe(before + 1));
      view.rerender(<UsageAnalytics from={FROM} projectId="p9" provider="" filtered />);
      await waitFor(() => expect(usage).toHaveBeenLastCalledWith({ from: FROM, projectId: 'p9' }));
      expect(summary).toHaveBeenCalledWith({ from: FROM, projectId: 'p9' });
      expect(top).toHaveBeenLastCalledWith({ from: FROM, projectId: 'p9', dimension: 'tool' });
    });

    it('explains an empty range, and still shows the cost of the other surfaces when only they have a turn', async () => {
      stub({ summary: usageSummary({ turns: 0, threads: 0, bySurface: {} }), usage: EMPTY_USAGE });
      const first = show({ filtered: true });
      expect(await screen.findByText(/No turns match these filters — analytics started/)).toBeTruthy();
      expect(screen.queryByTestId('usage-tiles')).toBeNull();
      first.unmount();

      stub({ summary: usageSummary({ turns: 0, threads: 0, bySurface: { voice: { turns: 2, tokens: 900, costUsd: 3.5 } } }), usage: EMPTY_USAGE });
      show();
      await ready();
      expect(rankRows('BY SURFACE · COST')).toEqual([['Voice', '$3.50']]);
      // No thread turn: there is no coverage to show.
      expect(screen.queryByTestId('usage-coverage')).toBeNull();
    });
  });

  /*
   * The views link to each other (design, section 1). A project row and a harness row of Usage
   * open Threads with that filter set; the shell (AnalyticsView) does the move. A link from the
   * Overview names a block of this view by its `data-anchor`.
   */
  describe('the links', () => {
    const rowLink = (title: string, name: string) => within(block(title)).getByRole('button', { name });
    const realScroll = Element.prototype.scrollIntoView;
    afterEach(() => { Element.prototype.scrollIntoView = realScroll; });

    it('a project row sets the Project filter and goes to Threads', async () => {
      const goTo = vi.fn();
      stub();
      show({ goTo });
      await ready();
      const link = rowLink('BY PROJECT · COST', 'Storefront. See its threads.');
      expect(link.tagName).toBe('BUTTON');
      expect(link.tabIndex).toBe(0);
      // The row reads as before: the link is the name of the row.
      expect(rankRows('BY PROJECT · COST')[0]).toEqual(['Storefront', '$1,575']);
      fireEvent.click(link);
      expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', projectId: 'p-store' });
    });

    it('a harness row sets the Provider filter and goes to Threads', async () => {
      const goTo = vi.fn();
      stub();
      show({ goTo });
      await ready();
      fireEvent.click(rowLink('BY HARNESS · TURNS', 'Claude Code · terminal. See its threads.'));
      expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', provider: 'claude-code' });
      fireEvent.click(rowLink('BY HARNESS · TURNS', 'Codex · Pretty. See its threads.'));
      expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', provider: 'codex' });
    });

    it('the row for the rest has no link, and no other block has one', async () => {
      const goTo = vi.fn();
      const projects = Array.from({ length: 8 }, (_, i) => ({ key: `p${i}`, label: `Project ${i}`, costUsd: 80 - i, noPrice: false }));
      stub({ usage: usageView({ costByProject: projects }) });
      show({ goTo });
      await ready();
      expect(block('BY PROJECT · COST').querySelectorAll('button')).toHaveLength(5);
      expect(block('BY PROJECT · COST').querySelector('[data-rank-row="__other__"] button')).toBeNull();
      for (const title of ['BY MODEL · COST', 'BY SURFACE · COST', 'HOW TURNS END', 'TURN LENGTH', 'TOOLS YOUR AGENTS USE MOST']) {
        expect(block(title).querySelector('button'), title).toBeNull();
      }
    });

    it('with nowhere to go, a row is plain text', async () => {
      stub();
      show();
      await ready();
      expect(block('BY PROJECT · COST').querySelector('button')).toBeNull();
      expect(block('BY HARNESS · TURNS').querySelector('button')).toBeNull();
    });

    /*
     * A day of the main chart opens the threads of that day. A click on a bar does it
     * (UsageAnalytics.chartClick.test.tsx). A bar of the chart cannot take the keyboard focus, so
     * the days with data are also a list of buttons under the chart: hidden until the keyboard
     * reaches it, and one stop of the Tab key (the arrow keys move between the days).
     */
    describe('a day of the main chart', () => {
      const dayName = (day: string) => { const [y, m, d] = day.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); };
      const days = () => screen.findByRole('group', { name: 'Days of the chart' });

      it('has one button for each day with data, the oldest first, with the day and where it goes as its name', async () => {
        stub();
        show({ goTo: vi.fn() });
        await ready();
        const buttons = within(await days()).getAllByRole('button');
        // The stub: yesterday and today have a point. The days with no turn have no button.
        expect(buttons.map((b) => [b.tagName, b.getAttribute('type'), b.getAttribute('aria-label'), b.textContent, b.getAttribute('data-day')])).toEqual([
          ['BUTTON', 'button', `${dayName(localDay(1))}. See its threads.`, dayName(localDay(1)), localDay(1)],
          ['BUTTON', 'button', `${dayName(localDay())}. See its threads.`, dayName(localDay()), localDay()],
        ]);
        // The list is in the block of the chart, under the chart.
        expect(screen.getByTestId('usage-chart').contains(await days())).toBe(true);
      });

      it('a day button goes to Threads with its day', async () => {
        const goTo = vi.fn();
        stub();
        show({ goTo });
        await ready();
        fireEvent.click(within(await days()).getByRole('button', { name: `${dayName(localDay(1))}. See its threads.` }));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', day: localDay(1) });
        fireEvent.click(within(await days()).getByRole('button', { name: `${dayName(localDay())}. See its threads.` }));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', day: localDay() });
      });

      it('the keyboard reaches the list in one stop, at the newest day, and the arrow keys move between the days', async () => {
        stub();
        show({ goTo: vi.fn() });
        await ready();
        const [older, newest] = within(await days()).getAllByRole('button');
        expect([older.tabIndex, newest.tabIndex]).toEqual([-1, 0]);
        newest.focus();
        fireEvent.keyDown(newest, { key: 'ArrowLeft' });
        expect(document.activeElement).toBe(older);
        expect([older.tabIndex, newest.tabIndex]).toEqual([0, -1]);
        // The first day has no day before it.
        fireEvent.keyDown(older, { key: 'ArrowLeft' });
        expect(document.activeElement).toBe(older);
        fireEvent.keyDown(older, { key: 'ArrowRight' });
        expect(document.activeElement).toBe(newest);
        fireEvent.keyDown(newest, { key: 'Home' });
        expect(document.activeElement).toBe(older);
        fireEvent.keyDown(older, { key: 'End' });
        expect(document.activeElement).toBe(newest);
        expect([older.tabIndex, newest.tabIndex]).toEqual([-1, 0]);
      });

      it('the list is hidden until the keyboard reaches it; with the focus in it, it is on screen', async () => {
        stub();
        show({ goTo: vi.fn() });
        await ready();
        const list = await days();
        const hidden = () => [list.style.position, list.style.width, list.style.height, list.style.overflow];
        expect(hidden()).toEqual(['absolute', '1px', '1px', 'hidden']);
        const [older, newest] = within(list).getAllByRole('button');
        act(() => { newest.focus(); });
        expect(list.style.position).toBe('');
        expect(list.style.overflowX).toBe('auto');
        // The focus moves inside the list: the list stays on screen.
        act(() => { older.focus(); });
        expect(list.style.position).toBe('');
        act(() => { older.blur(); });
        expect(hidden()).toEqual(['absolute', '1px', '1px', 'hidden']);
      });

      it('a line under the chart says that a bar is a link', async () => {
        stub();
        show({ goTo: vi.fn() });
        await ready();
        expect(await within(screen.getByTestId('usage-chart')).findByText('Select a bar to see the threads of that day.')).toBeTruthy();
      });

      it('with nowhere to go, the chart has no day buttons and no such line', async () => {
        const { series } = stub();
        show();
        await ready();
        await waitFor(() => expect(series.mock.calls.some(([o]) => o.from === FROM)).toBe(true));
        await waitFor(() => expect(document.querySelectorAll('.recharts-responsive-container')).toHaveLength(1));
        expect(screen.queryByRole('group', { name: 'Days of the chart' })).toBeNull();
        expect(screen.queryByText('Select a bar to see the threads of that day.')).toBeNull();
      });

      it('a range with no point has no day buttons', async () => {
        const { series } = stub();
        series.mockResolvedValue([]);
        show({ goTo: vi.fn() });
        await ready();
        expect(await within(screen.getByTestId('usage-chart')).findByText('No turns in this range.')).toBeTruthy();
        expect(screen.queryByRole('group', { name: 'Days of the chart' })).toBeNull();
        expect(screen.queryByText('Select a bar to see the threads of that day.')).toBeNull();
      });
    });

    it('has a stable anchor for the coverage strip, for how turns end and for the tools', async () => {
      stub();
      show();
      await ready();
      expect(document.querySelector('[data-anchor="coverage"]')).toBe(screen.getByTestId('usage-coverage'));
      expect(document.querySelector('[data-anchor="ends"]')).toBe(block('HOW TURNS END'));
      expect(document.querySelector('[data-anchor="tools"]')).toBe(block('TOOLS YOUR AGENTS USE MOST'));
    });

    it('a link from another view brings its block into view one time: a refresh does not move the page', async () => {
      const seen: Element[] = [];
      Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { seen.push(this); };
      const { summary } = stub();
      const view = show({ handoff: { id: 1, view: 'usage', anchor: 'ends' } });
      await ready();
      await waitFor(() => expect(seen).toHaveLength(1));
      expect(seen[0]).toBe(block('HOW TURNS END'));
      const calls = summary.mock.calls.length;
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(summary.mock.calls.length).toBeGreaterThan(calls));
      expect(seen).toHaveLength(1);
      // A new link moves the page again.
      view.rerender(<UsageAnalytics from={FROM} projectId="" provider="" filtered={false} handoff={{ id: 2, view: 'usage', anchor: 'tools' }} />);
      await waitFor(() => expect(seen).toHaveLength(2));
      expect(seen[1]).toBe(block('TOOLS YOUR AGENTS USE MOST'));
    });

    it('opens with no move of the page when no link names a block', async () => {
      const seen: Element[] = [];
      Element.prototype.scrollIntoView = function scrollIntoView(this: Element) { seen.push(this); };
      stub();
      show();
      await ready();
      expect(seen).toHaveLength(0);
    });
  });

  describe('the layout', () => {
    const columns = (testId: string) => screen.getByTestId(testId).style.gridTemplateColumns;

    it('on a desktop: six tiles in a row, then rows of three, three and two blocks', async () => {
      stub();
      show();
      await ready();
      expect(columns('usage-tiles')).toBe('repeat(6, 1fr)');
      expect(columns('usage-ranked')).toBe('repeat(3, minmax(0, 1fr))');
      expect(columns('usage-ends')).toBe('repeat(3, minmax(0, 1fr))');
      expect(columns('usage-tools')).toBe('repeat(2, minmax(0, 1fr))');
      // The order of the blocks, from the top.
      const order = ['usage-coverage', 'usage-tiles', 'usage-chart', 'usage-ranked', 'usage-ends', 'usage-tools'].map((id) => screen.getByTestId(id));
      for (let i = 0; i + 1 < order.length; i++) expect(order[i].compareDocumentPosition(order[i + 1]) & Node.DOCUMENT_POSITION_FOLLOWING, String(i)).toBeTruthy();
      expect(screen.getByTestId('usage-tools').compareDocumentPosition(screen.getByText('HISTORY')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('on a phone: tiles in two columns, each other block in one column, and each switch scrolls inside its own box', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await ready();
      expect(columns('usage-tiles')).toBe('repeat(2, 1fr)');
      for (const id of ['usage-ranked', 'usage-ends', 'usage-tools']) expect(columns(id), id).toBe('minmax(0, 1fr)');
      // Two rows: the metric switch, then the split. Each one scrolls sideways inside its own box.
      const metricBox = screen.getByTestId('usage-metric-box');
      const splitBox = screen.getByTestId('usage-split-box');
      expect(metricBox.parentElement!.style.flexDirection).toBe('column');
      for (const box of [metricBox, splitBox]) {
        expect(box.style.overflowX).toBe('auto');
        // The control keeps a width that its names fit in: the box scrolls, the names are not cut.
        expect((box.firstElementChild as HTMLElement).style.minWidth).toMatch(/^\d+px$/);
      }
      expect(within(metricBox).getByRole('radiogroup', { name: 'Metric' })).toBeTruthy();
      expect(within(splitBox).getByRole('radiogroup', { name: 'Split' })).toBeTruthy();
      // The name column of a ranked block is wide enough for "Claude Code · terminal" at 390 px (it was cut at 36%).
      expect((block('BY HARNESS · TURNS').querySelector('[data-rank-rows]') as HTMLElement).style.gridTemplateColumns).toBe('minmax(84px, 40%) minmax(0, 1fr) auto');
      // The coverage table scrolls inside its own box.
      fireEvent.click(screen.getByRole('button', { name: 'See what is missing' }));
      expect(screen.getByTestId('usage-coverage-table').parentElement!.style.overflowX).toBe('auto');
    });

    it('on a desktop the two switches are in one row', async () => {
      stub();
      show();
      await ready();
      expect(screen.getByTestId('usage-metric-box').parentElement!.style.flexDirection).toBe('row');
      expect(screen.getByTestId('usage-metric-box').style.overflowX).toBe('');
    });
  });
});
