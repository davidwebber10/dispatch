import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import { anchorFromPoint, pointFromAnchor, rangeFromSelection, rectsFromRange } from './anchors';
import { cellFromPoint, cellRangeFromSelection, pointFromCell, rectsFromCells, type CellGrid } from './cli';
import { PresenceLayer, stackLabels } from './PresenceLayer';
import { usePresenceSender, type PresenceUpdate } from './usePresenceSender';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

/** A container at (100, 50) with two items stacked: a (y 50..150) and b (y 170..270), both 400 wide. */
function prettyDom() {
  const c = document.createElement('div');
  c.innerHTML = '<div data-share-item="a"><p>Hello <b>big</b> world</p></div><div data-share-item="b"><p>Second item</p></div>';
  document.body.appendChild(c);
  box(c, rect(100, 50, 400, 600));
  const [a, b] = Array.from(c.querySelectorAll('[data-share-item]'));
  box(a, rect(100, 50, 400, 100));
  box(b, rect(100, 170, 400, 100));
  return { c, a: a as HTMLElement, b: b as HTMLElement };
}

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

describe('pretty anchors', () => {
  it('stores fractions of the item under the point', () => {
    const { c } = prettyDom();
    expect(anchorFromPoint(c, 200, 75)).toEqual({ item: 'a', fx: 0.25, fy: 0.25 });
    expect(anchorFromPoint(c, 500, 270)).toEqual({ item: 'b', fx: 1, fy: 1 });
  });

  it('a point in a gap goes to the nearest item, with a fraction outside the box', () => {
    const { c } = prettyDom();
    const a = anchorFromPoint(c, 300, 158)!; // 8 px below a, 12 px above b
    expect(a.item).toBe('a');
    expect(a.fy).toBeCloseTo(1.08);
    const b = anchorFromPoint(c, 300, 165)!; // 15 px below a, 5 px above b
    expect(b.item).toBe('b');
    expect(b.fy).toBeCloseTo(-0.05);
  });

  it('no items: no anchor', () => {
    const c = document.createElement('div');
    box(c, rect(0, 0, 10, 10));
    expect(anchorFromPoint(c, 1, 1)).toBeNull();
  });

  it('pointFromAnchor gives container-local coordinates, with the scroll offset', () => {
    const { c } = prettyDom();
    expect(pointFromAnchor(c, { item: 'b', fx: 0.5, fy: 0.5 })).toEqual({ x: 200, y: 170 });
    c.scrollTop = 40;
    expect(pointFromAnchor(c, { item: 'b', fx: 0.5, fy: 0.5 })).toEqual({ x: 200, y: 210 });
    expect(pointFromAnchor(c, { item: 'zzz', fx: 0, fy: 0 })).toBeNull();
  });

  it('round trip: a point and its anchor land on the same spot', () => {
    const { c } = prettyDom();
    const an = anchorFromPoint(c, 333, 222)!;
    expect(pointFromAnchor(c, an)).toEqual({ x: 233, y: 172 });
  });
});

describe('pretty ranges', () => {
  it('rangeFromSelection: text offsets inside the item', () => {
    const { c, a } = prettyDom();
    const b = a.querySelector('b')!;
    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(a.querySelector('p')!.firstChild!, 2); // "llo "
    r.setEnd(b.firstChild!, 3); // through "big"
    sel.removeAllRanges(); sel.addRange(r);
    expect(rangeFromSelection(c, sel)).toEqual({ item: 'a', start: 2, end: 9 });
  });

  it('a collapsed selection, or one outside the items, is no range', () => {
    const { c, a } = prettyDom();
    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(a.querySelector('p')!.firstChild!, 2); r.collapse(true);
    sel.removeAllRanges(); sel.addRange(r);
    expect(rangeFromSelection(c, sel)).toBeNull();
    const outside = document.createElement('p'); outside.textContent = 'elsewhere'; document.body.appendChild(outside);
    const r2 = document.createRange(); r2.selectNodeContents(outside);
    sel.removeAllRanges(); sel.addRange(r2);
    expect(rangeFromSelection(c, sel)).toBeNull();
    expect(rangeFromSelection(c, null)).toBeNull();
  });

  it('a selection over two items is cut to the first item', () => {
    const { c, a, b } = prettyDom();
    const sel = window.getSelection()!;
    const r = document.createRange();
    r.setStart(a.querySelector('p')!.firstChild!, 6);
    r.setEnd(b.querySelector('p')!.firstChild!, 3);
    sel.removeAllRanges(); sel.addRange(r);
    expect(rangeFromSelection(c, sel)).toEqual({ item: 'a', start: 6, end: 15 });
  });

  it('rectsFromRange maps the DOM rects of the text into container-local rects', () => {
    const { c } = prettyDom();
    const spy = vi.fn(function (this: Range) {
      expect(this.toString()).toBe('llo big');
      return [rect(120, 60, 50, 18), rect(120, 80, 0, 18)] as unknown as DOMRectList;
    });
    const orig = Range.prototype.getClientRects;
    Range.prototype.getClientRects = spy as unknown as typeof orig;
    try {
      expect(rectsFromRange(c, { item: 'a', start: 2, end: 9 })).toEqual([{ x: 20, y: 10, width: 50, height: 18 }]);
      expect(rectsFromRange(c, { item: 'nope', start: 0, end: 1 })).toEqual([]);
    } finally { Range.prototype.getClientRects = orig; }
  });
});

describe('cli cells', () => {
  // 80x24 terminal drawn at (10, 20), cells 8x16; 100 lines of scrollback, scrolled up by 10.
  const term = (sel?: ReturnType<CellGrid['getSelectionPosition']>): CellGrid => ({
    cols: 80, rows: 24, buffer: { active: { viewportY: 90, baseY: 100 } }, getSelectionPosition: () => sel,
  });
  function dom() {
    const c = document.createElement('div');
    const screen = document.createElement('div');
    c.appendChild(screen);
    box(c, rect(0, 0, 800, 600));
    box(screen, rect(10, 20, 640, 384));
    return { c, screen };
  }

  it('cellFromPoint: a row counted from the live screen top (negative = scrollback)', () => {
    const { screen } = dom();
    expect(cellFromPoint(term(), screen, 10 + 8 * 5 + 1, 20 + 16 * 3 + 1)).toEqual({ col: 5, row: -7 });
    expect(cellFromPoint(term(), screen, 5, 25)).toBeNull();
  });

  it('cellRangeFromSelection uses xterm 0-based buffer positions', () => {
    expect(cellRangeFromSelection(term({ start: { x: 2, y: 101 }, end: { x: 7, y: 102 } }))).toEqual({ start: { col: 2, row: 1 }, end: { col: 7, row: 2 } });
    expect(cellRangeFromSelection(term())).toBeNull();
  });

  it('pointFromCell and rectsFromCells place cells on this screen, skipping rows out of view', () => {
    const { c, screen } = dom();
    expect(pointFromCell(c, term(), screen, { col: 5, row: -7 })).toEqual({ x: 10 + 40 + 4, y: 20 + 48 + 8 });
    expect(pointFromCell(c, term(), screen, { col: 0, row: -50 })).toBeNull();
    const rects = rectsFromCells(c, term(), screen, { start: { col: 78, row: -10 }, end: { col: 3, row: -9 } });
    expect(rects).toEqual([
      { x: 10 + 78 * 8, y: 20, width: 16, height: 16 },
      { x: 10, y: 36, width: 24, height: 16 },
    ]);
  });
});

describe('PresenceLayer', () => {
  it('draws a pointer with the name and highlight rects in the peer colour; hides stale peers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { c } = prettyDom();
    const who = { id: 'v1', name: 'Ana', color: '#e5484d' };
    const { container, rerender } = render(<PresenceLayer container={c} peers={[{ who, cursor: { item: 'a', fx: 0.5, fy: 0.5 }, sel: null }]} />);
    const ptr = container.querySelector('[data-presence-peer="v1"]') as HTMLElement;
    expect(ptr).toBeTruthy();
    expect(ptr.textContent).toBe('Ana');
    expect(ptr.style.transform).toBe('translate(200px, 50px)');
    expect(ptr.className).not.toMatch(/idle/);
    // Idle: no movement for more than 10 s, drawn faded.
    act(() => { vi.advanceTimersByTime(11_000); });
    expect((container.querySelector('[data-presence-peer="v1"]') as HTMLElement).className).toMatch(/presence-pointer--idle/);
    // Stale: no movement for more than 30 s.
    act(() => { vi.advanceTimersByTime(20_000); });
    rerender(<PresenceLayer container={c} peers={[{ who, cursor: { item: 'a', fx: 0.5, fy: 0.5 }, sel: null }]} />);
    expect(container.querySelector('[data-presence-peer="v1"]')).toBeNull();
    // It moves again: back.
    rerender(<PresenceLayer container={c} peers={[{ who, cursor: { item: 'a', fx: 0.6, fy: 0.5 }, sel: null }]} />);
    expect(container.querySelector('[data-presence-peer="v1"]')).toBeTruthy();
  });

  it('a peer whose item is not on this screen draws nothing', () => {
    const { c } = prettyDom();
    const { container } = render(<PresenceLayer container={c} peers={[{ who: { id: 'x', name: 'X', color: '#000' }, cursor: { item: 'gone', fx: 0, fy: 0 }, sel: null }]} />);
    expect(container.querySelector('.presence-pointer')).toBeNull();
  });
});

describe('usePresenceSender', () => {
  function Probe({ c, send }: { c: HTMLElement; send: (u: PresenceUpdate) => void }) {
    usePresenceSender(c, send, { kind: 'pretty' });
    return null;
  }
  const fine = (matches: boolean) => { window.matchMedia = vi.fn().mockReturnValue({ matches, addEventListener() {}, removeEventListener() {} }) as never; };

  it('sends the anchor of the mouse, throttled to 20 per second, and cursor null on leave', () => {
    vi.useFakeTimers();
    fine(true);
    const { c } = prettyDom();
    const send = vi.fn();
    render(<Probe c={c} send={send} />);
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 75 }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenLastCalledWith({ cursor: { item: 'a', fx: 0.25, fy: 0.25 }, sel: null });
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 75 }));
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 400, clientY: 75 }));
    expect(send).toHaveBeenCalledTimes(1); // within 50 ms
    act(() => { vi.advanceTimersByTime(60); });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith({ cursor: { item: 'a', fx: 0.75, fy: 0.25 }, sel: null }); // the last one wins
    act(() => { vi.advanceTimersByTime(60); });
    c.dispatchEvent(new MouseEvent('mouseleave'));
    expect(send).toHaveBeenLastCalledWith({ cursor: null, sel: null });
  });

  it('does nothing without a fine pointer (phone)', () => {
    fine(false);
    const { c } = prettyDom();
    const send = vi.fn();
    render(<Probe c={c} send={send} />);
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 75 }));
    expect(send).not.toHaveBeenCalled();
  });
});

// Owner 2026-12-02: "when i have my cursor stationary over the text, and new lines get added, it just sits
// there, but on the lookwith.me it slides up and then moves down." The cause: the receiver draws the pointer
// on the content it is anchored to, so when content shifts under a still mouse (the thread scrolls to new
// lines) the pointer rides up with that content; the sender's next anchor then brings it back down.
describe('a still mouse while content moves', () => {
  function Probe({ c, send }: { c: HTMLElement; send: (u: PresenceUpdate) => void }) {
    usePresenceSender(c, send, { kind: 'pretty' });
    return null;
  }
  const media = (q: string) => ({ matches: q.includes('fine') || q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} });

  it('the sender sends a new anchor when the content under a still mouse changes (no mouse move, no scroll event)', async () => {
    window.matchMedia = vi.fn(media) as never;
    const { c, a, b } = prettyDom();
    const send = vi.fn();
    render(<Probe c={c} send={send} />);
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 75 }));
    expect(send).toHaveBeenLastCalledWith({ cursor: { item: 'a', fx: 0.25, fy: 0.25 }, sel: null });
    // New lines: everything moves up 100 px, the mouse is now over item b.
    box(a, rect(100, -50, 400, 100));
    box(b, rect(100, 70, 400, 100));
    await act(async () => { b.appendChild(document.createTextNode(' more')); await new Promise((r) => setTimeout(r, 80)); });
    expect(send).toHaveBeenLastCalledWith({ cursor: { item: 'b', fx: 0.25, fy: 0.05 }, sel: null });
  });

  describe('the receiver', () => {
    const who = { id: 'v1', name: 'Ana', color: '#e5484d' };
    const at = (cursor: { item: string; fx: number; fy: number }) => [{ who, cursor, sel: null }];
    const ptr = (root: HTMLElement) => (root.querySelector('[data-presence-peer="v1"]') as HTMLElement).style.transform;

    it('content scrolls under the pointer with no new frame: it holds still on screen, then goes to its anchor without a glide', () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      window.matchMedia = vi.fn(media) as never;
      const { c, a, b } = prettyDom();
      const { container, rerender } = render(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      expect(ptr(container)).toBe('translate(200px, 50px)');
      // The thread follows new lines: the view scrolls 100 px; the anchored text goes up on screen.
      c.scrollTop = 100;
      box(a, rect(100, -50, 400, 100));
      box(b, rect(100, 70, 400, 100));
      rerender(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      expect(ptr(container)).toBe('translate(200px, 150px)'); // the same place on screen
      act(() => { vi.advanceTimersByTime(320); });
      rerender(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      expect(ptr(container)).toBe('translate(200px, 50px)'); // no new frame came: on its text now
    });

    it('the next frame during the hold places it at once (at the new anchor, the same spot on screen)', () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      window.matchMedia = vi.fn(media) as never;
      const { c, a, b } = prettyDom();
      const { container, rerender } = render(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      c.scrollTop = 100;
      box(a, rect(100, -50, 400, 100));
      box(b, rect(100, 70, 400, 100));
      rerender(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      act(() => { vi.advanceTimersByTime(40); });
      rerender(<PresenceLayer container={c} peers={at({ item: 'b', fx: 0.5, fy: 0.3 })} />);
      expect(ptr(container)).toBe('translate(200px, 150px)');
    });

    it('content above grows (no scroll): it holds still too', () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      window.matchMedia = vi.fn(media) as never;
      const { c, a } = prettyDom();
      const { container, rerender } = render(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      box(a, rect(100, 90, 400, 100));
      rerender(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      expect(ptr(container)).toBe('translate(200px, 50px)');
    });

    it('the reader scrolls (wheel): the pointer stays on its content, as before', () => {
      vi.useFakeTimers();
      vi.setSystemTime(1_000_000);
      window.matchMedia = vi.fn(media) as never;
      const { c, a, b } = prettyDom();
      const { container, rerender } = render(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      window.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
      c.scrollTop = 100;
      box(a, rect(100, -50, 400, 100));
      box(b, rect(100, 70, 400, 100));
      rerender(<PresenceLayer container={c} peers={at({ item: 'a', fx: 0.5, fy: 0.5 })} />);
      expect(ptr(container)).toBe('translate(200px, 50px)');
    });
  });
});

describe('many people', () => {
  it('stackLabels pushes a label down when another one is near', () => {
    expect(stackLabels([{ x: 0, y: 0 }, { x: 30, y: 5 }, { x: 500, y: 0 }, { x: 10, y: 10 }])).toEqual([0, 20, 0, 40]);
  });
});
