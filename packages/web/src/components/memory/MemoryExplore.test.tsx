import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryView } from './MemoryView';
import { api } from '../../api/client';
import { useMemory } from '../../stores/memory';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import { useMemoryExplore } from '../../stores/memoryExplore';
import { useEndless } from '../../stores/endless';
import { useNavigation } from '../../stores/navigation';
import * as clipboard from '../../lib/clipboard';
import type { MemoryLogEvent, MemoryLogHit, MemoryLogKind, MemoryRecentThread, MemoryRetrieval } from '../../api/types';

/** The desktop Memory tab, redesign 2026-12-10 (board "Results 2 riff B", "Ask riff A"). */

const NOW = Date.parse('2026-12-10T15:00:00Z');
const LAST = 80;
const ev = (ord: number, kind: MemoryLogKind = ord % 2 ? 'user' : 'assistant', extra: Partial<MemoryLogEvent> = {}): MemoryLogEvent => ({
  seq: ord, thread: 't1', ord, kind, tool: null, callId: null, error: false, cut: 0, text: `event ${ord}`, ref: null, at: '2026-12-02T10:00:00Z', ...extra,
});
const read = vi.fn(async (p: string, t: string, from: number, to: number) => {
  const events: MemoryLogEvent[] = [];
  for (let o = from; o <= Math.min(to, LAST); o++) events.push({ ...ev(o), thread: t, ...(o === 31 ? { kind: 'tool_call' as const, tool: 'Bash', text: '{"command":"npm test"}' } : {}) });
  return {
    project: { id: p, name: p === 'p2' ? 'Dispatch' : 'web-app' },
    thread: { id: t, name: t === 't9' ? 'Share relay' : 'Deploy thread', harness: 'claude-code', createdAt: null, firstAt: '2026-12-02T09:00:00Z', lastAt: '2026-12-02T11:00:00Z', events: LAST },
    events, truncated: false, next: null, last: LAST,
  };
});
const rt = (id: string, project: string, name: string, lastAt: string, harness = 'claude-code'): MemoryRecentThread => ({
  id, name, harness, createdAt: lastAt, firstAt: lastAt, lastAt, events: 12, project: { id: project, name: project === 'p2' ? 'Dispatch' : 'web-app' },
});
const hit = (thread: string, ord: number, kind: MemoryLogKind, snippet: string, extra: Partial<MemoryLogHit> = {}): MemoryLogHit => ({
  project: 'p2', projectName: 'Dispatch', seq: ord, thread, threadName: thread === 't9' ? 'Share relay' : 'Mac mini deploy', ord, kind, tool: null, at: '2026-12-02T10:00:00Z', snippet, ...extra,
});
const retrieval = (id: number, extra: Partial<MemoryRetrieval> = {}): MemoryRetrieval => ({
  id, at: '2026-12-10T14:58:00Z', tool: 'memory_search', query: 'restart daemon', resultCount: 2,
  thread: { terminalId: 'term1', name: 'Fix the relay', projectId: 'p2', projectName: 'Dispatch' },
  refs: [{ project: 'p2', projectName: 'Dispatch', thread: 't9', threadName: 'Share relay', from: 30, to: 30 }], ...extra,
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  useMemory.setState({ scopes: null, settings: null, scope: 'you', pages: null, notes: null, block: null, error: null, retrievals: null, retrievalsError: null });
  useMemoryBrowser.setState({ projects: null, selection: { kind: 'scope' }, threads: null, subagentThreads: 0, projectName: null, thread: null, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: null, kinds: 'all', hits: null, query: '', error: null, loading: false });
  useMemoryExplore.setState({ mode: 'search', query: '', project: null, saidBy: null, when: null, recent: null, recentMore: false, recentLoading: false, searched: null, hits: null, searching: false, cursor: -1, ask: { q: '', busy: false, result: null, error: null, about: null }, activeSource: null, error: null });
  vi.spyOn(api, 'memorySettings').mockResolvedValue({ enabled: true, paused: false, blockChars: 1000, projectsOff: [], available: true });
  vi.spyOn(api, 'memoryScopes').mockResolvedValue({ scopes: [{ scope: 'you', label: 'You', projectId: null, pages: 0, newNotes: 0, remembered: true, archived: false }] });
  vi.spyOn(api, 'memoryProviders').mockResolvedValue({ providers: [] });
  vi.spyOn(api, 'memoryPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'memoryNotes').mockResolvedValue({ notes: [] });
  vi.spyOn(api, 'memoryBlock').mockResolvedValue({ text: '', chars: 0, cap: 1000 });
  vi.spyOn(api, 'memoryEntries').mockResolvedValue({ entries: [] });
  vi.spyOn(api, 'memoryLogProjects').mockResolvedValue({ projects: [
    { id: 'p1', name: 'web-app', threads: 2, events: 130, since: null, last: null, remembered: true, bytes: 1000, oldest: null, toolResultShare: 0 },
    { id: 'p2', name: 'Dispatch', threads: 7, events: 900, since: null, last: null, remembered: true, bytes: 1000, oldest: null, toolResultShare: 0 },
  ] });
  vi.spyOn(api, 'memoryRecent').mockImplementation(async (o = {}) => (o.before
    ? { threads: [rt('t5', 'p1', 'Old thread', '2026-11-20T10:00:00Z')], more: false }
    : { threads: [rt('t9', 'p2', 'Share relay', '2026-12-10T12:00:00Z'), rt('t2', 'p1', 'Deploy thread', '2026-12-09T12:00:00Z', 'codex'), rt('t3', 'p1', 'Earlier', '2026-12-01T12:00:00Z')], more: true }));
  vi.spyOn(api, 'memoryLogThreads').mockResolvedValue({ project: { id: 'p1', name: 'web-app' }, more: 0, subagentThreads: 0, threads: [
    { id: 't2', name: 'Deploy thread', harness: 'codex', createdAt: null, firstAt: '2026-12-09T12:00:00Z', lastAt: '2026-12-09T12:00:00Z', events: 12 },
  ] });
  vi.spyOn(api, 'memoryRetrievals').mockResolvedValue({ items: [
    retrieval(2),
    retrieval(1, { tool: 'memory_search', query: 'mini backup', resultCount: 0, refs: [], at: '2026-12-10T13:00:00Z' }),
    retrieval(0, { tool: 'memory_read_log', query: null, resultCount: 1, at: '2026-12-10T12:00:00Z' }),
  ], week: { lookups: 31, threads: 9, empty: 4 } });
  read.mockClear();
  vi.spyOn(api, 'memoryLogRead').mockImplementation(read);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the left column', () => {
  it('is the Threads column: an aside with the shared filter row and the Search | Ask segment inside the field', async () => {
    render(<MemoryView />);
    const aside = await screen.findByRole('complementary', { name: 'Memory' });
    const row = within(aside).getByTestId('memory-search-row');
    const field = within(row).getByTestId('filterbar-field');
    const mode = within(field).getByRole('radiogroup', { name: 'Mode' });
    expect(within(mode).getByRole('radio', { name: 'Search' })).toHaveAttribute('aria-checked', 'true');
    expect(within(row).getByRole('button', { name: 'Filters' })).toBeTruthy();
    // No scopes, pages, notes or switches on the desktop tab any more: they live in Settings › Memory.
    expect(screen.queryByRole('switch', { name: 'Pause' })).toBeNull();
    expect(screen.queryByText('PAGES AND NOTES')).toBeNull();
  });

  it('with no query lists the stored threads, newest first, under day headers; Load more pages with `before`', async () => {
    render(<MemoryView />);
    const first = await screen.findByTestId('memory-recent-p2-t9');
    expect(first).toHaveTextContent('Share relay');
    expect(first).toHaveTextContent('Dispatch · claude-code');
    expect(screen.getByTestId('memory-recent-p1-t2')).toHaveTextContent('web-app · codex');
    const days = screen.getAllByTestId('memory-day').map((d) => d.textContent);
    expect(days.slice(0, 2)).toEqual(['Today', 'Yesterday']);
    expect(days).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Load older threads' }));
    // The cursor is the last row: its time by the server's key (lastAt ?? createdAt), its project and thread (ties).
    await waitFor(() => expect(api.memoryRecent).toHaveBeenLastCalledWith({ limit: 50, before: '2026-12-01T12:00:00Z', beforeProject: 'p1', beforeThread: 't3' }));
    expect(await screen.findByTestId('memory-recent-p1-t5')).toHaveTextContent('Old thread');
    expect(screen.queryByRole('button', { name: 'Load older threads' })).toBeNull();
  });

  it('Load more uses the server\'s sort key: lastAt ?? createdAt (not firstAt); a last row with no time still pages', async () => {
    const noLast = { ...rt('t3', 'p1', 'Earlier', '2026-12-01T12:00:00Z'), lastAt: null, firstAt: '2026-12-01T13:00:00Z', createdAt: '2026-12-01T11:00:00Z' };
    vi.mocked(api.memoryRecent).mockResolvedValueOnce({ threads: [rt('t9', 'p2', 'Share relay', '2026-12-10T12:00:00Z'), noLast], more: true });
    render(<MemoryView />);
    await screen.findByTestId('memory-recent-p1-t3');
    fireEvent.click(screen.getByRole('button', { name: 'Load older threads' }));
    await waitFor(() => expect(api.memoryRecent).toHaveBeenLastCalledWith({ limit: 50, before: '2026-12-01T11:00:00Z', beforeProject: 'p1', beforeThread: 't3' }));
    act(() => useMemoryExplore.setState({ recent: [{ ...noLast, createdAt: null, firstAt: null }], recentMore: true, recentLoading: false }));
    await act(async () => { await useMemoryExplore.getState().loadMoreRecent(); });
    expect(api.memoryRecent).toHaveBeenLastCalledWith({ limit: 50, before: null, beforeProject: 'p1', beforeThread: 't3' });
  });

  it('a stored thread opens in the reader from its start', async () => {
    render(<MemoryView />);
    fireEvent.click(await screen.findByTestId('memory-recent-p2-t9'));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 't9', 1, 50));
    expect(await screen.findByRole('heading', { name: 'Share relay' })).toBeTruthy();
  });

  it('Search: hits group under their thread; each passage shows its snippet with the match marked', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [
      hit('t9', 30, 'user', 'dont do a \u0002reboot\u0003 of the daemon'),
      hit('t7', 4, 'assistant', 'never \u0002restart\u0003 it overnight', { threadName: 'Mac mini deploy', at: '2026-11-14T10:00:00Z' }),
      hit('t9', 12, 'tool_result', 'local \u0002restarts\u0003 ok'),
    ] });
    render(<MemoryView />);
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'restart' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await waitFor(() => expect(api.memorySearchLog).toHaveBeenCalledWith('restart', null, 60));
    const groups = await screen.findAllByTestId('memory-hit-group');
    expect(groups).toHaveLength(2);
    expect(groups[0]).toHaveTextContent('Share relay');
    const passages = within(groups[0]).getAllByTestId('memory-passage');
    // In a thread, the passages go in their order in the thread.
    expect(passages[0]).toHaveTextContent('local restarts ok');
    expect(within(passages[1]).getByText('reboot').tagName).toBe('MARK');
  });

  it('Said by and When filter the passages; applied filters show as pills', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [
      hit('t9', 30, 'user', 'mine', { at: '2026-12-09T10:00:00Z' }),
      hit('t9', 31, 'assistant', 'theirs', { at: '2026-12-09T10:00:00Z' }),
      hit('t7', 4, 'user', 'old one', { at: '2026-10-01T10:00:00Z' }),
    ] });
    render(<MemoryView />);
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'x' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await waitFor(() => expect(screen.getAllByTestId('memory-passage')).toHaveLength(3));
    act(() => useMemoryExplore.getState().setSaidBy('you'));
    expect(screen.getAllByTestId('memory-passage').map((p) => p.textContent)).toEqual([expect.stringContaining('mine'), expect.stringContaining('old one')]);
    act(() => useMemoryExplore.getState().setWhen('7d'));
    expect(screen.getAllByTestId('memory-passage')).toHaveLength(1);
    const pills = screen.getByTestId('applied-filters');
    expect(pills).toHaveTextContent('Said by');
    expect(pills).toHaveTextContent('When');
  });

  it('the Project filter lists that log\'s threads and scopes the search', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [] });
    render(<MemoryView />);
    await screen.findByTestId('memory-recent-p2-t9');
    act(() => useMemoryExplore.getState().setProject('p1'));
    await waitFor(() => expect(api.memoryLogThreads).toHaveBeenCalledWith('p1'));
    expect(await screen.findByTestId('memory-recent-p1-t2')).toBeTruthy();
    expect(screen.queryByTestId('memory-recent-p2-t9')).toBeNull();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'deploy' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await waitFor(() => expect(api.memorySearchLog).toHaveBeenCalledWith('deploy', 'p1', 60));
    expect(await screen.findByText(/Nothing found/)).toBeTruthy();
  });

  it('the arrow keys move between passages and Enter opens the passage in the reader', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [hit('t9', 30, 'user', 'one'), hit('t9', 40, 'user', 'two')] });
    render(<MemoryView />);
    const box = await screen.findByRole('searchbox');
    fireEvent.change(box, { target: { value: 'x' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await screen.findAllByTestId('memory-passage');
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(screen.getAllByTestId('memory-passage')[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box, { key: 'ArrowUp' });
    expect(screen.getAllByTestId('memory-passage')[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(box, { key: 'Enter' });
    // About 5 events before the passage and 10 after it.
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 't9', 25, 40));
  });

  it('Enter before the pause ends with new text searches the new text now; it does not open a hit of the old query', async () => {
    const search = vi.spyOn(api, 'memorySearchLog').mockImplementation(async (q: string) => ({ results: [hit('t9', q === 'old' ? 30 : 60, 'user', q)] }));
    render(<MemoryView />);
    const box = await screen.findByRole('searchbox');
    fireEvent.change(box, { target: { value: 'old' } });
    await act(async () => { vi.advanceTimersByTime(300); });
    await screen.findAllByTestId('memory-passage');
    fireEvent.change(box, { target: { value: 'new' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(search).toHaveBeenLastCalledWith('new', null, 60));
    expect(read).not.toHaveBeenCalled();
    await waitFor(() => expect(useMemoryExplore.getState().searched).toBe('new'));
    // The pause ends: no second search of the same text.
    await act(async () => { vi.advanceTimersByTime(300); });
    expect(search.mock.calls.filter((c) => c[0] === 'new')).toHaveLength(1);
  });
});

describe('the reader', () => {
  const openPassage = async () => {
    render(<MemoryView />);
    await screen.findByTestId('memory-recent-p2-t9');
    await act(async () => { await useMemoryBrowser.getState().openPassage({ project: 'p2', thread: 't9', from: 30, to: 30 }); });
    return screen.findByTestId('memory-reader');
  };

  it('shows the thread, its meta line, the passage lit with context around it', async () => {
    const reader = await openPassage();
    expect(read).toHaveBeenCalledWith('p2', 't9', 25, 40);
    expect(within(reader).getByRole('heading', { name: 'Share relay' })).toBeTruthy();
    expect(within(reader).getByTestId('memory-reader-meta')).toHaveTextContent('Dispatch · claude-code');
    expect(within(reader).getByTestId('memory-reader-meta')).toHaveTextContent('events 25–40');
    const lit = reader.querySelector('[data-ord="30"]') as HTMLElement;
    expect(lit.dataset.lit).toBe('true');
    // A tint only: no rail, no inset shadow (lib/noLeftRails.test.ts).
    expect(lit.style.boxShadow).toBe('');
    expect(lit.style.borderLeft).toBe('');
    expect((reader.querySelector('[data-ord="29"]') as HTMLElement).dataset.lit).toBeUndefined();
    // A tool call is one compact line.
    expect(reader.querySelector('[data-ord="31"]')).toHaveTextContent('Bash');
  });

  it('shows 20 earlier and 20 later events', async () => {
    const reader = await openPassage();
    fireEvent.click(within(reader).getByRole('button', { name: 'Show 20 earlier events' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p2', 't9', 5, 24));
    fireEvent.click(within(reader).getByRole('button', { name: 'Show 20 later events' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p2', 't9', 41, 60));
  });

  it('Copy cite copies the cite address; Open thread opens the thread', async () => {
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue();
    const nav = vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    const reader = await openPassage();
    fireEvent.click(within(reader).getByRole('button', { name: 'Copy cite' }));
    expect(copy).toHaveBeenCalledWith('/memory/p2/t9/30-30');
    fireEvent.click(within(reader).getByRole('button', { name: 'Open thread' }));
    expect(nav).toHaveBeenCalledWith({ view: 'workspace', projectId: 'p2', threadId: 't9' });
  });

  it('"Ask about this thread" asks about this thread only', async () => {
    const ask = vi.spyOn(api, 'memoryAsk').mockResolvedValue({ answer: 'It was relayed [1].', sources: [], model: 'sonnet', accountId: null, ms: 900 });
    const reader = await openPassage();
    const box = within(reader).getByRole('textbox', { name: 'Ask about this thread' });
    fireEvent.change(box, { target: { value: 'what broke?' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => expect(ask).toHaveBeenCalledWith({ q: 'what broke?', project: null, thread: { project: 'p2', thread: 't9' } }));
    expect(await screen.findByTestId('memory-answer')).toHaveTextContent('It was relayed');
  });

  it('a cite link from Chat opens the reader at the cited range', async () => {
    vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    render(<MemoryView />);
    await act(async () => { await useMemoryBrowser.getState().openCite({ project: 'p2', thread: 't9', from: 12, to: 13 }); });
    const reader = await screen.findByTestId('memory-reader');
    await waitFor(() => expect((reader.querySelector('[data-ord="13"]') as HTMLElement)?.dataset.lit).toBe('true'));
  });
});

describe('Recently retrieved (nothing open)', () => {
  it('lists the lookups threads made, what each got, "Found nothing" when empty, and the week', async () => {
    render(<MemoryView />);
    const box = await screen.findByTestId('memory-retrievals');
    await waitFor(() => expect(within(box).getAllByTestId('memory-retrieval')).toHaveLength(3));
    const rows = within(box).getAllByTestId('memory-retrieval');
    expect(rows[0]).toHaveTextContent('Fix the relay searched “restart daemon”');
    expect(rows[1]).toHaveTextContent('Found nothing');
    expect(rows[2]).toHaveTextContent('Fix the relay read Share relay');
    expect(screen.getByTestId('memory-retrievals-week')).toHaveTextContent('31 lookups by 9 threads this week, 4 found nothing');
    fireEvent.click(within(rows[0]).getByRole('button', { name: /Share relay/ }));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 't9', 25, 40));
  });

  it('a `memory:retrieval` event puts the new lookup on top', async () => {
    render(<MemoryView />);
    const box = await screen.findByTestId('memory-retrievals');
    await waitFor(() => expect(within(box).getAllByTestId('memory-retrieval')).toHaveLength(3));
    act(() => useMemory.getState().applyEvent({ type: 'memory:retrieval', retrieval: retrieval(9, { query: 'brand new' }) }));
    expect(within(box).getAllByTestId('memory-retrieval')[0]).toHaveTextContent('brand new');
    // The same event twice adds it once.
    act(() => useMemory.getState().applyEvent({ type: 'memory:retrieval', retrieval: retrieval(9, { query: 'brand new' }) }));
    expect(within(box).getAllByTestId('memory-retrieval')).toHaveLength(4);
  });
});

describe('Ask', () => {
  const answer = {
    answer: 'Do not restart the daemon while threads run [1]. Wait for "restart" [2].',
    sources: [
      { n: 1, project: 'p2', projectName: 'Dispatch', thread: 't9', threadName: 'Share relay', from: 30, to: 30, quote: 'dont do a reboot' },
      { n: 2, project: 'p1', projectName: 'web-app', thread: 't2', threadName: 'Deploy thread', from: 12, to: 14, quote: 'wait for me' },
    ],
    model: 'claude-sonnet-5-5', accountId: 'work', ms: 4200,
  };

  it('Enter in Ask sends the question with the project filter; the answer shows with numbered cites and its sources', async () => {
    let done: (v: typeof answer) => void = () => {};
    const ask = vi.spyOn(api, 'memoryAsk').mockImplementation(() => new Promise((r) => { done = r; }));
    render(<MemoryView />);
    await screen.findByTestId('memory-recent-p2-t9');
    act(() => useMemoryExplore.getState().setProject('p2'));
    fireEvent.click(screen.getByRole('radio', { name: 'Ask' }));
    expect(screen.getByTestId('filterbar-field').style.border).toContain('var(--color-accent)');
    const box = screen.getByRole('searchbox');
    fireEvent.change(box, { target: { value: 'What is my rule about restarts?' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText(/Reading your threads/)).toBeTruthy();
    await waitFor(() => expect(ask).toHaveBeenCalledWith({ q: 'What is my rule about restarts?', project: 'p2', thread: null }));
    await act(async () => { done(answer); });
    const a = await screen.findByTestId('memory-answer');
    expect(a).toHaveTextContent('Do not restart the daemon');
    expect(within(a).getByRole('link', { name: '1' })).toBeTruthy();
    expect(screen.getByTestId('memory-answer-meta')).toHaveTextContent('2 sources');
    expect(screen.getByTestId('memory-answer-meta')).toHaveTextContent('Sonnet');
    expect(screen.getByTestId('memory-source-1')).toHaveTextContent('Share relay');
    expect(screen.getByTestId('memory-source-2')).toHaveTextContent('Deploy thread');
  });

  it('a cite chip or a source opens that source in the reader under the answer', async () => {
    vi.spyOn(api, 'memoryAsk').mockResolvedValue(answer);
    render(<MemoryView />);
    await act(async () => { await useMemoryExplore.getState().askNow('rule?'); });
    fireEvent.click(within(await screen.findByTestId('memory-answer')).getByRole('link', { name: '2' }));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p1', 't2', 7, 24));
    expect(screen.getByTestId('memory-source-2')).toHaveAttribute('aria-current', 'true');
    fireEvent.click(screen.getByTestId('memory-source-1'));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p2', 't9', 25, 40));
    expect(await screen.findByTestId('memory-reader')).toBeTruthy();
    expect(screen.getByTestId('memory-answer')).toBeTruthy();
  });

  it('a new question closes the reader; the reader opens again from the answer\'s cites', async () => {
    vi.spyOn(api, 'memoryAsk').mockResolvedValue(answer);
    render(<MemoryView />);
    await act(async () => { await useMemoryBrowser.getState().openPassage({ project: 'p2', thread: 't9', from: 30, to: 30 }); });
    expect(await screen.findByTestId('memory-reader')).toBeTruthy();
    await act(async () => { await useMemoryExplore.getState().askNow('rule?'); });
    expect(await screen.findByTestId('memory-answer')).toBeTruthy();
    expect(screen.queryByTestId('memory-reader')).toBeNull();
    expect(screen.getByText(/Click a cite to read its source here/)).toBeTruthy();
  });

  it('says what went wrong, and keeps "Continue in Chat"', async () => {
    vi.spyOn(api, 'memoryAsk').mockRejectedValue(new Error('POST /api/memory/ask failed: 504'));
    const send = vi.spyOn(useEndless.getState(), 'send').mockResolvedValue();
    const nav = vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    render(<MemoryView />);
    await act(async () => { await useMemoryExplore.getState().askNow('why?'); });
    expect(await screen.findByRole('alert')).toHaveTextContent('took too long');
    fireEvent.click(screen.getByRole('button', { name: 'Continue in Chat' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('Ask my memory (all projects): why?', null, [], [], { purpose: 'memory' }));
    expect(nav).toHaveBeenCalledWith({ view: 'chat' });
  });
});
