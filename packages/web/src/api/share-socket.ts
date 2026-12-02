import { wsUrl } from '../lib/basePath';

/**
 * The owner's socket to the daemon for one shared thread: WS /api/terminals/:tid/share/ws (spec
 * 2026-12-01, "Owner presence socket"). The daemon sends viewer frames (`presence`, `draft`,
 * `viewers`); the owner's browser sends its own (`presence`, `draft`).
 *
 * One socket per thread, shared by every user of it (live drafts now, the presence layer later):
 * `acquireShareSocket` counts the holders and the last `release` closes it. It reconnects with a
 * backoff while held. A frame sent while the socket is not open is dropped: drafts and presence
 * are live state, and the next frame carries the current value.
 */
export interface ShareSocketLike {
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  send(data: string): void;
  close(): void;
  readyState?: number;
}

export type ShareFrame = { t: string; [k: string]: unknown };
export type ShareFrameListener = (frame: ShareFrame) => void;

export interface ShareSocket {
  /** Send one frame. False when the socket is not open (the frame is dropped). */
  send: (frame: ShareFrame) => boolean;
  /** Every frame from the daemon. Returns the unsubscribe. */
  subscribe: (fn: ShareFrameListener) => () => void;
}

interface Entry {
  ws: ShareSocketLike | null;
  open: boolean;
  refs: number;
  listeners: Set<ShareFrameListener>;
  timer?: ReturnType<typeof setTimeout>;
  backoff: number;
  api: ShareSocket;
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
    for (const fn of [...e.listeners]) { try { fn(f as ShareFrame); } catch { /* one listener's error is its own */ } }
  };
  ws.onclose = () => {
    e.open = false;
    if (e.ws !== ws || e.refs <= 0) return;
    e.timer = setTimeout(() => connect(terminalId, e), e.backoff);
    e.backoff = Math.min(e.backoff * 2, 10_000);
  };
}

/** Hold the thread's share socket (opened on the first hold). Call `release` when done. */
export function acquireShareSocket(terminalId: string): ShareSocket & { release: () => void } {
  let e = entries.get(terminalId);
  if (!e) {
    const entry: Entry = {
      ws: null, open: false, refs: 0, listeners: new Set(), backoff: 500,
      api: {
        send: (frame) => {
          if (!entry.open || !entry.ws) return false;
          try { entry.ws.send(JSON.stringify(frame)); return true; } catch { return false; }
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
    release: () => {
      if (released) return;
      released = true;
      entry.refs--;
      if (entry.refs > 0) return;
      clearTimeout(entry.timer);
      const ws = entry.ws;
      entry.ws = null; entry.open = false;
      entries.delete(terminalId);
      if (ws) { ws.onclose = null; try { ws.close(); } catch { /* already closed */ } }
    },
  };
}
