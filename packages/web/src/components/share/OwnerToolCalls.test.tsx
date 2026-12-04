// Viewers follow the owner's "show or hide tool calls" choice (owner 2026-12-02), the owner's side: the page
// sends the thread's choice on the share socket when a live share is open, again on each change, and again
// when the daemon's socket (re)connects (its `viewers` frame), so the daemon and the room always hold it.
import { renderHook, cleanup } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { ShareFrame, ShareFrameListener } from '../../api/share-socket';
import { useOwnerToolCallsSender } from './OwnerToolCalls';

afterEach(() => { cleanup(); vi.useRealTimers(); });

function fakeSocket(active = true, open = true) {
  const listeners = new Set<ShareFrameListener>();
  const sent: ShareFrame[] = [];
  const sock = {
    active,
    open,
    send: (f: ShareFrame) => { if (!sock.open) return false; sent.push(f); return true; },
    subscribe: (fn: ShareFrameListener) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    emit: (f: ShareFrame) => { for (const fn of listeners) fn(f); },
    sent,
  };
  return sock;
}

describe('useOwnerToolCallsSender', () => {
  it('sends the choice when the socket is active, and again on each change', () => {
    const s = fakeSocket();
    const { rerender } = renderHook(({ shown }) => useOwnerToolCallsSender(s, shown), { initialProps: { shown: false } });
    expect(s.sent).toEqual([{ t: 'tool-calls', shown: false }]);
    rerender({ shown: true });
    expect(s.sent.at(-1)).toEqual({ t: 'tool-calls', shown: true });
    expect(s.sent).toHaveLength(2);
  });

  it('sends nothing with no socket, or while the owner is not on the thread', () => {
    const s = fakeSocket(false);
    renderHook(() => useOwnerToolCallsSender(s, true));
    renderHook(() => useOwnerToolCallsSender(null, true));
    expect(s.sent).toEqual([]);
  });

  it('a frame the socket could not send (not open yet) is tried again', () => {
    vi.useFakeTimers();
    const s = fakeSocket(true, false);
    renderHook(() => useOwnerToolCallsSender(s, true));
    expect(s.sent).toEqual([]);
    s.open = true;
    vi.advanceTimersByTime(600);
    expect(s.sent).toEqual([{ t: 'tool-calls', shown: true }]);
    vi.advanceTimersByTime(5000);
    expect(s.sent).toHaveLength(1);
  });

  it('the daemon socket (re)connects (its viewers frame): the choice goes again', () => {
    const s = fakeSocket();
    renderHook(() => useOwnerToolCallsSender(s, true));
    s.emit({ t: 'viewers', list: [], mode: 'view' });
    expect(s.sent).toEqual([{ t: 'tool-calls', shown: true }, { t: 'tool-calls', shown: true }]);
  });
});
