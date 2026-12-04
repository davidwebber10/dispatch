import { useCallback, useEffect, useRef } from 'react';
import { KEEPALIVE, isPlainType, type EndReason, type RoomToViewerFrame, type ViewerFrame } from './protocol';
import { getInfo, getMe, socketUrl } from './api';
import type { ShareAction } from './state';
import type { CliFeed } from './cliFeed';
import type { PageSeal } from './e2e';

/** Reconnect delays after a drop (ms); the last one repeats. */
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 15000];
/** Lost updates (Fable M3): the words, and how many reconnects a minute they may cause. */
export const LOST_RELOAD = 'Some updates were lost. Reloading…';
export const LOST_STOP = 'Some updates were lost. Reload the page to see the thread again.';
const LOST_MAX = 3;

export interface ShareSocketHandlers {
  dispatch: (a: ShareAction) => void;
  feed: CliFeed;
  /** The cookie no longer works: show the gate again. */
  onSignedOut: () => void;
  /** Protocol 2 (e2e.ts): every frame from the room is opened with it, and mine are sealed with it. */
  seal: PageSeal;
  /** The thread's frames do not open with this tab's key and PIN (a wrong or cut link). */
  onKeyMismatch?: () => void;
}

/**
 * The viewer socket. Every frame is opened (e2e.ts: a sealed one decrypted and checked, a plain content frame
 * dropped), in the order it came, then goes to the reducer; CLI bytes go to the feed as well. On a drop it
 * reconnects with backoff, after checking that the share still exists and the cookie still works.
 * It never reconnects after `ended`. A socket that stops answering pings (it died with no close) counts as closed.
 */
/** A viewer frame, or a prompt that names an uploaded image (protocol.ts, viewer images). */
export type OutgoingFrame = ViewerFrame | { t: 'prompt'; text: string; imageId: string; imageHash: string };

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

    /**
     * The stream lost a frame, or the room sent an older snapshot (Fable M3; e2e.ts streamProblems): say so and
     * reconnect, so the room sends its snapshot and log again. More than LOST_MAX in a minute: the notice stays and
     * the page stops reconnecting for it (a reload starts a new page).
     */
    let lostAt: number[] = [];
    const lost = (ws: WebSocket) => {
      const now = Date.now();
      lostAt = [...lostAt.filter((t) => now - t < 60_000), now];
      const stop = lostAt.length > LOST_MAX;
      hRef.current.dispatch({ type: 'frame', frame: { t: 'error', code: 'lost', message: stop ? LOST_STOP : LOST_RELOAD } as never, now });
      if (!stop) dead(ws);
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
      let inChain: Promise<unknown> = Promise.resolve();
      let pending = 0;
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
        let raw: unknown;
        try { raw = JSON.parse(ev.data); } catch { return; }
        if (!raw || typeof raw !== 'object' || typeof (raw as { t?: unknown }).t !== 'string') return;
        const seal = hRef.current.seal;
        const r = raw as { t: string; vid?: unknown };
        if (r.t === 'hello' && typeof r.vid === 'string') seal.vid = r.vid;
        const take = (f: RoomToViewerFrame) => {
          if (f.t === 'snapshot' && f.kind === 'cli') hRef.current.feed.reset(f.data);
          else if (f.t === 'pty') hRef.current.feed.push(f.data);
          if (f.t === 'ended') ended = true;
          hRef.current.dispatch({ type: 'frame', frame: f, now: Date.now() });
        };
        // A frame with no sealed part goes at once, when no sealed frame before it is still opening.
        if (pending === 0) {
          const now = seal.plainFrame(raw);
          if (now === null) return;
          if (now !== undefined) { take(now); return; }
        }
        // Opening is async (WebCrypto): a chain keeps the frames in the order they came.
        pending++;
        inChain = inChain.then(async () => {
          const failed = seal.failedOpens;
          const problems = seal.streamProblems;
          const f = await seal.openRoom(raw);
          if (wsRef.current !== ws) return;
          if (!f) {
            if (seal.failedOpens > failed && (r.t === 'snapshot' || r.t === 'meta')) hRef.current.onKeyMismatch?.();
            else if (seal.streamProblems > problems) lost(ws);
            return;
          }
          take(f);
        }).catch(() => { /* a frame that could not be handled is dropped */ }).finally(() => { pending--; });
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

  // Sealing is async too: a chain keeps my frames in order. A prompt, an edit, a draft and a files request leave
  // sealed; the others (presence, activity, older, cancel) carry no text and leave as they are.
  const outChain = useRef<Promise<unknown>>(Promise.resolve());
  const outPending = useRef(0);
  const send = useCallback((f: OutgoingFrame) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    // Nothing to seal and nothing before it still sealing: at once.
    if (isPlainType('viewer', f.t) && outPending.current === 0) { ws.send(JSON.stringify(f)); return true; }
    outPending.current++;
    outChain.current = outChain.current.then(async () => {
      const wire = await hRef.current.seal.sealViewer(f as unknown as { t: string } & Record<string, unknown>);
      if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(wire));
    }).catch(() => { /* not sent: the socket closed */ }).finally(() => { outPending.current--; });
    return true;
  }, []);

  return { send };
}
