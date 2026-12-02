// Older pages on the viewer page (2026-12-02, "load previous doesn't exist on the relay"): the snapshot says
// whether older items exist, a request asks for the items before the oldest one, the answer is prepended without
// duplicates, and the owner's ChatBody paging (scroll to top, "Loading earlier…", the kept scroll position) works.
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { prependItems } from './items';
import { OLDER_FAILS_MAX, OLDER_ITEMS_MAX, OLDER_RETRY_MS, initialState, shareReducer, type ShareState } from './state';
import { OLDER_REQUEST_GAP_MS, OLDER_TIMEOUT_MS, useOlderPages } from './older';
import { shareChatSource } from './useShareChatSource';
import { PrettyView } from './PrettyView';
import { OLDER_LIMITS, type RoomToViewerFrame } from './protocol';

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
afterEach(() => { cleanup(); vi.useRealTimers(); });

const item = (seq: number, text = `m${seq}`) => ({ id: String(seq), seq, kind: 'user', at: '2026-12-02T10:00:00Z', payload: { type: 'user', message: { role: 'user', content: text } } });
const ids = (items: unknown[]) => (items as { id: string }[]).map((i) => i.id);
const frame = (s: ShareState, f: unknown) => shareReducer(s, { type: 'frame', frame: f as RoomToViewerFrame, now: 0 });
const snap = (items: unknown[], older?: boolean) => ({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items, ...(older === undefined ? {} : { older }) });

describe('prependItems', () => {
  it('puts the older items first, oldest first; an item the page already has is replaced in place, never doubled', () => {
    const base = [item(50), item(51)];
    const out = prependItems(base, [item(49), item(48), item(50, 'edited')]);
    expect(ids(out)).toEqual(['48', '49', '50', '51']);
    expect((out[2] as { payload: { message: { content: string } } }).payload.message.content).toBe('edited');
    expect(prependItems(out, [item(48), item(49)])).toHaveLength(4);
  });
  it('ignores what is not a share item', () => {
    expect(ids(prependItems([item(5)], [null, { id: 3 }, 'x', item(4)]))).toEqual(['4', '5']);
  });
});

describe('the reducer', () => {
  it('a snapshot sets the cursor at the oldest item and takes the older flag; no flag (an older daemon) means no paging', () => {
    const s = frame(initialState, snap([item(50), item(51)], true));
    expect(s.older).toEqual({ hasMore: true, loading: false, rid: null, next: 50, fails: 0, wait: 0 });
    expect(frame(initialState, snap([item(50)])).older.hasMore).toBe(false);
    expect(frame(initialState, snap([], true)).older.hasMore).toBe(false);
  });

  it('an answer to my request prepends its items without duplicates and moves the cursor; another rid is ignored', () => {
    let s = frame(initialState, snap([item(50), item(51)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    expect(s.older).toMatchObject({ loading: true, rid: 'r1' });
    expect(frame(s, { t: 'older-res', rid: 'other', ok: true, items: [item(1)], hasMore: false, next: 1 })).toBe(s);
    s = frame(s, { t: 'older-res', rid: 'r1', ok: true, items: [item(48), item(49), item(50)], hasMore: true, next: 48 });
    expect(ids(s.items)).toEqual(['48', '49', '50', '51']);
    expect(s.older).toEqual({ hasMore: true, loading: false, rid: null, next: 48, fails: 0, wait: 0 });
    // A late copy of the same answer changes nothing (its rid is done).
    expect(frame(s, { t: 'older-res', rid: 'r1', ok: true, items: [item(48)], hasMore: true, next: 48 })).toBe(s);
    // The last page: nothing older.
    s = shareReducer(s, { type: 'older-start', rid: 'r2' });
    s = frame(s, { t: 'older-res', rid: 'r2', ok: true, items: [item(47)], hasMore: false, next: 47 });
    expect(s.older).toMatchObject({ hasMore: false, loading: false, next: 47 });
    expect(ids(s.items)).toEqual(['47', '48', '49', '50', '51']);
  });

  it('live items still append after older pages; the anchors (item ids) stay unique', () => {
    let s = frame(initialState, snap([item(50)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    s = frame(s, { t: 'older-res', rid: 'r1', ok: true, items: [item(49)], hasMore: true, next: 49 });
    s = frame(s, { t: 'items', items: [item(51), item(50, 'edit')] });
    expect(ids(s.items)).toEqual(['49', '50', '51']);
  });

  it('an error answer ends the wait and keeps paging on; a cursor that does not go back stops paging', () => {
    let s = frame(initialState, snap([item(50)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    s = frame(s, { t: 'older-res', rid: 'r1', ok: false, error: 'Too many requests.' });
    expect(s.older).toMatchObject({ hasMore: true, loading: false, rid: null });
    s = shareReducer(s, { type: 'older-start', rid: 'r2' });
    s = frame(s, { t: 'older-res', rid: 'r2', ok: true, items: [], hasMore: true, next: 50 });
    expect(s.older).toMatchObject({ hasMore: false, loading: false });
  });

  it('older-end (no answer in time, or not sent) ends the wait; `stop` ends paging', () => {
    let s = frame(initialState, snap([item(50)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    expect(shareReducer(s, { type: 'older-end', rid: 'r1' }).older).toMatchObject({ loading: false, hasMore: true, rid: null });
    expect(shareReducer(s, { type: 'older-end', rid: 'r1', stop: true }).older).toMatchObject({ loading: false, hasMore: false });
    expect(shareReducer(s, { type: 'older-end', rid: 'zz' })).toBe(s);
  });

  it('a page, then a snapshot: the page\'s items are gone (the snapshot is the whole window again; Fable review M3)', () => {
    let s = frame(initialState, snap([item(50), item(51)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    s = frame(s, { t: 'older-res', rid: 'r1', ok: true, items: [item(48), item(49)], hasMore: true, next: 48 });
    expect(ids(s.items)).toEqual(['48', '49', '50', '51']);
    s = frame(s, snap([item(52)], false));
    expect(ids(s.items)).toEqual(['52']);
    expect(s.older).toMatchObject({ hasMore: false, next: 52 });
  });

  it('three failures for the same cursor stop paging until the next snapshot (a page the relay refuses is never asked for forever; L2)', () => {
    let s = frame(initialState, snap([item(50)], true));
    for (let i = 1; i <= OLDER_FAILS_MAX; i++) {
      expect(s.older.hasMore).toBe(true);
      s = shareReducer(s, { type: 'older-start', rid: `f${i}` });
      s = frame(s, { t: 'older-res', rid: `f${i}`, ok: false, error: 'The older messages could not be shown.' });
      expect(s.older.fails).toBe(i);
    }
    expect(s.older).toMatchObject({ hasMore: false, loading: false });
    // A page that moves the cursor clears the count.
    let t = frame(initialState, snap([item(50)], true));
    t = shareReducer(t, { type: 'older-start', rid: 'a' });
    t = frame(t, { t: 'older-res', rid: 'a', ok: false, error: 'x' });
    t = shareReducer(t, { type: 'older-start', rid: 'b' });
    t = frame(t, { t: 'older-res', rid: 'b', ok: true, items: [item(49)], hasMore: true, next: 49 });
    expect(t.older).toMatchObject({ fails: 0, hasMore: true, next: 49 });
    // A new snapshot starts the count again.
    expect(frame(s, snap([item(60)], true)).older).toMatchObject({ hasMore: true, fails: 0 });
  });

  it('a retryable refusal (the owner is busy or over a limit; M2) does not count: the next request waits', () => {
    let s = frame(initialState, snap([item(50)], true));
    for (let i = 0; i < OLDER_FAILS_MAX + 2; i++) {
      s = shareReducer(s, { type: 'older-start', rid: `b${i}` });
      s = shareReducer(s, { type: 'frame', frame: { t: 'older-res', rid: `b${i}`, ok: false, error: 'busy', retry: true } as RoomToViewerFrame, now: 1000 });
    }
    expect(s.older).toMatchObject({ hasMore: true, loading: false, fails: 0, wait: 1000 + OLDER_RETRY_MS });
  });

  it(`keeps at most ${2000} items: an older page past the cap drops the oldest and paging stops (L7)`, () => {
    expect(OLDER_ITEMS_MAX).toBe(2000);
    const base = Array.from({ length: 1990 }, (_, i) => item(1000 + i));
    let s = frame(initialState, snap(base, true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    s = frame(s, { t: 'older-res', rid: 'r1', ok: true, items: Array.from({ length: 30 }, (_, i) => item(970 + i)), hasMore: true, next: 970 });
    expect(s.items).toHaveLength(OLDER_ITEMS_MAX);
    expect(ids(s.items)[0]).toBe('990');
    expect(ids(s.items).at(-1)).toBe('2989');
    expect(s.older.hasMore).toBe(false);
  });

  it('a new snapshot (a reconnect) drops a request in flight', () => {
    let s = frame(initialState, snap([item(50)], true));
    s = shareReducer(s, { type: 'older-start', rid: 'r1' });
    s = frame(s, snap([item(60)], true));
    expect(s.older).toEqual({ hasMore: true, loading: false, rid: null, next: 60, fails: 0, wait: 0 });
    expect(frame(s, { t: 'older-res', rid: 'r1', ok: true, items: [item(49)], hasMore: true, next: 49 })).toBe(s);
  });
});

describe('useOlderPages', () => {
  const live = (over: Partial<ShareState['older']> = {}): ShareState['older'] => ({ hasMore: true, loading: false, rid: null, next: 50, fails: 0, wait: 0, ...over });

  it('asks for the page before the cursor, at most the page size, and marks the wait', () => {
    const send = vi.fn(() => true);
    const dispatch = vi.fn();
    const { result } = renderHook(() => useOlderPages(live(), send, dispatch));
    act(() => { result.current!.loadOlder(); });
    const rid = dispatch.mock.calls[0][0].rid;
    expect(dispatch).toHaveBeenCalledWith({ type: 'older-start', rid });
    expect(send).toHaveBeenCalledWith({ t: 'older', rid, before: 50, limit: OLDER_LIMITS.pageMax });
    expect(result.current).toMatchObject({ hasMore: true, loadingOlder: false });
  });

  it('does nothing with nothing older, while a request waits, or with no cursor', () => {
    const send = vi.fn(() => true);
    const dispatch = vi.fn();
    for (const o of [live({ hasMore: false }), live({ loading: true }), live({ next: null })]) {
      const { result } = renderHook(() => useOlderPages(o, send, dispatch));
      act(() => { result.current?.loadOlder(); });
    }
    expect(send).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('spaces requests out (the relay limits them): a second one goes after the gap', () => {
    vi.useFakeTimers();
    const send = vi.fn(() => true);
    const dispatch = vi.fn();
    const { result, rerender } = renderHook(({ o }) => useOlderPages(o, send, dispatch), { initialProps: { o: live() } });
    act(() => { result.current!.loadOlder(); });
    act(() => { result.current!.loadOlder(); }); // still waiting: ignored
    rerender({ o: live({ next: 40 }) }); // the answer came
    act(() => { result.current!.loadOlder(); });
    expect(send).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(OLDER_REQUEST_GAP_MS); });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('after a retryable refusal the next request waits until `wait`', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const send = vi.fn(() => true);
    const { result } = renderHook(() => useOlderPages(live({ wait: 10_000 + OLDER_RETRY_MS }), send, vi.fn()));
    act(() => { result.current!.loadOlder(); });
    expect(send).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(OLDER_RETRY_MS); });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('not sent (the socket is down): the wait ends at once; no answer in time: the wait ends and paging stops', () => {
    vi.useFakeTimers();
    const dispatch = vi.fn();
    const down = renderHook(() => useOlderPages(live(), () => false, dispatch));
    act(() => { down.result.current!.loadOlder(); });
    const rid = dispatch.mock.calls[0][0].rid;
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'older-end', rid });
    dispatch.mockClear();
    const quiet = renderHook(() => useOlderPages(live(), () => true, dispatch));
    act(() => { quiet.result.current!.loadOlder(); });
    const rid2 = dispatch.mock.calls[0][0].rid;
    act(() => { vi.advanceTimersByTime(OLDER_TIMEOUT_MS); });
    expect(dispatch).toHaveBeenLastCalledWith({ type: 'older-end', rid: rid2, stop: true });
  });
});

describe('the chat body pages like the owner\'s', () => {
  it('shareChatSource passes the paging through to ChatBody', () => {
    const paging = { hasMore: true, loadingOlder: false, loadOlder: () => {} };
    expect(shareChatSource({ items: [], busy: false, connected: true, paging }, () => null).source.paging).toBe(paging);
  });

  it('shows "Load earlier messages", and a prepend keeps the rows that were there (the scroller keeps the reader\'s place on them)', () => {
    const loadOlder = vi.fn();
    const paging = { hasMore: true, loadingOlder: false, loadOlder };
    // The same item objects, as the reducer keeps them (prependItems never copies the items the page has).
    const base = [item(50, 'fifty'), item(51, 'fifty-one')];
    const { container, rerender } = render(<PrettyView items={base} busy={false} paging={paging} />);
    act(() => { screen.getByText('Load earlier messages').click(); });
    expect(loadOlder).toHaveBeenCalled();
    const fifty = container.querySelector('[data-share-item="50"]')!;
    expect(fifty).not.toBeNull();
    rerender(<PrettyView items={prependItems(base, [item(48, 'forty-eight'), item(49, 'forty-nine')])} busy={false} paging={{ ...paging, hasMore: false }} />);
    expect(container.querySelector('[data-share-item="50"]')).toBe(fifty);
    const anchors = Array.from(container.querySelectorAll('[data-share-item]')).map((e) => e.getAttribute('data-share-item'));
    expect(anchors).toEqual(['48', '49', '50', '51']);
    expect(screen.queryByText('Load earlier messages')).toBeNull();
  });

  it('while a page loads, the owner\'s "Loading earlier" pill shows', () => {
    render(<PrettyView items={[item(50)]} busy={false} paging={{ hasMore: true, loadingOlder: true, loadOlder: () => {} }} />);
    expect(screen.getByText(/Loading earlier/)).toBeTruthy();
  });
});
