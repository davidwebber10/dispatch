import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareFrame, ShareFrameListener, ShareSocket } from '../../api/share-socket';
import { DRAFT_STALE_MS, createDraftThrottle, ownerDraftsOn, setOwnerDraftsOn, useViewerDrafts } from './liveDrafts';

function fakeSocket() {
  const listeners = new Set<ShareFrameListener>();
  const sent: ShareFrame[] = [];
  const socket: ShareSocket = { send: (f) => { sent.push(f); return true; }, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  return { socket, sent, emit: (f: ShareFrame) => listeners.forEach((fn) => fn(f)) };
}
const who = (id: string, name = id) => ({ id, name, color: 'var(--term-cyan)' });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); localStorage.clear(); });

describe('useViewerDrafts', () => {
  it('keeps one draft per person, oldest first, newest typist at the end', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => useViewerDrafts(s.socket));
    act(() => { s.emit({ t: 'draft', who: who('a', 'Ann'), text: 'hel' }); });
    act(() => { s.emit({ t: 'draft', who: who('b', 'Bo'), text: 'yo' }); });
    act(() => { s.emit({ t: 'draft', who: who('a', 'Ann'), text: 'hello' }); });
    expect(result.current.map((d) => [d.who.name, d.text])).toEqual([['Ann', 'hello'], ['Bo', 'yo']]);
  });

  it('tags each draft with the link it came from (null when the frame has no mode)', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => useViewerDrafts(s.socket));
    act(() => { s.emit({ t: 'draft', who: who('a'), text: 'x', mode: 'interact', shareId: 'i' }); });
    act(() => { s.emit({ t: 'draft', who: who('b'), text: 'y', mode: 'view', shareId: 'v' }); });
    act(() => { s.emit({ t: 'draft', who: who('c'), text: 'z' }); });
    expect(result.current.map((d) => [d.who.id, d.mode])).toEqual([['a', 'interact'], ['b', 'view'], ['c', null]]);
  });

  it('drops a draft on empty text, and the owner echo never shows', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => useViewerDrafts(s.socket));
    act(() => { s.emit({ t: 'draft', who: who('a'), text: 'x' }); s.emit({ t: 'draft', who: who('owner'), text: 'mine' }); });
    expect(result.current).toHaveLength(1);
    act(() => { s.emit({ t: 'draft', who: who('a'), text: '' }); });
    expect(result.current).toHaveLength(0);
  });

  it('drops a draft after 5 s with no update; an update starts the 5 s again', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => useViewerDrafts(s.socket));
    act(() => { s.emit({ t: 'draft', who: who('a'), text: 'x' }); });
    act(() => { vi.advanceTimersByTime(DRAFT_STALE_MS - 100); });
    act(() => { s.emit({ t: 'draft', who: who('a'), text: 'xy' }); });
    act(() => { vi.advanceTimersByTime(DRAFT_STALE_MS - 100); });
    expect(result.current).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current).toHaveLength(0);
  });

  it('ignores frames that are not drafts or have no who', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => useViewerDrafts(s.socket));
    act(() => { s.emit({ t: 'presence', who: who('a'), cursor: null, sel: null }); s.emit({ t: 'draft', text: 'x' }); });
    expect(result.current).toHaveLength(0);
  });
});

describe('createDraftThrottle', () => {
  it('sends at most one frame per 100 ms, the latest text last', () => {
    const out: string[] = [];
    const th = createDraftThrottle((t) => out.push(t), 100);
    th.push('a'); th.push('ab'); th.push('abc');
    expect(out).toEqual(['a']);
    vi.advanceTimersByTime(100);
    expect(out).toEqual(['a', 'abc']);
    // 25 keys in one second make at most 10-11 frames.
    out.length = 0;
    for (let i = 0; i < 25; i++) { th.push(`k${i}`); vi.advanceTimersByTime(40); }
    vi.advanceTimersByTime(200);
    expect(out.length).toBeLessThanOrEqual(11);
    expect(out.at(-1)).toBe('k24');
  });

  it('an empty text (send or clear) goes at once and drops the waiting one', () => {
    const out: string[] = [];
    const th = createDraftThrottle((t) => out.push(t), 100);
    th.push('a'); th.push('ab'); th.push('');
    vi.advanceTimersByTime(500);
    expect(out).toEqual(['a', '']);
  });
});

describe('the owner typing switch', () => {
  it('is off by default and remembered per share', () => {
    expect(ownerDraftsOn('s1')).toBe(false);
    setOwnerDraftsOn('s1', true);
    expect(ownerDraftsOn('s1')).toBe(true);
    expect(ownerDraftsOn('s2')).toBe(false);
    setOwnerDraftsOn('s1', false);
    expect(ownerDraftsOn('s1')).toBe(false);
  });
});
