import { useEffect, useRef } from 'react';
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

    const flush = () => {
      timer = null;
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

    const onMove = (e: MouseEvent) => { mouse = { x: e.clientX, y: e.clientY }; state.cursor = cursorAt(e.clientX, e.clientY); schedule(); };
    const onLeave = () => { mouse = null; state.cursor = null; schedule(); };
    const onScroll = () => { if (mouse) { state.cursor = cursorAt(mouse.x, mouse.y); schedule(); } };
    const onSel = () => { state.sel = readSel(); schedule(); };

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
      if (timer) clearTimeout(timer);
      // Gone: tell the others, so the pointer does not hang where it was.
      if (lastKey !== JSON.stringify({ cursor: null, sel: null })) sendRef.current({ cursor: null, sel: null });
    };
  }, [container, kind, term, enabled]);
}
