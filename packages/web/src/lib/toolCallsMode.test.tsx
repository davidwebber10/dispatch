// Tool calls shown or hidden (owner 2026-11-28): the Settings default is Hidden, a thread's own choice is
// saved and wins, a thread with no choice follows the default, and a switch applies to every row.
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../api/types';
import { api } from '../api/client';
import { renderTimeline } from '../components/tabs/chat/timeline/renderTimeline';
import { useSettings } from '../stores/settings';
import { ToolCallsScope } from './toolCallsMode';

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
let put: MockInstance<typeof api.putToolCallSettings>;
beforeEach(() => {
  put = vi.spyOn(api, 'putToolCallSettings').mockResolvedValue({ saved: true });
  useSettings.setState({ toolCallsDefault: 'hidden', toolCallsThreads: {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

let n = 0;
const GA = 'mcp__GoogleAnalytics__ga_run_report';
function strip(): ConvItem[] {
  const a = `tc-${++n}`; const b = `tc-${++n}`;
  return [
    { kind: 'assistant', text: 'Looking.', uuid: `u-${++n}` },
    { kind: 'tool', toolId: a, toolName: GA, toolInput: JSON.stringify({ property: 'p/1' }) }, { kind: 'tool-result', toolId: a, text: 'rows 1' },
    { kind: 'tool', toolId: b, toolName: GA, toolInput: JSON.stringify({ property: 'p/2' }) }, { kind: 'tool-result', toolId: b, text: 'rows 2' },
    { kind: 'assistant', text: 'Done.', uuid: `u-${++n}` },
  ];
}
function View({ threadId, items }: { threadId: string; items: ConvItem[] }) {
  return (
    <MessageScroller.Provider><MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
      <ToolCallsScope threadId={threadId}>{renderTimeline(items, () => {}, new Set())}</ToolCallsScope>
    </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root></MessageScroller.Provider>
  );
}
/** The open shelves: each shows its Output tab. */
const shelves = () => screen.queryAllByRole('button', { name: 'Output' }).length;

describe('tool calls shown or hidden', () => {
  it('the Settings default is Hidden: a fresh store holds no choice, and a thread shows the compact fold', () => {
    localStorage.removeItem('dispatch:toolCalls');
    expect(useSettings.getState().toolCallsDefault).toBe('hidden');
    render(<View threadId="t-hidden" items={strip()} />);
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
    expect(shelves()).toBe(0);
  });

  it('a thread choice is saved to the daemon and wins over the default', () => {
    act(() => useSettings.getState().setThreadToolCalls('t-own', 'shown'));
    expect(useSettings.getState().toolCallsThreads).toEqual({ 't-own': 'shown' });
    expect(put).toHaveBeenCalledWith({ thread: { id: 't-own', mode: 'shown' } });
    expect(JSON.parse(localStorage.getItem('dispatch:toolCalls')!)).toEqual({ default: 'hidden', threads: { 't-own': 'shown' } });
    render(<View threadId="t-own" items={strip()} />);
    expect(screen.getAllByTestId('tool-row')).toHaveLength(2);
  });

  it('a thread with no choice follows the default, and a choice equal to the default stores nothing', () => {
    act(() => useSettings.getState().setToolCallsDefault('shown'));
    expect(put).toHaveBeenCalledWith({ default: 'shown' });
    render(<View threadId="t-follow" items={strip()} />);
    expect(screen.getAllByTestId('tool-row')).toHaveLength(2);
    act(() => useSettings.getState().setThreadToolCalls('t-follow', 'shown'));
    expect(useSettings.getState().toolCallsThreads).toEqual({});
    expect(put).toHaveBeenLastCalledWith({ thread: { id: 't-follow', mode: null } });
  });

  it('Shown lists every call as one compact row and opens no input or output (owner: opening each call was too much)', () => {
    act(() => useSettings.getState().setThreadToolCalls('t-list', 'shown'));
    render(<View threadId="t-list" items={[...strip(), ...strip()]} />);
    // Two strips, each folded in Hidden: in Shown both folds are open, every call is its own row.
    expect(screen.getAllByTestId('activity-fold').every((f) => f.dataset.open === 'true')).toBe(true);
    expect(screen.getAllByTestId('tool-row')).toHaveLength(4);
    expect(shelves()).toBe(0);
  });

  it('a tap still opens one row in Shown, and a switch applies to every row, also the one the reader opened', () => {
    act(() => useSettings.getState().setThreadToolCalls('t-switch', 'shown'));
    render(<View threadId="t-switch" items={strip()} />);
    fireEvent.click(screen.getAllByTestId('tool-row')[0]);
    expect(shelves()).toBe(1);
    act(() => useSettings.getState().setThreadToolCalls('t-switch', 'hidden'));
    expect(screen.queryAllByTestId('tool-row')).toHaveLength(0);
    act(() => useSettings.getState().setThreadToolCalls('t-switch', 'shown'));
    expect(screen.getAllByTestId('tool-row')).toHaveLength(2);
    expect(shelves()).toBe(0);
  });
});
