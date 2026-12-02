import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { ChatBodyPaging } from '../components/tabs/chat/ChatBody';
import { OLDER_LIMITS, type ViewerFrame } from './protocol';
import type { OlderState, ShareAction } from './state';

// Older pages on the viewer page (2026-12-02, "load previous doesn't exist on the relay"): the owner's ChatBody
// paging (scroll to the top, "Load earlier messages", the "Loading earlier…" pill, the bootstrap that fills a short
// view), fed by `older` requests through the room. The answer comes back as an `older-res` frame (state.ts).

/** The least time between two requests (the room takes 2 a second from one viewer). */
export const OLDER_REQUEST_GAP_MS = 700;
/** No answer in this time (an older relay drops the request): stop asking until the next snapshot. */
export const OLDER_TIMEOUT_MS = 15_000;

let ridSeq = 0;
const newRid = () => `o${Date.now().toString(36)}${(++ridSeq).toString(36)}`;

/** ChatBody's paging for the share, or undefined while nothing older can be asked for (no snapshot flag). */
export function useOlderPages(older: OlderState, send: (f: ViewerFrame) => boolean, dispatch: (a: ShareAction) => void): ChatBodyPaging | undefined {
  const ref = useRef(older);
  ref.current = older;
  const last = useRef(0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => () => { for (const t of timers.current) clearTimeout(t); timers.current.clear(); }, []);
  const later = useCallback((ms: number, f: () => void) => {
    const t = setTimeout(() => { timers.current.delete(t); f(); }, ms);
    timers.current.add(t);
  }, []);

  const loadOlder = useCallback(() => {
    const o = ref.current;
    if (!o.hasMore || o.loading || o.next === null) return;
    const rid = newRid();
    const before = o.next;
    // Marked at once, so the body shows the pill and no second call slips in while this one waits for its turn.
    ref.current = { ...o, loading: true, rid };
    dispatch({ type: 'older-start', rid });
    const go = () => {
      last.current = Date.now();
      if (!send({ t: 'older', rid, before, limit: OLDER_LIMITS.pageMax })) { dispatch({ type: 'older-end', rid }); return; }
      later(OLDER_TIMEOUT_MS, () => dispatch({ type: 'older-end', rid, stop: true }));
    };
    // The gap since the last request, and after a retryable refusal the time the host asked for (state.ts `wait`).
    const at = Math.max(last.current > 0 ? last.current + OLDER_REQUEST_GAP_MS : 0, o.wait);
    const wait = at - Date.now();
    if (wait > 0) later(wait, go); else go();
  }, [send, dispatch, later]);

  const { hasMore, loading } = older;
  return useMemo(() => (hasMore || loading ? { hasMore, loadingOlder: loading, loadOlder } : undefined), [hasMore, loading, loadOlder]);
}
