import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { EndlessColumn } from './EndlessColumn';
import { useEndless } from '../../stores/endless';
import { useThreadStatus } from '../../stores/threadStatus';
import type { EndlessMessage } from '../../api/types';

// The scroller's off-the-end state comes from real scroll metrics, which jsdom does not have:
// the test sets it.
const scroller = vi.hoisted(() => ({ end: false }));
vi.mock('@shadcn/react/message-scroller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shadcn/react/message-scroller')>();
  return { ...actual, useMessageScrollerScrollable: () => ({ start: false, end: scroller.end }) };
});

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
});

const msg = (i: number, text: string): EndlessMessage =>
  ({ i, kind: i % 2 ? 'unii' : 'user', text, size: text.length, project: null, projectName: null, ref: null, media: [], createdAt: 0 });
const running = (id: string) => ({
  id, project: 's1', label: `Thread ${id}`, harness: 'claude-code', state: 'working', startedBy: 'chat', via: null,
  startedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), question: null,
});

/** The dock's buttons, left to right, by test id. */
const dockOrder = () => [...screen.getByTestId('chat-float-dock').querySelectorAll('[data-testid]')].map((e) => e.getAttribute('data-testid'));

beforeEach(() => {
  localStorage.clear();
  scroller.end = false;
  useThreadStatus.setState({ byTerminal: {} } as never);
  useEndless.setState({
    messages: [msg(0, 'hello'), msg(1, 'hi there')],
    loaded: true, hasMore: false, atTail: true, focus: null, filter: null, liveText: '', liveThinking: '',
    turn: { status: 'idle', error: null }, projects: [], pending: [], threads: [],
  } as never);
});

describe('Chat jump-to-latest arrow', () => {
  it('hides at the end of the messages', () => {
    render(<EndlessColumn />);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it('shows when the reader scrolls up, as the Pretty view\'s scroll-to-end button', () => {
    scroller.end = true;
    render(<EndlessColumn />);
    const arrow = screen.getByRole('button', { name: 'Jump to latest' });
    // The same MessageScroller.Button as the Pretty view: its tap is the scroller's scrollToEnd,
    // which puts an autoScroll scroller back to following the end. The dock places it.
    expect(arrow).toHaveAttribute('data-direction', 'end');
    expect(arrow.style.position).toBe('');
    expect(arrow.style.width).toBe('40px');
  });

  it('hides again when the reader is back at the end', () => {
    scroller.end = true;
    const { rerender } = render(<EndlessColumn />);
    expect(screen.getByTestId('jump-to-latest')).toBeInTheDocument();
    scroller.end = false;
    rerender(<EndlessColumn mobile />);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
  });

  it('hides off the tail window: "Back to latest" loads the newest page instead', () => {
    scroller.end = true;
    useEndless.setState({ atTail: false });
    render(<EndlessColumn />);
    expect(screen.queryByTestId('jump-to-latest')).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to latest' })).toBeInTheDocument();
  });
});

describe('Chat float dock layout', () => {
  it('the arrow alone sits in the bottom-right corner', () => {
    scroller.end = true;
    render(<EndlessColumn />);
    const dock = screen.getByTestId('chat-float-dock');
    expect(dock.style.position).toBe('absolute');
    expect(dock.style.right).toBe('18px');
    expect(dock.style.bottom).toBe('12px');
    expect(dockOrder()).toEqual(['jump-to-latest']);
  });

  it('the pill alone sits in the same corner, with no arrow', () => {
    useEndless.setState({ threads: [running('a')] } as never);
    render(<EndlessColumn mobile />);
    const dock = screen.getByTestId('chat-float-dock');
    expect(dock.style.right).toBe('14px');
    expect(dockOrder()).toEqual(['running-pill']);
    expect(screen.getByTestId('running-pill').style.position).toBe('');
  });

  it('with both, the arrow is to the right of the pill, in one centred row', () => {
    scroller.end = true;
    useEndless.setState({ threads: [running('a')] } as never);
    render(<EndlessColumn mobile />);
    const dock = screen.getByTestId('chat-float-dock');
    expect(dock.style.display).toBe('flex');
    expect(dock.style.flexDirection).toBe('row');
    expect(dock.style.alignItems).toBe('center');
    expect(dock.style.gap).toBe('8px');
    expect(dockOrder()).toEqual(['running-pill', 'jump-to-latest']);
    // The dock is inside the scroller's root, so it never reaches the composer below it.
    expect(dock.closest('[data-chat-viewport]')).toBeNull();
    expect(dock.parentElement?.querySelector('[data-chat-viewport]')).not.toBeNull();
  });

  it('when the threads list shows beside the messages, only the arrow shows', () => {
    scroller.end = true;
    useEndless.setState({ threads: [running('a')] } as never);
    render(<EndlessColumn threadsShown />);
    expect(dockOrder()).toEqual(['jump-to-latest']);
  });

  it('the pill leaves when its thread stops; the arrow keeps the corner', () => {
    scroller.end = true;
    useEndless.setState({ threads: [running('a')] } as never);
    render(<EndlessColumn />);
    expect(dockOrder()).toEqual(['running-pill', 'jump-to-latest']);
    act(() => useThreadStatus.setState({ byTerminal: { a: { status: 'waiting' } } } as never));
    expect(dockOrder()).toEqual(['jump-to-latest']);
  });
});
