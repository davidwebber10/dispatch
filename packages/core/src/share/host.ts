// The host socket of one live share (spec "Daemon › Host connection"): an OUTBOUND WebSocket from this
// computer to the relay room, with the owner secret. The daemon never opens to the internet.
// Reconnects with backoff (1 s → 30 s); `onOpen` runs at every (re)connect, so the caller sends a
// fresh snapshot each time.
import WebSocket from 'ws';
import type { HostFrame, RoomToHostFrame } from './protocol.js';

export const MIN_BACKOFF_MS = 1000;
/** The free relay's refusals that a retry cannot fix (hosted-routes.ts on the relay sends them in `x-lw-error`). */
export const FINAL_CODES = new Set(['relay_budget', 'install_quota', 'banned']);
export const MAX_BACKOFF_MS = 30_000;

export function nextBackoff(prev: number, min = MIN_BACKOFF_MS, max = MAX_BACKOFF_MS): number {
  return prev <= 0 ? min : Math.min(max, prev * 2);
}

/** `wss://<host>/api/shares/<id>/host` from the server URL. */
export function hostSocketUrl(serverUrl: string, id: string): string {
  const u = new URL(serverUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${u.toString().replace(/\/+$/, '')}/api/shares/${id}/host`;
}

export interface HostConnectionOptions {
  url: string;
  /** The owner secret, or a function that reads it at each connect (security review 2, L1: a rotate takes effect). */
  secret: string | (() => string | null);
  onOpen(): void;
  onFrame(frame: RoomToHostFrame): void;
  /** The socket opened (true) or closed (false). */
  onStatus(online: boolean): void;
  /** The relay has no such share (404 at the upgrade): it ended while this computer was away. */
  onGone(): void;
  /**
   * The free relay refused for good (`x-lw-error`: relay_budget, install_quota, banned): no retry can fix it.
   * The connection stops (Fable review 5). Absent: the share is gone (onGone).
   */
  onFinal?(code: string): void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export class HostConnection {
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backoff = 0;
  private closed = false;
  private isOnline = false;

  constructor(private readonly o: HostConnectionOptions) {}

  get online(): boolean { return this.isOnline; }

  start(): void {
    if (this.closed || this.ws) return;
    const secret = typeof this.o.secret === 'function' ? this.o.secret() : this.o.secret;
    if (!secret) { this.retry(); return; } // no secret now: try again later (the owner may set one)
    const ws = new WebSocket(this.o.url, { headers: { Authorization: `Bearer ${secret}` }, handshakeTimeout: 15_000 });
    this.ws = ws;
    let gone = false;
    let final: string | null = null;
    ws.on('open', () => {
      if (this.ws !== ws) return;
      this.backoff = 0;
      this.isOnline = true;
      this.o.onStatus(true);
      try { this.o.onOpen(); } catch (err) { console.warn('[share] snapshot failed:', err); }
    });
    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      let f: unknown;
      try { f = JSON.parse(String(data)); } catch { return; }
      if (f && typeof f === 'object' && typeof (f as { t?: unknown }).t === 'string') this.o.onFrame(f as RoomToHostFrame);
    });
    ws.on('unexpected-response', (_req, res) => {
      if (res.statusCode === 404) gone = true;
      const code = res.headers['x-lw-error'];
      if (typeof code === 'string' && FINAL_CODES.has(code)) final = code;
      res.resume();
      ws.terminate();
    });
    ws.on('error', () => { /* the close handler below retries */ });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      // The relay closed us for a rate (1008) or a too-big frame (1009): a quick retry with a full snapshot
      // would hit the same limit. Wait the longest backoff (Fable low).
      if (code === 1008 || code === 1009) this.backoff = this.o.maxBackoffMs ?? MAX_BACKOFF_MS;
      this.ws = null;
      if (this.isOnline) { this.isOnline = false; this.o.onStatus(false); }
      if (this.closed) return;
      if (gone) { this.closed = true; this.o.onGone(); return; }
      if (final) { this.closed = true; if (this.o.onFinal) this.o.onFinal(final); else this.o.onGone(); return; }
      this.retry();
    });
  }

  private retry(): void {
    if (this.closed || this.timer) return;
    this.backoff = nextBackoff(this.backoff, this.o.minBackoffMs ?? MIN_BACKOFF_MS, this.o.maxBackoffMs ?? MAX_BACKOFF_MS);
    this.timer = setTimeout(() => { this.timer = null; this.start(); }, this.backoff);
    this.timer.unref?.();
  }

  /**
   * Drop the socket and connect again at once, with the secret as it is now (security review 2, L1: after a
   * rotate, the relay sees this computer with the new secret, and the old socket is gone).
   */
  reconnect(): void {
    if (this.closed) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const ws = this.ws;
    this.ws = null;
    if (this.isOnline) { this.isOnline = false; this.o.onStatus(false); }
    if (ws) { try { ws.terminate(); } catch { /* gone */ } }
    this.backoff = 0;
    this.start();
  }

  send(frame: HostFrame): boolean {
    const ws = this.ws;
    if (!ws || !this.isOnline || ws.readyState !== WebSocket.OPEN) return false;
    try { ws.send(JSON.stringify(frame)); return true; } catch { return false; }
  }

  close(): void {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const ws = this.ws;
    this.ws = null;
    if (this.isOnline) { this.isOnline = false; this.o.onStatus(false); }
    if (ws) { try { ws.close(1000); } catch { /* closed */ } setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } }, 1000).unref?.(); }
  }
}
