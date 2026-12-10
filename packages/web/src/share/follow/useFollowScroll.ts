import { useEffect, useRef } from 'react';
import { applyScroll, type ScrollPos } from './scroll';

/** Keys that scroll a page. */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ', 'Spacebar']);
/** A touch that moves this far up or down is a drag, not a tap. */
const DRAG_PX = 10;

function editable(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || typeof el.closest !== 'function') return false;
  // A field, a control or a menu uses these keys itself (the settings menu moves and toggles with them): not a scroll.
  return !!el.closest('input, textarea, select, button, [contenteditable=""], [contenteditable="true"], [role="menu"], [role="menuitemcheckbox"], [role="switch"], [role="tablist"]');
}

/**
 * The viewer's side of "follow the owner's scroll". While `following`, the scrolling `container` goes where
 * the owner's chat is (`pos`, by content: scroll.ts), again when new content lands, and pins to the end
 * while the owner is at the end. A deliberate scroll by the viewer (a vertical wheel, a touch drag, a scroll
 * key outside a text field, a press on the scroll bar) calls `onManual` (the caller turns following off),
 * so the two never fight. Scroll events alone never count: the hook's own scrolls cause them.
 */
export function useFollowScroll(container: HTMLElement | null, pos: ScrollPos | null, following: boolean, onManual: () => void): void {
  const manualRef = useRef(onManual);
  manualRef.current = onManual;
  const posRef = useRef(pos);
  posRef.current = pos;

  // The owner moved (or following just turned on): go there.
  useEffect(() => {
    if (!container || !following || !pos) return;
    applyScroll(container, pos);
  }, [container, following, pos]);

  // New content (or a resize) moves things under a still position: put it back, as a jump.
  useEffect(() => {
    if (!container || !following) return;
    let frame = 0;
    const again = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; const p = posRef.current; if (p) applyScroll(container, p, true); });
    };
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(again) : null;
    mo?.observe(container, { childList: true, subtree: true, characterData: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(again) : null;
    ro?.observe(container);
    // The content too: it grows with no DOM change of its own (an image that loads). The scroller's stick-to-end
    // is off while following (PrettyView `following`), so this hook keeps a viewer at the end there.
    if (container.firstElementChild) ro?.observe(container.firstElementChild);
    return () => { mo?.disconnect(); ro?.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [container, following]);

  // The viewer's own scroll: detach.
  useEffect(() => {
    if (!container || !following) return;
    const manual = () => manualRef.current();
    const onWheel = (e: WheelEvent) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) manual(); };
    let startY: number | null = null;
    const onTouchStart = (e: TouchEvent) => { startY = e.touches[0]?.clientY ?? null; };
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY;
      if (startY !== null && y !== undefined && Math.abs(y - startY) > DRAG_PX) { startY = null; manual(); }
    };
    const onTouchEnd = () => { startY = null; };
    const onKey = (e: KeyboardEvent) => { if (SCROLL_KEYS.has(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey && !editable(e.target)) manual(); };
    // A press on the scroll bar: the target is the container itself, right of its content box.
    const onDown = (e: PointerEvent | MouseEvent) => { if (e.target === container && e.offsetX >= container.clientWidth) manual(); };
    container.addEventListener('wheel', onWheel, { passive: true });
    container.addEventListener('touchstart', onTouchStart, { passive: true });
    container.addEventListener('touchmove', onTouchMove, { passive: true });
    container.addEventListener('touchend', onTouchEnd);
    container.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('touchstart', onTouchStart);
      container.removeEventListener('touchmove', onTouchMove);
      container.removeEventListener('touchend', onTouchEnd);
      container.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [container, following]);
}
