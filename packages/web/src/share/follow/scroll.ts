// Follow the owner's scroll (owner 2026-12-02). Where a Pretty chat is scrolled to, by CONTENT, not pixels:
// the item at the view's top edge (its `data-share-item` id, the journal seq both pages share) and how far down
// that item the edge is, as a fraction of the item's box. The other page has another width, so the same item is
// another height there; the fraction lands on the same content. `bottom`: the view is at the end.

import { ITEM_ATTR, itemElements } from '../presence/anchors';

export interface ScrollPos { item: string | null; fy: number; bottom: boolean }

/** Within this many pixels of the end counts as the end (the scroller's own edge, PrettyView / ChatView). */
export const BOTTOM_EDGE_PX = 48;

const idsOf = (el: Element) => (el.getAttribute(ITEM_ATTR) ?? '').split(' ').filter(Boolean);
const seqOf = (id: string) => (/^[0-9]+$/.test(id) ? Number(id) : NaN);

function viewTop(c: HTMLElement): number { return c.getBoundingClientRect().top + (c.clientTop || 0); }

/** The union of the boxes of the elements (client coordinates), or null when none is laid out. */
function unionBox(els: HTMLElement[]): { top: number; height: number } | null {
  let t = Infinity, b = -Infinity;
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    t = Math.min(t, r.top); b = Math.max(b, r.bottom);
  }
  return t === Infinity ? null : { top: t, height: b - t };
}

function anchorEls(c: HTMLElement): HTMLElement[] {
  return Array.from(c.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`)).filter((el) => idsOf(el).length > 0);
}

export function atBottom(c: HTMLElement): boolean {
  return c.scrollHeight - c.scrollTop - c.clientHeight <= BOTTOM_EDGE_PX;
}

/** Where this container is scrolled to. */
export function readScroll(c: HTMLElement): ScrollPos {
  const bottom = atBottom(c);
  const edge = viewTop(c);
  // The innermost element across the top edge, else the first one below it.
  let across: HTMLElement | null = null;
  let below: { el: HTMLElement; top: number } | null = null;
  for (const el of anchorEls(c)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    if (r.top <= edge && r.bottom > edge) { if (!across || across.contains(el)) across = el; }
    else if (r.top > edge && (!below || r.top < below.top)) below = { el, top: r.top };
  }
  const el = across ?? below?.el ?? null;
  if (!el) return { item: null, fy: 0, bottom };
  const item = idsOf(el)[0];
  const u = unionBox(itemElements(c, item)) ?? { top: el.getBoundingClientRect().top, height: el.getBoundingClientRect().height };
  const fy = u.height > 0 ? (edge - u.top) / u.height : 0;
  return { item, fy: Math.round(Math.min(1.5, Math.max(-0.5, fy)) * 10000) / 10000, bottom };
}

/** The scrollTop that puts the position's content at this container's top edge, or null for nowhere to go. */
export function scrollTargetFor(c: HTMLElement, pos: ScrollPos): number | null {
  const max = Math.max(0, c.scrollHeight - c.clientHeight);
  if (pos.bottom) return max;
  if (pos.item === null) return null;
  let id = pos.item;
  let fy = pos.fy;
  let u = unionBox(itemElements(c, id));
  if (!u) {
    // Not on this page (outside its window): the nearest loaded item, its top or its end. Nothing is fetched.
    const want = seqOf(id);
    if (Number.isNaN(want)) return null;
    let best: { id: string; d: number; seq: number } | null = null;
    for (const el of anchorEls(c)) {
      for (const x of idsOf(el)) {
        const s = seqOf(x);
        if (Number.isNaN(s)) continue;
        const d = Math.abs(s - want);
        if (!best || d < best.d) best = { id: x, d, seq: s };
      }
    }
    if (!best) return null;
    id = best.id;
    fy = want < best.seq ? 0 : 1;
    u = unionBox(itemElements(c, id));
    if (!u) return null;
  }
  const target = c.scrollTop + (u.top + fy * u.height) - viewTop(c);
  return Math.round(Math.max(0, Math.min(max, target)));
}

export function reducedMotion(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

/** Scroll the container to the position: animated, or a jump under reduced motion (or when `jump`). */
export function applyScroll(c: HTMLElement, pos: ScrollPos, jump = false): void {
  const top = scrollTargetFor(c, pos);
  if (top === null || Math.abs(top - c.scrollTop) < 1) return;
  const behavior: ScrollBehavior = jump || reducedMotion() ? 'auto' : 'smooth';
  if (typeof c.scrollTo === 'function') c.scrollTo({ top, behavior });
  else c.scrollTop = top;
}

// ---- the viewer's setting: one per browser (localStorage, wrapped: it can be blocked) ------------------

export const FOLLOW_KEY = 'lookwith.follow-scroll';
export function loadFollow(): boolean {
  try { return localStorage.getItem(FOLLOW_KEY) === '1'; } catch { return false; }
}
export function saveFollow(on: boolean): void {
  try { if (on) localStorage.setItem(FOLLOW_KEY, '1'); else localStorage.removeItem(FOLLOW_KEY); } catch { /* the choice lasts this page */ }
}
