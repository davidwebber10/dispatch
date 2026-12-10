// Presence anchor math (docs/superpowers/specs/2026-12-01-share-thread-design.md, Presence frame).
//
// A pointer or a highlight is never sent as screen pixels: each side lays the thread out at its own
// width. Pretty threads anchor to a rendered item (the element with `data-share-item="<item id>"`):
// a pointer is the fractions of that item's box, a highlight is text offsets in the item's text.
// CLI threads anchor to terminal cells (cli.ts).
//
// Coordinates that come OUT of this module (pointFromAnchor, rectsFromRange) are local to the
// container's content box: x/y from the container's top-left, plus its scroll offset. An absolutely
// positioned layer inside the container (PresenceLayer) can draw at them directly, and they stay put
// when the container scrolls.

import type { AnchorDetail } from '../protocol';
import { LIMITS } from '../protocol';
import { MD_ATTR, OPEN_ATTR, PART_ATTR, TOGGLE_ATTR, mdEntry, parseMdEntry, partLabel } from './parts';

/** Item + fractions (the fallback), plus the optional precision (protocol AnchorDetail). */
export type PrettyAnchor = { item: string; fx: number; fy: number } & AnchorDetail;
export type PrettyRange = { item: string; start: number; end: number };
export interface Point { x: number; y: number }
/** A rectangle in container-local coordinates. */
export interface PresenceRect { x: number; y: number; width: number; height: number }

export const ITEM_ATTR = 'data-share-item';

const clampFrac = (v: number) => (Number.isFinite(v) ? Math.min(1.5, Math.max(-0.5, v)) : 0);

// One item can be drawn by more than one element, and one element can draw more than one item. The
// viewer page draws each item once (`data-share-item="12"`). The owner's chat draws a journal item in
// several places (the prose in the turn, a tool call in the strip below it), and one drawn unit can
// hold several items (a tool call and its result: `data-share-item="12 13"`). So the attribute is a
// space-separated list of ids; an item's box is the union of its elements, its text is their text in
// page order, and where elements nest, the innermost ones win.

function items(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`));
}

/** The ids an element draws (the attribute's space-separated list). */
function idsOf(el: Element): string[] {
  return (el.getAttribute(ITEM_ATTR) ?? '').split(' ').filter(Boolean);
}

/** Every element that draws this item, in page order; an element that holds another one of them is left out. */
export function itemElements(container: HTMLElement, id: string): HTMLElement[] {
  const all = items(container).filter((el) => idsOf(el).includes(id));
  return all.filter((el) => !all.some((o) => o !== el && el.contains(o)));
}

/** The first element that draws this item inside the container (no CSS.escape: ids are matched by value). */
export function itemElement(container: HTMLElement, id: string): HTMLElement | null {
  return itemElements(container, id)[0] ?? null;
}

/** The union of the elements' boxes (client coordinates), or null when none is laid out. */
function unionBox(els: HTMLElement[]): { left: number; top: number; width: number; height: number } | null {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const el of els) {
    const x = el.getBoundingClientRect();
    if (x.width === 0 && x.height === 0) continue;
    l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom);
  }
  return l === Infinity ? null : { left: l, top: t, width: r - l, height: b - t };
}

/** The item element that holds `node` (an element or a text node), inside the container: the innermost one. */
export function itemOfNode(container: HTMLElement, node: Node | null): HTMLElement | null {
  let el: Element | null = node ? (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement) : null;
  while (el && el !== container) {
    if (el.hasAttribute(ITEM_ATTR) && idsOf(el).length > 0) return el as HTMLElement;
    el = el.parentElement;
  }
  return null;
}

/** Container-local content coordinates of a client point. */
export function toLocal(container: HTMLElement, clientX: number, clientY: number): Point {
  const c = container.getBoundingClientRect();
  return { x: clientX - c.left - container.clientLeft + container.scrollLeft, y: clientY - c.top - container.clientTop + container.scrollTop };
}

/**
 * The anchor of a client point: the item under the point (the innermost element there), or else the
 * item nearest to it vertically (a pointer in the gap between two messages anchors to the closer one,
 * with a fraction outside 0..1). The element's first id names the item; the fractions are of the
 * item's whole box (all its elements).
 */
export function anchorFromPoint(container: HTMLElement, clientX: number, clientY: number): PrettyAnchor | null {
  let best: { el: HTMLElement; d: number } | null = null;
  for (const el of items(container)) {
    if (idsOf(el).length === 0) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const inX = clientX >= r.left && clientX <= r.right;
    const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    // Under the point: a nested element (later in page order, inside the best one) is closer still.
    if (!best || d < best.d || (d === 0 && best.d === 0 && inX && best.el.contains(el))) best = { el, d };
  }
  if (!best) return null;
  const id = idsOf(best.el)[0];
  const els = itemElements(container, id);
  const r = unionBox(els) ?? best.el.getBoundingClientRect();
  const anchor: PrettyAnchor = {
    item: id,
    fx: clampFrac(r.width > 0 ? (clientX - r.left) / r.width : 0),
    fy: clampFrac(r.height > 0 ? (clientY - r.top) / r.height : 0),
  };
  // Over the item itself: the nested part and the character under the pointer (the precise anchor).
  if (best.d === 0 && typeof document.elementFromPoint === 'function') {
    const target = document.elementFromPoint(clientX, clientY);
    if (target && best.el.contains(target)) Object.assign(anchor, detailAt(els, best.el, target, clientX, clientY));
  }
  return anchor;
}

// ---- the precise anchor: nested parts, the character, the pixel offset ------------------------------

const PART_NAME_RE = /^[A-Za-z0-9_.:-]{1,160}$/;
const round = (v: number) => Math.round(v * 2) / 2;
const clampPx = (v: number) => Math.max(-LIMITS.anchorOffsetMaxPx, Math.min(LIMITS.anchorOffsetMaxPx, round(v)));
const laidOut = (el: Element) => { const b = el.getBoundingClientRect(); return b.width > 0 || b.height > 0; };

/** The Markdown bodies inside the scope elements, in page order. */
function mdsIn(scopes: HTMLElement[]): HTMLElement[] {
  return scopes.flatMap((s) => Array.from(s.querySelectorAll<HTMLElement>(`[${MD_ATTR}]`)));
}

/** The element a path entry names inside the scope elements: a marked part, or a Markdown block. */
function findPart(scopes: HTMLElement[], entry: string): HTMLElement | null {
  const md = parseMdEntry(entry);
  if (md) return (mdsIn(scopes)[md.m]?.children[md.n] as HTMLElement | undefined) ?? null;
  for (const s of scopes) {
    for (const el of Array.from(s.querySelectorAll<HTMLElement>(`[${PART_ATTR}]`))) if (el.getAttribute(PART_ATTR) === entry) return el;
  }
  return null;
}

/**
 * The parts from an item element down to `target`, outermost first: every marked part on the way, and
 * the Markdown block. `scope` is the deepest of them (null when the pointer is on no part).
 */
export function pathTo(itemEls: HTMLElement[], itemEl: HTMLElement, target: Element): { path: string[]; scope: HTMLElement | null } {
  const chain: Element[] = [];
  for (let el: Element | null = target; el && el !== itemEl; el = el.parentElement) chain.unshift(el);
  const path: string[] = [];
  let scope: HTMLElement | null = null;
  for (const el of chain) {
    if (path.length >= LIMITS.anchorPathMax) break;
    const name = el.getAttribute(PART_ATTR);
    let entry: string | null = name && PART_NAME_RE.test(name) ? name : null;
    const parent = el.parentElement;
    if (!entry && parent?.hasAttribute(MD_ATTR)) {
      const m = mdsIn(scope ? [scope] : itemEls).indexOf(parent);
      const n = Array.prototype.indexOf.call(parent.children, el) as number;
      if (m >= 0 && n >= 0) entry = mdEntry(m, n);
    }
    if (entry) { path.push(entry); scope = el as HTMLElement; }
  }
  return { path, scope };
}

/** The caret under a client point (a text node and an offset), where the browser can tell. */
function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const d = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null;
  };
  try {
    if (typeof d.caretPositionFromPoint === 'function') { const p = d.caretPositionFromPoint(x, y); return p ? { node: p.offsetNode, offset: p.offset } : null; }
    if (typeof d.caretRangeFromPoint === 'function') { const r = d.caretRangeFromPoint(x, y); return r ? { node: r.startContainer, offset: r.startOffset } : null; }
  } catch { /* no caret here */ }
  return null;
}

/** The box of one character of a text node (client coordinates), or null. */
function charBox(node: Text, i: number): DOMRect | null {
  if (i < 0 || i >= node.data.length) return null;
  const r = document.createRange();
  r.setStart(node, i);
  r.setEnd(node, i + 1);
  if (typeof r.getBoundingClientRect !== 'function') return null;
  const b = r.getBoundingClientRect();
  return b.width > 0 || b.height > 0 ? b : null;
}

const covers = (b: DOMRect, x: number, y: number) => x >= b.left - 1 && x <= b.right + 1 && y >= b.top - 1 && y <= b.bottom + 1;

/** The precise part of an anchor at a client point over `itemEl` (`target` is the element under it). */
function detailAt(els: HTMLElement[], itemEl: HTMLElement, target: Element, x: number, y: number): AnchorDetail {
  const out: AnchorDetail = {};
  const { path, scope } = pathTo(els, itemEl, target);
  if (path.length && scope) {
    out.path = path;
    const b = scope.getBoundingClientRect();
    if (b.width > 0 && b.height > 0) { out.px = clampFrac((x - b.left) / b.width); out.py = clampFrac((y - b.top) / b.height); }
  }
  const caret = caretAt(x, y);
  const within = scope ?? itemEl;
  if (caret && caret.node.nodeType === Node.TEXT_NODE && within.contains(caret.node)) {
    const t = caret.node as Text;
    // The caret sits between two characters: the one under the pointer is after it or before it.
    for (const i of [caret.offset, caret.offset - 1]) {
      const b = charBox(t, i);
      if (!b || !covers(b, x, y)) continue;
      const ch = scope ? textOffset(scope, t, i) : offsetIn(els, t, i);
      if (ch !== null && ch <= 1_000_000) { out.ch = ch; out.dx = clampPx(x - b.left); out.dy = clampPx(y - b.top); }
      break;
    }
  }
  return out;
}

/**
 * A pointer inside a part that is closed here: the part, what it is in ("in output"), and `box`, the
 * container-local box of the row (or tab) that opens it, where the layer draws who is inside.
 */
export interface Dock { part: string; label: string; box: PresenceRect }
export interface Located { point: Point; dock?: Dock }

/** The control that shows `part` inside `el`: a tab that names it, else a closed header (a toggle). */
function openerIn(el: HTMLElement, part: string): HTMLElement | null {
  for (const o of Array.from(el.querySelectorAll<HTMLElement>(`[${OPEN_ATTR}]`))) {
    if ((o.getAttribute(OPEN_ATTR) ?? '').split(' ').includes(part)) return o;
  }
  const toggles = Array.from(el.querySelectorAll<HTMLElement>(`[${TOGGLE_ATTR}], [aria-expanded], [data-testid="tool-row"]`));
  return toggles.find((t) => t.getAttribute('aria-expanded') !== 'true' && laidOut(t)) ?? null;
}

/** Follow the anchor's path on this page: the deepest part found, and the first entry that is not shown. */
function walk(els: HTMLElement[], path: string[]): { deepest: HTMLElement | null; missing: number } {
  let scopes = els;
  let deepest: HTMLElement | null = null;
  for (let i = 0; i < path.length; i++) {
    const el = findPart(scopes, path[i]);
    if (!el || !laidOut(el)) return { deepest, missing: i };
    deepest = el;
    scopes = [el];
  }
  return { deepest, missing: -1 };
}

/** The box of the character at a text offset in the elements' joined text, or null. */
function charRectAt(els: HTMLElement[], ch: number): DOMRect | null {
  const at = nodeAt(els, ch, true);
  return at && at.node.nodeType === Node.TEXT_NODE ? charBox(at.node as Text, at.offset) : null;
}

/**
 * Where an anchor is on this screen (container-local), as precisely as this page can tell:
 *   1. the deepest part of the path, then its character plus the pixel offset;
 *   2. a part that is closed here (a tool call or a step fold this reader has not opened): the pointer
 *      docks on the header that opens it, with a `dock` marker ("in output");
 *   3. else the deepest part's fractions, else the item's fractions.
 * Null when the item is not drawn here.
 */
export function locateAnchor(container: HTMLElement, anchor: PrettyAnchor): Located | null {
  const els = itemElements(container, anchor.item);
  const box = unionBox(els);
  if (!box) return null;
  const path = anchor.path ?? [];
  const { deepest, missing } = walk(els, path);
  if (missing >= 0) {
    const part = path[missing];
    const dockIn = deepest ? [deepest] : els;
    for (const el of dockIn) {
      const opener = openerIn(el, part);
      if (!opener) continue;
      const b = opener.getBoundingClientRect();
      const o = toLocal(container, b.left, b.top);
      return {
        point: toLocal(container, b.left + Math.min(16, b.width / 2), b.top + b.height / 2),
        dock: { part, label: partLabel(part), box: { x: o.x, y: o.y, width: b.width, height: b.height } },
      };
    }
  } else {
    if (anchor.ch !== undefined && (deepest || path.length === 0)) {
      const b = charRectAt(deepest ? [deepest] : els, anchor.ch);
      if (b) {
        let x = b.left + (anchor.dx ?? 0), y = b.top + (anchor.dy ?? 0);
        // A character scrolled out of its part here (a long output box) stays on the part's edge.
        if (deepest) {
          const p = deepest.getBoundingClientRect();
          x = Math.min(Math.max(x, p.left), p.right);
          y = Math.min(Math.max(y, p.top), p.bottom);
        }
        return { point: toLocal(container, x, y) };
      }
    }
    if (deepest && anchor.px !== undefined && anchor.py !== undefined) {
      const b = deepest.getBoundingClientRect();
      return { point: toLocal(container, b.left + anchor.px * b.width, b.top + anchor.py * b.height) };
    }
  }
  return { point: toLocal(container, box.left + anchor.fx * box.width, box.top + anchor.fy * box.height) };
}

/**
 * Open what hides the anchor on this page (the receiver's own click on a dock marker; never synced):
 * each step clicks the control that shows the next hidden part, until the path is shown. Returns
 * true when something was opened.
 */
export function openToAnchor(container: HTMLElement, anchor: PrettyAnchor): boolean {
  const path = anchor.path ?? [];
  let opened = false;
  for (let step = 0; step < path.length + 1; step++) {
    const els = itemElements(container, anchor.item);
    if (!els.length) break;
    const { deepest, missing } = walk(els, path);
    if (missing < 0) break;
    const opener = (deepest ? [deepest] : els).map((el) => openerIn(el, path[missing])).find(Boolean);
    if (!opener) break;
    opener.click();
    opened = true;
  }
  return opened;
}

/** Where an anchor is on this screen (container-local), or null when its item is not rendered here. */
export function pointFromAnchor(container: HTMLElement, anchor: PrettyAnchor): Point | null {
  return locateAnchor(container, anchor)?.point ?? null;
}

/**
 * An item this page has not drawn: above or below what it shows, when item ids are journal seqs
 * (the owner's chat pages older history in on scroll). Null when it cannot tell.
 */
export function missingItemEdge(container: HTMLElement, id: string): 'above' | 'below' | null {
  const want = Number(id);
  if (!Number.isFinite(want)) return null;
  let lo = Infinity, hi = -Infinity;
  for (const el of items(container)) {
    for (const x of idsOf(el)) { const n = Number(x); if (Number.isFinite(n)) { lo = Math.min(lo, n); hi = Math.max(hi, n); } }
  }
  if (lo === Infinity) return null;
  return want < lo ? 'above' : want > hi ? 'below' : null;
}

/** The text offset of (node, offset) inside `root`'s rendered text. */
function textOffset(root: HTMLElement, node: Node, offset: number): number {
  const r = document.createRange();
  r.setStart(root, 0);
  try { r.setEnd(node, offset); } catch { return 0; }
  return r.toString().length;
}

function textLength(root: HTMLElement): number {
  return (root.textContent ?? '').length;
}

/** The offset of (node, offset) in the joined text of the elements (page order), or null when no element holds it. */
function offsetIn(els: HTMLElement[], node: Node, offset: number): number | null {
  let acc = 0;
  for (const el of els) {
    if (el.contains(node)) return acc + textOffset(el, node, offset);
    acc += textLength(el);
  }
  return null;
}

/**
 * The selection as a range in one item's text, or null (no selection, collapsed, or outside every
 * item). A selection that spans items is cut to the item where it starts. The text of an item drawn
 * in several elements is their text joined in page order.
 */
export function rangeFromSelection(container: HTMLElement, selection: Selection | null): PrettyRange | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const r = selection.getRangeAt(0);
  const startItem = itemOfNode(container, r.startContainer);
  const endItem = itemOfNode(container, r.endContainer);
  const el = startItem ?? endItem;
  if (!el) return null;
  const id = idsOf(el)[0];
  const els = itemElements(container, id);
  if (!els.length) return null;
  const total = els.reduce((n, e) => n + textLength(e), 0);
  const start = startItem ? offsetIn(els, r.startContainer, r.startOffset) ?? 0 : 0;
  const end = endItem && idsOf(endItem).includes(id) ? offsetIn(els, r.endContainer, r.endOffset) ?? total : total;
  if (end <= start) return null;
  return { item: id, start, end };
}

/**
 * The (text node, offset) at a text offset in the joined text of the elements. At the seam of two
 * text nodes, a range start takes the start of the next one (`start`), a range end the end of the
 * last one: a highlight then never begins with an empty piece in the element before.
 */
function nodeAt(els: HTMLElement[], at: number, start = false): { node: Node; offset: number } | null {
  let left = at;
  let last: Text | null = null;
  for (const root of els) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
      const len = n.data.length;
      if (start ? left < len : left <= len) return { node: n, offset: left };
      left -= len;
      last = n;
    }
  }
  return last ? { node: last, offset: last.data.length } : null;
}

/** The highlight rectangles of a range on this screen (container-local); empty when its item is not here. */
export function rectsFromRange(container: HTMLElement, range: PrettyRange): PresenceRect[] {
  const els = itemElements(container, range.item);
  if (!els.length) return [];
  const a = nodeAt(els, range.start, true);
  const b = nodeAt(els, range.end);
  if (!a || !b) return [];
  const dom = document.createRange();
  try { dom.setStart(a.node, a.offset); dom.setEnd(b.node, b.offset); } catch { return []; }
  const c = container.getBoundingClientRect();
  const out: PresenceRect[] = [];
  // One DOM range per element: a range that runs from one element into the next would also cover
  // whatever is drawn between them (another item's rows).
  for (const el of els) {
    if (typeof dom.intersectsNode === 'function' && !dom.intersectsNode(el)) continue;
    const part = document.createRange();
    part.selectNodeContents(el);
    if (part.compareBoundaryPoints(Range.START_TO_START, dom) < 0) part.setStart(dom.startContainer, dom.startOffset);
    if (part.compareBoundaryPoints(Range.END_TO_END, dom) > 0) part.setEnd(dom.endContainer, dom.endOffset);
    if (part.collapsed) continue;
    if (typeof part.getClientRects !== 'function') continue;
    for (const r of Array.from(part.getClientRects())) {
      if (r.width <= 0 || r.height <= 0) continue;
      out.push({
        x: r.left - c.left - container.clientLeft + container.scrollLeft,
        y: r.top - c.top - container.clientTop + container.scrollTop,
        width: r.width,
        height: r.height,
      });
    }
  }
  return out;
}
