import { useEffect, useRef } from 'react';
import { LIMITS } from './protocol';

/** At most one activity frame in this window (the room takes LIMITS.activityPerSecond, 2 a second). */
export const ACTIVITY_MIN_MS = Math.ceil(1000 / LIMITS.activityPerSecond) + 100;

/** The viewer is looking at this page now: the tab is visible and the window has focus. */
export function isPageActive(): boolean {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * The viewer page tells the room when it is in front of the viewer or not (owner request 2026-12-01: the owner
 * sees "Viewing now" or "Last active 4 min ago"). It sends `{ t:'activity', visible }` when the socket opens
 * (`enabled`) and on each change (visibilitychange, focus, blur), at most one frame per ACTIVITY_MIN_MS. A quick
 * run of changes sends the last state at the end of the window.
 */
export function useActivitySender(send: (visible: boolean) => void, enabled: boolean): void {
  const sendRef = useRef(send);
  sendRef.current = send;
  useEffect(() => {
    if (!enabled) return;
    let last: boolean | null = null;
    let lastAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      timer = null;
      const now = isPageActive();
      if (now === last) return;
      last = now; lastAt = Date.now();
      sendRef.current(now);
    };
    const check = () => {
      if (timer) return; // the trailing send reads the state then
      const wait = lastAt + ACTIVITY_MIN_MS - Date.now();
      if (wait <= 0) flush();
      else if (isPageActive() !== last) timer = setTimeout(flush, wait);
    };
    flush();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('focus', check);
    window.addEventListener('blur', check);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('focus', check);
      window.removeEventListener('blur', check);
    };
  }, [enabled]);
}
