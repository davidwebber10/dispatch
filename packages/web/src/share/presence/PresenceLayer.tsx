import { useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp } from '@phosphor-icons/react';
import type { Anchor, Range, Who } from '../protocol';
import type { CellGrid } from './cli';
import type { Dock, Point, PresenceRect } from './anchors';
import { centeredScrollTop, edgeOf, initials, rowSlots, type Edge } from './offscreen';
import { resolverFor, scrollContainer, type PresenceKind } from './resolve';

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

/**
 * How long a pointer holds its place on screen when the content under it moves with no new frame from its
 * person (owner 2026-12-02: "it slides up and then moves down"). Their page resends the anchor within a
 * frame interval when the content under their still mouse changes; until then, or for this long, the
 * pointer stays where it was on screen, and then it goes to its anchor at once (no glide).
 */
export const HOLD_MS = 300;
/** Input from this reader within this long means a scroll is theirs: pointers then move with the content. */
const OWN_SCROLL_MS = 800;
const OWN_SCROLL_EVENTS = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;

interface Held { key: string; vx: number; vy: number; since: number | null }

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
function GlidePointer({ who, x, y, labelDy, idle, snap = false }: { who: Who; x: number; y: number; labelDy: number; idle: boolean; snap?: boolean }) {
  const el = useRef<HTMLDivElement>(null);
  const pos = useRef<{ x: number; y: number } | null>(null);
  const target = useRef({ x, y });
  const raf = useRef(0);
  target.current = { x, y };

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const place = (p: { x: number; y: number }) => { node.style.transform = `translate(${p.x}px, ${p.y}px)`; };
    if (!pos.current || snap || reducedMotion() || typeof requestAnimationFrame !== 'function') {
      if (raf.current) { cancelAnimationFrame(raf.current); raf.current = 0; }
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
  }, [x, y, snap]);

  useEffect(() => () => { if (raf.current) cancelAnimationFrame(raf.current); }, []);

  return (
    <div
      ref={el}
      aria-hidden="true"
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
  /** Each pointer's last place on screen (view coordinates) and since when it holds there. */
  const held = useRef(new Map<string, Held>());
  const ownInputAt = useRef(0);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const mark = () => { ownInputAt.current = Date.now(); };
    for (const t of OWN_SCROLL_EVENTS) window.addEventListener(t, mark, true);
    return () => {
      for (const t of OWN_SCROLL_EVENTS) window.removeEventListener(t, mark, true);
      if (holdTimer.current) clearTimeout(holdTimer.current);
    };
  }, []);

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
    const place = p.cursor ? resolver.place(p.cursor) : null;
    let point: Point | null = null;
    let dock: Dock | undefined;
    let edge: Edge | null = null;
    let reveal: (() => void) | null = null;
    if (place?.kind === 'point') {
      point = place.point;
      dock = place.dock;
      // Drawn, but scrolled out of this reader's view: a marker on the edge brings it to the middle.
      edge = container.clientHeight > 0 ? edgeOf(point.y, container.scrollTop, container.clientHeight) : null;
      const y = point.y;
      if (edge) reveal = () => scrollContainer(container, centeredScrollTop(y, container.clientHeight, container.scrollHeight));
    } else if (place?.kind === 'edge') {
      edge = place.edge;
      reveal = place.reveal;
    }
    const rects = p.sel ? resolver.rects(p.sel) : [];
    if (!point && !edge && rects.length === 0) return [];
    return [{ p, point, dock, edge, reveal, rects, idle: age > idleMs, snap: false }];
  });
  for (const id of [...seen.current.keys()]) if (!live.has(id)) seen.current.delete(id);
  // A person inside a part that is closed here (owner 2026-12-02): no pointer glyph; the closed row shows them.
  const holdPoint = (id: string, key: string, point: Point): { point: Point; snap: boolean } => {
    const sx = container.scrollLeft, sy = container.scrollTop;
    const vx = point.x - sx, vy = point.y - sy;
    const h = held.current.get(id);
    if (!h || h.key !== key) { held.current.set(id, { key, vx, vy, since: null }); return { point, snap: false } }
    if (Math.abs(vx - h.vx) < 0.5 && Math.abs(vy - h.vy) < 0.5) { h.since = null; return { point, snap: false }; }
    // The reader scrolled: the pointer stays on its content, as always.
    if (now - ownInputAt.current < OWN_SCROLL_MS) { h.vx = vx; h.vy = vy; h.since = null; return { point, snap: true }; }
    if (h.since === null) {
      h.since = now;
      if (holdTimer.current) clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => { holdTimer.current = null; redraw(); }, HOLD_MS + 10);
    }
    if (now - h.since < HOLD_MS) return { point: { x: h.vx + sx, y: h.vy + sy }, snap: true };
    h.vx = vx; h.vy = vy; h.since = null;
    return { point, snap: true };
  };
  for (const d of drawn) {
    if (!d.point || d.dock) continue;
    const r = holdPoint(d.p.who.id, keyOf(d.p), d.point);
    d.point = r.point;
    d.snap = r.snap;
  }
  for (const id of [...held.current.keys()]) if (!live.has(id)) held.current.delete(id);
  const withPoint = drawn.filter((d) => d.point && !d.dock);
  const dys = stackLabels(withPoint.map((d) => d.point!));
  const inside = insideRows(drawn.filter((d) => d.dock && d.p.cursor).map((d) => ({ who: d.p.who, box: d.dock!.box, idle: d.idle, open: () => { resolver.open(d.p.cursor!); redraw(); } })));
  const edges = drawn.filter((d) => d.edge && d.reveal);

  return (
    <div className="presence-layer">
      {drawn.map(({ p, rects, idle }) => rects.map((r, i) => (
        <div
          key={`${p.who.id}-sel-${i}`}
          aria-hidden="true"
          className={`presence-sel${idle ? ' presence-sel--idle' : ''}`}
          style={{ transform: `translate(${r.x}px, ${r.y}px)`, width: r.width, height: r.height, background: `color-mix(in srgb, ${p.who.color} 26%, transparent)` }}
        />
      )))}
      {withPoint.map(({ p, point, idle, snap }, i) => (
        <GlidePointer key={p.who.id} who={p.who} x={point!.x} y={point!.y} labelDy={dys[i]} idle={idle} snap={snap} />
      ))}
      {inside.map((row) => <InsideRow key={row.key} row={row} />)}
      {edges.length > 0 && <EdgeMarkers container={container} edges={edges.map((d) => ({ who: d.p.who, edge: d.edge!, reveal: d.reveal!, idle: d.idle }))} />}
    </div>
  );
}

interface InsidePerson { who: Who; idle: boolean; open: () => void }
interface InsideRowModel { key: string; box: PresenceRect; people: InsidePerson[] }

/** Group the people inside closed parts by the row that hides them (one ring per row, their circles stacked). */
function insideRows(list: (InsidePerson & { box: PresenceRect })[]): InsideRowModel[] {
  const rows = new Map<string, InsideRowModel>();
  for (const { box, ...person } of list) {
    const key = [box.x, box.y, box.width, box.height].map((n) => Math.round(n)).join(',');
    const row = rows.get(key);
    if (row) row.people.push(person);
    else rows.set(key, { key, box, people: [person] });
  }
  return [...rows.values()];
}

/** The size of an inside circle, how much each one overlaps the next, and its gap from the row's right end. */
export const INSIDE_DOT = 20;
const INSIDE_OVERLAP = 6;
const INSIDE_INSET = 8;

/**
 * Someone's pointer is inside a tool call or a step fold that is closed on this page (owner 2026-12-02:
 * "just an indication that their cursor is inside that tool section expanded"): a thin ring of the row in
 * each person's colour, and their initials circles at the row's right end, stacked. The ring lets clicks
 * through, so a click on the row opens it for this reader as always; a click on a circle opens it too.
 * Once it is open here, their real pointer shows inside and this goes. Nothing is synced.
 */
function InsideRow({ row }: { row: InsideRowModel }) {
  const { box, people } = row;
  const ring = people.map((p, i) => `0 0 0 ${1.5 * (i + 1)}px ${p.who.color}`).join(', ');
  const step = INSIDE_DOT - INSIDE_OVERLAP;
  // A small opener (a shelf tab) gets the circles just after it; a row, inside its right end.
  const wide = box.width >= 160;
  const right = wide ? box.x + box.width - INSIDE_INSET : box.x + box.width + INSIDE_INSET + step * (people.length - 1) + INSIDE_DOT;
  const y = box.y + box.height / 2 - INSIDE_DOT / 2;
  const idle = people.every((p) => p.idle);
  return (<>
    <div
      aria-hidden="true"
      className={`presence-inside${idle ? ' presence-inside--idle' : ''}`}
      data-presence-inside={people.map((p) => p.who.id).join(' ')}
      style={{ transform: `translate(${box.x}px, ${box.y}px)`, width: `${box.width}px`, height: `${box.height}px`, boxShadow: ring }}
    />
    {people.map((p, i) => {
      // The first person is rightmost; each next one sits a little to the left, under the one before.
      const x = right - INSIDE_DOT - step * i;
      return (
        <button
          key={p.who.id}
          type="button"
          className={`presence-inside__dot${p.idle ? ' presence-inside__dot--idle' : ''}`}
          data-presence-inside-peer={p.who.id}
          data-x={x}
          title={`${p.who.name} is looking inside`}
          aria-label={`${p.who.name} is looking inside. Open it.`}
          style={{ transform: `translate(${x}px, ${y}px)`, background: p.who.color, zIndex: people.length - i }}
          onClick={p.open}
        >
          {initials(p.who.name)}
        </button>
      );
    })}
  </>);
}

const EDGE_SIZE = 34;
const EDGE_GAP = 6;
const EDGE_INSET = 8;

/**
 * People whose pointer is above or below this reader's view: a circle in their colour with their
 * initials and an arrow, pinned to the top or the bottom edge of the scroller, side by side. A click
 * scrolls their pointer to the middle of the view. Drawn on the page (fixed), not in the scroller.
 */
function EdgeMarkers({ container, edges }: { container: HTMLElement; edges: { who: Who; edge: Edge; reveal: () => void; idle: boolean }[] }) {
  if (typeof document === 'undefined') return null;
  const cr = container.getBoundingClientRect();
  if (cr.width <= 0 || cr.height <= 0) return null;
  const center = cr.left + cr.width / 2;
  const row = (which: Edge) => {
    const list = edges.filter((e) => e.edge === which);
    const xs = rowSlots(list.length, center, EDGE_SIZE, EDGE_GAP);
    return list.map((e, i) => {
      const Arrow = which === 'above' ? ArrowUp : ArrowDown;
      return (
        <button
          key={`${e.who.id}-${which}`}
          type="button"
          className={`presence-edge presence-edge--${which}${e.idle ? ' presence-edge--idle' : ''}`}
          data-presence-edge={which}
          data-presence-peer={e.who.id}
          aria-label={`Show ${e.who.name}'s pointer (${which})`}
          title={`${e.who.name} is ${which === 'above' ? 'above' : 'below'}. Click to scroll there.`}
          style={{ left: xs[i], top: which === 'above' ? cr.top + EDGE_INSET : cr.bottom - EDGE_INSET, width: EDGE_SIZE }}
          onClick={e.reveal}
        >
          {which === 'above' && <Arrow size={12} weight="bold" color={e.who.color} className="presence-edge__arrow" />}
          <span className="presence-edge__dot" style={{ background: e.who.color }}>{initials(e.who.name)}</span>
          {which === 'below' && <Arrow size={12} weight="bold" color={e.who.color} className="presence-edge__arrow" />}
        </button>
      );
    });
  };
  return createPortal(<div className="presence-edges">{row('above')}{row('below')}</div>, document.body);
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
