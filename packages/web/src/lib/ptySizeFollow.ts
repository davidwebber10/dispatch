/**
 * "The active device owns the size" (2026-12-01), the browser half.
 *
 * The pty has one size. The viewer that was active most recently owns it (it typed, pasted, tapped
 * into the terminal, opened the keyboard, or its page came back / its window took the focus with the
 * thread on screen). Every other viewer lays its terminal out at the pty's real cols/rows and fits
 * that into its own space without a resize: a wider pty is drawn with a smaller font until it fits,
 * a narrower one is drawn at the normal size, left-aligned, never stretched.
 */

export const CLAIM_DEBOUNCE_MS = 150;

type Size = { cols: number; rows: number };

/** How far to shrink the font so `pty` fits in the space that holds `mine` at the normal font. Never above 1. */
export function fitScale(pty: Size, mine: Size): number {
  return Math.min(1, mine.cols / Math.max(1, pty.cols), mine.rows / Math.max(1, pty.rows));
}

/** The font size for `scale`, down to a quarter pixel (crisp text, and a hair of room), at least 2 px. */
export function scaledFontSize(base: number, scale: number): number {
  if (scale >= 1) return base;
  return Math.max(2, Math.floor(base * scale * 4) / 4);
}

/**
 * Claims run CLAIM_DEBOUNCE_MS after the first activity signal of a burst, once: a run of keystrokes is
 * one claim, and two devices do not fight over every key. A claim happens only after a poke (a real
 * activity signal), never on a timer of its own.
 */
export function createClaimer(claim: () => void, delay = CLAIM_DEBOUNCE_MS) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    poke() {
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; claim(); }, delay);
    },
    cancel() {
      if (timer) { clearTimeout(timer); timer = undefined; }
    },
  };
}

/** A per-view client id for size ownership: stable across the view's reconnects and rebuild sockets. */
export function newClientId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch { /* insecure context */ }
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
