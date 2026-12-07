// A name row on every message on both pages while a thread is shared (owner 2026-12-02: "yes i want a name
// row on every message to match"). Without it the viewer page drew a sender row above other people's
// messages and the owner's chat drew none, so everything below sat 24 px lower on one page.
import { render, screen, cleanup, within } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { UserBubble } from '../components/tabs/chat/timeline/leaves';
import { ShareNameRows } from './ViewerBubble';
import { PrettyView } from './PrettyView';

vi.mock('../stores/settings', () => import('./viewerShims/settings'));
vi.mock('../stores/navigation', () => import('./viewerShims/navigation'));
vi.mock('../stores/osConnections', () => import('./viewerShims/osConnections'));
vi.mock('../stores/spinnerWords', () => import('./viewerShims/spinnerWords'));
vi.mock('../components/endless/ClaudeLogin', () => import('./viewerShims/ClaudeLogin'));
vi.mock('../components/share/useViewerColor', () => import('./viewerShims/useViewerColor'));
vi.mock('../components/tabs/chat/timeline/InboxSentCard', () => import('./viewerShims/InboxSentCard'));

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
  Element.prototype.scrollTo = Element.prototype.scrollTo || (() => {});
});
afterEach(() => cleanup());

/** The column box of a human message: the element that holds the name row and the bubble. */
const boxOf = (bubble: HTMLElement) => bubble.closest('[data-human-message]') as HTMLElement;

describe("the owner's chat", () => {
  it('no share: exactly as today, no name row above my own message', () => {
    render(<UserBubble text="ship it" />);
    expect(screen.queryByTestId('viewer-sender')).toBeNull();
  });

  it('a live share: "You" above my own message, also in a run; the bubble keeps its look', () => {
    render(<ShareNameRows.Provider value={{ youColor: 'var(--color-accent)' }}><UserBubble text="first" /><UserBubble text="second" grouped /></ShareNameRows.Provider>);
    const rows = screen.getAllByTestId('viewer-sender');
    expect(rows.map((r) => r.textContent)).toEqual(['YYou', 'YYou']);
    expect(screen.getAllByTestId('user-bubble')).toHaveLength(2); // the accent bubble, not the other-person bubble
  });

  it('my message and a viewer message have the same box: the same gap, the same padding, the same name row', () => {
    render(<ShareNameRows.Provider value={{ youColor: 'var(--color-accent)' }}><UserBubble text="mine" /><UserBubble text="theirs" source="viewer" viewerName="Ann Lee" /><UserBubble text="mine again" grouped /><UserBubble text="theirs again" source="viewer" viewerName="Ann Lee" grouped /></ShareNameRows.Provider>);
    const mine = boxOf(screen.getByText('mine'));
    const theirs = boxOf(screen.getByText('theirs'));
    expect(mine.style.cssText).toBe(theirs.style.cssText);
    expect(boxOf(screen.getByText('mine again')).style.cssText).toBe(boxOf(screen.getByText('theirs again')).style.cssText);
    const rowStyle = (b: HTMLElement) => within(b).getByTestId('viewer-sender').style.cssText.replace(/color: [^;]+;/, '');
    expect(rowStyle(mine)).toBe(rowStyle(theirs));
  });
});

describe('the viewer page', () => {
  let seq = 0;
  const at = (payload: unknown) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-01T00:00:00Z', payload }; };
  const user = (text: string, viewerName?: string) => at({ type: 'user', ...(viewerName ? { meta: { source: 'viewer', viewerName } } : {}), message: { role: 'user', content: viewerName ? `[Shared viewer ${viewerName}] ${text}` : text } });

  it('"You" above my own message, the owner\'s name above theirs, other viewers by name; one box for all', () => {
    const items = [user('from the owner'), user('from me', 'Ana'), user('from Bo', 'Bo')];
    const senderOf = (n: string | null) => (n === 'Ana' ? null : n === null ? { name: 'David', color: 'var(--color-accent)' } : { name: n, color: 'var(--color-status-green)' });
    render(<PrettyView items={items} busy={false} senderOf={senderOf} youColor="var(--color-status-red)" />);
    const name = (t: string) => within(boxOf(screen.getByText(t))).getByTestId('viewer-sender').textContent;
    expect(name('from me')).toBe('YYou');
    expect(name('from the owner')).toBe('DDavid');
    expect(name('from Bo')).toBe('BBo');
    expect(boxOf(screen.getByText('from me')).style.cssText).toBe(boxOf(screen.getByText('from Bo')).style.cssText);
  });
});
