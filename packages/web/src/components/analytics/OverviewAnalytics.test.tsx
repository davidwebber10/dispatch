import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { OverviewAnalytics } from './OverviewAnalytics';
import { api } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import type { OverviewAnalytics as Payload, OverviewInsight } from '../../api/types';
import { INSIGHT, emptyOverview, fixtureCalendarDays, overviewFixture } from './overviewFixture';

const FROM = '2026-10-30T00:00:00.000Z';

function stub(payload: Payload = overviewFixture()) {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
  return vi.spyOn(api, 'analyticsOverview').mockResolvedValue(payload);
}
const show = (props: Partial<Parameters<typeof OverviewAnalytics>[0]> = {}) =>
  render(<OverviewAnalytics from={FROM} days={30} projectId="" provider="" filtered={false} {...props} />);
/** The panel of a block, found by its visible title. */
const block = (title: string) => screen.getByText(title).parentElement!.parentElement!;
const tile = (label: string) => screen.getByText(label).parentElement!;
const withInsights = (...ids: OverviewInsight['id'][]) => overviewFixture({ insights: ids.map((id) => INSIGHT[id]) });

describe('OverviewAnalytics', () => {
  beforeEach(() => { vi.restoreAllMocks(); useAnalyticsFeed.setState({ rev: 0 }); });
  afterEach(() => { window.innerWidth = 1024; });

  describe('the headline', () => {
    it('is one sentence for a range of 30 days, with a second line of totals', async () => {
      stub();
      show();
      const headline = await screen.findByTestId('overview-headline');
      expect(headline.textContent).toBe('Your agents worked 175 hours in the last 30 days. You were active on 28 of 30 days, and the current streak is 3 days.');
      // The turns of this line are thread turns: the calendar and the active days count every surface.
      expect(screen.getByText('Best streak: 20 days · 2,534 thread turns · 79 threads · 11 projects')).toBeTruthy();
      // The numbers carry the accent colour.
      expect([...headline.querySelectorAll('em')].map((em) => em.textContent)).toEqual(['175 hours', '28 of 30', '3 days']);
    });

    it('reads correctly for all time: no "of N days"', async () => {
      const base = overviewFixture();
      stub({ ...base, range: { from: null, to: base.range.to, days: null }, compare: null, headline: { ...base.headline, rangeDays: null, activeDays: 120 } });
      show({ from: undefined });
      const headline = await screen.findByTestId('overview-headline');
      expect(headline.textContent).toBe('Your agents worked 175 hours from the start of tracking to now. You were active on 120 days, and the current streak is 3 days.');
    });

    it('uses the singular for one, minutes for a short time, and says when there is no streak', async () => {
      const base = overviewFixture();
      stub({ ...base, headline: { ...base.headline, workSeconds: 2700, activeDays: 1, rangeDays: 7, currentStreak: 0, bestStreak: 1, turns: 1, threads: 1, projects: 1 } });
      show();
      const headline = await screen.findByTestId('overview-headline');
      expect(headline.textContent).toBe('Your agents worked 45 minutes in the last 7 days. You were active on 1 of 7 days. There is no current streak.');
      expect(screen.getByText('Best streak: 1 day · 1 thread turn · 1 thread · 1 project')).toBeTruthy();
    });

    /*
     * Review A3. With a project or a provider filter, the streak of the headline follows the
     * filter, and the record "Best streak" (all time, every project) does not: the two can differ.
     * The second line then leaves its best streak out, so one screen never shows two best streaks.
     */
    it('with a project or a provider filter, the second line has no best streak', async () => {
      stub();
      const first = show({ projectId: 'p1', filtered: true });
      await screen.findByTestId('overview-headline');
      expect(screen.getByText('2,534 thread turns · 79 threads · 11 projects')).toBeTruthy();
      expect(screen.queryByText(/^Best streak:/)).toBeNull();
      first.unmount();
      stub();
      show({ provider: 'codex', filtered: true });
      await screen.findByTestId('overview-headline');
      expect(screen.getByText('2,534 thread turns · 79 threads · 11 projects')).toBeTruthy();
      // The record is there, in its block.
      expect(block('RECORDS · ALL TIME').querySelector('[data-fact="Best streak"]')!.children[1].textContent).toBe('20 days');
    });

    it('a range filter only (no project, no provider) keeps the best streak', async () => {
      stub();
      show({ days: 7, filtered: true });
      await screen.findByTestId('overview-headline');
      expect(screen.getByText('Best streak: 20 days · 2,534 thread turns · 79 threads · 11 projects')).toBeTruthy();
    });
  });

  describe('the four tiles', () => {
    it('show agent work with the change against the period before', async () => {
      stub();
      show();
      await screen.findByText('AGENT WORK');
      // The mark and the percent only, as the tiles of Usage and Threads show it.
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK175 h▲ 21%');
      const mark = within(tile('AGENT WORK')).getByRole('img', { name: 'Up 21% against the 30 days before' });
      expect(mark.getAttribute('title')).toBe('▲ 21% against the 30 days before');
    });

    it('ONE caption under the row of tiles says what the change is against, and follows the range', async () => {
      stub();
      const first = show();
      await screen.findByText('AGENT WORK');
      const note = screen.getByTestId('overview-change-note');
      expect(note.textContent).toBe('Change is against the 30 days before.');
      expect(note.previousElementSibling).toBe(screen.getByTestId('overview-tiles'));
      expect(screen.getByTestId('overview-tiles').textContent).not.toContain('before');
      first.unmount();
      stub();
      show({ days: 7 });
      await screen.findByText('AGENT WORK');
      expect(screen.getByTestId('overview-change-note').textContent).toBe('Change is against the 7 days before.');
    });

    it('the asked tile says in its title what the share is against', async () => {
      stub();
      show();
      await screen.findByText('ASKED YOU');
      const mark = within(tile('ASKED YOU')).getByRole('img', { name: 'Down from 17% in the 30 days before' });
      expect(mark.textContent).toBe('▼ from 17%');
      expect(mark.getAttribute('title')).toBe('▼ from 17% in the 30 days before');
    });

    it('show the cost, and the estimated part when there is one', async () => {
      stub();
      const first = show();
      await screen.findByText('COST');
      expect(tile('COST').textContent).toBe('COST$2,610includes $1,140 estimated');
      first.unmount();
      const base = overviewFixture();
      stub({ ...base, tiles: { ...base.tiles, cost: { value: 12.5, estimatedUsd: 0, previous: 3 } } });
      show();
      await screen.findByText('COST');
      expect(tile('COST').textContent).toBe('COST$12.50');
    });

    it('show the share of turns that asked, and the share before', async () => {
      stub();
      const first = show();
      await screen.findByText('ASKED YOU');
      expect(tile('ASKED YOU').textContent).toBe('ASKED YOU11%▼ from 17%');
      first.unmount();
      const base = overviewFixture();
      stub({ ...base, compare: null, tiles: { ...base.tiles, asked: { share: null, previousShare: null, asked: 0, turns: 0 } } });
      show();
      await screen.findByText('ASKED YOU');
      expect(tile('ASKED YOU').textContent).toBe('ASKED YOU—');
    });

    it('show the most agents at one time, with the local date and time', async () => {
      stub();
      show();
      await screen.findByText('MOST AGENTS AT ONE TIME');
      const when = new Date('2026-11-28T05:05:00.000Z').toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      expect(tile('MOST AGENTS AT ONE TIME').textContent).toBe(`MOST AGENTS AT ONE TIME7${when}`);
    });

    it('with no compare period the work tile has no change line', async () => {
      const base = overviewFixture();
      stub({ ...base, compare: null, tiles: { ...base.tiles, work: { value: 630_000, previous: null } } });
      show({ from: undefined, days: null });
      await screen.findByText('AGENT WORK');
      expect(tile('AGENT WORK').textContent).toBe('AGENT WORK175 h');
      // All time has no compare period: no caption.
      expect(screen.queryByTestId('overview-change-note')).toBeNull();
    });

    // An increase of agent work is good news; an increase of questions is not. Neither uses the error colour.
    it('marks more work with the accent, and more questions with the warning colour, never with the error colour', async () => {
      const base = overviewFixture();
      stub({ ...base, tiles: { ...base.tiles, asked: { share: 0.2, previousShare: 0.1, asked: 20, turns: 100 } } });
      const { container } = show();
      await screen.findByText('AGENT WORK');
      expect(within(tile('AGENT WORK')).getByText('▲').style.color).toBe('var(--color-accent)');
      expect(within(tile('ASKED YOU')).getByText('▲').style.color).toBe('var(--color-status-yellow)');
      expect(container.innerHTML).not.toContain('--color-status-red');
    });
  });

  describe('the insights', () => {
    const card = (id: string) => screen.getByTestId(`insight-${id}`);
    const lines = (id: string) => [...card(id).querySelectorAll('[data-line]')].map((line) => line.textContent);

    it('writes the sentence and the detail line of `waits`', async () => {
      stub(withInsights('waits'));
      show();
      await screen.findByTestId('insight-waits');
      expect(lines('waits')).toEqual([
        'Agents waited for you 854 times. The median wait was 1.7 minutes.',
        '1 wait in 10 was longer than 26 minutes. Storefront rebuild waited the most.',
      ]);
    });

    it('writes `asked`, for a share that went down and for one that went up', async () => {
      stub(withInsights('asked'));
      const first = show();
      await screen.findByTestId('insight-asked');
      expect(lines('asked')).toEqual([
        'Agents asked for help in 11% of turns, down from 17%.',
        '275 of 2,534 turns ended with a question for you.',
      ]);
      first.unmount();
      stub(overviewFixture({ insights: [{ ...INSIGHT.asked, share: 0.2, previousShare: 0.1 }] }));
      show();
      await screen.findByTestId('insight-asked');
      expect(lines('asked')[0]).toBe('Agents asked for help in 20% of turns, up from 10%.');
    });

    it('writes `longestRun`', async () => {
      stub(withInsights('longestRun'));
      show();
      await screen.findByTestId('insight-longestRun');
      const day = new Date('2026-11-13T15:00:00.000Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      expect(lines('longestRun')).toEqual([
        'The longest run without you was 4h 59m, with 1,436 tool calls.',
        `Forecast model, with Codex, on ${day}.`,
      ]);
    });

    // The display name of the app, for each harness: "a claude-code thread" was the id.
    it('names the harness of `longestRun` as the app names it', async () => {
      stub(overviewFixture({ insights: [{ ...INSIGHT.longestRun, provider: 'claude-code' }] }));
      const first = show();
      await screen.findByTestId('insight-longestRun');
      expect(lines('longestRun')[1]).toMatch(/^Forecast model, with Claude Code, on /);
      first.unmount();
      stub(overviewFixture({ insights: [{ ...INSIGHT.longestRun, provider: 'opencode' }] }));
      show();
      await screen.findByTestId('insight-longestRun');
      expect(lines('longestRun')[1]).toMatch(/^Forecast model, with OpenCode, on /);
      expect(card('longestRun').textContent).not.toContain('claude-code');
    });

    it('writes `costShare`, with and without a next thread', async () => {
      stub(withInsights('costShare'));
      const first = show();
      await screen.findByTestId('insight-costShare');
      expect(lines('costShare')).toEqual([
        'One thread used 44% of the cost in this period.',
        'Storefront rebuild: $1,120 of $2,610. The next thread used 27%.',
      ]);
      first.unmount();
      stub(overviewFixture({ insights: [{ ...INSIGHT.costShare, nextShare: null }] }));
      show();
      await screen.findByTestId('insight-costShare');
      expect(lines('costShare')[1]).toBe('Storefront rebuild: $1,120 of $2,610.');
    });

    it('writes the dollars of `costShare` with cents below $100', async () => {
      stub(overviewFixture({ insights: [{ ...INSIGHT.costShare, costUsd: 12.4, totalUsd: 31.05 }] }));
      show();
      await screen.findByTestId('insight-costShare');
      expect(lines('costShare')[1]).toBe('Storefront rebuild: $12.40 of $31.05. The next thread used 27%.');
    });

    it('writes `busyHour`', async () => {
      stub(withInsights('busyHour'));
      show();
      await screen.findByTestId('insight-busyHour');
      expect(lines('busyHour')).toEqual([
        'The busiest hour is 4 PM, with 12% of turns.',
        '43% of turns start outside 8 AM to 6 PM.',
      ]);
    });

    it('writes `topTool`', async () => {
      stub(withInsights('topTool'));
      show();
      await screen.findByTestId('insight-topTool');
      expect(lines('topTool')).toEqual([
        'The most used tool is Bash, with 9,518 calls.',
        '55% of the 17,305 tool calls that have a name.',
      ]);
    });

    // The view with no `goTo` has nowhere to go: it shows no control that does nothing.
    it('writes a tool of an MCP server in `topTool` as "tool (server)", with the raw name in a title', async () => {
      stub(overviewFixture({ insights: [{ ...INSIGHT.topTool, name: 'mcp__dispatch__report_status' }] }));
      show();
      await screen.findByTestId('insight-topTool');
      expect(lines('topTool')[0]).toBe('The most used tool is report_status (dispatch), with 9,518 calls.');
      expect(within(card('topTool')).getByText('report_status (dispatch)').getAttribute('title')).toBe('mcp__dispatch__report_status');
    });

    it('shows the cards in the order of the daemon, each with an icon, and no link when there is nowhere to go', async () => {
      stub();
      show();
      const grid = await screen.findByTestId('overview-insights');
      expect([...grid.querySelectorAll('[data-testid^="insight-"]')].map((el) => el.getAttribute('data-testid')))
        .toEqual(['insight-waits', 'insight-asked', 'insight-longestRun', 'insight-costShare']);
      for (const el of grid.querySelectorAll('[data-testid^="insight-"]')) expect(el.querySelector('svg')).toBeTruthy();
      expect(grid.querySelector('a')).toBeNull();
      expect(grid.querySelector('button')).toBeNull();
    });

    /*
     * Each insight has one link to the place that explains it (design, section 1): a sorted list
     * of Threads, one thread, or a block of Usage. The shell (AnalyticsView) does the move.
     */
    describe('the links', () => {
      const link = (id: string, name: string) => within(card(id)).getByRole('button', { name });

      it('each insight goes to the place that explains it', async () => {
        const goTo = vi.fn();
        stub();
        show({ goTo });
        await screen.findByTestId('overview-insights');
        fireEvent.click(link('waits', 'See the threads that waited'));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', threadSort: 'waited' });
        fireEvent.click(link('asked', 'See how turns end'));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'usage', anchor: 'ends' });
        fireEvent.click(link('longestRun', 'Open this thread in Threads'));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', openThreadId: 't4' });
        fireEvent.click(link('costShare', 'See where the cost went'));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'threads', threadSort: 'cost', openThreadId: 't1' });
        expect(goTo).toHaveBeenCalledTimes(4);
      });

      it('the tool insight goes to the tools of Usage, and the busy hour has no link', async () => {
        const goTo = vi.fn();
        stub(withInsights('topTool', 'busyHour'));
        show({ goTo });
        await screen.findByTestId('overview-insights');
        fireEvent.click(link('topTool', 'See the tools'));
        expect(goTo).toHaveBeenLastCalledWith({ view: 'usage', anchor: 'tools' });
        expect(card('busyHour').querySelector('button')).toBeNull();
        expect(card('busyHour').querySelector('a')).toBeNull();
      });

      it('a link is a real button: the keyboard reaches it, and each card has one at most', async () => {
        stub();
        show({ goTo: vi.fn() });
        const grid = await screen.findByTestId('overview-insights');
        for (const el of grid.querySelectorAll('[data-testid^="insight-"]')) {
          const buttons = el.querySelectorAll('button');
          expect(buttons).toHaveLength(1);
          expect(buttons[0].getAttribute('type')).toBe('button');
          expect(buttons[0].tabIndex).toBe(0);
          expect(buttons[0].textContent).not.toBe('');
        }
        expect(grid.querySelector('a')).toBeNull();
      });
    });

    it('has no grid when there is no insight', async () => {
      stub(overviewFixture({ insights: [] }));
      show();
      await screen.findByTestId('overview-headline');
      expect(screen.queryByTestId('overview-insights')).toBeNull();
    });
  });

  describe('the heatmap', () => {
    it('has 168 cells, each with a title, and labels each third hour', async () => {
      stub();
      show();
      const heat = await screen.findByTestId('overview-heatmap');
      const cells = [...heat.querySelectorAll('[data-cell]')];
      expect(cells).toHaveLength(168);
      expect(heat.querySelector('[data-cell="1-16"]')!.getAttribute('title')).toBe('Mon 16:00 · 181 turns');
      expect(heat.querySelector('[data-cell="2-9"]')!.getAttribute('title')).toBe('Tue 09:00 · 1 turn');
      expect(heat.querySelector('[data-cell="0-3"]')!.getAttribute('title')).toBe('Sun 03:00 · 0 turns');
      expect([...heat.querySelectorAll('[data-hour]')].map((el) => el.textContent)).toEqual(['12a', '3a', '6a', '9a', '12p', '3p', '6p', '9p']);
      expect([...heat.querySelectorAll('[data-weekday]')].map((el) => el.textContent)).toEqual(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
    });

    it('is not a Recharts chart, and takes its colours from tokens', async () => {
      stub();
      show();
      const heat = await screen.findByTestId('overview-heatmap');
      expect(heat.querySelector('.recharts-wrapper')).toBeNull();
      const busiest = heat.querySelector<HTMLElement>('[data-cell="1-16"]')!;
      const quiet = heat.querySelector<HTMLElement>('[data-cell="0-3"]')!;
      expect(busiest.style.background).toBe('var(--color-accent)');
      expect(quiet.style.background).toContain('var(--color-');
      expect(quiet.style.background).not.toContain('--color-accent');
    });

    it('states the busiest hour in its accessible name', async () => {
      stub();
      show();
      const heat = await screen.findByTestId('overview-heatmap');
      expect(heat.getAttribute('role')).toBe('img');
      expect(heat.getAttribute('aria-label')).toBe('Turns by weekday and hour for the last 90 days. The busiest hour is Monday 16:00, with 181 turns.');
    });

    /*
     * Review D2. The line under the grid came from the `busyHour` insight, which is of the RANGE
     * and which the daemon leaves out when four other insights are shown: the line named an hour
     * of another period, or it was not there. It is now made from the matrix of the grid: the
     * same 90 days, and the same busiest hour as the accessible name of the grid.
     */
    it('has one line from the matrix of the grid: the busiest hour of the grid, and the share of turns outside 8 AM to 6 PM', async () => {
      const matrix = overviewFixture().heatmap;
      const total = matrix.flat().reduce((a, b) => a + b, 0);
      const outside = matrix.reduce((n, row) => n + row.reduce((m, value, hour) => m + (hour < 8 || hour >= 18 ? value : 0), 0), 0);
      const line = `Busiest hour: Monday, 4 PM. ${Math.round((outside / total) * 100)}% of turns start outside 8 AM to 6 PM.`;
      // With the busy-hour insight of the range (another hour, another share), and with no such insight: the same line.
      for (const payload of [withInsights('waits', 'busyHour'), withInsights('waits', 'asked', 'longestRun', 'costShare'), overviewFixture({ insights: [{ ...INSIGHT.busyHour, hour: 3, outsideShare: 0.99 }] })]) {
        stub(payload);
        const view = show();
        const heat = await screen.findByTestId('overview-heatmap');
        expect(within(block('WHEN THE WORK HAPPENS')).getByTestId('overview-heat-line').textContent).toBe(line);
        // The hour of the line is the hour of the accessible name of the grid.
        expect(heat.getAttribute('aria-label')).toContain('The busiest hour is Monday 16:00');
        view.unmount();
      }
    });

    it('has no such line when the grid has no turn', async () => {
      stub(overviewFixture({ heatmap: Array.from({ length: 7 }, () => Array(24).fill(0)) }));
      show();
      const heat = await screen.findByTestId('overview-heatmap');
      expect(heat.getAttribute('aria-label')).toBe('Turns by weekday and hour for the last 90 days. There are no turns.');
      expect(screen.queryByTestId('overview-heat-line')).toBeNull();
      expect(screen.queryByText(/^Busiest hour:/)).toBeNull();
    });

    it('two hours with the same number of turns: the line and the accessible name give the same one, the first', async () => {
      const matrix = Array.from({ length: 7 }, () => Array(24).fill(0));
      matrix[2][9] = 5;    // Tuesday 09:00
      matrix[4][21] = 5;   // Thursday 21:00
      stub(overviewFixture({ heatmap: matrix }));
      show();
      const heat = await screen.findByTestId('overview-heatmap');
      expect(heat.getAttribute('aria-label')).toContain('The busiest hour is Tuesday 09:00, with 5 turns.');
      expect(screen.getByTestId('overview-heat-line').textContent).toBe('Busiest hour: Tuesday, 9 AM. 50% of turns start outside 8 AM to 6 PM.');
    });
  });

  describe('the records', () => {
    /** The value of a row: its text, or its lines when the value has more than one line. */
    const valueOf = (row: Element) => (row.children[1].children.length > 0 ? [...row.children[1].children].map((line) => line.textContent) : row.children[1].textContent);

    it('are label and value rows, for all time; only the longest thread has two lines', async () => {
      stub();
      show();
      await screen.findByText('RECORDS · ALL TIME');
      const rows = [...block('RECORDS · ALL TIME').querySelectorAll('[data-fact]')].map((row) => [row.children[0].textContent, valueOf(row)]);
      const day = new Date(2026, 9, 12).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      expect(rows).toEqual([
        ['Busiest day', `${day} · 459 turns`],
        // The label of the thread on its own line, and the figures on a second line.
        ['Longest thread', ['Storefront rebuild', '1,474 turns · 18 days']],
        ['Longest turn with work', '4h 59m'],
        ['Most tools in one turn', '1,436'],
        ['Best streak', '20 days'],
        ['Most agents at one time', '7'],
        ['Agent work, total', '368 h'],
        ['Tool calls, total', '48,211'],
      ]);
    });

    /*
     * Found at 1280 px: "Storefront r… · 1,510 turns · 76 days". The label and the figures were
     * one line of a narrow column, so a label of 12 characters was cut. The label has its own
     * line now: it is cut only when it is longer than that line, and the title has the full text.
     */
    it('give the label of the longest thread its own line: a short label and a long one are whole in the DOM and in the title', async () => {
      const base = overviewFixture();
      for (const label of ['Storefront r', 'Migrate the storefront checkout to the new payments provider']) {
        stub({ ...base, records: { ...base.records, longestThread: { terminalId: 't1', label, turns: 1510, days: 76 } } });
        const view = show();
        await screen.findByText('RECORDS · ALL TIME');
        const row = block('RECORDS · ALL TIME').querySelector<HTMLElement>('[data-fact="Longest thread"]')!;
        expect(row.getAttribute('title')).toBe(`${label} · 1,510 turns · 76 days`);
        const name = row.querySelector<HTMLElement>('[data-part="name"]')!;
        const figures = row.querySelector<HTMLElement>('[data-part="figures"]')!;
        expect([name.textContent, figures.textContent]).toEqual([label, '1,510 turns · 76 days']);
        // Two lines of one row: each is a block, and only the name can be cut.
        expect([name.style.display, figures.style.display]).toEqual(['block', 'block']);
        expect([name.style.overflow, name.style.textOverflow, name.style.whiteSpace]).toEqual(['hidden', 'ellipsis', 'nowrap']);
        expect(figures.style.color).toBe('var(--color-text-tertiary)');
        view.unmount();
      }
    });

    it('show a dash for a record that does not exist', async () => {
      const base = overviewFixture();
      stub({ ...base, records: { ...base.records, busiestDay: null, longestThread: null, longestTurnSeconds: 0 } });
      show();
      await screen.findByText('RECORDS · ALL TIME');
      const rows = [...block('RECORDS · ALL TIME').querySelectorAll('[data-fact]')].map((row) => row.children[1].textContent);
      expect(rows.slice(0, 3)).toEqual(['—', '—', '—']);
    });
  });

  describe('this period against the last', () => {
    it('has five rows: a label, a bar for each period, the value and the change', async () => {
      stub();
      show();
      await screen.findByText('THIS PERIOD AGAINST THE LAST');
      const rows = [...block('THIS PERIOD AGAINST THE LAST').querySelectorAll('[data-versus]')];
      expect(rows.map((row) => row.getAttribute('data-versus'))).toEqual(['workSeconds', 'threads', 'toolCalls', 'turns', 'asked']);
      expect(rows.map((row) => row.querySelector('[data-part="label"]')!.textContent)).toEqual(['Agent work', 'Threads', 'Tool calls', 'Turns', 'Asked you']);
      expect(rows.map((row) => row.querySelector('[data-part="value"]')!.textContent)).toEqual(['175 h', '79', '22,964', '2,534', '275']);
      expect(rows.map((row) => row.querySelector('[data-part="change"]')!.textContent)).toEqual(['▲ 21%', '▲ 23%', '▲ 6%', '▼ 19%', '▼ 48%']);
      // The two bars of a row share one scale: the larger of the two is the full width.
      const widths = (row: Element) => [...row.querySelectorAll<HTMLElement>('[data-bar]')].map((bar) => bar.style.width);
      expect(widths(rows[0])).toEqual(['100%', '82.5%']);
      expect(widths(rows[3])).toEqual(['81%', '100%']);
    });

    it('says "new" when the period before had nothing, and "no change" for the same value', async () => {
      const base = overviewFixture();
      stub({ ...base, versus: [
        { key: 'workSeconds', value: 3600, previous: 0 }, { key: 'threads', value: 4, previous: 4 }, { key: 'toolCalls', value: 0, previous: 0 },
        { key: 'turns', value: 0, previous: 12 }, { key: 'asked', value: 3, previous: 2 },
      ] });
      show();
      await screen.findByText('THIS PERIOD AGAINST THE LAST');
      const rows = [...block('THIS PERIOD AGAINST THE LAST').querySelectorAll('[data-versus]')];
      expect(rows.map((row) => row.querySelector('[data-part="change"]')!.textContent)).toEqual(['new', 'no change', 'no change', '▼ 100%', '▲ 50%']);
    });

    // The upper bar is this period: the accent. Fewer questions is good news and keeps the accent;
    // only more questions takes the warning colour. The lower bar is the period before: neutral.
    it('paints the bar of this period with the accent, and with the warning colour only for more questions', async () => {
      const bars = () => Object.fromEntries([...block('THIS PERIOD AGAINST THE LAST').querySelectorAll('[data-versus]')]
        .map((row) => [row.getAttribute('data-versus'), [...row.querySelectorAll<HTMLElement>('[data-bar]')].map((bar) => bar.style.background)]));
      stub();
      const first = show();
      await screen.findByText('THIS PERIOD AGAINST THE LAST');
      expect(bars().workSeconds).toEqual(['var(--color-accent)', 'var(--color-text-tertiary)']);
      expect(bars().turns).toEqual(['var(--color-accent)', 'var(--color-text-tertiary)']);
      expect(bars().asked).toEqual(['var(--color-accent)', 'var(--color-text-tertiary)']);   // 275, from 529
      first.unmount();
      const base = overviewFixture();
      stub({ ...base, versus: base.versus.map((row) => (row.key === 'asked' ? { ...row, value: 600 } : row)) });
      show();
      await screen.findByText('THIS PERIOD AGAINST THE LAST');
      expect(bars().asked).toEqual(['var(--color-status-yellow)', 'var(--color-text-tertiary)']);
    });

    it('is hidden when there is no compare period', async () => {
      const base = overviewFixture();
      stub({ ...base, compare: null, versus: base.versus.map((row) => ({ ...row, previous: null })) });
      show({ from: undefined });
      await screen.findByTestId('overview-headline');
      expect(screen.queryByText('THIS PERIOD AGAINST THE LAST')).toBeNull();
      expect(screen.getByText('STREAK CALENDAR · LAST 26 WEEKS')).toBeTruthy();
    });
  });

  describe('the streak calendar', () => {
    it('draws one cell for each day up to today, and states the number of active days', async () => {
      stub();
      const { container } = show();
      await screen.findByText('STREAK CALENDAR · LAST 26 WEEKS');
      const cells = [...container.querySelectorAll('[data-day]')];
      const days = fixtureCalendarDays();
      expect(cells).toHaveLength(days);
      const active = overviewFixture().calendar.values.filter((n) => n > 0).length;
      const grid = screen.getByTestId('overview-calendar');
      // The calendar counts the activity of every surface: the day set of the active days and of the streak.
      expect(grid.getAttribute('aria-label')).toBe(`Activity for each day of the last 26 weeks. ${active} days were active.`);
      expect(within(block('STREAK CALENDAR · LAST 26 WEEKS')).getByText('activity per day')).toBeTruthy();
      expect(screen.queryByText('turns per day')).toBeNull();
      const today = cells[cells.length - 1];
      expect(today.getAttribute('title')).toMatch(/ · 5 turns \(threads, Chat, voice, plugins\)$/);
      expect(cells[1].getAttribute('title')).toBe('');
    });
  });

  /*
   * Review C4: the one fetch rule of the views (useAnalyticsFetch). The feed reports new data each
   * time a turn closes; a request that is in flight is not asked for a second time.
   */
  describe('the fetch rule', () => {
    type Finish = (payload: Payload) => void;
    /** Each request waits until the test gives its answer: `finish[n]` answers the request number n. */
    function pending() {
      const finish: Finish[] = [];
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
      const overview = vi.spyOn(api, 'analyticsOverview').mockImplementation(() => new Promise<Payload>((resolve) => { finish.push(resolve); }));
      return { overview, finish };
    }
    const bump = () => act(() => { useAnalyticsFeed.setState({ rev: useAnalyticsFeed.getState().rev + 1 }); });
    const withWork = (hours: number) => { const base = overviewFixture(); return { ...base, headline: { ...base.headline, workSeconds: hours * 3600 } }; };

    it('while its request is in flight, reports of new data start no second request; one more runs when it ends', async () => {
      const { overview, finish } = pending();
      show();
      await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
      bump(); bump(); bump();
      expect(overview).toHaveBeenCalledTimes(1);
      await act(async () => { finish[0](withWork(20)); });
      expect((await screen.findByTestId('overview-headline')).textContent).toContain('20 hours');
      // One request for the three reports.
      expect(overview).toHaveBeenCalledTimes(2);
      await act(async () => { finish[1](withWork(21)); });
      await waitFor(() => expect(screen.getByTestId('overview-headline').textContent).toContain('21 hours'));
      expect(overview).toHaveBeenCalledTimes(2);
    });

    it('a slow answer for an old filter that arrives after the answer for the new filter does not replace it', async () => {
      const { overview, finish } = pending();
      const view = show();
      await waitFor(() => expect(overview).toHaveBeenCalledTimes(1));
      view.rerender(<OverviewAnalytics from={FROM} days={30} projectId="" provider="codex" filtered />);
      await waitFor(() => expect(overview).toHaveBeenLastCalledWith({ from: FROM, provider: 'codex' }));
      await act(async () => { finish[1](withWork(40)); });
      expect((await screen.findByTestId('overview-headline')).textContent).toContain('40 hours');
      // The answer for no provider arrives now.
      await act(async () => { finish[0](withWork(99)); });
      expect(screen.getByTestId('overview-headline').textContent).toContain('40 hours');
      expect(overview).toHaveBeenCalledTimes(2);
    });
  });

  describe('loading, error and empty states', () => {
    it('says that it loads', async () => {
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
      vi.spyOn(api, 'analyticsOverview').mockReturnValue(new Promise(() => { /* never */ }));
      show();
      expect(screen.getByText('Loading analytics…')).toBeTruthy();
    });

    it('says why it has no data', async () => {
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
      vi.spyOn(api, 'analyticsOverview').mockRejectedValue(new Error('HTTP 500'));
      show();
      expect(await screen.findByText('Analytics unavailable: HTTP 500')).toBeTruthy();
    });

    it('explains an empty ledger, and an empty filter result', async () => {
      stub(emptyOverview());
      const first = show();
      const date = new Date('2026-08-13T00:00:00.000Z').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      expect(await screen.findByText(`No turns recorded yet — analytics started ${date}.`)).toBeTruthy();
      expect(screen.queryByTestId('overview-headline')).toBeNull();
      expect(screen.queryByText('RECORDS · ALL TIME')).toBeNull();
      first.unmount();
      stub(emptyOverview());
      show({ filtered: true, projectId: 'p1' });
      expect(await screen.findByText(`No turns match these filters — analytics started ${date}.`)).toBeTruthy();
    });

    it('keeps the all-time records on screen when the range has no turn', async () => {
      stub({ ...emptyOverview(), records: overviewFixture().records });
      show({ filtered: true });
      await screen.findByText(/No turns match these filters/);
      expect(screen.getByText('RECORDS · ALL TIME')).toBeTruthy();
      expect(screen.queryByTestId('overview-headline')).toBeNull();
    });
  });

  describe('the fetch', () => {
    it('sends the filters to the daemon', async () => {
      const spy = stub();
      show({ projectId: 'p1', provider: 'codex' });
      await waitFor(() => expect(spy).toHaveBeenCalledWith({ from: FROM, projectId: 'p1', provider: 'codex' }));
    });

    it('sends no empty filter', async () => {
      const spy = stub();
      show({ from: undefined });
      await waitFor(() => expect(spy).toHaveBeenCalledWith({}));
    });

    it('fetches again when a filter changes', async () => {
      const spy = stub();
      const view = show();
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(1));
      view.rerender(<OverviewAnalytics from={FROM} projectId="p2" provider="" filtered />);
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      expect(spy).toHaveBeenLastCalledWith({ from: FROM, projectId: 'p2' });
      view.rerender(<OverviewAnalytics from={undefined} projectId="p2" provider="grok" filtered />);
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(3));
      expect(spy).toHaveBeenLastCalledWith({ projectId: 'p2', provider: 'grok' });
    });

    it('fetches again when the daemon reports new data, and keeps the last data on screen in that time', async () => {
      const spy = stub();
      show();
      await screen.findByTestId('overview-headline');
      let finish: (payload: Payload) => void = () => { /* set below */ };
      spy.mockReturnValue(new Promise<Payload>((resolve) => { finish = resolve; }));
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
      // The refresh is in flight: the last payload is still on screen, and there is no loading line.
      expect(screen.getByTestId('overview-headline').textContent).toContain('175 hours');
      expect(screen.queryByText('Loading analytics…')).toBeNull();
      const base = overviewFixture();
      await act(async () => { finish({ ...base, headline: { ...base.headline, workSeconds: 720_000 } }); });
      await waitFor(() => expect(screen.getByTestId('overview-headline').textContent).toContain('200 hours'));
    });

    it('keeps the last data, with the error above it, when a refresh fails', async () => {
      const spy = stub();
      show();
      await screen.findByTestId('overview-headline');
      spy.mockRejectedValue(new Error('HTTP 502'));
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      expect(await screen.findByText('HTTP 502')).toBeTruthy();
      expect(screen.getByTestId('overview-headline')).toBeTruthy();
    });
  });

  describe('the layout', () => {
    const columns = (testId: string) => screen.getByTestId(testId).style.gridTemplateColumns;

    it('on a desktop: four tiles in a row, insights in two columns, the heatmap beside the records', async () => {
      window.innerWidth = 1280;
      stub();
      show();
      await screen.findByTestId('overview-headline');
      expect(columns('overview-tiles')).toBe('repeat(4, 1fr)');
      expect(columns('overview-insights')).toBe('1fr 1fr');
      expect(columns('overview-heat-row')).toBe('2fr 1fr');
      expect(columns('overview-compare-row')).toBe('1fr 1fr');
    });

    it('on a phone: tiles in two columns, each other block in one column, and no block wider than the page', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await screen.findByTestId('overview-headline');
      expect(columns('overview-tiles')).toBe('repeat(2, 1fr)');
      expect(columns('overview-insights')).toBe('1fr');
      expect(columns('overview-heat-row')).toBe('1fr');
      expect(columns('overview-compare-row')).toBe('1fr');
      // The heatmap fits the width that it gets: its columns share the row, and no cell has a fixed width.
      const heat = screen.getByTestId('overview-heatmap');
      expect(heat.style.gridTemplateColumns).toBe('auto repeat(24, minmax(0, 1fr))');
      expect(heat.querySelector<HTMLElement>('[data-cell="1-16"]')!.style.width).toBe('');
      // The calendar scrolls inside its own box.
      expect(screen.getByTestId('overview-calendar').parentElement!.style.overflowX).toBe('auto');
    });
  });
});
