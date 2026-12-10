import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ThreadSubagent, ThreadSubagentList } from '../../../api/types';

// A Pretty thread's subagents (owner, 2026-12-08): Chat's own pill, list and thread window, reading the
// one harness-neutral interface (support + per-agent `can`). No harness name decides anything here.

const api = vi.hoisted(() => ({
  listSubagents: vi.fn(),
  getSubagentJournal: vi.fn(),
  messageSubagent: vi.fn(),
  stopSubagent: vi.fn(),
}));
vi.mock('../../../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/client')>();
  return { ...actual, api: { ...actual.api, ...api } };
});

import { ThreadSubagentsPill as Pill, useThreadSubagents, subagentGroups, subagentItems, subagentMeta, subagentCount } from './ThreadSubagents';

/** The pill as ChatView mounts it: the list from the hook. */
function ThreadSubagentsPill({ terminalId }: { terminalId: string }) {
  return <Pill terminalId={terminalId} list={useThreadSubagents(terminalId)} />;
}

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
});

const now = Date.parse('2026-12-08T12:00:00Z');
const agent = (over: Partial<ThreadSubagent>): ThreadSubagent => ({
  id: 'a1', parentId: null, harness: 'some-harness', title: 'Review the diff', state: 'done',
  startedAt: now - 5 * 60_000, endedAt: now - 60_000, can: { stop: false, message: false }, ...over,
});
const list = (agents: ThreadSubagent[], support: ThreadSubagentList['support'] = { subagents: true, stop: true, message: 'via-parent' }): ThreadSubagentList =>
  ({ agents, live: true, running: agents.filter((a) => a.state === 'working').length, support });

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  api.getSubagentJournal.mockResolvedValue({ agent: agent({}), items: [], firstSeq: 0, lastSeq: 0, hasMore: false });
});

describe('the data', () => {
  it('groups like Chat (needs you, running, finished), newest first; "1 subagent" / "N subagents"', () => {
    const g = subagentGroups([
      agent({ id: 'old', state: 'done', startedAt: 1 }),
      agent({ id: 'run', state: 'working', startedAt: 3 }),
      agent({ id: 'ask', state: 'needs_input', startedAt: 2 }),
      agent({ id: 'new', state: 'failed', startedAt: 4 }),
    ]);
    expect(g.needs.map((r) => r.id)).toEqual(['ask']);
    expect(g.running.map((r) => r.id)).toEqual(['run']);
    expect(g.finished.map((r) => [r.id, r.live])).toEqual([['new', 'error'], ['old', 'done']]);
    expect([subagentCount(1), subagentCount(3)]).toEqual(['1 subagent', '3 subagents']);
  });

  it('the row line: kind, model, then the state as Chat says it', () => {
    expect(subagentMeta(agent({ kind: 'Explore', model: 'claude-haiku-5-5', state: 'working', startedAt: now - 12 * 60_000 }), now).text).toBe('Explore · haiku-5-5 · 12 min');
    expect(subagentMeta(agent({ state: 'needs_input' }), now)).toEqual({ text: 'waiting on you', color: 'var(--color-status-yellow)' });
    expect(subagentMeta(agent({ state: 'failed' }), now).color).toBe('var(--color-status-red)');
  });

  it("its steps: its own words show (the parent tag goes), the task opens it as the main agent's message, the answer closes it", () => {
    const a = agent({ prompt: 'Count the files', result: 'There are 2 files.' });
    const items = subagentItems(a, [
      { type: 'system', subtype: 'subagent', id: 'a1', state: 'working' },
      { type: 'assistant', parent_tool_use_id: 'a1', message: { content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
      { type: 'user', parent_tool_use_id: 'a1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a\nb' }] } },
    ]);
    expect(items.map((i) => [i.kind, i.text ?? i.toolName])).toEqual([
      ['user', 'Count the files'], ['assistant', 'Looking.'], ['tool', 'Bash'], ['tool-result', 'a\nb'], ['assistant', 'There are 2 files.'],
    ]);
    expect(items[0].source).toBe('coordinator');
    // Its own last words are the answer: not added twice.
    const done = subagentItems(a, [{ type: 'assistant', parent_tool_use_id: 'a1', message: { content: [{ type: 'text', text: 'There are 2 files.' }] } }]);
    expect(done.filter((i) => i.kind === 'assistant')).toHaveLength(1);
  });
});

describe('the pill, the list and the window', () => {
  it('no subagents, or a harness that reports none: no pill', async () => {
    api.listSubagents.mockResolvedValue(list([]));
    const { container, unmount } = render(<ThreadSubagentsPill terminalId="t1" />);
    await waitFor(() => expect(api.listSubagents).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
    unmount();
    api.listSubagents.mockResolvedValue(list([agent({})], { subagents: false, stop: false, message: false }));
    const second = render(<ThreadSubagentsPill terminalId="t2" />);
    await waitFor(() => expect(api.listSubagents).toHaveBeenCalledTimes(2));
    expect(second.container.innerHTML).toBe('');
  });

  it("Chat's pill counts only the subagents that run now, with its spinner", async () => {
    api.listSubagents.mockResolvedValue(list([agent({ id: 'a1' }), agent({ id: 'a2', state: 'working' }), agent({ id: 'a3', state: 'needs_input' })]));
    render(<ThreadSubagentsPill terminalId="t1" />);
    const pill = await screen.findByTestId('subagents-pill');
    expect(pill.textContent).toBe('2 subagents');
    expect(pill.querySelector('[role="status"], svg, span')).not.toBeNull();
  });

  it('a busy recorded thread (61 subagents, 1 running): "1 subagent", like Chat\'s "N threads"', async () => {
    // The lifecycle frames of a real Pretty thread (owner, 2026-12-09: "61 subagents is wrong on a thread"),
    // folded per id like the daemon's list (the newest frame wins).
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../../../core/tests/fixtures/subagents/claude-subagent-busy-thread.jsonl');
    const byId = new Map<string, ThreadSubagent>();
    for (const line of fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
      const { type: _t, subtype: _s, ...f } = JSON.parse(line);
      byId.set(f.id, { ...f, can: { stop: false, message: false } });
    }
    expect(byId.size).toBe(61);
    api.listSubagents.mockResolvedValue(list([...byId.values()]));
    render(<ThreadSubagentsPill terminalId="t1" />);
    expect((await screen.findByTestId('subagents-pill')).textContent).toBe('1 subagent');
  });

  it('no pill once none runs, however many finished', async () => {
    api.listSubagents.mockResolvedValue(list([agent({ id: 'a1' }), agent({ id: 'a2', state: 'stopped' }), agent({ id: 'a3', state: 'failed' }), agent({ id: 'a4', state: 'lost' })]));
    const { container } = render(<ThreadSubagentsPill terminalId="t1" />);
    await waitFor(() => expect(api.listSubagents).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.innerHTML).toBe('');
  });

  it('tap the pill: the list (the finished ones too); tap a row: the window with its steps; no message box or Stop when the flags say no', async () => {
    api.listSubagents.mockResolvedValue(list([agent({ prompt: 'Look at the diff', can: { stop: false, message: false } }), agent({ id: 'r1', title: 'Still going', state: 'working' })]));
    api.getSubagentJournal.mockResolvedValue({ agent: agent({}), items: [], firstSeq: 0, lastSeq: 0, hasMore: false, history: [
      { type: 'assistant', parent_tool_use_id: 'a1', message: { content: [{ type: 'text', text: 'The diff is fine.' }] } },
    ] });
    render(<ThreadSubagentsPill terminalId="t1" />);
    fireEvent.click(await screen.findByTestId('subagents-pill'));
    const listEl = await screen.findByTestId('chat-threads');
    fireEvent.click(within(listEl).getByRole('button', { name: 'Show 1 finished' }));
    expect(within(listEl).getByText('Review the diff')).toBeTruthy();
    expect(within(listEl).getByText(/Finished · 1/)).toBeTruthy();
    fireEvent.click(within(listEl).getByTestId('thread-a1'));
    expect(await screen.findByText('The diff is fine.')).toBeTruthy();
    expect(api.getSubagentJournal).toHaveBeenCalledWith('t1', 'a1');
    expect(screen.queryByLabelText('Message the subagent')).toBeNull();
    expect(screen.queryByTitle('Stop this subagent')).toBeNull();
  });

  it('the list opens on the running subagents only; one control shows the finished ones and hides them again', async () => {
    // Owner, 2026-12-10: a thread with 105 finished subagents grew the list past the screen.
    const finished = Array.from({ length: 105 }, (_, i) => agent({ id: `f${i}`, title: `Finished ${i}`, startedAt: now - (i + 10) * 60_000 }));
    render(<Pill terminalId="t1" list={list([...finished, agent({ id: 'r1', title: 'Still going', state: 'working' })])} />);
    fireEvent.click(await screen.findByTestId('subagents-pill'));
    const listEl = await screen.findByTestId('chat-threads');
    expect(within(listEl).getByText('Still going')).toBeTruthy();
    expect(within(listEl).getByText(/Running · 1/)).toBeTruthy();
    expect(within(listEl).queryByText(/Finished · /)).toBeNull();
    expect(within(listEl).queryByTestId('thread-f0')).toBeNull();
    const more = within(listEl).getByRole('button', { name: 'Show 105 finished' });
    expect(more.getAttribute('aria-expanded')).toBe('false');
    expect(more.querySelector('svg')).not.toBeNull(); // the Phosphor caret
    fireEvent.click(more);
    expect(within(listEl).getByText(/Finished · 105/)).toBeTruthy();
    expect(within(listEl).getByTestId('thread-f104')).toBeTruthy();
    const less = within(listEl).getByRole('button', { name: 'Show running only' });
    expect(less.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(less);
    expect(within(listEl).queryByText(/Finished · /)).toBeNull();
    // A row still opens its window.
    fireEvent.click(within(listEl).getByTestId('thread-r1'));
    await waitFor(() => expect(api.getSubagentJournal).toHaveBeenCalledWith('t1', 'r1'));
  });

  it('the last one ends while the list is open: "No subagents running" and the same control', async () => {
    const { rerender } = render(<Pill terminalId="t1" list={list([agent({ id: 'a1' }), agent({ id: 'r1', state: 'working' })])} />);
    fireEvent.click(await screen.findByTestId('subagents-pill'));
    rerender(<Pill terminalId="t1" list={list([agent({ id: 'a1' }), agent({ id: 'r1', state: 'done' })])} />);
    const listEl = await screen.findByTestId('chat-threads');
    expect(within(listEl).getByText('No subagents running')).toBeTruthy();
    fireEvent.click(within(listEl).getByRole('button', { name: 'Show 2 finished' }));
    expect(within(listEl).getByText(/Finished · 2/)).toBeTruthy();
    expect(within(listEl).queryByText('No subagents running')).toBeNull();
  });

  it('the list body has a bounded height and scrolls; the title stays above it', async () => {
    render(<Pill terminalId="t1" list={list([agent({ id: 'r1', state: 'working' })])} />);
    fireEvent.click(await screen.findByTestId('subagents-pill'));
    const body = await screen.findByTestId('subagents-list-body');
    expect(body.style.overflowY).toBe('auto');
    expect(body.style.maxHeight).toMatch(/70vh/);
    const dialog = screen.getByRole('dialog', { name: 'Subagents' });
    expect(dialog.contains(body)).toBe(true);
    expect(body.contains(within(dialog).getByRole('heading', { name: 'Subagents' }))).toBe(false);
  });

  it('on the phone: the same list in the sheet, its body bounded under the sheet header and scrollable', async () => {
    const width = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    try {
      render(<Pill terminalId="t1" list={list([agent({ id: 'a1' }), agent({ id: 'r1', state: 'working' })])} />);
      fireEvent.click(await screen.findByTestId('subagents-pill'));
      const sheet = await screen.findByTestId('sheet-panel');
      const body = within(sheet).getByTestId('subagents-list-body');
      expect(body.style.overflowY).toBe('auto');
      expect(body.style.maxHeight).toMatch(/dvh/);
      expect(within(body).getByRole('button', { name: 'Show 1 finished' })).toBeTruthy();
      expect(within(body).queryByTestId('thread-a1')).toBeNull();
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
    }
  });

  it('with the flags on: Stop calls the subagent stop route; a message goes through the main agent', async () => {
    api.listSubagents.mockResolvedValue(list([agent({ state: 'working', can: { stop: true, message: true } })]));
    api.stopSubagent.mockResolvedValue({ result: 'stopped' });
    api.messageSubagent.mockResolvedValue({ delivered: 'via-parent' });
    render(<ThreadSubagentsPill terminalId="t1" />);
    fireEvent.click(await screen.findByTestId('subagents-pill'));
    fireEvent.click(await screen.findByTestId('thread-a1'));
    fireEvent.click(await screen.findByTitle('Stop this subagent'));
    await waitFor(() => expect(api.stopSubagent).toHaveBeenCalledWith('t1', 'a1'));
    const box = screen.getByLabelText('Message the subagent');
    fireEvent.change(box, { target: { value: 'Also check the tests' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.messageSubagent).toHaveBeenCalledWith('t1', 'a1', 'Also check the tests'));
    expect(await screen.findByText('Sent to the main agent, which passes it on.')).toBeTruthy();
  });
});
