import { useViewing } from '../stores/viewing';

/**
 * When this browser is "in the foreground" for the daemon's notification rules (design 6.3, plan D9): the page
 * is visible and the owner used it in the last 3 minutes. So an open tab on a Mac that nobody uses does not
 * silence the phone. Every browser reports, with notifications on or off: a browser that shows Chat holds the
 * "Chat replied" notification for the other devices too.
 */
export const ACTIVE_WINDOW_MS = 180_000;
/** Keeps a present device fresh past the daemon's 90 s presence TTL. */
const REPORT_INTERVAL_MS = 60_000;
/** The events on `window` that count as a use of the page. */
const USE_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'focus'] as const;

export interface PresenceInput { visible: boolean; lastUsedAt: number; now: number; viewingId: string | null; chatOnScreen: boolean }
export interface PresenceReport { foreground: boolean; activeTerminalId: string | null; view?: 'chat' }

export function presenceOf(i: PresenceInput): PresenceReport {
  const foreground = i.visible && i.now - i.lastUsedAt <= ACTIVE_WINDOW_MS;
  if (!foreground) return { foreground: false, activeTerminalId: null };
  return { foreground: true, activeTerminalId: i.viewingId, ...(i.chatOnScreen ? { view: 'chat' as const } : {}) };
}

/** Start the report loop. Returns the function that stops it (listeners and interval). */
export function startPresence(deps: { send: (r: PresenceReport) => void; now?: () => number }): () => void {
  const now = deps.now ?? (() => Date.now());
  let lastUsedAt = now();
  let lastForeground = true;
  const report = () => {
    const v = useViewing.getState();
    const r = presenceOf({ visible: document.visibilityState === 'visible', lastUsedAt, now: now(), viewingId: v.id, chatOnScreen: v.chat });
    lastForeground = r.foreground;
    try { deps.send(r); } catch { /* a report is best effort */ }
  };
  const onUse = () => {
    lastUsedAt = now();
    // The daemon was told "background": tell it at once that the owner is back.
    if (!lastForeground) report();
  };
  report();
  const unsub = useViewing.subscribe((s, prev) => { if (s.id !== prev.id || s.chat !== prev.chat) report(); });
  document.addEventListener('visibilitychange', report);
  for (const e of USE_EVENTS) window.addEventListener(e, onUse, { passive: true });
  const t = setInterval(report, REPORT_INTERVAL_MS);
  return () => {
    unsub();
    document.removeEventListener('visibilitychange', report);
    for (const e of USE_EVENTS) window.removeEventListener(e, onUse);
    clearInterval(t);
  };
}
