import { wsUrl } from '../lib/basePath';
import type { ShareMode } from './share';

/**
 * The owner's socket to the daemon for one shared thread: WS /api/terminals/:tid/share/ws (spec
 * 2026-12-01, "Owner presence socket"). The daemon sends viewer frames (`presence`, `draft`,
 * `viewers`); the owner's browser sends its own (`presence`, `draft`).
 *
 * A thread can have two live links (View only and Interact, owner decision 2026-12-01). The one
 * socket carries the frames of both rooms: every frame the daemon forwards has `mode` and `shareId`,
 * the link it came from (`frameMode`). The owner's own frames need no mode: they go to both rooms.
 *
 * One socket per thread, shared by every user of it (live drafts now, the presence layer later):
 * `acquireShareSocket` counts the holders and the last `release` closes it. It reconnects with a
 * backoff while held. A frame sent while the socket is not open is dropped: drafts and presence
 * are live state, and the next frame carries the current value.
 *
 * A share belongs to one thread, and the owner's frames go out only while the owner is on that
 * thread (`setActive`). When the owner leaves it (another thread, a hidden page, the view closes),
 * the socket sends one clear (no pointer, no selection, an empty draft) and then nothing more until
 * the owner comes back.
 */
export interface ShareSocketLike {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send(data: string): void;
  close(): void;
  readyState?: number;
}

export type ShareFrame = { t: string; mode?: ShareMode; shareId?: string; [k: string]: unknown };

/** The link a forwarded frame came from, or null (an older daemon sends no mode). */
export function frameMode(f: ShareFrame): ShareMode | null {
  return f.mode === 'view' || f.mode === 'interact' ? f.mode : null;
}
export type ShareFrameListener = (frame: ShareFrame) => void;

export interface ShareSocket {
  /** Send one frame. False when the socket is not open (the frame is dropped). */
  send: (frame: ShareFrame) => boolean;
  /** Every frame from the daemon. Returns the unsubscribe. */
  subscribe: (fn: ShareFrameListener) => () => void;
}

/** The frames that take the owner's pointer, selection and draft away when the owner leaves the thread. */
export const LEAVE_FRAMES: ShareFrame[] = [{ t: 'presence', cursor: null, sel: null }, { t: 'draft', text: '' }];

interface Entry {
  ws: ShareSocketLike | null;
  open: boolean;
  refs: number;
  listeners: Set<ShareFrameListener>;
  timer?: ReturnType<typeof setTimeout>;
  backoff: number;
  /** The owner is on this thread now: their frames may go out. */
  active: boolean;
  api: ShareSocket;
}

function rawSend(e: Entry, frame: ShareFrame): boolean {
  if (!e.open || !e.ws) return false;
  try { e.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
}

/** The owner left the thread: one clear, then silence. */
function leave(e: Entry): void {
  if (!e.active) return;
  e.active = false;
  for (const f of LEAVE_FRAMES) rawSend(e, f);
}

let factory: (url: string) => ShareSocketLike = (url) => new WebSocket(url) as unknown as ShareSocketLike;
/** Tests: replace the WebSocket constructor. */
export function setShareSocketFactory(f: ((url: string) => ShareSocketLike) | null): void {
  factory = f ?? ((url) => new WebSocket(url) as unknown as ShareSocketLike);
}

const entries = new Map<string, Entry>();

function connect(terminalId: string, e: Entry): void {
  if (e.refs <= 0) return;
  const ws = factory(wsUrl(`/api/terminals/${encodeURIComponent(terminalId)}/share/ws`));
  e.ws = ws;
  ws.onopen = () => { e.open = true; e.backoff = 500; };
  ws.onmessage = (ev) => {
    let f: unknown;
    try { f = JSON.parse(ev.data); } catch { return; }
    if (!f || typeof f !== 'object' || Array.isArray(f) || typeof (f as { t?: unknown }).t !== 'string') return;
    const frame = f as ShareFrame;
    // Keep only a known mode and a string share id: a listener can trust both fields.
    if (frame.mode !== undefined && frame.mode !== 'view' && frame.mode !== 'interact') delete frame.mode;
    if (frame.shareId !== undefined && typeof frame.shareId !== 'string') delete frame.shareId;
    for (const fn of [...e.listeners]) { try { fn(frame); } catch { /* one listener's error is its own */ } }
  };
  ws.onclose = () => {
    e.open = false;
    if (e.ws !== ws || e.refs <= 0) return;
    e.timer = setTimeout(() => connect(terminalId, e), e.backoff);
    e.backoff = Math.min(e.backoff * 2, 10_000);
  };
}

/** Hold the thread's share socket (opened on the first hold). Call `release` when done. */
export function acquireShareSocket(terminalId: string): ShareSocket & { release: () => void; setActive: (on: boolean) => void } {
  let e = entries.get(terminalId);
  if (!e) {
    const entry: Entry = {
      ws: null, open: false, refs: 0, listeners: new Set(), backoff: 500, active: false,
      api: {
        send: (frame) => {
          if (!entry.active) return false;
          return rawSend(entry, frame);
        },
        subscribe: (fn) => { entry.listeners.add(fn); return () => { entry.listeners.delete(fn); }; },
      },
    };
    e = entry;
    entries.set(terminalId, e);
  }
  const entry = e;
  entry.refs++;
  if (entry.refs === 1) connect(terminalId, entry);
  let released = false;
  return {
    ...entry.api,
    setActive: (on) => { if (on) entry.active = true; else leave(entry); },
    release: () => {
      if (released) return;
      released = true;
      entry.refs--;
      if (entry.refs > 0) return;
      leave(entry);
      clearTimeout(entry.timer);
      const ws = entry.ws;
      entry.ws = null; entry.open = false;
      entries.delete(terminalId);
      if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } }
    },
  };
}
