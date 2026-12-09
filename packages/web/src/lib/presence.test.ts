import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { presenceOf, startPresence, ACTIVE_WINDOW_MS, type PresenceReport } from './presence';
import { useViewing } from '../stores/viewing';
import { useSettings } from '../stores/settings';

describe('presenceOf', () => {
  it.each([
    [{ visible: true, lastUsedAt: 0, now: 180_000, viewingId: 't1', chatOnScreen: false }, { foreground: true, activeTerminalId: 't1' }],
    [{ visible: true, lastUsedAt: 0, now: 180_001, viewingId: 't1', chatOnScreen: true }, { foreground: false, activeTerminalId: null }],
    [{ visible: false, lastUsedAt: 0, now: 1, viewingId: null, chatOnScreen: true }, { foreground: false, activeTerminalId: null }],
    [{ visible: true, lastUsedAt: 0, now: 1, viewingId: null, chatOnScreen: true }, { foreground: true, activeTerminalId: null, view: 'chat' }],
  ])('presenceOf(%o)', (input, out) => expect(presenceOf(input)).toEqual(out));

  it('the active window is 3 minutes', () => expect(ACTIVE_WINDOW_MS).toBe(180_000));
});

describe('startPresence', () => {
  let now: number;
  let send: ReturnType<typeof vi.fn<(r: PresenceReport) => void>>;
  let stop: (() => void) | null;

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_000_000;
    send = vi.fn<(r: PresenceReport) => void>();
    stop = null;
    useViewing.setState({ id: null, chat: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });
  afterEach(() => {
    stop?.();
    vi.useRealTimers();
    useViewing.setState({ id: null, chat: false });
    delete (document as any).visibilityState;
  });

  it('reports from a browser that has notifications off', () => {
    useSettings.setState({ pushEnabled: false }); useViewing.setState({ id: null, chat: true });
    stop = startPresence({ send, now: () => now });
    expect(send).toHaveBeenLastCalledWith({ foreground: true, activeTerminalId: null, view: 'chat' });
  });

  it('after 3 minutes with no use it reports the background, and a use reports the foreground at once', () => {
    stop = startPresence({ send, now: () => now });
    now += 181_000; vi.advanceTimersByTime(60_000);
    expect(send).toHaveBeenLastCalledWith({ foreground: false, activeTerminalId: null });
    send.mockClear(); window.dispatchEvent(new Event('pointerdown'));
    expect(send).toHaveBeenCalledTimes(1); expect(send.mock.calls[0][0].foreground).toBe(true);
  });

  it('a use while the last report said the foreground sends nothing more', () => {
    stop = startPresence({ send, now: () => now });
    send.mockClear();
    window.dispatchEvent(new Event('pointermove'));
    window.dispatchEvent(new Event('keydown'));
    expect(send).not.toHaveBeenCalled();
  });

  it('reports at each change of the viewed thread or of Chat on screen, and on visibilitychange', () => {
    stop = startPresence({ send, now: () => now });
    useViewing.getState().set('t1');
    expect(send).toHaveBeenLastCalledWith({ foreground: true, activeTerminalId: 't1' });
    useViewing.getState().setChat(true);
    expect(send).toHaveBeenLastCalledWith({ foreground: true, activeTerminalId: 't1', view: 'chat' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(send).toHaveBeenLastCalledWith({ foreground: false, activeTerminalId: null });
  });

  it('the stop function removes the listeners and the interval', () => {
    stop = startPresence({ send, now: () => now });
    stop(); stop = null;
    send.mockClear();
    now += 181_000;
    window.dispatchEvent(new Event('pointerdown'));
    useViewing.getState().set('t2');
    vi.advanceTimersByTime(60_000);
    expect(send).not.toHaveBeenCalled();
  });
});
