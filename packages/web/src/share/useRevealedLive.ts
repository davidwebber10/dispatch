import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConvItem } from '../api/types';
import { nextRevealed } from '../components/tabs/chat/reveal';

// Smooth reveal of live text on the viewer page (owner 2026-12-02). The room's `live` frames bring a streaming
// block's text in bursts (liveItems.ts makes the items); the owner's chat reveals the same bursts a little each
// animation frame (useChatSocket.ts flush). This hook does the same for the viewer, with the same pacing
// (reveal.ts): each frame closes REVEAL_CATCHUP of the gap. Tool calls are not animated, as on the owner's page.
// The owner's page does not change the reveal for prefers-reduced-motion, so this does not either.
//
// When the journal item replaces the live row (liveItems.ts gives none), the item shows its whole text, as the
// owner's chat shows the whole text at the block's whole frame (flushNow): the row is never drawn twice.

const isProse = (it: ConvItem) => (it.kind === 'assistant' || it.kind === 'thinking') && !!it.uuid;

/**
 * How much of each live block shows now (by its item uuid). A new block starts at nothing; with `atOnce` (the
 * page's first render: the text is not new to this reader) it shows whole.
 */
function shown(items: ConvItem[], revealed: Map<string, number>, atOnce: boolean): ConvItem[] {
  return items.map((it) => {
    if (!isProse(it)) return it;
    const text = it.text ?? '';
    const r = Math.min(revealed.get(it.uuid!) ?? (atOnce ? text.length : 0), text.length);
    revealed.set(it.uuid!, r);
    return r >= text.length ? it : { ...it, text: text.slice(0, r) };
  });
}

function behind(items: ConvItem[], revealed: Map<string, number>): boolean {
  return items.some((it) => isProse(it) && (revealed.get(it.uuid!) ?? 0) < (it.text ?? '').length);
}

/** The live items with their prose revealed at the owner's pace. Undefined and [] pass through. */
export function useRevealedLive(live: ConvItem[] | undefined): ConvItem[] | undefined {
  const revealed = useRef(new Map<string, number>());
  const mounted = useRef(false);
  const [tick, setTick] = useState(0);
  const out = useMemo(() => {
    if (!live?.length) { revealed.current.clear(); return live; }
    const keep = new Set(live.map((it) => it.uuid));
    for (const k of revealed.current.keys()) if (!keep.has(k)) revealed.current.delete(k);
    const next = shown(live, revealed.current, !mounted.current);
    return next.every((it, i) => it === live[i]) ? live : next;
  }, [live, tick]); // eslint-disable-line react-hooks/exhaustive-deps -- `tick` is the frame that moved `revealed`
  useEffect(() => { mounted.current = true; }, []);
  useEffect(() => {
    if (!live?.length || !behind(live, revealed.current)) return;
    const id = requestAnimationFrame(() => {
      for (const it of live) {
        if (!isProse(it)) continue;
        revealed.current.set(it.uuid!, nextRevealed(revealed.current.get(it.uuid!) ?? 0, (it.text ?? '').length));
      }
      setTick((t) => t + 1);
    });
    return () => cancelAnimationFrame(id);
  }, [live, tick]);
  return out;
}
