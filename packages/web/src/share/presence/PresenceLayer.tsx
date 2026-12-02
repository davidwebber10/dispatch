import { useEffect, useReducer, useRef } from 'react';
import type { Anchor, Range, Who } from '../protocol';
import type { CellGrid } from './cli';
import { resolverFor, type PresenceKind } from './resolve';

/** One other person on the share: their pointer and their highlight (null = none). */
export interface PresencePeer {
  who: Who;
  cursor: Anchor | null;
  sel: Range | null;
  /** When the peer last moved (ms). Without it, the layer stamps the time it first sees each new position. */
  at?: number;
}

export const STALE_MS = 30_000;

export interface PresenceLayerProps {
  peers: PresencePeer[];
  /** The positioned (position: relative) element that holds the content and this layer. */
  container: HTMLElement | null;
  kind?: PresenceKind;
  /** The xterm Terminal, for kind 'cli'. */
  term?: CellGrid | null;
  /** A peer that has not moved for this long is hidden (default 30 s). */
  staleMs?: number;
}

const keyOf = (p: PresencePeer) => JSON.stringify([p.cursor, p.sel]);

/**
 * Draws each peer's pointer (an arrow with a name tag in the peer's colour) and translucent highlight
 * rectangles. Place it INSIDE the container: it is an absolutely positioned layer at the container's
 * content origin, so it scrolls with the content; it also re-measures on scroll, resize and content
 * changes. Pointer events pass through it.
 */
export function PresenceLayer({ peers, container, kind = 'pretty', term = null, staleMs = STALE_MS }: PresenceLayerProps) {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const seen = useRef(new Map<string, { key: string; at: number }>());

  useEffect(() => {
    if (!container) return;
    let frame = 0;
    const soon = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; redraw(); });
    };
    window.addEventListener('scroll', soon, true);
    window.addEventListener('resize', soon);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(soon) : null;
    ro?.observe(container);
    const mo = typeof MutationObserver === 'function' ? new MutationObserver(soon) : null;
    mo?.observe(container, { childList: true, subtree: true, characterData: true });
    const tick = setInterval(redraw, 1000); // stale peers fade out; the xterm buffer scrolls without DOM events
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener('scroll', soon, true);
      window.removeEventListener('resize', soon);
      ro?.disconnect();
      mo?.disconnect();
      clearInterval(tick);
    };
  }, [container]);

  if (!container) return null;
  const now = Date.now();
  const resolver = resolverFor(container, kind, term);
  const live = new Set<string>();
  const drawn = peers.flatMap((p) => {
    live.add(p.who.id);
    const prev = seen.current.get(p.who.id);
    const key = keyOf(p);
    let at = p.at;
    if (at === undefined) {
      at = prev && prev.key === key ? prev.at : now;
    }
    seen.current.set(p.who.id, { key, at });
    if (now - at > staleMs) return [];
    const point = p.cursor ? resolver.point(p.cursor) : null;
    const rects = p.sel ? resolver.rects(p.sel) : [];
    if (!point && rects.length === 0) return [];
    return [{ p, point, rects }];
  });
  for (const id of [...seen.current.keys()]) if (!live.has(id)) seen.current.delete(id);

  return (
    <div className="presence-layer" aria-hidden="true">
      {drawn.map(({ p, rects }) => rects.map((r, i) => (
        <div
          key={`${p.who.id}-sel-${i}`}
          className="presence-sel"
          style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.width, height: r.height, background: `color-mix(in srgb, ${p.who.color} 28%, transparent)` }}
        />
      )))}
      {drawn.map(({ p, point }) => point && (
        <div key={`${p.who.id}-ptr`} className="presence-pointer" data-presence-peer={p.who.id} style={{ transform: `translate(${point.x}px, ${point.y}px)` }}>
          <svg width="16" height="18" viewBox="0 0 16 18" className="presence-arrow">
            <path d="M1 1 L1 15 L5 11 L8 17 L10.5 16 L7.5 10 L13 10 Z" fill={p.who.color} />
          </svg>
          <span className="presence-tag" style={{ background: p.who.color }}>{p.who.name}</span>
        </div>
      ))}
    </div>
  );
}
