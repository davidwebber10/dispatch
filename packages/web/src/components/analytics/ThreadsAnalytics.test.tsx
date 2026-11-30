import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThreadsAnalytics } from './ThreadsAnalytics';
import { api } from '../../api/client';
import { useAnalyticsFeed } from '../../stores/analytics';
import { useNavigation } from '../../stores/navigation';
import { makeSeriesScale } from './chartTheme';
import type { ThreadAnalytics as Detail, ThreadsAnalytics as Payload } from '../../api/types';
import { THREAD_MARKS, THREAD_ROWS, emptyThreads, threadFixture, threadsFixture } from './threadsFixture';

const FROM = '2026-10-30T00:00:00.000Z';
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

function stub(payload: Payload = threadsFixture(), one: Detail = threadFixture()) {
  vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
  return {
    list: vi.spyOn(api, 'analyticsThreads').mockResolvedValue(payload),
    detail: vi.spyOn(api, 'analyticsThread').mockResolvedValue(one),
  };
}
const show = (props: Partial<Parameters<typeof ThreadsAnalytics>[0]> = {}) =>
  render(<ThreadsAnalytics from={FROM} days={30} projectId="" provider="" filtered={false} {...props} />);
const tile = (label: string) => screen.getByText(label).parentElement!;
const ready = () => screen.findByText('THREADS ACTIVE');
/** The row (desktop) or the card (phone) of a thread. */
const thread = (id: string) => document.querySelector<HTMLElement>(`[data-thread="${id}"]`)!;
const cells = (id: string) => [...thread(id).querySelectorAll('td')].map((td) => td.textContent);
const fact = (label: string) => document.querySelector<HTMLElement>(`[data-fact="${label}"]`)!.lastElementChild!.textContent;
/** The control of a row of the desktop table: a button in its first cell, with the name of the thread. `aria-expanded` says if its detail is open. */
const rowButton = (id: string) => within(thread(id)).getByRole('button');
const expanded = (id: string) => rowButton(id).getAttribute('aria-expanded');
const sortChip = (name: string) => within(screen.getByRole('group', { name: 'Sort the threads' })).getByRole('button', { name });

describe('ThreadsAnalytics', () => {
  const navigate = vi.fn();
  const realNavigate = useNavigation.getState().navigate;
  beforeEach(() => {
    vi.restoreAllMocks();
    navigate.mockReset();
    useAnalyticsFeed.setState({ rev: 0 });
    useNavigation.setState({ navigate });
  });
  afterEach(() => { window.innerWidth = 1024; useNavigation.setState({ navigate: realNavigate }); });

  describe('the four tiles', () => {
    it('show the threads that were active, with the change against the period before', async () => {
      stub();
      show();
      await ready();
      // The mark and the percent only, as the tiles of the Overview and of Usage show it.
      expect(tile('THREADS ACTIVE').textContent).toBe('THREADS ACTIVE79▲ 23%');
      const mark = within(tile('THREADS ACTIVE')).getByRole('img', { name: 'Up 23% against the 30 days before' });
      expect(mark.getAttribute('title')).toBe('▲ 23% against the 30 days before');
      const note = screen.getByTestId('threads-change-note');
      expect(note.textContent).toBe('Change is against the 30 days before.');
      expect(note.previousElementSibling).toBe(screen.getByTestId('threads-tiles'));
    });

    it('with no compare period the active tile has no change line; a period before with no thread says so', async () => {
      const base = threadsFixture();
      stub({ ...base, tiles: { ...base.tiles, active: { value: 79, previous: null } } });
      const first = show({ from: undefined, days: null });
      await ready();
      expect(tile('THREADS ACTIVE').textContent).toBe('THREADS ACTIVE79');
      expect(screen.queryByTestId('threads-change-note')).toBeNull();
      first.unmount();
      stub({ ...base, tiles: { ...base.tiles, active: { value: 79, previous: 0 } } });
      const second = show();
      await ready();
      expect(tile('THREADS ACTIVE').textContent).toBe('THREADS ACTIVE79new');
      expect(within(tile('THREADS ACTIVE')).getByText('new').getAttribute('title')).toBe('None in the 30 days before.');
      second.unmount();
      stub({ ...base, tiles: { ...base.tiles, active: { value: 79, previous: 79 } } });
      show();
      await ready();
      expect(tile('THREADS ACTIVE').textContent).toBe('THREADS ACTIVE79no change');
    });

    /*
     * One local day (a day of the Usage chart): the shell gives the two local midnights of the day
     * as `from` and `to`. Each request of the view then carries the two, and the tile that compares
     * with a period before compares with the day before (the daemon makes the compare period from the two).
     */
    it('with a `to`, each request carries `from` and `to`, and the change is against the day before', async () => {
      const TO = '2026-10-31T00:00:00.000Z';
      const { list, detail } = stub();
      const view = show({ to: TO, days: 1, projectId: 'p1' });
      await ready();
      expect(list).toHaveBeenLastCalledWith({ from: FROM, to: TO, projectId: 'p1', sort: 'cost', limit: 50 });
      expect(screen.getByTestId('threads-change-note').textContent).toBe('Change is against the day before.');
      expect(within(tile('THREADS ACTIVE')).getByRole('img', { name: 'Up 23% against the day before' })).toBeTruthy();
      fireEvent.click(thread('t1'));
      await waitFor(() => expect(detail).toHaveBeenLastCalledWith('t1', { from: FROM, to: TO, projectId: 'p1' }));
      // A new order keeps the day.
      fireEvent.click(sortChip('Turns'));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, to: TO, projectId: 'p1', sort: 'turns', limit: 50 }));
      // With no `to` again (the owner cleared the day), no request has one.
      view.rerender(<ThreadsAnalytics from={FROM} days={30} projectId="p1" provider="" filtered />);
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, projectId: 'p1', sort: 'turns', limit: 50 }));
      await waitFor(() => expect(screen.getByTestId('threads-change-note').textContent).toBe('Change is against the 30 days before.'));
    });

    it('a change of `to` starts the list at its first page again', async () => {
      const rows = Array.from({ length: 50 }, (_, i) => ({ ...THREAD_ROWS[0], terminalId: `x${i}`, label: `Thread ${i}` }));
      const { list } = stub(threadsFixture({ rows, total: 120 }));
      const view = show();
      await ready();
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit: 100 }));
      view.rerender(<ThreadsAnalytics from={FROM} to="2026-10-31T00:00:00.000Z" days={1} projectId="" provider="" filtered />);
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, to: '2026-10-31T00:00:00.000Z', sort: 'cost', limit: 50 }));
    });

    it('show the new threads, with the threads that continued', async () => {
      stub();
      show();
      await ready();
      expect(tile('NEW THREADS').textContent).toBe('NEW THREADS5227 continued');
    });

    it('show the median thread: its turns, and the median agent work', async () => {
      stub();
      const first = show();
      await ready();
      expect(tile('MEDIAN THREAD').textContent).toBe('MEDIAN THREAD9 turns1.1 h of agent work');
      first.unmount();
      const base = threadsFixture();
      stub({ ...base, tiles: { ...base.tiles, median: { turns: 1, workSeconds: 1500 } } });
      const second = show();
      await ready();
      expect(tile('MEDIAN THREAD').textContent).toBe('MEDIAN THREAD1 turn25 min of agent work');
      second.unmount();
    });

    // The median of an even number of threads is the mean of the two middle values: the daemon can send one half.
    it('show the median thread as a whole number of turns: one half rounds up', async () => {
      const base = threadsFixture();
      for (const [turns, text] of [[3.5, '4 turns'], [169.5, '170 turns'], [1.5, '2 turns'], [0.5, '1 turn']] as const) {
        stub({ ...base, tiles: { ...base.tiles, median: { turns, workSeconds: 7200 } } });
        const view = show();
        await ready();
        expect(tile('MEDIAN THREAD').textContent).toBe(`MEDIAN THREAD${text}2 h of agent work`);
        view.unmount();
      }
    });

    it('show the threads that wait for you now as a plain number, with the longest wait', async () => {
      stub();
      const first = show();
      await ready();
      expect(tile('WAITING FOR YOU NOW').textContent).toBe('WAITING FOR YOU NOW3longest: 2h 10m');
      // A number tile: no strip, no popup, no Answer control.
      expect(screen.queryByRole('button', { name: /answer/i })).toBeNull();
      expect(tile('WAITING FOR YOU NOW').querySelector('button, a')).toBeNull();
      first.unmount();
      const base = threadsFixture();
      stub({ ...base, tiles: { ...base.tiles, waitingNow: { count: 0, longestSeconds: null } } });
      show();
      await ready();
      expect(tile('WAITING FOR YOU NOW').textContent).toBe('WAITING FOR YOU NOW0');
    });
  });

  describe('the sort chips', () => {
    it('are six, in the order of the design, and Cost is active first', async () => {
      const { list } = stub();
      show();
      await ready();
      const group = screen.getByRole('group', { name: 'Sort the threads' });
      const chips = within(group).getAllByRole('button');
      expect(chips.map((chip) => chip.textContent)).toEqual(['Cost', 'Turns', 'Work time', 'Asked you', 'Waited for you', 'Last active']);
      expect(chips.map((chip) => chip.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false', 'false', 'false']);
      expect(list).toHaveBeenCalledWith({ from: FROM, sort: 'cost', limit: 50 });
    });

    it.each([
      ['Turns', 'turns'], ['Work time', 'workSeconds'], ['Asked you', 'asked'], ['Waited for you', 'waited'], ['Last active', 'lastAt'], ['Cost', 'cost'],
    ])('a click on "%s" asks the daemon for sort=%s, and marks that chip', async (name, sort) => {
      const { list } = stub();
      show();
      await ready();
      if (sort === 'cost') fireEvent.click(sortChip('Turns')); // away first: Cost is the first order
      fireEvent.click(sortChip(name));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort, limit: 50 }));
      expect(sortChip(name).getAttribute('aria-pressed')).toBe('true');
      const pressed = within(screen.getByRole('group', { name: 'Sort the threads' })).getAllByRole('button').filter((chip) => chip.getAttribute('aria-pressed') === 'true');
      expect(pressed).toHaveLength(1);
    });

    it('shows the rows in the order of the daemon: the view does not sort', async () => {
      const { list } = stub();
      show();
      await ready();
      list.mockResolvedValue(threadsFixture({ rows: [...THREAD_ROWS].reverse() }));
      fireEvent.click(sortChip('Last active'));
      await waitFor(() => expect([...document.querySelectorAll('[data-thread]')].map((el) => el.getAttribute('data-thread'))).toEqual(['t6', 't5', 't4', 't3', 't2', 't1']));
    });
  });

  describe('the table on a desktop', () => {
    it('has one column for each figure, and one row for each thread', async () => {
      stub();
      show();
      await ready();
      const table = screen.getByRole('table');
      expect(within(table).getAllByRole('columnheader').map((th) => th.textContent)).toEqual(['Thread', 'Harness', 'Cost', 'Turns', 'Tools', 'Work', 'Asked you', 'Median wait', 'Last']);
      expect(table.querySelectorAll('tbody tr')).toHaveLength(6);
      expect(cells('t1')).toEqual(['Storefront rebuildStorefront', 'Claude Code', '$1,120', '1,474', '7,076', '45 h', '212 · 14%', '1m 24s', shortDate('2026-10-27T15:00:00.000Z')]);
      expect(cells('t6')).toEqual(['Local model testDispatch', 'OpenCode', '$9.15', '34', '61', '24 min', '0 · 0%', 'none', shortDate('2026-11-07T15:00:00.000Z')]);
      // No card list on a desktop.
      expect(screen.queryByTestId('threads-cards')).toBeNull();
    });

    it('says "no price" for a thread with no cost figure', async () => {
      stub();
      show();
      await ready();
      expect(cells('t4')[2]).toBe('no price');
      expect(cells('t4')[1]).toBe('Codex');
    });

    it('gives each harness a dot from the series scale: the colour follows the harness, not the row', async () => {
      stub();
      show();
      await ready();
      const scale = makeSeriesScale(['claude-code', 'codex', 'opencode']);
      const dot = (id: string) => thread(id).querySelector<HTMLElement>('[data-harness-dot]')!;
      expect(dot('t1').getAttribute('data-harness-dot')).toBe(scale('claude-code'));
      expect(dot('t2').getAttribute('data-harness-dot')).toBe(scale('claude-code'));
      expect(dot('t4').getAttribute('data-harness-dot')).toBe(scale('codex'));
      expect(dot('t6').getAttribute('data-harness-dot')).toBe(scale('opencode'));
      expect(new Set([scale('claude-code'), scale('codex'), scale('opencode')]).size).toBe(3);
    });

    it('scrolls a wide table inside its own box', async () => {
      stub();
      show();
      await ready();
      expect(screen.getByRole('table').parentElement!.style.overflowX).toBe('auto');
    });
  });

  describe('the cards on a phone', () => {
    it('shows one card for each thread, and no table', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await ready();
      expect(screen.queryByRole('table')).toBeNull();
      const cards = screen.getByTestId('threads-cards');
      expect(cards.querySelectorAll('[data-thread]')).toHaveLength(6);
      const lines = (id: string) => [...thread(id).querySelectorAll('[data-line]')].map((line) => line.textContent);
      expect(lines('t1')).toEqual([
        'Storefront rebuild$1,120',
        `Claude Code · Storefront · ${shortDate('2026-10-27T15:00:00.000Z')}`,
        '1,474 turns45 hasked 14%',
      ]);
      expect(lines('t4')[0]).toBe('Forecast modelno price');
      expect(lines('t4')[1]).toBe(`Codex · Forecasts · ${shortDate('2026-11-15T15:00:00.000Z')}`);
    });

    it('has two columns of tiles, and the list in one column', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await ready();
      expect(screen.getByTestId('threads-tiles').style.gridTemplateColumns).toBe('repeat(2, 1fr)');
      expect(screen.getByTestId('threads-cards').style.gridTemplateColumns).toBe('1fr');
    });
  });

  describe('the sentence under the list', () => {
    const sentence = () => screen.getByTestId('threads-summary').textContent;

    it('states the threads of the range and the share of the top threads', async () => {
      stub();
      show();
      await ready();
      // The share is against ALL the cost of the range (every surface), as the cost insight of the Overview is.
      expect(sentence()).toBe('79 threads in this range. The top 3 threads used 80% of all cost.');
    });

    it('states the share of the threads also when each thread is in the top, if another surface has a part of the cost', async () => {
      stub(threadsFixture({ total: 2, rows: THREAD_ROWS.slice(0, 2), topShare: { threads: 2, share: 0.6 } }));
      const first = show();
      await ready();
      expect(sentence()).toBe('2 threads in this range. The top 2 threads used 60% of all cost.');
      first.unmount();
      stub(threadsFixture({ total: 1, rows: THREAD_ROWS.slice(0, 1), topShare: { threads: 1, share: 0.25 } }));
      show();
      await ready();
      expect(sentence()).toBe('1 thread in this range. The top thread used 25% of all cost.');
    });

    it('uses the singular, and leaves the share out when there is no cost or no thread below the top', async () => {
      stub(threadsFixture({ total: 1, rows: THREAD_ROWS.slice(0, 1), topShare: { threads: 1, share: 1 } }));
      const first = show();
      await ready();
      expect(sentence()).toBe('1 thread in this range.');
      first.unmount();
      stub(threadsFixture({ topShare: null }));
      const second = show();
      await ready();
      expect(sentence()).toBe('79 threads in this range.');
      second.unmount();
      stub(threadsFixture({ total: 3, rows: THREAD_ROWS.slice(0, 3), topShare: { threads: 3, share: 1 } }));
      show();
      await ready();
      expect(sentence()).toBe('3 threads in this range.');
    });
  });

  describe('"Show more"', () => {
    it('is there when the range has more threads than the rows shown, and loads the next page', async () => {
      const { list } = stub();
      show();
      await ready();
      const more = screen.getByRole('button', { name: 'Show more' });
      const next = THREAD_ROWS.map((row) => ({ ...row, terminalId: `${row.terminalId}-b`, label: `${row.label} B` }));
      let finish: (payload: Payload) => void = () => { /* set below */ };
      list.mockReturnValue(new Promise<Payload>((resolve) => { finish = resolve; }));
      fireEvent.click(more);
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit: 100 }));
      // The rows that are shown stay on screen while the next page loads.
      expect(document.querySelectorAll('[data-thread]')).toHaveLength(6);
      await act(async () => { finish(threadsFixture({ total: 12, rows: [...THREAD_ROWS, ...next] })); });
      await waitFor(() => expect(document.querySelectorAll('[data-thread]')).toHaveLength(12));
      expect(thread('t1')).toBeTruthy();
      expect(thread('t6-b')).toBeTruthy();
      // Each thread is shown: no button.
      expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    });

    /*
     * Review C5. The daemon gives 200 rows at most for one request, so a longer list is two
     * requests. A turn that closes between the two can move a thread from the first page into
     * the second: the list then held that thread two times (two rows with one React key).
     */
    it('a thread that is in two pages is in the list one time, with the row of the later page', async () => {
      const pool = Array.from({ length: 300 }, (_, i) => ({ ...THREAD_ROWS[0], terminalId: `x${i}`, label: `Thread ${i}`, turns: 1000 - i }));
      const { list } = stub();
      list.mockImplementation(async (o) => {
        const offset = o.offset ?? 0;
        const rows = pool.slice(offset, offset + (o.limit ?? 50));
        // Between the two requests a turn closed: the thread x199 is now the first row of the second page also, with one more turn.
        if (offset === 200) return threadsFixture({ total: 300, rows: [{ ...pool[199], turns: 802, label: 'Thread 199, newer' }, ...rows.slice(0, -1)] });
        return threadsFixture({ total: 300, rows });
      });
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      show();
      await ready();
      for (const shown of [50, 100, 150, 200]) {
        await waitFor(() => expect(document.querySelectorAll('[data-thread]')).toHaveLength(shown));
        fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      }
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit: 50, offset: 200 }));
      await waitFor(() => expect(document.querySelectorAll('[data-thread]').length).toBeGreaterThan(200));
      const ids = [...document.querySelectorAll('[data-thread]')].map((row) => row.getAttribute('data-thread'));
      // 200 rows and 50 rows, with one thread in the two: 249 threads, each one time.
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toHaveLength(249);
      expect(document.querySelectorAll('[data-thread="x199"]')).toHaveLength(1);
      // The row of the later page: the newer figures, at the place that the newer answer gives it.
      expect(cells('x199')[0]).toContain('Thread 199, newer');
      expect(cells('x199')[3]).toBe('802');
      expect(ids.slice(197, 202)).toEqual(['x197', 'x198', 'x199', 'x200', 'x201']);
      // React did not see two rows with one key.
      expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
    });

    it('is absent when each thread is shown', async () => {
      stub(threadsFixture({ total: 6 }));
      show();
      await ready();
      expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    });

    it('a new order starts at the first page again', async () => {
      const { list } = stub();
      show();
      await ready();
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit: 100 }));
      fireEvent.click(sortChip('Turns'));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'turns', limit: 50 }));
    });

    it('asks for the rows past 200 in a second request', async () => {
      const big = (n: number, start = 0) => Array.from({ length: n }, (_, i) => ({ ...THREAD_ROWS[0], terminalId: `b${start + i}`, label: `Thread ${start + i}` }));
      const { list } = stub(threadsFixture({ total: 400, rows: big(50) }));
      show();
      await ready();
      for (const [limit, rows] of [[100, 100], [150, 150], [200, 200]] as const) {
        list.mockResolvedValue(threadsFixture({ total: 400, rows: big(rows) }));
        fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
        await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit }));
        await waitFor(() => expect(document.querySelectorAll('[data-thread]')).toHaveLength(rows));
      }
      list.mockImplementation(async (query) => threadsFixture({ total: 400, rows: query.offset ? big(50, 200) : big(200) }));
      fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'cost', limit: 50, offset: 200 }));
      await waitFor(() => expect(document.querySelectorAll('[data-thread]')).toHaveLength(250));
    });
  });

  describe('the detail of one thread', () => {
    const open = async (id = 't1') => {
      fireEvent.click(thread(id));
      return screen.findByTestId('thread-detail');
    };

    it('opens on a click: the turn marks with a legend, and the facts of the thread', async () => {
      const { detail } = stub();
      show();
      await ready();
      expect(screen.queryByTestId('thread-detail')).toBeNull();
      const box = await open();
      expect(detail).toHaveBeenCalledWith('t1', { from: FROM });
      await within(box).findByText('THIS THREAD');
      expect(box.style.gridTemplateColumns).toBe('2fr 1fr');
      // One mark for each turn, with its outcome.
      const marks = within(box).getByTestId('thread-marks');
      expect(marks.querySelectorAll('[data-mark]')).toHaveLength(THREAD_MARKS.length);
      expect(marks.querySelectorAll('[data-mark="finished"]')).toHaveLength(25);
      expect(marks.querySelectorAll('[data-mark="asked"]')).toHaveLength(3);
      expect(marks.querySelectorAll('[data-mark="error"]')).toHaveLength(1);
      expect(marks.querySelectorAll('[data-mark="interrupted"]')).toHaveLength(1);
      expect(marks.getAttribute('aria-label')).toBe('30 turns: 25 finished, 3 asked you, 1 error, 1 interrupted.');
      expect([...within(box).getByTestId('thread-legend').children].map((item) => item.textContent)).toEqual(['finished', 'asked you', 'error', 'interrupted']);
      expect(within(box).getByTestId('thread-note').textContent).toBe(`1,474 turns · ${shortDate('2026-10-09T15:00:00.000Z')} to ${shortDate('2026-10-27T15:00:00.000Z')} · each mark is one turn`);
      // The facts.
      expect([...box.querySelectorAll('[data-fact]')].map((row) => row.getAttribute('data-fact'))).toEqual(['Cost', 'Agent work', 'Tool calls', 'Asked you', 'Median wait for you', 'Models', 'Coverage']);
      expect(fact('Cost')).toBe('$1,120 · 44% of all cost in the range · $300 estimated');
      expect(fact('Agent work')).toBe('45 h');
      expect(fact('Tool calls')).toBe('7,076');
      expect(fact('Asked you')).toBe('212 times · 14%');
      expect(fact('Median wait for you')).toBe('1m 24s');
      expect(fact('Models')).toBe('claude-opus-5-5 · claude-fable-5-1');
      expect(fact('Coverage')).toBe('94% measured');
    });

    it('paints a mark by its outcome: status colours for a question and an error, never for a finished turn', async () => {
      stub();
      show();
      await ready();
      const box = await open();
      await within(box).findByText('THIS THREAD');
      const color = (outcome: string) => box.querySelector<HTMLElement>(`[data-mark="${outcome}"]`)!.style.background;
      expect(color('finished')).toBe('var(--color-chart-1)');
      expect(color('asked')).toBe('var(--color-status-yellow)');
      expect(color('error')).toBe('var(--color-status-red)');
      expect(color('interrupted')).toBe('var(--color-chart-other)');
    });

    /*
     * Review D3. The row had `aria-selected` and a tab stop on a plain table row: `aria-selected`
     * has no meaning there (a table row is not an option or a tab). The name of the thread is now
     * a real button in the first cell. A button takes the focus, and Enter and Space press it, with
     * no key handler of the view; `aria-expanded` says if the detail of the thread is open.
     */
    it('the name of a row is a button that opens its detail: the keyboard reaches it, and its state says if the detail is open', async () => {
      stub();
      show();
      await ready();
      const button = rowButton('t2');
      expect([button.tagName, button.getAttribute('type'), button.textContent, button.tabIndex]).toEqual(['BUTTON', 'button', 'Ops general', 0]);
      expect(button.closest('td')).toBe(thread('t2').querySelector('td'));
      // The row itself has no state and no tab stop of its own.
      for (const name of ['aria-selected', 'tabindex', 'role']) expect(thread('t2').hasAttribute(name), name).toBe(false);
      expect(expanded('t2')).toBe('false');
      // A press of the button (a click; Enter and Space on a button are a press).
      fireEvent.click(button);
      await screen.findByTestId('thread-detail');
      expect(expanded('t2')).toBe('true');
      expect(thread('t2').style.background).not.toBe('');
      expect(expanded('t1')).toBe('false');
      expect(thread('t1').style.background).toBe('');
      // One press of the button is one pick: the row does not also take it.
      expect(screen.getByTestId('thread-detail')).toBeTruthy();
      fireEvent.click(rowButton('t3'));
      await waitFor(() => expect(expanded('t3')).toBe('true'));
      expect(expanded('t2')).toBe('false');
      // A click on another cell of the row also opens the thread.
      fireEvent.click(thread('t1').querySelectorAll('td')[3]);
      await waitFor(() => expect(expanded('t1')).toBe('true'));
      // A key on the row is not a pick: the button is the control.
      fireEvent.keyDown(thread('t2'), { key: 'Enter' });
      expect(expanded('t2')).toBe('false');
    });

    it('a second click on the open row closes the detail', async () => {
      stub();
      show();
      await ready();
      await open();
      fireEvent.click(thread('t1'));
      await waitFor(() => expect(screen.queryByTestId('thread-detail')).toBeNull());
      expect(expanded('t1')).toBe('false');
    });

    it('says when the marks are not all the turns', async () => {
      stub(threadsFixture(), threadFixture({ marksTruncated: true }));
      show();
      await ready();
      const box = await open();
      await within(box).findByText('THIS THREAD');
      expect(within(box).getByTestId('thread-note').textContent).toContain('each mark is one turn · the newest 30 turns');
    });

    it('adds "other" to the legend only for a turn that ended in another way', async () => {
      stub(threadsFixture(), threadFixture({ marks: [...THREAD_MARKS, { startedAt: '2026-10-27T15:00:00.000Z', outcome: 'other', seconds: 5 }] }));
      show();
      await ready();
      const box = await open();
      await within(box).findByText('THIS THREAD');
      expect([...within(box).getByTestId('thread-legend').children].map((item) => item.textContent)).toEqual(['finished', 'asked you', 'error', 'interrupted', 'other']);
      expect(within(box).getByTestId('thread-marks').getAttribute('aria-label')).toBe('31 turns: 25 finished, 3 asked you, 1 error, 1 interrupted, 1 other.');
    });

    it('writes the facts of a thread with no price, no wait, no model and no turn', async () => {
      stub(threadsFixture(), threadFixture({
        thread: { ...THREAD_ROWS[3], asked: 1, askedShare: 0.25, turns: 4, medianWaitSeconds: null }, rangeShare: null, models: [],
        coverage: { reported: 0, partial: 0, missing: 0, unsupported: 0 },
      }));
      show();
      await ready();
      const box = await open('t4');
      await within(box).findByText('THIS THREAD');
      expect(fact('Cost')).toBe('no price');
      expect(fact('Asked you')).toBe('1 time · 25%');
      expect(fact('Median wait for you')).toBe('none');
      expect(fact('Models')).toBe('none');
      expect(fact('Coverage')).toBe('—');
    });

    it('has an "Open the thread" control that goes to the thread with the router', async () => {
      stub();
      show();
      await ready();
      const box = await open();
      fireEvent.click(await within(box).findByRole('button', { name: 'Open the thread' }));
      expect(navigate).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith({ view: 'workspace', projectId: 'p1', threadId: 't1' });
    });

    it('has no "Open the thread" control for a thread that is archived or gone', async () => {
      stub(threadsFixture(), threadFixture({ thread: THREAD_ROWS[4] }));
      show();
      await ready();
      const box = await open('t5');
      await within(box).findByText('THIS THREAD');
      expect(within(box).queryByRole('button', { name: 'Open the thread' })).toBeNull();
      expect(within(box).getByText('This thread is archived or deleted.')).toBeTruthy();
    });

    it('says that it loads, and says why it has no data', async () => {
      const { detail } = stub();
      detail.mockReturnValue(new Promise(() => { /* never */ }));
      const first = show();
      await ready();
      const box = await open();
      expect(within(box).getByText('Loading the thread…')).toBeTruthy();
      expect(within(box).getByText('Storefront rebuild')).toBeTruthy();
      expect(within(box).queryByText('THIS THREAD')).toBeNull();
      first.unmount();
      stub().detail.mockRejectedValue(new Error('HTTP 500'));
      show();
      await ready();
      expect(await within(await open()).findByText('Thread unavailable: HTTP 500')).toBeTruthy();
    });

    // Under a list of 50 rows the detail is below the fold.
    it('comes into view when it opens and when its payload arrives, and a refresh does not move the page', async () => {
      const scroll = vi.fn();
      const real = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = scroll;
      try {
        const { detail } = stub();
        let finish: (payload: Detail) => void = () => { /* set below */ };
        detail.mockReturnValue(new Promise<Detail>((resolve) => { finish = resolve; }));
        show();
        await ready();
        const box = await open();
        expect(scroll).toHaveBeenCalledTimes(1);
        expect(scroll.mock.contexts[0]).toBe(box);
        expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest', behavior: 'smooth' });
        await act(async () => { finish(threadFixture()); });
        await within(box).findByText('THIS THREAD');
        expect(scroll).toHaveBeenCalledTimes(2); // the blocks are taller now
        detail.mockResolvedValue(threadFixture({ rangeShare: 0.5 }));
        act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
        await waitFor(() => expect(fact('Cost')).toContain('50% of all cost in the range'));
        expect(scroll).toHaveBeenCalledTimes(2);
      } finally {
        Element.prototype.scrollIntoView = real;
      }
    });

    it('closes when a filter change removes the thread from the list', async () => {
      const { list } = stub();
      const view = show();
      await ready();
      await open('t2');
      list.mockResolvedValue(threadsFixture({ total: 2, rows: [THREAD_ROWS[0], THREAD_ROWS[2]] }));
      view.rerender(<ThreadsAnalytics from={FROM} projectId="p1" provider="" filtered />);
      await waitFor(() => expect(screen.queryByTestId('thread-detail')).toBeNull());
      expect(thread('t2')).toBeNull();
      expect(expanded('t1')).toBe('false');
    });

    it('stays open, and reads the thread again, when a filter change keeps the thread in the list', async () => {
      const { detail } = stub();
      const view = show();
      await ready();
      await open();
      await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
      view.rerender(<ThreadsAnalytics from={FROM} projectId="p1" provider="" filtered />);
      await waitFor(() => expect(detail).toHaveBeenLastCalledWith('t1', { from: FROM, projectId: 'p1' }));
      expect(screen.getByTestId('thread-detail')).toBeTruthy();
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(detail).toHaveBeenCalledTimes(3));
      expect(screen.getByTestId('thread-detail')).toBeTruthy();
    });
  });

  describe('the detail on a phone', () => {
    it('opens as a sheet from the bottom with a close button, and holds the same content', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await ready();
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(thread('t1'));
      const sheet = await screen.findByRole('dialog', { name: 'Storefront rebuild' });
      expect(sheet.getAttribute('data-testid')).toBe('sheet-panel');
      await within(sheet).findByText('THIS THREAD');
      expect(within(sheet).getByTestId('thread-marks').querySelectorAll('[data-mark]')).toHaveLength(THREAD_MARKS.length);
      expect(within(sheet).getByTestId('thread-legend')).toBeTruthy();
      expect(fact('Cost')).toBe('$1,120 · 44% of all cost in the range · $300 estimated');
      // The blocks are in one column inside the sheet.
      expect(within(sheet).getByTestId('thread-detail').style.gridTemplateColumns).toBe('1fr');
      fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(thread('t1').getAttribute('aria-pressed')).toBe('false');
    });

    it('"Open the thread" goes to the thread and closes the sheet', async () => {
      window.innerWidth = 390;
      stub();
      show();
      await ready();
      fireEvent.click(thread('t1'));
      const sheet = await screen.findByRole('dialog', { name: 'Storefront rebuild' });
      fireEvent.click(await within(sheet).findByRole('button', { name: 'Open the thread' }));
      expect(navigate).toHaveBeenCalledWith({ view: 'workspace', projectId: 'p1', threadId: 't1' });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });

  describe('loading, error and empty states', () => {
    it('says that it loads', async () => {
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
      vi.spyOn(api, 'analyticsThreads').mockReturnValue(new Promise(() => { /* never */ }));
      show();
      expect(screen.getByText('Loading analytics…')).toBeTruthy();
      await act(async () => { /* the read of the tracking start settles */ });
    });

    it('says why it has no data', async () => {
      vi.spyOn(api, 'analyticsTracking').mockResolvedValue({ trackingStartedAt: '2026-08-13T00:00:00.000Z' });
      vi.spyOn(api, 'analyticsThreads').mockRejectedValue(new Error('HTTP 500'));
      show();
      expect(await screen.findByText('Analytics unavailable: HTTP 500')).toBeTruthy();
    });

    // Review A4: the tile is about now, not about the range. A range with no thread still shows the threads that wait.
    it('a range with no thread still shows the threads that wait for you now', async () => {
      const empty = emptyThreads();
      stub({ ...empty, tiles: { ...empty.tiles, waitingNow: { count: 2, longestSeconds: 7800 } } });
      show({ filtered: true });
      const label = await screen.findByText('WAITING FOR YOU NOW');
      expect(label.parentElement!.textContent).toBe('WAITING FOR YOU NOW2longest: 2h 10m');
      expect(label.parentElement!.getAttribute('title')).toBe('Threads that wait for your answer at this moment. This figure is about now, not about the range. It follows the project and provider filters.');
      expect(screen.getByText(/^No turns match these filters/)).toBeTruthy();
      // The three tiles of the range have nothing to show.
      expect(screen.queryByText('THREADS ACTIVE')).toBeNull();
      expect(screen.queryByText('MEDIAN THREAD')).toBeNull();
    });

    it('explains an empty ledger, and an empty filter result', async () => {
      stub(emptyThreads());
      const first = show();
      const date = new Date('2026-08-13T00:00:00.000Z').toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
      expect(await screen.findByText(`No turns recorded yet — analytics started ${date}.`)).toBeTruthy();
      expect(screen.queryByText('THREADS ACTIVE')).toBeNull();
      expect(screen.queryByRole('table')).toBeNull();
      first.unmount();
      stub(emptyThreads());
      show({ filtered: true, projectId: 'p1' });
      expect(await screen.findByText(`No turns match these filters — analytics started ${date}.`)).toBeTruthy();
    });
  });

  /*
   * Review C4: the one fetch rule of the views (useAnalyticsFetch). The feed reports new data each
   * time a turn closes; a request that is in flight is not asked for a second time.
   */
  describe('the fetch rule', () => {
    const bump = () => act(() => { useAnalyticsFeed.setState({ rev: useAnalyticsFeed.getState().rev + 1 }); });
    function pending() {
      const finish: ((payload: Payload) => void)[] = [];
      const { list, detail } = stub();
      list.mockImplementation(() => new Promise<Payload>((resolve) => { finish.push(resolve); }));
      return { list, detail, finish };
    }

    it('while the request for the list is in flight, reports of new data start no second request; one more runs when it ends', async () => {
      const { list, finish } = pending();
      show();
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      bump(); bump(); bump();
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => { finish[0](threadsFixture()); });
      await ready();
      expect(list).toHaveBeenCalledTimes(2);
      await act(async () => { finish[1](threadsFixture({ total: 80 })); });
      await waitFor(() => expect(screen.getByTestId('threads-summary').textContent).toContain('80 threads'));
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('a slow answer for an old filter that arrives after the answer for the new filter does not replace it', async () => {
      const { list, finish } = pending();
      const view = show();
      await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      view.rerender(<ThreadsAnalytics from={FROM} days={30} projectId="" provider="codex" filtered />);
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, provider: 'codex', sort: 'cost', limit: 50 }));
      await act(async () => { finish[1](threadsFixture({ total: 12 })); });
      await waitFor(() => expect(screen.getByTestId('threads-summary').textContent).toContain('12 threads'));
      await act(async () => { finish[0](threadsFixture({ total: 99 })); });
      expect(screen.getByTestId('threads-summary').textContent).toContain('12 threads');
      expect(list).toHaveBeenCalledTimes(2);
    });

    it('the detail of the open thread follows the same rule', async () => {
      const { detail } = stub();
      const finish: ((payload: Detail) => void)[] = [];
      detail.mockImplementation(() => new Promise<Detail>((resolve) => { finish.push(resolve); }));
      show();
      await ready();
      fireEvent.click(thread('t1'));
      await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
      bump(); bump();
      expect(detail).toHaveBeenCalledTimes(1);
      await act(async () => { finish[0](threadFixture()); });
      await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
      await act(async () => { finish[1](threadFixture()); });
      expect(detail).toHaveBeenCalledTimes(2);
    });
  });

  describe('the fetch', () => {
    it('sends the filters to the daemon', async () => {
      const { list } = stub();
      show({ projectId: 'p1', provider: 'codex' });
      await waitFor(() => expect(list).toHaveBeenCalledWith({ from: FROM, projectId: 'p1', provider: 'codex', sort: 'cost', limit: 50 }));
    });

    it('sends no empty filter', async () => {
      const { list } = stub();
      show({ from: undefined });
      await waitFor(() => expect(list).toHaveBeenCalledWith({ sort: 'cost', limit: 50 }));
    });

    it('fetches again when a filter changes, and keeps the order', async () => {
      const { list } = stub();
      const view = show();
      await ready();
      fireEvent.click(sortChip('Turns'));
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      view.rerender(<ThreadsAnalytics from={FROM} projectId="p2" provider="" filtered />);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(3));
      expect(list).toHaveBeenLastCalledWith({ from: FROM, projectId: 'p2', sort: 'turns', limit: 50 });
      view.rerender(<ThreadsAnalytics from={undefined} projectId="p2" provider="grok" filtered />);
      await waitFor(() => expect(list).toHaveBeenCalledTimes(4));
      expect(list).toHaveBeenLastCalledWith({ projectId: 'p2', provider: 'grok', sort: 'turns', limit: 50 });
    });

    it('fetches again when the daemon reports new data, and keeps the last data on screen in that time', async () => {
      const { list } = stub();
      show();
      await ready();
      let finish: (payload: Payload) => void = () => { /* set below */ };
      list.mockReturnValue(new Promise<Payload>((resolve) => { finish = resolve; }));
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      // The refresh is in flight: the last payload is still on screen, and there is no loading line.
      expect(tile('THREADS ACTIVE').textContent).toContain('79');
      expect(screen.queryByText('Loading analytics…')).toBeNull();
      const base = threadsFixture();
      await act(async () => { finish({ ...base, tiles: { ...base.tiles, active: { value: 80, previous: 64 } } }); });
      await waitFor(() => expect(tile('THREADS ACTIVE').textContent).toContain('80'));
    });

    it('keeps the last data, with the error above it, when a refresh fails', async () => {
      const { list } = stub();
      show();
      await ready();
      list.mockRejectedValue(new Error('HTTP 502'));
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      expect(await screen.findByText('HTTP 502')).toBeTruthy();
      expect(screen.getByRole('table')).toBeTruthy();
    });
  });

  /*
   * The views link to each other (design, section 1). A link of the Overview or of Usage opens
   * this view in an order, and it can open one thread. The shell (AnalyticsView) hands the link over.
   */
  describe('a link from another view', () => {
    it('opens in the order of the link, and the reader can change the order after', async () => {
      const { list } = stub();
      show({ handoff: { id: 1, view: 'threads', threadSort: 'waited' } });
      await ready();
      expect(list).toHaveBeenCalledWith({ from: FROM, sort: 'waited', limit: 50 });
      expect(list).not.toHaveBeenCalledWith(expect.objectContaining({ sort: 'cost' }));
      expect(sortChip('Waited for you').getAttribute('aria-pressed')).toBe('true');
      expect(sortChip('Cost').getAttribute('aria-pressed')).toBe('false');
      fireEvent.click(sortChip('Turns'));
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'turns', limit: 50 }));
    });

    it('opens the detail of the thread of the link, and keeps the "Open the thread" control', async () => {
      const { list, detail } = stub();
      show({ handoff: { id: 1, view: 'threads', threadSort: 'cost', openThreadId: 't1' } });
      const box = await screen.findByTestId('thread-detail');
      expect(list).toHaveBeenCalledWith({ from: FROM, sort: 'cost', limit: 50 });
      expect(detail).toHaveBeenCalledWith('t1', { from: FROM });
      await within(box).findByText('THIS THREAD');
      expect(expanded('t1')).toBe('true');
      fireEvent.click(within(box).getByRole('button', { name: 'Open the thread' }));
      expect(navigate).toHaveBeenCalledWith({ view: 'workspace', projectId: 'p1', threadId: 't1' });
    });

    it('shows the thread of the link also when its row is not on the page of the list', async () => {
      const deep = { ...THREAD_ROWS[0], terminalId: 't99', label: 'Deep thread' };
      const { detail } = stub(threadsFixture(), threadFixture({ thread: deep }));
      show({ handoff: { id: 1, view: 'threads', openThreadId: 't99' } });
      const box = await screen.findByTestId('thread-detail');
      expect(detail).toHaveBeenCalledWith('t99', { from: FROM });
      expect(within(box).getByText('Deep thread')).toBeTruthy();
      await within(box).findByText('THIS THREAD');
      expect(thread('t99')).toBeNull();
      // A refresh of the list does not close it.
      act(() => { useAnalyticsFeed.setState({ rev: 1 }); });
      await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
      expect(screen.getByTestId('thread-detail')).toBeTruthy();
      // A pick of a row takes its place.
      detail.mockResolvedValue(threadFixture({ thread: THREAD_ROWS[1] }));
      fireEvent.click(thread('t2'));
      await waitFor(() => expect(detail).toHaveBeenLastCalledWith('t2', { from: FROM }));
      await waitFor(() => expect(within(screen.getByTestId('thread-detail')).getByText('Ops general')).toBeTruthy());
    });

    // Review D4: the daemon answers 200 with an empty row for a thread that has no turn in the range (core analytics/threads.ts).
    it('says so when the thread of the link has no turn in the range: the daemon answers with an empty row', async () => {
      const empty = { ...THREAD_ROWS[3], terminalId: 't99', label: 'Old work', costUsd: 0, costEstimatedUsd: 0, turns: 0, toolCalls: 0, workSeconds: 0,
        asked: 0, askedShare: 0, medianWaitSeconds: null, waits: 0, firstAt: null, lastAt: null };
      const { detail } = stub(threadsFixture(), threadFixture({ thread: empty, rangeShare: 0, models: [], coverage: { reported: 0, partial: 0, missing: 0, unsupported: 0 }, marks: [], marksTruncated: false }));
      show({ handoff: { id: 1, view: 'threads', openThreadId: 't99' } });
      const box = await screen.findByTestId('thread-detail');
      await waitFor(() => expect(detail).toHaveBeenCalledWith('t99', { from: FROM }));
      expect(await within(box).findByText('This thread has no turn in this range.')).toBeTruthy();
      expect(within(box).getByText('Old work')).toBeTruthy();
      // It is not an error, and there is nothing to draw: no marks, no legend, and no facts of zero.
      expect(screen.queryByTestId('thread-missing')).toBeNull();
      expect(within(box).queryByTestId('thread-marks')).toBeNull();
      expect(within(box).queryByTestId('thread-legend')).toBeNull();
      expect(within(box).queryByTestId('thread-note')).toBeNull();
      expect(within(box).queryByText('THIS THREAD')).toBeNull();
      // The thread itself can still be opened.
      expect(within(box).getByRole('button', { name: 'Open the thread' })).toBeTruthy();
    });

    it('says so when the request for the thread of the link is refused or fails', async () => {
      const { detail } = stub();
      detail.mockRejectedValue(new Error('no turns for this thread'));
      show({ handoff: { id: 1, view: 'threads', openThreadId: 't99' } });
      await ready();
      expect((await screen.findByTestId('thread-missing')).textContent).toBe('Thread unavailable: no turns for this thread');
      expect(screen.queryByTestId('thread-detail')).toBeNull();
    });

    it('a filter change closes the thread of the link when the list does not hold it', async () => {
      const deep = { ...THREAD_ROWS[0], terminalId: 't99', label: 'Deep thread' };
      const handoff = { id: 1, view: 'threads' as const, openThreadId: 't99' };
      stub(threadsFixture(), threadFixture({ thread: deep }));
      const view = show({ handoff });
      await screen.findByTestId('thread-detail');
      view.rerender(<ThreadsAnalytics from={FROM} projectId="p1" provider="" filtered handoff={handoff} />);
      await waitFor(() => expect(screen.queryByTestId('thread-detail')).toBeNull());
    });

    it('a new link while the view is open moves the order and the open thread', async () => {
      const { list, detail } = stub();
      const view = show({ handoff: { id: 1, view: 'threads', threadSort: 'waited' } });
      await ready();
      view.rerender(<ThreadsAnalytics from={FROM} projectId="" provider="" filtered={false} handoff={{ id: 2, view: 'threads', threadSort: 'turns', openThreadId: 't3' }} />);
      await waitFor(() => expect(list).toHaveBeenLastCalledWith({ from: FROM, sort: 'turns', limit: 50 }));
      await waitFor(() => expect(detail).toHaveBeenLastCalledWith('t3', { from: FROM }));
      expect(sortChip('Turns').getAttribute('aria-pressed')).toBe('true');
    });

    it('with no link the view opens in the order of the cost, with no thread open', async () => {
      const { list, detail } = stub();
      show({ handoff: null });
      await ready();
      expect(list).toHaveBeenCalledWith({ from: FROM, sort: 'cost', limit: 50 });
      expect(detail).not.toHaveBeenCalled();
    });
  });

  describe('the layout on a desktop', () => {
    it('has four tiles in a row', async () => {
      window.innerWidth = 1280;
      stub();
      show();
      await ready();
      expect(screen.getByTestId('threads-tiles').style.gridTemplateColumns).toBe('repeat(4, 1fr)');
    });
  });
});
