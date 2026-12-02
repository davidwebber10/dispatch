import { useCallback, useEffect, useRef } from 'react';
import type { EndReason, RoomToViewerFrame, ViewerFrame } from './protocol';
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
 * It never reconnects after `ended`.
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

    const connect = () => {
      if (stopped || ended) return;
      const ws = new WebSocket(socketUrl(id));
      wsRef.current = ws;
      ws.onopen = () => { attempt = 0; hRef.current.dispatch({ type: 'socket', open: true }); };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') return;
        let f: RoomToViewerFrame;
        try { f = JSON.parse(ev.data) as RoomToViewerFrame; } catch { return; }
        if (!f || typeof f !== 'object' || typeof (f as { t?: unknown }).t !== 'string') return;
        if (f.t === 'snapshot' && f.kind === 'cli') hRef.current.feed.reset(f.data);
        else if (f.t === 'pty') hRef.current.feed.push(f.data);
        if (f.t === 'ended') ended = true;
        hRef.current.dispatch({ type: 'frame', frame: f, now: Date.now() });
      };
      ws.onclose = (ev) => {
        if (wsRef.current === ws) wsRef.current = null;
        hRef.current.dispatch({ type: 'socket', open: false });
        if (stopped || ended) return;
        // The same viewer opened the share in another tab: that socket replaced this one. Wait for "Use here".
        if (ev.code === 4002) { stopped = true; hRef.current.dispatch({ type: 'replaced', on: true }); return; }
        if (ev.code === 4001) { end((['revoked', 'expired', 'pin-abuse'].includes(ev.reason) ? ev.reason : 'revoked') as EndReason); return; }
        const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        attempt += 1;
        timer = setTimeout(() => { void recheck(); }, delay);
      };
    };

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
