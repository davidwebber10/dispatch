import { render, screen, act, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Marquee, dragIntent, clampOffset, readOffset, resumeFrom } from './Marquee';

/** jsdom has no layout: set the box and the text widths by hand. */
function widths(box: number, text: number) {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return (this as HTMLElement).dataset.marquee === 'box' ? box : 0; } });
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get() { return (this as HTMLElement).dataset.marquee === 'text' ? text : 0; } });
}
function reducedMotion(on: boolean) {
  window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: on && q.includes('reduce'), media: q, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })) as any;
}

/** The two fade widths, left and right: they animate, so the fades come and go smoothly. */
const edges = (box: HTMLElement) => [box.style.getPropertyValue('--mq-l'), box.style.getPropertyValue('--mq-r')];

describe('Marquee (2026-11-07)', () => {
  beforeEach(() => { vi.useFakeTimers(); reducedMotion(false); });
  afterEach(() => { vi.useRealTimers(); });

  it('a name that fits never moves', () => {
    widths(200, 150);
    const { container } = render(<Marquee text="Short name" />);
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByText('Short name').style.transform).toBe('');
    expect((container.querySelector('[data-marquee="box"]') as HTMLElement).style.maskImage).toBe(''); // nothing cut, nothing faded
  });

  it('a long name fades at its cut edge (no ellipsis), waits 3 s, scrolls to its end slowly, pauses, and comes back', () => {
    widths(200, 290); // 90 px hidden
    const { container } = render(<Marquee text="POLYWOOD.com Performance work for the storefront" />);
    const box = container.querySelector('[data-marquee="box"]') as HTMLElement;
    const text = screen.getByText('POLYWOOD.com Performance work for the storefront');
    expect(text.style.textOverflow).not.toBe('ellipsis');
    expect(edges(box)).toEqual(['0px', '22px']); // the right edge fades out
    expect(box.style.transition).toContain('--mq-l'); // the fades fade in and out, not on and off
    expect(box.style.transition).toContain('--mq-r');
    act(() => { vi.advanceTimersByTime(2_900); });
    expect(text.style.transform).toBe('');
    act(() => { vi.advanceTimersByTime(200); });
    expect(text.style.transform).toBe('translateX(-90px)');
    expect(text.style.transition).toBe('transform 3000ms linear'); // 30 px a second
    expect(edges(box)).toEqual(['22px', '22px']); // moving: both edges fade
    act(() => { fireEvent.transitionEnd(text); });
    expect(edges(box)).toEqual(['22px', '0px']); // at the end: the left edge fades, the end shows whole
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(text.style.transform).toBe('translateX(0px)');
    act(() => { fireEvent.transitionEnd(text); });
    expect(edges(box)).toEqual(['0px', '22px']); // back at rest, then it waits and repeats
    act(() => { vi.advanceTimersByTime(3_100); });
    expect(text.style.transform).toBe('translateX(-90px)');
  });

  it('a new text snaps back to the start with no slide, and waits the full delay again (the live step of a fold row)', () => {
    widths(200, 290);
    const { container, rerender } = render(<Marquee text="Reading the first long file name here" />);
    const box = container.querySelector('[data-marquee="box"]') as HTMLElement;
    act(() => { vi.advanceTimersByTime(3_100); }); // part-way through the scroll out
    expect(screen.getByText('Reading the first long file name here').style.transform).toBe('translateX(-90px)');
    rerender(<Marquee text="Running the second long command here" />);
    const text = screen.getByText('Running the second long command here');
    expect(text.style.transform).toBe(''); // at the start
    expect(text.style.transition).toBe(''); // no slide back
    expect(edges(box)).toEqual(['0px', '22px']);
    // A text change while at rest restarts the wait, so a step that changes often never starts to move.
    act(() => { vi.advanceTimersByTime(2_000); });
    rerender(<Marquee text="Editing the third long file name here" />);
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByText('Editing the third long file name here').style.transform).toBe('');
    act(() => { vi.advanceTimersByTime(1_100); });
    expect(screen.getByText('Editing the third long file name here').style.transform).toBe('translateX(-90px)');
  });

  it('with Reduce Motion on, a long name keeps its fade and never moves', () => {
    reducedMotion(true);
    widths(200, 290);
    const { container } = render(<Marquee text="A very long thread name that does not fit" />);
    act(() => { vi.advanceTimersByTime(10_000); });
    const text = screen.getByText('A very long thread name that does not fit');
    expect(text.style.transform).toBe('');
    expect(edges(container.querySelector('[data-marquee="box"]') as HTMLElement)).toEqual(['0px', '22px']);
  });
});

describe('Marquee drag gesture helpers (2026-12-04)', () => {
  it('tells a tap, a sideways drag and a page scroll apart after 8 px', () => {
    expect(dragIntent(0, 0)).toBe('pending');
    expect(dragIntent(7, -7)).toBe('pending'); // a tap that wobbles
    expect(dragIntent(9, 3)).toBe('drag');
    expect(dragIntent(-12, 4)).toBe('drag');
    expect(dragIntent(3, 9)).toBe('scroll');
    expect(dragIntent(10, -10)).toBe('scroll'); // a diagonal goes to the page
  });
  it('keeps the offset between the start (0) and the end (-hidden)', () => {
    expect(clampOffset(20, 90)).toBe(0);
    expect(clampOffset(-40, 90)).toBe(-40);
    expect(clampOffset(-200, 90)).toBe(-90);
    expect(Object.is(clampOffset(-0, 90), 0)).toBe(true);
  });
  it('reads the live x offset from a computed or inline transform', () => {
    expect(readOffset('none')).toBe(0);
    expect(readOffset('')).toBe(0);
    expect(readOffset('matrix(1, 0, 0, 1, -45.5, 0)')).toBe(-45.5);
    expect(readOffset('matrix3d(1,0,0,0,0,1,0,0,0,0,1,0,-12,0,0,1)')).toBe(-12);
    expect(readOffset('translateX(-90px)')).toBe(-90);
  });
  it('goes on from where the finger left it, in the same direction, at the same speed', () => {
    expect(resumeFrom(-30, 'out', 90, 30)).toEqual({ phase: 'out', ms: 2000 }); // 60 px left to the end
    expect(resumeFrom(-30, 'back', 90, 30)).toEqual({ phase: 'back', ms: 1000 }); // 30 px left to the start
    expect(resumeFrom(-90, 'out', 90, 30)).toEqual({ phase: 'end', ms: 0 }); // at the end: pause, then back
    expect(resumeFrom(0, 'back', 90, 30)).toEqual({ phase: 'rest', ms: 0 }); // at the start: wait, then out
  });
});

/** jsdom has no PointerEvent: a MouseEvent that carries the pointer id and type. */
if (typeof window.PointerEvent === 'undefined') {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number; pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) { super(type, init); this.pointerId = init.pointerId ?? 0; this.pointerType = init.pointerType ?? ''; }
  }
  (window as any).PointerEvent = PointerEventPolyfill;
}

describe('Marquee touch drag (2026-12-04)', () => {
  beforeEach(() => { vi.useFakeTimers(); reducedMotion(false); widths(200, 290); });
  afterEach(() => { vi.useRealTimers(); });
  const setup = (onClick = vi.fn()) => {
    const { container } = render(<button type="button" onClick={onClick}><Marquee text="A long tool step that does not fit the row" /></button>);
    const box = container.querySelector('[data-marquee="box"]') as HTMLElement;
    const text = screen.getByText('A long tool step that does not fit the row');
    const touch = (type: 'pointerDown' | 'pointerMove' | 'pointerUp' | 'pointerCancel', x: number, y = 0, pointerType = 'touch') =>
      act(() => { fireEvent[type](box, { pointerId: 1, pointerType, clientX: x, clientY: y }); });
    return { box, text, touch, onClick };
  };

  it('a finger holds the text mid-slide, drags it sideways within its range, and it goes on 1 s after release', () => {
    const { box, text, touch } = setup();
    expect(box.style.touchAction).toBe('pan-y'); // vertical pans stay the page's
    act(() => { vi.advanceTimersByTime(3_100); }); // sliding out
    text.style.transform = 'translateX(-30px)'; // where the slide is now (jsdom has no animation)
    touch('pointerDown', 100);
    expect(text.style.transform).toBe('translateX(-30px)');
    expect(text.style.transition).toBe(''); // held: no slide
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(text.style.transform).toBe('translateX(-30px)'); // still held while the finger is down
    touch('pointerMove', 90); // 10 px left: a drag
    expect(text.style.transform).toBe('translateX(-40px)');
    touch('pointerMove', 0); // past the end: clamped
    expect(text.style.transform).toBe('translateX(-90px)');
    touch('pointerMove', 80);
    expect(text.style.transform).toBe('translateX(-50px)');
    touch('pointerUp', 80);
    act(() => { vi.advanceTimersByTime(900); });
    expect(text.style.transform).toBe('translateX(-50px)');
    act(() => { vi.advanceTimersByTime(200); });
    // On out from -50: 40 px at 30 px a second, not the whole 90 px from the start.
    expect(text.style.transform).toBe('translateX(-90px)');
    expect(text.style.transition).toBe('transform 1333ms linear');
    act(() => { fireEvent.transitionEnd(text); });
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(text.style.transition).toBe('transform 3000ms linear'); // the next full slide has the full length again
  });

  it('a drag does not click the row around it; a tap still does', () => {
    const { touch, onClick } = setup();
    touch('pointerDown', 100); touch('pointerMove', 70); touch('pointerUp', 70);
    act(() => { fireEvent.click(screen.getByText('A long tool step that does not fit the row')); });
    expect(onClick).not.toHaveBeenCalled();
    touch('pointerDown', 100); touch('pointerMove', 103, 2); touch('pointerUp', 103, 2); // a tap that wobbles
    act(() => { fireEvent.click(screen.getByText('A long tool step that does not fit the row')); });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('a vertical move is the page scroll: the text does not follow', () => {
    const { text, touch } = setup();
    touch('pointerDown', 100, 100);
    touch('pointerMove', 103, 60);
    touch('pointerMove', 60, 20); // later sideways movement does not turn it into a drag
    expect(text.style.transform).toBe('translateX(0px)');
    touch('pointerCancel', 60, 20); // the browser took the pan
    act(() => { vi.advanceTimersByTime(1_100); });
    expect(text.style.transform).toBe('translateX(-90px)'); // goes on out from the start
  });

  it('a mouse does nothing new (desktop)', () => {
    const { text, touch } = setup();
    touch('pointerDown', 100, 0, 'mouse'); touch('pointerMove', 40, 0, 'mouse');
    expect(text.style.transform).toBe('');
  });

  it('with Reduce Motion on, a finger can still drag the text, and it stays where it was left', () => {
    reducedMotion(true);
    const { text, touch } = setup();
    touch('pointerDown', 100); touch('pointerMove', 50); touch('pointerUp', 50);
    expect(text.style.transform).toBe('translateX(-50px)');
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(text.style.transform).toBe('translateX(-50px)');
    expect(text.style.transition).toBe('');
  });
});
