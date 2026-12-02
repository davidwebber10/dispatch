import { useEffect, useRef, useState } from 'react';
import { LIMITS, type Anchor, type Range } from '../protocol';
import { anchorFromPoint, rangeFromSelection } from './anchors';
import { cellFromPoint, cellRangeFromSelection, type CellGrid } from './cli';
import { xtermScreen, type PresenceKind } from './resolve';

export interface PresenceUpdate { cursor: Anchor | null; sel: Range | null }

export interface PresenceSenderOptions {
  kind: PresenceKind;
  /** The xterm Terminal, for kind 'cli'. An object with `onSelectionChange` is listened to as well. */
  term?: (CellGrid & { onSelectionChange?: (cb: () => void) => { dispose(): void } }) | null;
  /** Off: nothing is tracked or sent (for example, when the share has ended). Default on. */
  enabled?: boolean;
}

/** Presence is for a desktop with a mouse: a phone or a tablet never sends (spec, Non-goals). */
export function finePointer(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia('(pointer: fine)').matches; } catch { return false; }
}

/**
 * The screen draws other people's pointers: a mouse and wider than a phone (spec Non-goals; owner
 * 2026-12-02: "phone never shows pointer"). The same test as presence.css.
 */
export const POINTER_SCREEN_QUERY = '(pointer: fine) and (min-width: 601px)';
export function pointerScreen(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia(POINTER_SCREEN_QUERY).matches; } catch { return false; }
}

/** pointerScreen(), kept current when the window or the input changes. */
export function usePointerScreen(): boolean {
  const [on, setOn] = useState(pointerScreen);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    let mq: MediaQueryList;
    try { mq = window.matchMedia(POINTER_SCREEN_QUERY); } catch { return; }
    const change = () => setOn(!!mq.matches);
    change();
    mq.addEventListener?.('change', change);
    return () => mq.removeEventListener?.('change', change);
  }, []);
  return on;
}

const MIN_INTERVAL_MS = Math.ceil(1000 / LIMITS.presencePerSecond);

/**
 * Tracks the local mouse and text selection inside `container` and sends `{ cursor, sel }`, at most
 * 20 times a second (the last position always goes out). Leaving the container sends `cursor: null`.
 * Only active where `(pointer: fine)` matches.
 */
export function usePresenceSender(container: HTMLElement | null, send: (u: PresenceUpdate) => void, opts: PresenceSenderOptions): void {
  const sendRef = useRef(send);
  sendRef.current = send;
  const { kind, term = null, enabled = true } = opts;

  useEffect(() => {
    if (!container || !enabled || !finePointer()) return;
    const state: PresenceUpdate = { cursor: null, sel: null };
    let lastKey = JSON.stringify(state);
    let lastAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let mouse: { x: number; y: number } | null = null;

    // The anchor is worked out when a frame goes out (at most 20 a second), not on every mouse move:
    // the precise anchor reads the caret and the part path under the pointer.
    let cursorDirty = false;
    const flush = () => {
      timer = null;
      if (cursorDirty) { cursorDirty = false; state.cursor = mouse ? cursorAt(mouse.x, mouse.y) : null; }
      const key = JSON.stringify(state);
      if (key === lastKey) return;
      lastKey = key;
      lastAt = Date.now();
      sendRef.current({ cursor: state.cursor, sel: state.sel });
    };
    const schedule = () => {
      if (timer) return;
      const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    };

    const cursorAt = (x: number, y: number): Anchor | null => {
      if (kind === 'cli') {
        const screen = xtermScreen(container);
        return term && screen ? cellFromPoint(term, screen, x, y) : null;
      }
      return anchorFromPoint(container, x, y);
    };
    const readSel = (): Range | null => {
      if (kind === 'cli') return term ? cellRangeFromSelection(term) : null;
      return rangeFromSelection(container, document.getSelection());
    };

    const onMove = (e: MouseEvent) => { mouse = { x: e.clientX, y: e.clientY }; cursorDirty = true; schedule(); };
    const onLeave = () => { mouse = null; cursorDirty = true; schedule(); };
    const onScroll = () => { if (mouse) { cursorDirty = true; schedule(); } };
    const onSel = () => { state.sel = readSel(); schedule(); };
    // A still mouse over content that changes (new lines, a block that grows, the view following the end):
    // what is under it changed, so the anchor goes out again, within one frame interval (owner 2026-12-02).
    const onContent = () => { if (mouse) { cursorDirty = true; schedule(); } };
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(onContent) : null;
    mo?.observe(container, { childList: true, subtree: true, characterData: true });
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onContent) : null;
    if (ro) for (const el of [container, ...Array.from(container.children)]) ro.observe(el);

    container.addEventListener('mousemove', onMove);
    container.addEventListener('mouseleave', onLeave);
    container.addEventListener('scroll', onScroll, true);
    document.addEventListener('selectionchange', onSel);
    container.addEventListener('mouseup', onSel);
    const termSel = kind === 'cli' && term?.onSelectionChange ? term.onSelectionChange(onSel) : null;

    return () => {
      container.removeEventListener('mousemove', onMove);
      container.removeEventListener('mouseleave', onLeave);
      container.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('selectionchange', onSel);
      container.removeEventListener('mouseup', onSel);
      termSel?.dispose();
      mo?.disconnect();
      ro?.disconnect();
      if (timer) clearTimeout(timer);
      // Gone: tell the others, so the pointer does not hang where it was.
      if (lastKey !== JSON.stringify({ cursor: null, sel: null })) sendRef.current({ cursor: null, sel: null });
    };
  }, [container, kind, term, enabled]);
}
