import { useEffect, useRef, useState } from 'react';
import { frameMode, type ShareFrame, type ShareSocket } from '../../api/share-socket';
import type { ShareMode } from '../../api/share';
import type { Who } from '../../share/protocol';

/**
 * Live drafts of a shared thread (owner request 2026-12-01): what a person types before they send
 * it. Viewers' drafts come in as `{ t:'draft', who, text }` on the share socket; the owner's own go
 * out as `{ t:'draft', text }` when the owner turns them on. Empty text clears a draft.
 */

/** A draft with no update for this long is gone (the person stopped, or left without a clear). */
export const DRAFT_STALE_MS = 5000;
/** The owner sends at most 10 drafts a second (LIMITS.draftPerSecond in the protocol). */
export const DRAFT_THROTTLE_MS = 100;
/** At most this many ghost bubbles; "and N more" says the rest. */
export const MAX_GHOSTS = 3;

/** `mode`: the link the typist is on (null from an older daemon that sends no mode). */
export interface LiveDraft { who: Who; text: string; since: number; at: number; mode: ShareMode | null }

function isWho(v: unknown): v is Who {
  const o = v as Who | null;
  return !!o && typeof o === 'object' && typeof o.id === 'string' && typeof o.name === 'string' && typeof o.color === 'string';
}

/**
 * The viewers' live drafts, oldest first (the newest typist is at the bottom, nearest the
 * composer). A draft leaves on empty text or after 5 s with no update. The owner's own echo
 * (`who.id === 'owner'`) is not shown.
 */
export function useViewerDrafts(socket: ShareSocket | null, onClear?: (id: string) => void): LiveDraft[] {
  const [drafts, setDrafts] = useState<LiveDraft[]>([]);
  // `onClear`: the person emptied their draft (they sent it, or cleared it). Not called for a stale draft.
  const clearRef = useRef(onClear);
  clearRef.current = onClear;
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const t = timers.current;
    if (!socket) { setDrafts([]); return; }
    const drop = (id: string) => {
      clearTimeout(t.get(id)); t.delete(id);
      setDrafts((l) => l.filter((d) => d.who.id !== id));
    };
    const off = socket.subscribe((f: ShareFrame) => {
      if (f.t !== 'draft' || !isWho(f.who) || typeof f.text !== 'string') return;
      const who = f.who;
      if (who.id === 'owner') return;
      if (f.text === '') { drop(who.id); clearRef.current?.(who.id); return; }
      const now = Date.now();
      const text = f.text;
      const mode = frameMode(f);
      setDrafts((l) => {
        const old = l.find((d) => d.who.id === who.id);
        return old ? l.map((d) => (d.who.id === who.id ? { ...d, who, text, at: now, mode } : d)) : [...l, { who, text, since: now, at: now, mode }];
      });
      clearTimeout(t.get(who.id));
      t.set(who.id, setTimeout(() => drop(who.id), DRAFT_STALE_MS));
    });
    return () => { off(); for (const x of t.values()) clearTimeout(x); t.clear(); setDrafts([]); };
  }, [socket]);
  return drafts;
}

/**
 * A sender that keeps to `ms` between frames: the first text goes at once, then the latest text at
 * the end of each window (a trailing send). An empty text (send or clear) goes at once and drops a
 * waiting one.
 */
export function createDraftThrottle(send: (text: string) => void, ms = DRAFT_THROTTLE_MS) {
  let last = -Infinity;
  let pending: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => { timer = undefined; if (pending === null) return; const t = pending; pending = null; last = Date.now(); send(t); };
  return {
    push(text: string) {
      if (text === '') { clearTimeout(timer); timer = undefined; pending = null; last = Date.now(); send(''); return; }
      const wait = last + ms - Date.now();
      if (wait <= 0 && timer === undefined) { last = Date.now(); send(text); return; }
      pending = text;
      if (timer === undefined) timer = setTimeout(flush, Math.max(0, wait));
    },
    cancel() { clearTimeout(timer); timer = undefined; pending = null; },
  };
}

const ownerKey = (shareId: string) => `dispatch:share:ownerDrafts:${shareId}`;

/** Does the owner show their typing in this share? Off by default, remembered per share. */
export function ownerDraftsOn(shareId: string): boolean {
  try { return localStorage.getItem(ownerKey(shareId)) === '1'; } catch { return false; }
}
export function setOwnerDraftsOn(shareId: string, on: boolean): void {
  try { if (on) localStorage.setItem(ownerKey(shareId), '1'); else localStorage.removeItem(ownerKey(shareId)); } catch { /* storage unavailable: the choice lasts this page */ }
}
