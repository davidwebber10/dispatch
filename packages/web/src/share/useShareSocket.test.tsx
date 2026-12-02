// The viewer socket recovers from a socket that died with no close event (relay deploy, a phone that slept):
// keepalive pings (protocol.ts KEEPALIVE), and the terminal ends stay terminal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { KEEPALIVE } from './protocol';

vi.mock('./api', () => ({
  socketUrl: (id: string) => `ws://relay.test/api/shares/${id}/ws`,
  getInfo: vi.fn(async () => ({ exists: true, locked: false })),
  getMe: vi.fn(async () => ({ ok: true, name: 'Ana' })),
}));

import { BACKOFF_MS, useShareSocket } from './useShareSocket';

class FakeWS {
  static OPEN = 1;
  static all: FakeWS[] = [];
  readyState = 0;
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWS.all.push(this); }
  send(s: string) { this.sent.push(s); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; this.readyState = 3; }
  // test helpers
  open() { this.readyState = 1; this.onopen?.(); }
  recv(frame: unknown) { this.onmessage?.({ data: typeof frame === 'string' ? frame : JSON.stringify(frame) }); }
  drop(code = 1006, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  pings() { return this.sent.filter((s) => s === KEEPALIVE.ping).length; }
}

const flush = async () => { await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); }); };

function setup() {
  const dispatch = vi.fn();
  const feed = { reset: vi.fn(), push: vi.fn() };
  const onSignedOut = vi.fn();
  const r = renderHook(() => useShareSocket('abcdefghijk2', true, { dispatch, feed: feed as never, onSignedOut }));
  return { dispatch, onSignedOut, r };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeWS.all = [];
  vi.stubGlobal('WebSocket', FakeWS);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useShareSocket keepalive', () => {
  it('pings at open and every KEEPALIVE.everyMs; a pong never reaches the reducer', () => {
    const { dispatch } = setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    expect(ws.pings()).toBe(1);
    act(() => ws.recv(KEEPALIVE.pong));
    expect(dispatch.mock.calls.some(([a]) => a.type === 'frame')).toBe(false);
    act(() => { vi.advanceTimersByTime(KEEPALIVE.everyMs); });
    expect(ws.pings()).toBe(2);
  });

  it('a socket that stops answering is dropped and opened again, with no refresh', async () => {
    const { dispatch } = setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    act(() => ws.recv(KEEPALIVE.pong)); // this relay answers pings
    // Then the socket dies with no close event: nothing comes back.
    act(() => { vi.advanceTimersByTime(KEEPALIVE.everyMs + KEEPALIVE.timeoutMs + 1); });
    expect(ws.closed).not.toBeNull();
    expect(dispatch).toHaveBeenCalledWith({ type: 'socket', open: false });
    act(() => { vi.advanceTimersByTime(BACKOFF_MS[0]); });
    await flush();
    expect(FakeWS.all).toHaveLength(2);
    expect(FakeWS.all[1].url).toBe('ws://relay.test/api/shares/abcdefghijk2/ws');
  });

  it('an older relay that never answers pings is not dropped for that', () => {
    setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    act(() => { vi.advanceTimersByTime(5 * (KEEPALIVE.everyMs + KEEPALIVE.timeoutMs)); });
    expect(ws.closed).toBeNull();
    expect(FakeWS.all).toHaveLength(1);
  });

  it('back on the page (visible) or back online: a ping at once, so a dead socket shows within the timeout', () => {
    setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    act(() => ws.recv(KEEPALIVE.pong));
    const before = ws.pings();
    act(() => { window.dispatchEvent(new Event('online')); });
    expect(ws.pings()).toBe(before + 1);
    act(() => { vi.advanceTimersByTime(KEEPALIVE.timeoutMs + 1); });
    expect(ws.closed).not.toBeNull();
  });

  it('a late close event of the dropped socket does not start a second reconnect', async () => {
    setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    act(() => ws.recv(KEEPALIVE.pong));
    act(() => { vi.advanceTimersByTime(KEEPALIVE.everyMs + KEEPALIVE.timeoutMs + 1); });
    act(() => ws.drop(1006));
    act(() => { vi.advanceTimersByTime(BACKOFF_MS[1] + 10); });
    await flush();
    expect(FakeWS.all).toHaveLength(2);
  });
});

describe('useShareSocket reconnect', () => {
  it('reconnects after a relay deploy (1001, 1006, 1012) with backoff', async () => {
    setup();
    for (const code of [1001, 1006, 1012]) {
      const ws = FakeWS.all.at(-1)!;
      act(() => ws.open());
      act(() => ws.drop(code));
      act(() => { vi.advanceTimersByTime(BACKOFF_MS[0]); });
      await flush();
    }
    expect(FakeWS.all).toHaveLength(4);
  });

  it('a real end (4001 revoked) stays terminal: no reconnect, no pings', async () => {
    const { dispatch } = setup();
    const ws = FakeWS.all[0];
    act(() => ws.open());
    act(() => ws.drop(4001, 'expired'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'ended', reason: 'expired' });
    act(() => { vi.advanceTimersByTime(60_000); });
    await flush();
    expect(FakeWS.all).toHaveLength(1);
    expect(ws.pings()).toBe(1);
  });
});
