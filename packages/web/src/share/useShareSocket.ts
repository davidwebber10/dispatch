import { useCallback, useEffect, useRef } from 'react';
import { KEEPALIVE, type EndReason, type RoomToViewerFrame, type ViewerFrame } from './protocol';
import { getInfo, getMe, socketUrl } from './api';
import type { ShareAction } from './state';
import type { CliFeed } from './cliFeed';

/** Reconnect delays after a drop (ms); the last one repeats. */
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];

export interface ShareSocketHandlers {
  dispatch: (a: ShareAction) => void;
  feed: CliFeed;
  /** The cookie no longer works: show the gate again. */
  onSignedOut: () => void;
}

/**
 * The viewer socket. Every frame goes to the reducer; CLI bytes go to the feed as well. On a drop it
 * reconnects with backoff, after checking that the share still exists and the cookie still works.
 * It never reconnects after `ended`. A socket that stops answering pings (it died with no close) counts as closed.
 */
/** A viewer frame, or a prompt that names an uploaded image (protocol.ts, viewer images). */
export type OutgoingFrame = ViewerFrame | { t: 'prompt'; text: string; imageId: string };

export function useShareSocket(id: string, active: boolean, h: ShareSocketHandlers, epoch = 0): { send: (f: OutgoingFrame) => boolean } {
  const wsRef = useRef<WebSocket | null>(null);
  const hRef = useRef(h);
  hRef.current = h;

  useEffect(() => {
    if (!active) return;
    let stopped = false;
    let ended = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const end = (reason: EndReason) => {
      ended = true;
      hRef.current.dispatch({ type: 'ended', reason });
    };

    // Keepalive (protocol.ts KEEPALIVE): a socket can die with no close event (a relay deploy, a phone that
    // slept). The page then froze on old content until a refresh (2026-12-02). A ping with no pong in time
    // drops the socket, and the reconnect brings the room's snapshot. Only after the first pong on a socket:
    // an older relay never answers.
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    let answers = false;
    const stopKeepalive = () => {
      if (pingTimer) clearInterval(pingTimer);
      if (waitTimer) clearTimeout(waitTimer);
      pingTimer = null; waitTimer = null;
    };
    const ping = (ws: WebSocket) => {
      if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
      try { ws.send(KEEPALIVE.ping); } catch { return; }
      if (answers && !waitTimer) waitTimer = setTimeout(() => { waitTimer = null; dead(ws); }, KEEPALIVE.timeoutMs);
    };

    const retry = () => {
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
      attempt += 1;
      timer = setTimeout(() => { timer = null; void recheck(); }, delay);
    };

    /** The socket is dead but fired no close: drop it (its late close event is ignored) and reconnect. */
    const dead = (ws: WebSocket) => {
      if (wsRef.current !== ws) return;
      stopKeepalive();
      wsRef.current = null;
      ws.onopen = null; ws.onmessage = null; ws.onclose = null; ws.onerror = null;
      try { ws.close(4000, 'no answer'); } catch { /* closed */ }
      hRef.current.dispatch({ type: 'socket', open: false });
      if (!stopped && !ended) retry();
    };

    const connect = () => {
      if (stopped || ended) return;
      const ws = new WebSocket(socketUrl(id));
      wsRef.current = ws;
      answers = false;
      ws.onopen = () => {
        attempt = 0;
        hRef.current.dispatch({ type: 'socket', open: true });
        ping(ws);
        pingTimer = setInterval(() => ping(ws), KEEPALIVE.everyMs);
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        if (ev.data === KEEPALIVE.pong) {
          answers = true;
          if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
          return;
        }
        let f: RoomToViewerFrame;
        try { f = JSON.parse(ev.data) as RoomToViewerFrame; } catch { return; }
        if (!f || typeof f !== 'object' || typeof (f as { t?: unknown }).t !== 'string') return;
        if (f.t === 'snapshot' && f.kind === 'cli') hRef.current.feed.reset(f.data);
        else if (f.t === 'pty') hRef.current.feed.push(f.data);
        if (f.t === 'ended') ended = true;
        hRef.current.dispatch({ type: 'frame', frame: f, now: Date.now() });
      };
      ws.onclose = (ev) => {
        if (wsRef.current !== ws) return; // an old socket (dropped as dead, or replaced)
        wsRef.current = null;
        stopKeepalive();
        hRef.current.dispatch({ type: 'socket', open: false });
        if (stopped || ended) return;
        // The same viewer opened the share in another tab: that socket replaced this one. Wait for "Use here".
        if (ev.code === 4002) { stopped = true; hRef.current.dispatch({ type: 'replaced', on: true }); return; }
        if (ev.code === 4001) { end((['revoked', 'expired', 'pin-abuse'].includes(ev.reason) ? ev.reason : 'revoked') as EndReason); return; }
        retry();
      };
    };

    // Back on the page or back online: ask at once, so a socket that died meanwhile shows within the timeout.
    const wake = () => {
      if (stopped || ended) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const ws = wsRef.current;
      if (ws) { ping(ws); return; }
      // Waiting to reconnect: do it now, from the first delay again.
      if (timer) { clearTimeout(timer); timer = null; attempt = 0; void recheck(); }
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);

    const recheck = async () => {
      if (stopped || ended) return;
      try {
        const info = await getInfo(id);
        if (!info.exists) { end('revoked'); return; }
        const me = await getMe(id);
        if (!me.ok) { stopped = true; hRef.current.onSignedOut(); return; }
      } catch { /* offline: try the socket anyway, it backs off again */ }
      connect();
    };

    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stopKeepalive();
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
      const ws = wsRef.current;
      wsRef.current = null;
      try { ws?.close(1000, 'leaving'); } catch { /* closed */ }
    };
  }, [id, active, epoch]);

  const send = useCallback((f: OutgoingFrame) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(f));
    return true;
  }, []);

  return { send };
}
