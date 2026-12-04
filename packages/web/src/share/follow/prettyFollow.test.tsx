// Follow the owner's scroll, on the real viewer transcript (bug 2026-12-02, "it is not following my scroll").
// The viewer's PrettyView is a MessageScroller with autoScroll: at the end it is in "following-bottom", and each
// new piece of content (a running turn's live text, a new item, the Working row) pins it to the end again. While
// the viewer follows the owner, that stick-to-end took the view back to the end after every follow scroll, so a
// viewer at the end during a running turn never moved. While following, the follow hook owns the scroll.
import { render, cleanup, act } from '@testing-library/react';
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { PrettyView } from '../PrettyView';

vi.mock('../../stores/settings', () => import('../viewerShims/settings'));
vi.mock('../../stores/navigation', () => import('../viewerShims/navigation'));
vi.mock('../../stores/osConnections', () => import('../viewerShims/osConnections'));
vi.mock('../../stores/spinnerWords', () => import('../viewerShims/spinnerWords'));
vi.mock('../../components/endless/ClaudeLogin', () => import('../viewerShims/ClaudeLogin'));
vi.mock('../../components/share/useViewerColor', () => import('../viewerShims/useViewerColor'));
vi.mock('../../components/tabs/chat/timeline/InboxSentCard', () => import('../viewerShims/InboxSentCard'));

beforeAll(() => {
  class Noop { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = Noop;
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = Noop;
});
afterEach(() => { cleanup(); });

let seq = 0;
const user = (text: string) => { seq += 1; return { id: String(seq), seq, kind: 'event', at: '2026-12-02T00:00:00Z', payload: { type: 'user', message: { role: 'user', content: text } } }; };

/** The viewer's scrolling element with a real-looking size: 2000 tall, 400 in view, scrollTop clamped. */
function sized(el: HTMLElement) {
  let top = 0;
  const max = 2000 - 400;
  Object.defineProperty(el, 'scrollTop', { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(max, v)); }, configurable: true });
  Object.defineProperty(el, 'scrollHeight', { get: () => 2000, configurable: true });
  Object.defineProperty(el, 'clientHeight', { get: () => 400, configurable: true });
  (el as HTMLElement & { scrollTo: unknown }).scrollTo = ((o: ScrollToOptions) => { el.scrollTop = o.top ?? 0; }) as never;
  return { max };
}

async function newContentAfterAFollowScroll(following: boolean): Promise<{ top: number; max: number }> {
  const items = [user('one'), user('two')];
  let el: HTMLElement | null = null;
  const onContainer = (c: HTMLDivElement | null) => { if (c) el = c; };
  const view = render(<PrettyView items={items} busy={false} onContainer={onContainer} />);
  const { max } = sized(el!);
  // The viewer is at the end (where the page opens), then ticks Follow.
  el!.scrollTop = max;
  el!.dispatchEvent(new Event('scroll'));
  view.rerender(<PrettyView items={items} busy={false} onContainer={onContainer} following={following} />);
  // The owner is further up: the follow hook scrolls there.
  el!.scrollTop = 100;
  // A running turn: new content lands on the viewer page.
  view.rerender(<PrettyView items={[...items, user('three')]} busy={false} onContainer={onContainer} following={following} />);
  await act(async () => { await Promise.resolve(); });
  return { top: el!.scrollTop, max };
}

describe('the viewer transcript while following the owner', () => {
  it('new content does not pin a following viewer back to the end', async () => {
    const { top } = await newContentAfterAFollowScroll(true);
    expect(top).toBe(100);
  });

  it('a viewer who does not follow still sticks to the end on new content', async () => {
    const { top, max } = await newContentAfterAFollowScroll(false);
    expect(top).toBe(max);
  });
});
