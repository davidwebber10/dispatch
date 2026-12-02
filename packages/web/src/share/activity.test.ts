import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVITY_MIN_MS, isPageActive, useActivitySender } from './activity';

let visibility: DocumentVisibilityState = 'visible';
let focused = true;
beforeEach(() => {
  vi.useFakeTimers();
  visibility = 'visible'; focused = true;
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  vi.spyOn(document, 'hasFocus').mockImplementation(() => focused);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const blur = () => act(() => { focused = false; window.dispatchEvent(new Event('blur')); });
const focus = () => act(() => { focused = true; window.dispatchEvent(new Event('focus')); });
const hide = () => act(() => { visibility = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); });

describe('useActivitySender (viewer page)', () => {
  it('active = visible and focused', () => {
    expect(isPageActive()).toBe(true);
    focused = false;
    expect(isPageActive()).toBe(false);
    focused = true; visibility = 'hidden';
    expect(isPageActive()).toBe(false);
  });

  it('sends the state once connected, then each change only', () => {
    const send = vi.fn();
    const { rerender } = renderHook(({ on }) => useActivitySender(send, on), { initialProps: { on: false } });
    expect(send).not.toHaveBeenCalled();
    rerender({ on: true });
    expect(send.mock.calls).toEqual([[true]]);
    act(() => { window.dispatchEvent(new Event('focus')); }); // no change: nothing
    expect(send).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(ACTIVITY_MIN_MS); });
    blur();
    expect(send.mock.calls.at(-1)).toEqual([false]);
  });

  it('keeps to one frame per window: a quick blur-focus-blur sends the last state at the end', () => {
    const send = vi.fn();
    renderHook(() => useActivitySender(send, true));
    blur(); focus(); blur();
    expect(send.mock.calls).toEqual([[true]]);
    act(() => { vi.advanceTimersByTime(ACTIVITY_MIN_MS); });
    expect(send.mock.calls).toEqual([[true], [false]]);
    expect(ACTIVITY_MIN_MS).toBeGreaterThanOrEqual(500); // the room takes 2 a second
  });

  it('a hidden tab counts as not active; a reconnect sends the state again', () => {
    const send = vi.fn();
    const { rerender } = renderHook(({ on }) => useActivitySender(send, on), { initialProps: { on: true } });
    act(() => { vi.advanceTimersByTime(ACTIVITY_MIN_MS); });
    hide();
    expect(send.mock.calls.at(-1)).toEqual([false]);
    rerender({ on: false });
    act(() => { vi.advanceTimersByTime(ACTIVITY_MIN_MS); });
    rerender({ on: true });
    expect(send.mock.calls.at(-1)).toEqual([false]);
    expect(send).toHaveBeenCalledTimes(3);
  });
});
