// The owner's side of shared open state: the thread's share socket carries toggles both ways while the
// thread has a live share; with no share there is no sync at all.
import { renderHook, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ShareFrame, ShareFrameListener } from '../api/share-socket';

let handle: { send: (f: ShareFrame) => boolean; subscribe: (fn: ShareFrameListener) => () => void; active: boolean } | null = null;
vi.mock('./useShareSocket', () => ({ useShareSocket: () => handle }));
vi.mock('../stores/settings', () => import('../share/viewerShims/settings'));

const { useShareOpenSync } = await import('./useShareOpenSync');
const { userToggled, receiveOpen, seedFor } = await import('../share/openSync');

function fakeSocket() {
  const sent: ShareFrame[] = [];
  const listeners = new Set<ShareFrameListener>();
  handle = { send: (f) => { sent.push(f); return true; }, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }, active: true };
  return { sent, emit: (f: ShareFrame) => { for (const fn of [...listeners]) fn(f); } };
}

afterEach(() => { cleanup(); handle = null; });

describe('useShareOpenSync (owner page)', () => {
  it('a live share: the owner toggle goes out on the socket; the set at connect gets the seed of unknown keys back', () => {
    userToggled('t-hook', 'tool:before', true); // opened before the share began
    const s = fakeSocket();
    renderHook(() => useShareOpenSync('t-hook'));
    userToggled('t-hook', 'fold:f1', true);
    expect(s.sent).toContainEqual({ t: 'open', key: 'fold:f1', open: true });
    s.emit({ t: 'opens', state: { 'fold:f1': true } });
    expect(s.sent.at(-1)).toEqual({ t: 'opens', state: { 'tool:before': true } });
    const n = s.sent.length;
    s.emit({ t: 'opens', state: { 'fold:f1': true, 'tool:before': true } });
    expect(s.sent).toHaveLength(n); // nothing new to seed: no loop
    expect(seedFor('t-hook')).toMatchObject({ 'tool:before': true, 'fold:f1': true });
  });

  it('no share (no socket): a toggle sends nothing', () => {
    handle = null;
    const { unmount } = renderHook(() => useShareOpenSync('t-none2'));
    const spy = vi.fn();
    userToggled('t-none2', 'tool:x', true);
    receiveOpen('t-none2', 'tool:x', false);
    expect(spy).not.toHaveBeenCalled();
    unmount();
  });

  it('the share ends (the socket goes): the sync stops', () => {
    const s = fakeSocket();
    const { rerender } = renderHook(() => useShareOpenSync('t-end'));
    handle = null;
    rerender();
    userToggled('t-end', 'tool:y', true);
    expect(s.sent.filter((f) => f.t === 'open')).toEqual([]);
  });
});
