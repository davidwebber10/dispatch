import { useViewing } from '../stores/viewing';

/**
 * When this browser is "in the foreground" for the daemon's notification rules (design 6.3, plan D9, review B4):
 * the page is visible, its window has the focus (`document.hasFocus()`), and the owner used it in the last 3
 * minutes. So an open tab on a Mac that nobody uses, or a visible window behind the app the owner changed to,
 * does not silence the phone. Every browser reports, with notifications on or off: a browser that shows Chat holds the
 * "Chat replied" notification for the other devices too.
 */
export const ACTIVE_WINDOW_MS = 180_000;
/** Keeps a present device fresh past the daemon's 90 s presence TTL. */
const REPORT_INTERVAL_MS = 60_000;
/** The events on `window` that count as a use of the page. `focus` is a use too, and it reports at once. */
const USE_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

export interface PresenceInput { visible: boolean; focused: boolean; lastUsedAt: number; now: number; viewingId: string | null; chatOnScreen: boolean }
export interface PresenceReport { foreground: boolean; activeTerminalId: string | null; view?: 'chat' }

export function presenceOf(i: PresenceInput): PresenceReport {
  const foreground = i.visible && i.focused && i.now - i.lastUsedAt <= ACTIVE_WINDOW_MS;
  if (!foreground) return { foreground: false, activeTerminalId: null };
  return { foreground: true, activeTerminalId: i.viewingId, ...(i.chatOnScreen ? { view: 'chat' as const } : {}) };
}

/** Start the report loop. Returns the function that stops it (listeners and interval). */
export function startPresence(deps: { send: (r: PresenceReport) => void; now?: () => number }): () => void {
  const now = deps.now ?? (() => Date.now());
  let lastUsedAt = now();
  let lastForeground = true;
  const hasFocus = () => { try { return document.hasFocus(); } catch { return true; } };
  /** `focused`: given by a blur (the window lost the focus); else the document's own answer. */
  const report = (focused: boolean = hasFocus()) => {
    const v = useViewing.getState();
    const r = presenceOf({ visible: document.visibilityState === 'visible', focused, lastUsedAt, now: now(), viewingId: v.id, chatOnScreen: v.chat });
    lastForeground = r.foreground;
    try { deps.send(r); } catch { /* a report is best effort */ }
  };
  const onUse = () => {
    lastUsedAt = now();
    // The daemon was told "background": tell it at once that the owner is back. A mouse over a window that has
    // no focus changes nothing, so it sends nothing.
    if (!lastForeground && hasFocus()) report();
  };
  // The owner changed to another app (or another window): the background, at once. A focus that moved into a
  // frame of this page (a plugin view) stays in the page.
  const onBlur = () => report(document.activeElement?.tagName === 'IFRAME' && hasFocus());
  const onFocus = () => { lastUsedAt = now(); report(); };
  const onVisibility = () => report();
  const onTick = () => report();
  report();
  const unsub = useViewing.subscribe((s, prev) => { if (s.id !== prev.id || s.chat !== prev.chat) report(); });
  document.addEventListener('visibilitychange', onVisibility);
  for (const e of USE_EVENTS) window.addEventListener(e, onUse, { passive: true });
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);
  const t = setInterval(onTick, REPORT_INTERVAL_MS);
  return () => {
    unsub();
    document.removeEventListener('visibilitychange', onVisibility);
    for (const e of USE_EVENTS) window.removeEventListener(e, onUse);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    clearInterval(t);
  };
}
