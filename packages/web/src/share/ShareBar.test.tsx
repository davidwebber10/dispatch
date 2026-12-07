import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { ShareBar } from './ShareBar';

// The viewer page's share bar (owner request 2026-12-02): the same people row as the owner's page.
// People as circles, three dots over a person with a live draft, a click opens their panel.

const owner = { id: 'owner', name: 'David Webber', color: '#0090ff' };
const ana = { id: 'v1', name: 'Ana Ruiz', color: '#e5484d' };
const bo = { id: 'v2', name: 'Bo Lee', color: '#46a758' };
const people = [owner, ana, bo];

afterEach(() => { vi.useRealTimers(); });

const circle = (id: string) => document.querySelector(`[data-testid="share-bar-person"][data-person="${id}"]`) as HTMLElement;

describe('the viewer share bar', () => {
  it('shows every person as a circle: the owner first, the reader last as You; Live and the mode', () => {
    render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[]} />);
    const ids = screen.getAllByTestId('share-bar-person').map((b) => b.getAttribute('data-person'));
    expect(ids).toEqual(['owner', 'v2', 'v1']);
    expect(within(circle('owner')).getByTestId('share-bar-avatar')).toHaveTextContent('DW');
    expect(within(circle('v2')).getByTestId('share-bar-avatar')).toHaveTextContent('BL');
    expect(within(circle('v1')).getByTestId('share-bar-avatar')).toHaveTextContent('You');
    expect(screen.getByText('Live')).toBeInTheDocument();
    expect(screen.getByText('Interact')).toBeInTheDocument();
    // No text drafts in the bar any more.
    expect(document.querySelector('.share-bar__draft')).toBeNull();
  });

  it('three dots over a person with a live draft, none for an empty or a stale draft', () => {
    const now = Date.now();
    render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[
      { who: bo, text: 'typing this', at: now },
      { who: owner, text: 'old', at: now - 6000 },
      { who: ana, text: '   ', at: now },
    ]} />);
    expect(within(circle('v2')).getByTestId('share-typing-dots')).toBeInTheDocument();
    expect(within(circle('owner')).queryByTestId('share-typing-dots')).toBeNull();
    expect(within(circle('v1')).queryByTestId('share-typing-dots')).toBeNull();
    expect(circle('v2')).toHaveAccessibleName('Bo Lee, typing');
  });

  it('two people typing: both have dots', () => {
    const now = Date.now();
    render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[
      { who: bo, text: 'one', at: now }, { who: owner, text: 'two', at: now },
    ]} />);
    expect(screen.getAllByTestId('share-typing-dots')).toHaveLength(2);
  });

  it('a click on a typist opens the panel with their live text, Viewing now and their link', () => {
    render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[{ who: bo, text: 'can we round down?', at: Date.now() }]} />);
    fireEvent.click(circle('v2'));
    const panel = screen.getByTestId('share-person-panel');
    expect(panel).toHaveTextContent('Bo Lee');
    expect(within(panel).getByTestId('share-person-typing')).toBeInTheDocument();
    expect(within(panel).getByTestId('share-person-text')).toHaveTextContent('can we round down?');
    expect(within(panel).getByTestId('share-person-activity')).toHaveTextContent('Viewing now');
    expect(within(panel).getByTestId('share-person-meta')).toHaveTextContent('Interact link');
    // "Only you see this" is the owner's note; it is not on the viewer page.
    expect(panel).not.toHaveTextContent('Only you see this');
  });

  it('view only: a viewer panel names the View only link', () => {
    render(<ShareBar people={people} selfId="v1" hostOnline mode="view" drafts={[]} />);
    fireEvent.click(circle('v2'));
    expect(screen.getByTestId('share-person-meta')).toHaveTextContent('View only link');
  });

  it('my own circle: the panel says You, with no live text', () => {
    render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[]} />);
    fireEvent.click(circle('v1'));
    const panel = screen.getByTestId('share-person-panel');
    expect(panel).toHaveAccessibleName('You');
    expect(panel).not.toHaveTextContent('Ana Ruiz');
    expect(within(panel).queryByTestId('share-person-text')).toBeNull();
    expect(within(panel).getByTestId('share-person-activity')).toHaveTextContent('Viewing now');
  });

  it("the owner's circle: their name, Online or Offline, and Owner of this thread", () => {
    const { rerender } = render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[]} />);
    fireEvent.click(circle('owner'));
    let panel = screen.getByTestId('share-person-panel');
    expect(panel).toHaveTextContent('David Webber');
    expect(within(panel).getByTestId('share-person-activity')).toHaveTextContent('Online');
    expect(within(panel).getByTestId('share-person-meta')).toHaveTextContent('Owner of this thread');
    rerender(<ShareBar people={people} selfId="v1" hostOnline={false} mode="interact" drafts={[]} />);
    panel = screen.getByTestId('share-person-panel');
    expect(within(panel).getByTestId('share-person-activity')).toHaveTextContent('Offline');
  });

  it('a person who left stays, dimmed, and says when they left', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
    const { rerender } = render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[]} />);
    vi.setSystemTime(new Date('2026-12-02T10:01:00Z'));
    rerender(<ShareBar people={[owner, ana]} selfId="v1" hostOnline mode="interact" drafts={[]} />);
    expect(circle('v2')).toHaveAttribute('data-left', '1');
    vi.setSystemTime(new Date('2026-12-02T10:05:00Z'));
    fireEvent.click(circle('v2'));
    expect(screen.getByTestId('share-person-activity')).toHaveTextContent('Left 4 min ago');
  });

  it('a sent draft (gone from the list) closes that person\'s open panel', () => {
    const { rerender } = render(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[{ who: bo, text: 'hi', at: Date.now() }]} />);
    fireEvent.click(circle('v2'));
    expect(screen.getByTestId('share-person-panel')).toBeInTheDocument();
    act(() => { rerender(<ShareBar people={people} selfId="v1" hostOnline mode="interact" drafts={[]} />); });
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
  });

  it('offline and view only', () => {
    render(<ShareBar people={people} hostOnline={false} mode="view" drafts={[]} />);
    expect(screen.getByText('Offline')).toBeInTheDocument();
    expect(screen.getByText('View only')).toBeInTheDocument();
  });
});
