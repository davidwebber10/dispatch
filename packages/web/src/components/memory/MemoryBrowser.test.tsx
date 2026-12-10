import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryView } from './MemoryView';
import { askText } from './MemoryBrowser';
import { Markdown } from '../Markdown';
import { api } from '../../api/client';
import { useMemory } from '../../stores/memory';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import { useEndless } from '../../stores/endless';
import { useNavigation } from '../../stores/navigation';
import { classifyLink } from '../../lib/docLinks';
import { pickOption } from '../../test/select';
import type { MemoryLogEvent, MemoryLogKind, MemoryLogThread } from '../../api/types';
import { MemoryScopePanel } from './MemoryScopePanel';
import { formatBytes } from './MemoryBrowser';

/** The memory browser and "Ask your memory" (spec 2026-11-17-memory-design.md, 5.2 and 5.5). */

const LAST = 120;
const ev = (ord: number, kind: MemoryLogKind = 'user', extra: Partial<MemoryLogEvent> = {}): MemoryLogEvent => ({
  seq: ord, thread: 't1', ord, kind, tool: null, callId: null, error: false, cut: 0, text: `event ${ord}`, ref: null, at: '2026-12-01T10:00:00Z', ...extra,
});
/** Thread t1 has events 1..120; the first four show each kind. */
function eventAt(ord: number): MemoryLogEvent {
  if (ord === 1) return ev(1, 'user', { text: 'Deploy the staging build.' });
  if (ord === 2) return ev(2, 'assistant', { text: 'I will run the **deploy** script.' });
  // The tool call that started a subagent names the subagent's own log thread.
  if (ord === 3) return ev(3, 'tool_call', { tool: 'Bash', callId: 'c3', subagent: 't1~a1', text: '{"command":"npm run deploy"}' });
  if (ord === 4) return ev(4, 'tool_result', { tool: 'Bash', text: Array.from({ length: 40 }, (_, k) => `line ${k}`).join('\n'), cut: 5000 });
  return ev(ord, ord % 2 ? 'user' : 'assistant');
}
const THREAD_META: Record<string, MemoryLogThread> = {
  t1: { id: 't1', name: 'Deploy thread', harness: 'claude-code', createdAt: null, firstAt: null, lastAt: null, events: LAST },
  't1~a1': { id: 't1~a1', name: 'Explore the deploy script', harness: 'claude-code', createdAt: null, firstAt: null, lastAt: null, events: LAST, parent: { thread: 't1', call: 'c3' } },
  chat: { id: 'chat', name: 'Chat', harness: 'chat', createdAt: null, firstAt: null, lastAt: null, events: LAST },
};
const read = vi.fn(async (p: string, t: string, from: number, to: number) => {
  const events: MemoryLogEvent[] = [];
  for (let o = from; o <= Math.min(to, LAST); o++) events.push({ ...eventAt(o), thread: t });
  return { project: { id: p, name: p === 'chat' ? 'Chat' : 'web-app' }, thread: THREAD_META[t], events, truncated: false, next: null, last: LAST };
});

beforeEach(() => {
  useMemory.setState({ scopes: null, settings: null, scope: 'you', pages: null, notes: null, block: null, error: null });
  useMemoryBrowser.setState({ projects: null, selection: { kind: 'scope' }, threads: null, subagentThreads: 0, projectName: null, thread: null, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: null, kinds: 'all', hits: null, query: '', error: null, loading: false });
  vi.spyOn(api, 'memorySettings').mockResolvedValue({ enabled: true, paused: false, blockChars: 1000, projectsOff: [], available: true });
  vi.spyOn(api, 'memoryScopes').mockResolvedValue({ scopes: [{ scope: 'you', label: 'You', projectId: null, pages: 0, newNotes: 0, remembered: true, archived: false }] });
  vi.spyOn(api, 'memoryProviders').mockResolvedValue({ providers: [] });
  vi.spyOn(api, 'memoryPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'memoryNotes').mockResolvedValue({ notes: [] });
  vi.spyOn(api, 'memoryBlock').mockResolvedValue({ text: '', chars: 0, cap: 1000 });
  vi.spyOn(api, 'memoryEntries').mockResolvedValue({ entries: [] });
  vi.spyOn(api, 'memoryLogProjects').mockResolvedValue({ projects: [
    { id: 'chat', name: 'Chat', threads: 1, events: 42, since: '2026-11-20T12:00:00Z', last: '2026-12-02T12:00:00Z', remembered: true, bytes: 18_000, oldest: '2026-11-20T12:00:00Z', toolResultShare: 0.1, chat: true },
    { id: 'p1', name: 'web-app', threads: 2, events: 130, since: '2026-11-01T12:00:00Z', last: '2026-12-01T10:00:00Z', remembered: true, bytes: 1_258_291, oldest: '2026-11-01T12:00:00Z', toolResultShare: 0.62 },
  ] });
  vi.spyOn(api, 'memoryLogThreads').mockResolvedValue({ project: { id: 'p1', name: 'web-app' }, more: 0, subagentThreads: 0, threads: [
    { id: 't1', name: 'Deploy thread', harness: 'claude-code', createdAt: null, firstAt: '2026-11-30T09:00:00Z', lastAt: '2026-12-01T10:00:00Z', events: LAST },
    { id: 't2', name: 'Gone thread', harness: 'codex', createdAt: null, firstAt: '2026-11-02T09:00:00Z', lastAt: '2026-11-02T09:30:00Z', events: 10 },
  ] });
  read.mockClear();
  vi.spyOn(api, 'memoryLogRead').mockImplementation(read);
});
afterEach(() => { vi.restoreAllMocks(); });

const openThread = async () => {
  render(<MemoryView />);
  fireEvent.click(await screen.findByTestId('log-project-p1'));
  fireEvent.click(await screen.findByTestId('memory-thread-t1'));
  await waitFor(() => expect(screen.getAllByTestId('memory-event').length).toBeGreaterThan(0));
};

describe('the memory browser', () => {
  it('lists the projects that have a log, then a project\'s threads with harness, dates and events', async () => {
    render(<MemoryView />);
    const p = await screen.findByTestId('log-project-p1');
    expect(p).toHaveTextContent('web-app');
    expect(p).toHaveTextContent('2 threads · 130 ev');
    fireEvent.click(p);
    const t1 = await screen.findByTestId('memory-thread-t1');
    expect(t1).toHaveTextContent('Deploy thread');
    expect(t1).toHaveTextContent('claude-code');
    expect(t1).toHaveTextContent('120 events');
    expect(screen.getByTestId('memory-thread-t2')).toHaveTextContent('Gone thread');
    expect(api.memoryLogThreads).toHaveBeenCalledWith('p1');
  });

  it('shows a thread\'s events in order, each by its kind: words, a tool call with its input, a long result collapsed with its cut marker', async () => {
    await openThread();
    expect(read).toHaveBeenCalledWith('p1', 't1', 1, 50);
    const rows = screen.getAllByTestId('memory-event');
    expect(rows.slice(0, 4).map((r) => r.dataset.kind)).toEqual(['user', 'assistant', 'tool_call', 'tool_result']);
    expect(rows[0]).toHaveTextContent('Deploy the staging build.');
    expect(within(rows[1]).getByText('deploy').tagName).toBe('STRONG');
    expect(rows[2]).toHaveTextContent('Tool call · Bash');
    expect(rows[2]).toHaveTextContent('"command": "npm run deploy"');
    expect(rows[3]).toHaveTextContent('Tool result · Bash');
    expect(rows[3]).not.toHaveTextContent('line 39');
    expect(within(rows[3]).getByTestId('memory-cut')).toHaveTextContent('cut 5,000');
    fireEvent.click(within(rows[3]).getByRole('button', { name: /Show all/ }));
    expect(rows[3]).toHaveTextContent('line 39');
    expect(screen.getByTestId('memory-events')).toHaveTextContent('claude-code · #1–#50 of 120');
  });

  it('pages through the thread by event number: newer, then older from a later start', async () => {
    await openThread();
    expect(screen.queryByRole('button', { name: 'Older events' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Newer events' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p1', 't1', 51, 100));
    await waitFor(() => expect(screen.getAllByTestId('memory-event')).toHaveLength(100));
    await useMemoryBrowser.getState().selectThread('t1', { from: 90, to: 92 });
    expect(read).toHaveBeenLastCalledWith('p1', 't1', 85, 134);
    fireEvent.click(await screen.findByRole('button', { name: 'Older events' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p1', 't1', 35, 84));
  });

  it('filters the events by kind', async () => {
    await openThread();
    fireEvent.click(screen.getByRole('button', { name: 'Tool calls' }));
    const rows = screen.getAllByTestId('memory-event');
    expect(rows).toHaveLength(1);
    expect(rows[0].dataset.kind).toBe('tool_call');
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getAllByTestId('memory-event')).toHaveLength(50);
  });

  it('searches the project\'s log; a hit opens its thread at that event, highlighted', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [
      { project: 'p1', seq: 9, thread: 't1', threadName: 'Deploy thread', ord: 30, kind: 'user', tool: null, at: null, snippet: 'the \u0002staging\u0003 build' },
    ] });
    render(<MemoryView />);
    fireEvent.click(await screen.findByTestId('log-project-p1'));
    await screen.findByTestId('memory-thread-t1');
    fireEvent.change(screen.getByPlaceholderText("Search this project's log"), { target: { value: 'staging' } });
    const hit = await screen.findByTestId('memory-hit');
    expect(api.memorySearchLog).toHaveBeenCalledWith('staging', 'p1');
    fireEvent.click(hit);
    await waitFor(() => expect(read).toHaveBeenCalledWith('p1', 't1', 25, 74));
    await waitFor(() => expect(document.querySelector('[data-ord="30"]')?.getAttribute('data-lit')).toBe('true'));
    expect(document.querySelector('[data-ord="31"]')?.getAttribute('data-lit')).toBeNull();
  });
});

describe('cites: a link in a Chat answer opens the browser at its events', () => {
  it('classifies /memory/<project>/<thread>/<from>-<to> as a memory cite, and nothing else as one', () => {
    expect(classifyLink('/memory/p1/t1/12-18', { project: null, projects: [] })).toEqual({ kind: 'memory', project: 'p1', thread: 't1', from: 12, to: 18 });
    expect(classifyLink('/memory/p1/t1/7', { project: null, projects: [] })).toEqual({ kind: 'memory', project: 'p1', thread: 't1', from: 7, to: 7 });
    expect(classifyLink('http://localhost:3456/memory/p%201/t1/3-4', { project: null, projects: [] })).toMatchObject({ kind: 'memory', project: 'p 1' });
    expect(classifyLink('/memory/p1/t1/9-3', { project: null, projects: [] }).kind).toBe('none');
    expect(classifyLink('https://example.com/memory/p1/t1/3-4', { project: null, projects: [] }).kind).toBe('web');
    expect(classifyLink('/memory', { project: null, projects: [] }).kind).toBe('none');
  });

  it('a click on a cite in Markdown selects the project and thread, loads the range with its lead, and highlights it', async () => {
    const nav = vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    // An earlier filter and search in the browser do not hide the cited range.
    useMemoryBrowser.setState({ kinds: 'tool_call', query: 'old', hits: [] });
    render(<Markdown source={'Deployed on Monday [web-app · Deploy thread · #12–#13](/memory/p1/t1/12-13).'} />);
    fireEvent.click(screen.getByRole('link', { name: 'web-app · Deploy thread · #12–#13' }));
    await waitFor(() => expect(nav).toHaveBeenCalledWith({ view: 'memory', cite: { project: 'p1', thread: 't1', from: 12, to: 13 } }));
    await waitFor(() => expect(read).toHaveBeenCalledWith('p1', 't1', 7, 56));
    const s = useMemoryBrowser.getState();
    expect(s.selection).toEqual({ kind: 'log', project: 'p1' });
    expect(s.thread).toBe('t1');
    expect(s.highlight).toEqual({ from: 12, to: 13 });
    expect(s.kinds).toBe('all');
    expect(s.query).toBe('');
    expect(s.hits).toBeNull();
  });
});

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

describe('the size readout', () => {
  it('formats bytes in KB, MB and GB with one decimal', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(900)).toBe('900 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1_258_291)).toBe('1.2 MB');
    expect(formatBytes(3 * 1024 ** 3)).toBe('3.0 GB');
  });

  it('each project of Past threads shows its size on disk, its events and its oldest event', async () => {
    render(<MemoryView />);
    const p = await screen.findByTestId('log-project-p1');
    expect(p).toHaveTextContent('2 threads · 130 ev');
    expect(p).toHaveTextContent('1.2 MB');
    expect(p).toHaveTextContent(`since ${day('2026-11-01T12:00:00Z')}`);
  });

  it('the open project\'s header gives the size, the events, the oldest event and the share of tool results', async () => {
    render(<MemoryView />);
    fireEvent.click(await screen.findByTestId('log-project-p1'));
    const size = await screen.findByTestId('memory-log-size');
    expect(size).toHaveTextContent('1.2 MB');
    expect(size).toHaveTextContent('130 events');
    expect(size).toHaveTextContent(`since ${day('2026-11-01T12:00:00Z')}`);
    expect(size).toHaveTextContent('62% tool results');
  });
});

describe('the Chat entry: Chat\'s own conversation, read in place', () => {
  it('is first under Past threads, named Chat, and says it is stored in Chat instead of a disk size', async () => {
    render(<MemoryView />);
    await screen.findByTestId('log-project-p1');
    const rows = screen.getAllByTestId(/^log-project-/);
    expect(rows[0]).toBe(screen.getByTestId('log-project-chat'));
    expect(rows[0]).toHaveTextContent('Chat');
    expect(rows[0]).toHaveTextContent('in Chat');
    expect(rows[0]).not.toHaveTextContent('KB');
    fireEvent.click(rows[0]);
    const size = await screen.findByTestId('memory-log-size');
    expect(size).toHaveTextContent('in Chat, no extra file');
    expect(size).not.toHaveTextContent('KB');
  });

  it('its one thread opens like any thread', async () => {
    vi.spyOn(api, 'memoryLogThreads').mockResolvedValue({ project: { id: 'chat', name: 'Chat' }, more: 0, subagentThreads: 0, threads: [THREAD_META.chat] });
    render(<MemoryView />);
    fireEvent.click(await screen.findByTestId('log-project-chat'));
    fireEvent.click(await screen.findByTestId('memory-thread-chat'));
    await waitFor(() => expect(read).toHaveBeenCalledWith('chat', 'chat', 1, 50));
    expect(screen.getAllByTestId('memory-event').length).toBe(50);
  });

  it('has no "Forget this project\'s log": the flag decides, and a project log keeps it', async () => {
    const scopes = [
      { scope: 'project:chat', label: 'Chat', projectId: 'chat', pages: 0, newNotes: 0, remembered: true, archived: false },
      { scope: 'project:p1', label: 'web-app', projectId: 'p1', pages: 0, newNotes: 0, remembered: true, archived: false },
    ];
    const settings = { enabled: true, paused: false, blockChars: 1000, projectsOff: [], available: true };
    useMemoryBrowser.setState({ projects: (await api.memoryLogProjects()).projects });
    useMemory.setState({ scopes, settings, scope: 'project:chat', pages: [], notes: [], block: null, providers: null, entries: null });
    const { unmount } = render(<MemoryScopePanel />);
    expect(screen.queryByRole('button', { name: "Forget this project's log" })).toBeNull();
    unmount();
    useMemory.setState({ scope: 'project:p1' });
    render(<MemoryScopePanel />);
    expect(screen.getByRole('button', { name: "Forget this project's log" })).toBeTruthy();
  });

  it('a question about Chat names Chat\'s memory and no Chat project', async () => {
    const send = vi.spyOn(useEndless.getState(), 'send').mockResolvedValue();
    vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    render(<MemoryView />);
    await screen.findByTestId('log-project-p1');
    pickOption('Projects to ask', 'Chat');
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask your memory' }), { target: { value: 'What did I ask yesterday?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask in Chat' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('Ask my memory (Chat): What did I ask yesterday?', null, [], [], { purpose: 'memory' }));
  });

  it('a cite of the Chat scope opens Chat\'s thread at the range', async () => {
    expect(classifyLink('/memory/chat/chat/3-5', { project: null, projects: [] })).toEqual({ kind: 'memory', project: 'chat', thread: 'chat', from: 3, to: 5 });
    expect(classifyLink('/memory/p1/t1~a1/2', { project: null, projects: [] })).toEqual({ kind: 'memory', project: 'p1', thread: 't1~a1', from: 2, to: 2 });
    vi.spyOn(api, 'memoryLogThreads').mockResolvedValue({ project: { id: 'chat', name: 'Chat' }, more: 0, subagentThreads: 0, threads: [THREAD_META.chat] });
    render(<MemoryView />);
    await useMemoryBrowser.getState().showCite({ project: 'chat', thread: 'chat', from: 3, to: 5 });
    expect(read).toHaveBeenLastCalledWith('chat', 'chat', 1, 50);
    const s = useMemoryBrowser.getState();
    expect(s.selection).toEqual({ kind: 'log', project: 'chat' });
    expect(s.highlight).toEqual({ from: 3, to: 5 });
    await waitFor(() => expect(document.querySelector('[data-ord="5"]')?.getAttribute('data-lit')).toBe('true'));
  });
});

describe('subagents: their turns are threads of their own', () => {
  it('a tool call that started a subagent opens the subagent\'s thread; Back returns to the call', async () => {
    await openThread();
    const call = screen.getAllByTestId('memory-event')[2];
    expect(within(screen.getAllByTestId('memory-event')[0]).queryByRole('button', { name: 'Open subagent' })).toBeNull();
    fireEvent.click(within(call).getByRole('button', { name: 'Open subagent' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p1', 't1~a1', 1, 50));
    const pane = screen.getByTestId('memory-events');
    await waitFor(() => expect(pane).toHaveTextContent('Explore the deploy script'));
    fireEvent.click(within(pane).getByRole('button', { name: 'Back to Deploy thread' }));
    await waitFor(() => expect(read).toHaveBeenLastCalledWith('p1', 't1', 1, 50));
    expect(useMemoryBrowser.getState().thread).toBe('t1');
    expect(useMemoryBrowser.getState().highlight).toEqual({ from: 3, to: 3 });
    expect(within(screen.getByTestId('memory-events')).queryByRole('button', { name: /^Back to/ })).toBeNull();
  });

  it('a subagent thread opened from a cite still leads back to its parent', async () => {
    render(<MemoryView />);
    await useMemoryBrowser.getState().showCite({ project: 'p1', thread: 't1~a1', from: 2, to: 2 });
    const pane = await screen.findByTestId('memory-events');
    fireEvent.click(await within(pane).findByRole('button', { name: 'Back to Deploy thread' }));
    await waitFor(() => expect(useMemoryBrowser.getState().thread).toBe('t1'));
  });

  it('the thread list says how many subagent threads it leaves out', async () => {
    vi.spyOn(api, 'memoryLogThreads').mockResolvedValue({ project: { id: 'p1', name: 'web-app' }, more: 0, subagentThreads: 3, threads: [THREAD_META.t1] });
    render(<MemoryView />);
    fireEvent.click(await screen.findByTestId('log-project-p1'));
    expect(await screen.findByTestId('memory-subagent-count')).toHaveTextContent('3 subagent threads not listed');
  });
});

describe('Ask your memory', () => {
  it('sends the question to Chat, with the project filter, and opens Chat', async () => {
    const send = vi.spyOn(useEndless.getState(), 'send').mockResolvedValue();
    const nav = vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    render(<MemoryView />);
    await screen.findByTestId('log-project-p1');
    pickOption('Projects to ask', 'web-app');
    fireEvent.change(screen.getByRole('textbox', { name: 'Ask your memory' }), { target: { value: 'When did we last deploy?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Ask in Chat' }));
    // The send says it is a memory question, so its usage has its own label in Analytics.
    await waitFor(() => expect(send).toHaveBeenCalledWith('Ask my memory (project web-app): When did we last deploy?', 'p1', [], [], { purpose: 'memory' }));
    expect(nav).toHaveBeenCalledWith({ view: 'chat' });
    expect(askText(' why? ', null)).toBe('Ask my memory (all projects): why?');
  });

  it('says so when Chat is not running, and stays on the Memory view', async () => {
    vi.spyOn(useEndless.getState(), 'send').mockRejectedValue(new Error('POST /api/endless/send failed: 503'));
    const nav = vi.spyOn(useNavigation.getState(), 'navigate').mockImplementation(() => {});
    render(<MemoryView />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'Ask your memory' }), { target: { value: 'x' } });
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Ask your memory' }), { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Chat is not running');
    expect(nav).not.toHaveBeenCalled();
  });
});
