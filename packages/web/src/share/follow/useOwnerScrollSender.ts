import { useEffect, useRef } from 'react';
import { SCROLL_LIMITS, type ScrollFrame, type ShareMode, type Viewer } from '../protocol';
import { readScroll, type ScrollPos } from './scroll';

const MIN_INTERVAL_MS = Math.ceil(1000 / SCROLL_LIMITS.perSecond);
/** A frame the socket could not send (not open yet, or reconnecting): tried again after this. */
const RETRY_MS = 500;

/** At the end, the top item does not matter (the viewer pins to the end): new output sends nothing more. */
const keyOf = (p: ScrollPos) => (p.bottom ? 'b' : `${p.item}:${p.fy}`);

/**
 * The owner's side of "follow the owner's scroll": while `enabled` (the owner is on the thread and a viewer
 * is in a room), sends where `container` is scrolled to, at most 10 a second, only on a change. The current
 * position goes out at once when it turns on (a viewer who just came in gets it). `send` answers false when the
 * frame did not go out (the socket is not open yet): it is tried again, else the viewer gets nothing until the
 * owner scrolls.
 */
export function useOwnerScrollSender(container: HTMLElement | null, send: (f: ScrollFrame) => boolean | void, enabled: boolean): void {
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!container || !enabled) return;
    let lastKey = '';
    let lastAt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const p = readScroll(container);
      const key = keyOf(p);
      if (key === lastKey) return;
      lastAt = Date.now();
      if (sendRef.current({ t: 'scroll', item: p.item, fy: p.fy, bottom: p.bottom }) === false) {
        timer = setTimeout(flush, RETRY_MS);
        return;
      }
      lastKey = key;
    };
    const schedule = () => {
      if (timer) return;
      const wait = MIN_INTERVAL_MS - (Date.now() - lastAt);
      if (wait <= 0) flush();
      else timer = setTimeout(flush, wait);
    };
    flush();
    container.addEventListener('scroll', schedule, { passive: true });
    return () => {
      container.removeEventListener('scroll', schedule);
      if (timer) clearTimeout(timer);
    };
  }, [container, enabled]);
}

/** A viewer in either room: each room's list from the socket when it has one, else the share list's. */
export function roomHasViewers(rooms: Partial<Record<ShareMode, Viewer[]>>, links: { mode: ShareMode; viewers: Viewer[] }[]): boolean {
  const modes = new Set<ShareMode>([...(Object.keys(rooms) as ShareMode[]), ...links.map((l) => l.mode)]);
  for (const m of modes) {
    const list = rooms[m] ?? links.find((l) => l.mode === m)?.viewers ?? [];
    if (list.length > 0) return true;
  }
  return false;
}
