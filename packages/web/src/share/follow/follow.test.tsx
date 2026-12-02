// Follow the owner's scroll (owner 2026-12-02): a viewer ticks "Follow David's scroll" and their transcript
// goes where the owner's goes. Positions travel by content (an item's journal seq and a fraction of its box),
// never pixels: the two pages have other widths and heights.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { readScroll, scrollTargetFor, FOLLOW_KEY, loadFollow, saveFollow } from './scroll';
import { useOwnerScrollSender, roomHasViewers } from './useOwnerScrollSender';
import { useFollowScroll } from './useFollowScroll';
import { firstName, useFollowSetting } from './FollowToggle';
import { initialState, shareReducer } from '../state';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

/**
 * A scrolling container (view 0..400 on screen) whose items move with its scrollTop, as a real one.
 * Item tops in content coordinates: `tops`, each `h` tall.
 */
function scroller(items: { id: string; top: number; h: number }[], opts: { clientHeight?: number; scrollHeight?: number } = {}) {
  const c = document.createElement('div');
  c.innerHTML = items.map((it) => `<div data-share-item="${it.id}"><p>x</p></div>`).join('');
  document.body.appendChild(c);
  let top = 0;
  const clientHeight = opts.clientHeight ?? 400;
  const scrollHeight = opts.scrollHeight ?? Math.max(...items.map((i) => i.top + i.h));
  const calls: { top: number; behavior?: string }[] = [];
  Object.defineProperty(c, 'scrollTop', { get: () => top, set: (v: number) => { top = Math.max(0, Math.min(v, scrollHeight - clientHeight)); }, configurable: true });
  Object.defineProperty(c, 'clientHeight', { get: () => clientHeight, configurable: true });
  Object.defineProperty(c, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  (c as HTMLElement & { scrollTo: unknown }).scrollTo = ((o: ScrollToOptions) => { calls.push({ top: o.top ?? 0, behavior: o.behavior }); c.scrollTop = o.top ?? 0; }) as never;
  box(c, rect(0, 0, 600, clientHeight));
  const els = Array.from(c.querySelectorAll<HTMLElement>('[data-share-item]'));
  els.forEach((el, i) => { el.getBoundingClientRect = () => rect(0, items[i].top - top, 600, items[i].h); });
  return { c, calls, setTop: (v: number) => { top = v; } };
}

const reducedMotion = (on: boolean) => {
  window.matchMedia = ((q: string) => ({ matches: on && q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} })) as never;
};

let savedMatchMedia: typeof window.matchMedia;
beforeEach(() => { savedMatchMedia = window.matchMedia; try { localStorage.clear(); } catch { /* none */ } });
afterEach(() => { document.body.innerHTML = ''; window.matchMedia = savedMatchMedia; vi.useRealTimers(); });

describe('readScroll: the top item in view, a fraction of it, and the bottom flag', () => {
  it('names the item at the top edge and how far down it the edge is', () => {
    const { c, setTop } = scroller([{ id: '10', top: 0, h: 200 }, { id: '11', top: 200, h: 400 }, { id: '12', top: 600, h: 600 }]);
    setTop(300);
    expect(readScroll(c)).toEqual({ item: '11', fy: 0.25, bottom: false });
  });
  it('says bottom when the view is at the end', () => {
    const { c, setTop } = scroller([{ id: '10', top: 0, h: 600 }, { id: '11', top: 600, h: 400 }]);
    setTop(600);
    expect(readScroll(c).bottom).toBe(true);
  });
  it('is item null with no anchors in the view', () => {
    const c = document.createElement('div');
    document.body.appendChild(c);
    expect(readScroll(c).item).toBeNull();
  });
});

describe('scrollTargetFor: the same content at the top on another page', () => {
  it('puts the fraction of the item at the top edge, whatever the item heights are here', () => {
    // On this (narrower) page item 11 is 800 tall and starts at 300.
    const { c } = scroller([{ id: '10', top: 0, h: 300 }, { id: '11', top: 300, h: 800 }, { id: '12', top: 1100, h: 900 }]);
    expect(scrollTargetFor(c, { item: '11', fy: 0.25, bottom: false })).toBe(500);
  });
  it('pins to the end for bottom', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 1000 }]);
    expect(scrollTargetFor(c, { item: '10', fy: 0, bottom: true })).toBe(600);
  });
  it('goes to the nearest loaded item when the item is not on this page', () => {
    const { c } = scroller([{ id: '20', top: 0, h: 500 }, { id: '21', top: 500, h: 500 }, { id: '22', top: 1000, h: 1000 }]);
    // Older than anything here: the top of the first item.
    expect(scrollTargetFor(c, { item: '5', fy: 0.5, bottom: false })).toBe(0);
    // Between loaded items (no element for it): the nearest one.
    expect(scrollTargetFor(c, { item: '23', fy: 0, bottom: false })).toBe(1600);
  });
  it('is null when there is nothing to go to', () => {
    const { c } = scroller([{ id: '20', top: 0, h: 500 }]);
    expect(scrollTargetFor(c, { item: null, fy: 0, bottom: false })).toBeNull();
  });
});

describe('the setting', () => {
  it('is off by default and remembered in localStorage', () => {
    expect(loadFollow()).toBe(false);
    saveFollow(true);
    expect(localStorage.getItem(FOLLOW_KEY)).toBe('1');
    expect(loadFollow()).toBe(true);
    saveFollow(false);
    expect(loadFollow()).toBe(false);
  });
  it('survives storage that throws', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(loadFollow()).toBe(false);
    expect(() => saveFollow(true)).not.toThrow();
    get.mockRestore(); set.mockRestore();
  });
  it('useFollowSetting persists a change (the switch lives in the settings menu: settings/settings.test.tsx)', () => {
    const first = renderHook(() => useFollowSetting());
    expect(first.result.current[0]).toBe(false);
    act(() => { first.result.current[1](true); });
    expect(first.result.current[0]).toBe(true);
    first.unmount();
    expect(renderHook(() => useFollowSetting()).result.current[0]).toBe(true);
  });
  it('firstName: the first word, or null', () => {
    expect(firstName('David Webber')).toBe('David');
    expect(firstName('  ')).toBeNull();
    expect(firstName(null)).toBeNull();
  });
});

describe('useFollowScroll: the viewer follows', () => {
  const pos = (item: string, fy: number, bottom = false) => ({ item, fy, bottom });

  it('applies the owner anchor while on, and nothing while off', () => {
    const { c, calls } = scroller([{ id: '10', top: 0, h: 300 }, { id: '11', top: 300, h: 800 }, { id: '12', top: 1100, h: 900 }]);
    const onManual = vi.fn();
    const { rerender } = renderHook(({ p, on }) => useFollowScroll(c, p, on, onManual), { initialProps: { p: pos('11', 0.25), on: false } });
    expect(calls).toEqual([]);
    rerender({ p: pos('11', 0.25), on: true });
    expect(c.scrollTop).toBe(500);
    rerender({ p: pos('12', 0), on: true });
    expect(c.scrollTop).toBe(1100);
  });

  it('pins to the bottom when the owner is at the bottom', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    renderHook(() => useFollowScroll(c, pos('10', 0, true), true, () => {}));
    expect(c.scrollTop).toBe(1600);
  });

  it('animates, but jumps under prefers-reduced-motion', () => {
    const a = scroller([{ id: '10', top: 0, h: 2000 }]);
    reducedMotion(false);
    renderHook(() => useFollowScroll(a.c, pos('10', 0.5), true, () => {}));
    expect(a.calls.at(-1)?.behavior).toBe('smooth');
    document.body.innerHTML = '';
    const b = scroller([{ id: '10', top: 0, h: 2000 }]);
    reducedMotion(true);
    renderHook(() => useFollowScroll(b.c, pos('10', 0.5), true, () => {}));
    expect(b.calls.at(-1)?.behavior).toBe('auto');
  });

  it('a manual scroll (wheel, touch drag, keys) detaches; its own scrolls do not', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    const onManual = vi.fn();
    renderHook(() => useFollowScroll(c, pos('10', 0.5), true, onManual));
    fireEvent.scroll(c);
    expect(onManual).not.toHaveBeenCalled();
    // A sideways wheel (a code block that scrolls sideways) is not a scroll of the thread.
    fireEvent.wheel(c, { deltaX: 40, deltaY: 0 });
    expect(onManual).not.toHaveBeenCalled();
    fireEvent.wheel(c, { deltaY: -120 });
    expect(onManual).toHaveBeenCalledTimes(1);
  });

  it('a touch drag up or down detaches; a tap does not', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    const onManual = vi.fn();
    renderHook(() => useFollowScroll(c, pos('10', 0.5), true, onManual));
    fireEvent.touchStart(c, { touches: [{ clientX: 10, clientY: 100 }] });
    fireEvent.touchEnd(c, { touches: [] });
    expect(onManual).not.toHaveBeenCalled();
    fireEvent.touchStart(c, { touches: [{ clientX: 10, clientY: 100 }] });
    fireEvent.touchMove(c, { touches: [{ clientX: 12, clientY: 160 }] });
    expect(onManual).toHaveBeenCalledTimes(1);
  });

  it('scroll keys detach, but not while typing in a field', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    const onManual = vi.fn();
    renderHook(() => useFollowScroll(c, pos('10', 0.5), true, onManual));
    fireEvent.keyDown(input, { key: 'PageUp' });
    expect(onManual).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'PageUp' });
    expect(onManual).toHaveBeenCalledTimes(1);
  });

  it('keys used inside the settings menu or on a control do not detach', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    const sw = document.createElement('button');
    sw.setAttribute('role', 'menuitemcheckbox');
    menu.appendChild(sw);
    const plain = document.createElement('button');
    document.body.append(menu, plain);
    const onManual = vi.fn();
    renderHook(() => useFollowScroll(c, pos('10', 0.5), true, onManual));
    fireEvent.keyDown(sw, { key: 'ArrowDown' });
    fireEvent.keyDown(sw, { key: ' ' });
    fireEvent.keyDown(plain, { key: ' ' });
    expect(onManual).not.toHaveBeenCalled();
    menu.remove(); plain.remove();
  });

  it('does not listen for manual scrolls while off', () => {
    const { c } = scroller([{ id: '10', top: 0, h: 2000 }]);
    const onManual = vi.fn();
    renderHook(() => useFollowScroll(c, pos('10', 0.5), false, onManual));
    fireEvent.wheel(c, { deltaY: -120 });
    expect(onManual).not.toHaveBeenCalled();
  });
});

describe('useOwnerScrollSender: the owner side', () => {
  it('sends the position at most 10 a second, only on a change, and only while enabled', () => {
    vi.useFakeTimers();
    const { c, setTop } = scroller([{ id: '10', top: 0, h: 1000 }, { id: '11', top: 1000, h: 1000 }, { id: '12', top: 2000, h: 1000 }]);
    const send = vi.fn();
    const { rerender } = renderHook(({ on }) => useOwnerScrollSender(c, send, on), { initialProps: { on: false } });
    fireEvent.scroll(c);
    vi.advanceTimersByTime(200);
    expect(send).not.toHaveBeenCalled();
    // On: the current position goes out at once.
    rerender({ on: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toEqual({ t: 'scroll', item: '10', fy: 0, bottom: false });
    // A burst of scrolls within 100 ms: one more frame, with the last position.
    for (let y = 10; y <= 500; y += 10) { setTop(y); fireEvent.scroll(c); }
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual({ t: 'scroll', item: '10', fy: 0.5, bottom: false });
    // No change: nothing.
    fireEvent.scroll(c);
    vi.advanceTimersByTime(200);
    expect(send).toHaveBeenCalledTimes(2);
    // Off again: nothing.
    rerender({ on: false });
    setTop(1500); fireEvent.scroll(c);
    vi.advanceTimersByTime(200);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('at the bottom, new output that moves the top item sends nothing more', () => {
    vi.useFakeTimers();
    const { c, setTop } = scroller([{ id: '10', top: 0, h: 1000 }, { id: '11', top: 1000, h: 1000 }]);
    setTop(1600);
    const send = vi.fn();
    renderHook(() => useOwnerScrollSender(c, send, true));
    expect(send.mock.calls[0][0].bottom).toBe(true);
    setTop(1560); fireEvent.scroll(c); // still within the bottom edge (40 px)
    vi.advanceTimersByTime(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a frame the socket could not send (not open yet) goes out again, so a viewer gets the position', () => {
    // Seen on the real owner page (2026-12-02): opened with a viewer already in the room, the first frame went
    // out before the share socket was open and was dropped; nothing more went out until the owner scrolled.
    vi.useFakeTimers();
    const { c } = scroller([{ id: '10', top: 0, h: 1000 }, { id: '11', top: 1000, h: 1000 }]);
    let open = false;
    const send = vi.fn((_f: unknown) => open);
    renderHook(() => useOwnerScrollSender(c, send, true));
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(600);
    expect(send.mock.calls.length).toBeGreaterThan(1);
    open = true;
    vi.advanceTimersByTime(600);
    const n = send.mock.calls.length;
    expect(send.mock.calls.at(-1)![0]).toEqual({ t: 'scroll', item: '10', fy: 0, bottom: false });
    // Sent: no more retries.
    vi.advanceTimersByTime(2000);
    expect(send).toHaveBeenCalledTimes(n);
  });

  it('roomHasViewers: a viewer in either room, from the socket list first, else the share list', () => {
    expect(roomHasViewers({}, [])).toBe(false);
    expect(roomHasViewers({}, [{ mode: 'view', viewers: [{ vid: 'v1', name: 'Ana' }] }])).toBe(true);
    expect(roomHasViewers({ view: [] }, [{ mode: 'view', viewers: [{ vid: 'v1', name: 'Ana' }] }])).toBe(false);
    expect(roomHasViewers({ interact: [{ vid: 'v2', name: 'Bo' }] }, [{ mode: 'view', viewers: [] }])).toBe(true);
  });
});

describe('the viewer state', () => {
  it('keeps the owner\'s last scroll position from the room, cleaned', () => {
    const s = shareReducer(initialState, { type: 'frame', frame: { t: 'scroll', item: '12', fy: 0.4, bottom: false }, now: 1 });
    expect(s.ownerScroll).toEqual({ item: '12', fy: 0.4, bottom: false });
    const bad = shareReducer(s, { type: 'frame', frame: { t: 'scroll', item: 'text', fy: 0, bottom: false } as never, now: 2 });
    expect(bad.ownerScroll).toEqual({ item: '12', fy: 0.4, bottom: false });
  });
});

