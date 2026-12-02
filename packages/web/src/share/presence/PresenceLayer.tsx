import { useEffect, useLayoutEffect, useReducer, useRef } from 'react';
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

/** A pointer that has not moved for IDLE_MS is drawn at 40% opacity; after STALE_MS it is hidden. */
export const IDLE_MS = 10_000;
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
  /** A peer that has not moved for this long is faded (default 10 s). */
  idleMs?: number;
}

const keyOf = (p: PresencePeer) => JSON.stringify([p.cursor, p.sel]);

/** Height of a name pill plus a gap: two labels closer than this are stacked so both stay readable. */
const LABEL_STEP = 20;
const LABEL_NEAR_X = 90;

/**
 * Push each label down until it clears the labels already placed near it (pointers that are close
 * keep readable names). Input order is kept; returns each label's extra downward offset.
 */
export function stackLabels(points: { x: number; y: number }[]): number[] {
  const placed: { x: number; y: number }[] = [];
  return points.map((p) => {
    let dy = 0;
    for (let guard = 0; guard < 8; guard++) {
      const y = p.y + dy;
      if (!placed.some((q) => Math.abs(q.x - p.x) < LABEL_NEAR_X && Math.abs(q.y - y) < LABEL_STEP)) break;
      dy += LABEL_STEP;
    }
    placed.push({ x: p.x, y: p.y + dy });
    return dy;
  });
}

function reducedMotion(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/**
 * One pointer that glides to its target: a critically damped follow in requestAnimationFrame that
 * settles in about 150 ms. With prefers-reduced-motion (or no rAF), it snaps.
 */
function GlidePointer({ who, x, y, labelDy, idle }: { who: Who; x: number; y: number; labelDy: number; idle: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const pos = useRef<{ x: number; y: number } | null>(null);
  const target = useRef({ x, y });
  const raf = useRef(0);
  target.current = { x, y };

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const place = (p: { x: number; y: number }) => { node.style.transform = `translate(${p.x}px, ${p.y}px)`; };
    if (!pos.current || reducedMotion() || typeof requestAnimationFrame !== 'function') {
      pos.current = { ...target.current };
      place(pos.current);
      return;
    }
    if (raf.current) return; // already gliding: the loop reads the new target
    let last = performance.now();
    const step = (t: number) => {
      const dt = Math.min(64, t - last);
      last = t;
      const p = pos.current!;
      const to = target.current;
      // Exponential approach: about 95% of the way in 150 ms, whatever the frame rate.
      const k = 1 - Math.exp(-dt / 50);
      p.x += (to.x - p.x) * k;
      p.y += (to.y - p.y) * k;
      if (Math.abs(to.x - p.x) < 0.3 && Math.abs(to.y - p.y) < 0.3) { p.x = to.x; p.y = to.y; }
      place(p);
      raf.current = p.x === to.x && p.y === to.y ? 0 : requestAnimationFrame(step);
    };
    raf.current = requestAnimationFrame(step);
  }, [x, y]);

  useEffect(() => () => { if (raf.current) cancelAnimationFrame(raf.current); }, []);

  return (
    <div
      ref={el}
      className={`presence-pointer${idle ? ' presence-pointer--idle' : ''}`}
      data-presence-peer={who.id}
      style={{ transform: `translate(${pos.current?.x ?? x}px, ${pos.current?.y ?? y}px)` }}
    >
      <PointerGlyph color={who.color} name={who.name} labelDy={labelDy} />
    </div>
  );
}

/**
 * Draws each peer's pointer (a gliding arrow with a name pill under it, in the peer's colour) and
 * translucent highlight rectangles. Place it INSIDE the container: it is an absolutely positioned
 * layer at the container's content origin, so it scrolls with the content; it also re-measures on
 * scroll, resize and content changes. Pointer events pass through it. Built for several people at
 * once: close labels stack, an idle pointer fades, a stale one goes.
 */
export function PresenceLayer({ peers, container, kind = 'pretty', term = null, staleMs = STALE_MS, idleMs = IDLE_MS }: PresenceLayerProps) {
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
    const tick = setInterval(redraw, 1000); // idle and stale peers; the xterm buffer scrolls without DOM events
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
    if (at === undefined) at = prev && prev.key === key ? prev.at : now;
    seen.current.set(p.who.id, { key, at });
    const age = now - at;
    if (age > staleMs) return [];
    const point = p.cursor ? resolver.point(p.cursor) : null;
    const rects = p.sel ? resolver.rects(p.sel) : [];
    if (!point && rects.length === 0) return [];
    return [{ p, point, rects, idle: age > idleMs }];
  });
  for (const id of [...seen.current.keys()]) if (!live.has(id)) seen.current.delete(id);
  const withPoint = drawn.filter((d) => d.point);
  const dys = stackLabels(withPoint.map((d) => d.point!));

  return (
    <div className="presence-layer" aria-hidden="true">
      {drawn.map(({ p, rects, idle }) => rects.map((r, i) => (
        <div
          key={`${p.who.id}-sel-${i}`}
          className={`presence-sel${idle ? ' presence-sel--idle' : ''}`}
          style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.width, height: r.height, background: `color-mix(in srgb, ${p.who.color} 26%, transparent)` }}
        />
      )))}
      {withPoint.map(({ p, point, idle }, i) => (
        <GlidePointer key={p.who.id} who={p.who} x={point!.x} y={point!.y} labelDy={dys[i]} idle={idle} />
      ))}
    </div>
  );
}

/**
 * The pointer itself: a rounded arrow (no sharp corners), filled with the person's colour, with a thin
 * white outline and a soft shadow so it reads on light and dark, and the name pill under it, down and
 * right. The tip is at (0, 0) of the parent, which places it.
 */
export function PointerGlyph({ color, name, labelDy = 0 }: { color: string; name: string; labelDy?: number }) {
  return (<>
    <svg width="20" height="22" viewBox="0 0 20 22" className="presence-arrow">
      <path
        d="M3.2 2.1 C2.6 1.6 1.7 2 1.7 2.8 V17.6 C1.7 18.4 2.6 18.8 3.2 18.3 L7 15 C7.3 14.7 7.7 14.6 8.1 14.6 H13.4 C14.2 14.6 14.6 13.6 14 13.1 Z"
        fill={color}
      />
    </svg>
    <span className="presence-tag" style={{ background: color, transform: `translate(14px, ${18 + labelDy}px)` }}>{name}</span>
  </>);
}
