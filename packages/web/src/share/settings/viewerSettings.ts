import { useCallback, useState } from 'react';

// The viewer's own choices in the settings menu (owner 2026-12-02), one per browser. Off by default; storage
// can be blocked (a private window), so every read and write is wrapped and the choice then lasts this page.
// Follow the owner's scroll keeps its own key (follow/scroll.ts: lookwith.follow-scroll).

/** Hide other cursors: this page draws no one else's pointer or highlight. Nothing is sent. */
export const HIDE_CURSORS_KEY = 'lookwith.hide-cursors';
/** Don't show my cursor: this page sends no pointer or highlight to the room. */
export const HIDE_MY_CURSOR_KEY = 'lookwith.hide-my-cursor';

export function loadFlag(key: string): boolean {
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
}

export function saveFlag(key: string, on: boolean): void {
  try { if (on) localStorage.setItem(key, '1'); else localStorage.removeItem(key); } catch { /* the choice lasts this page */ }
}

/** A stored on / off setting: [value, set]. */
export function useViewerFlag(key: string): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => loadFlag(key));
  const set = useCallback((v: boolean) => { saveFlag(key, v); setOn(v); }, [key]);
  return [on, set];
}
