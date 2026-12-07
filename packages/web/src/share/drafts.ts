import { useEffect, useRef } from 'react';
import { LIMITS } from './protocol';

const DRAFT_INTERVAL_MS = Math.ceil(1000 / LIMITS.draftPerSecond);

/**
 * Sends the composer text as a live draft, at most 10 times a second (the last text always goes
 * out). Returns `flush(text)` for an immediate send (an empty text on Send or clear). Disabled
 * (view-only mode): sends nothing, ever.
 */
export function useDraftSender(text: string, send: (text: string) => void, enabled: boolean): (text: string) => void {
  const sendRef = useRef(send);
  sendRef.current = send;
  const last = useRef({ text: '', at: 0 });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushRef = useRef((t: string) => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (t === last.current.text) return;
    last.current = { text: t, at: Date.now() };
    sendRef.current(t);
  });

  useEffect(() => {
    if (!enabled || text === last.current.text) return;
    const wait = DRAFT_INTERVAL_MS - (Date.now() - last.current.at);
    if (timer.current) clearTimeout(timer.current);
    if (wait <= 0) flushRef.current(text);
    else timer.current = setTimeout(() => flushRef.current(text), wait);
  }, [text, enabled]);

  // Leaving (or the share turning view-only) clears the draft for the others.
  useEffect(() => {
    if (!enabled) return;
    return () => {
      if (timer.current) { clearTimeout(timer.current); timer.current = null; }
      if (last.current.text) { last.current = { text: '', at: Date.now() }; sendRef.current(''); }
    };
  }, [enabled]);

  return (t: string) => { if (enabled) flushRef.current(t); };
}
