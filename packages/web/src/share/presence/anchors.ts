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

export type PrettyAnchor = { item: string; fx: number; fy: number };
export type PrettyRange = { item: string; start: number; end: number };
export interface Point { x: number; y: number }
/** A rectangle in container-local coordinates. */
export interface PresenceRect { x: number; y: number; width: number; height: number }

export const ITEM_ATTR = 'data-share-item';

const clampFrac = (v: number) => (Number.isFinite(v) ? Math.min(1.5, Math.max(-0.5, v)) : 0);

function items(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`));
}

/** The item element with this id inside the container (no CSS.escape: ids are matched by value). */
export function itemElement(container: HTMLElement, id: string): HTMLElement | null {
  for (const el of items(container)) if (el.getAttribute(ITEM_ATTR) === id) return el;
  return null;
}

/** The item element that holds `node` (an element or a text node), inside the container. */
export function itemOfNode(container: HTMLElement, node: Node | null): HTMLElement | null {
  let el: Element | null = node ? (node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement) : null;
  while (el && el !== container) {
    if (el.hasAttribute(ITEM_ATTR)) return el as HTMLElement;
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
 * The anchor of a client point: the item under the point, or else the item nearest to it vertically
 * (a pointer in the gap between two messages anchors to the closer one, with a fraction outside 0..1).
 */
export function anchorFromPoint(container: HTMLElement, clientX: number, clientY: number): PrettyAnchor | null {
  let best: { el: HTMLElement; r: DOMRect; d: number } | null = null;
  for (const el of items(container)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    const d = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (!best || d < best.d) best = { el, r, d };
    if (d === 0) break;
  }
  if (!best) return null;
  const { el, r } = best;
  const id = el.getAttribute(ITEM_ATTR);
  if (!id) return null;
  return {
    item: id,
    fx: clampFrac(r.width > 0 ? (clientX - r.left) / r.width : 0),
    fy: clampFrac(r.height > 0 ? (clientY - r.top) / r.height : 0),
  };
}

/** Where an anchor is on this screen (container-local), or null when its item is not rendered here. */
export function pointFromAnchor(container: HTMLElement, anchor: PrettyAnchor): Point | null {
  const el = itemElement(container, anchor.item);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return toLocal(container, r.left + anchor.fx * r.width, r.top + anchor.fy * r.height);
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

/**
 * The selection as a range in one item's text, or null (no selection, collapsed, or outside every
 * item). A selection that spans items is cut to the item where it starts.
 */
export function rangeFromSelection(container: HTMLElement, selection: Selection | null): PrettyRange | null {
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const r = selection.getRangeAt(0);
  const startItem = itemOfNode(container, r.startContainer);
  const endItem = itemOfNode(container, r.endContainer);
  const el = startItem ?? endItem;
  if (!el) return null;
  const id = el.getAttribute(ITEM_ATTR);
  if (!id) return null;
  const start = startItem ? textOffset(el, r.startContainer, r.startOffset) : 0;
  const end = endItem === el ? textOffset(el, r.endContainer, r.endOffset) : textLength(el);
  if (end <= start) return null;
  return { item: id, start, end };
}

/** The (text node, offset) at a text offset inside root. */
function nodeAt(root: HTMLElement, at: number): { node: Node; offset: number } | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = at;
  let last: Text | null = null;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const len = n.data.length;
    if (left <= len) return { node: n, offset: left };
    left -= len;
    last = n;
  }
  return last ? { node: last, offset: last.data.length } : null;
}

/** The highlight rectangles of a range on this screen (container-local); empty when its item is not here. */
export function rectsFromRange(container: HTMLElement, range: PrettyRange): PresenceRect[] {
  const el = itemElement(container, range.item);
  if (!el) return [];
  const a = nodeAt(el, range.start);
  const b = nodeAt(el, range.end);
  if (!a || !b) return [];
  const dom = document.createRange();
  try { dom.setStart(a.node, a.offset); dom.setEnd(b.node, b.offset); } catch { return []; }
  if (typeof dom.getClientRects !== 'function') return [];
  const c = container.getBoundingClientRect();
  const out: PresenceRect[] = [];
  for (const r of Array.from(dom.getClientRects())) {
    if (r.width <= 0 || r.height <= 0) continue;
    out.push({
      x: r.left - c.left - container.clientLeft + container.scrollLeft,
      y: r.top - c.top - container.clientTop + container.scrollTop,
      width: r.width,
      height: r.height,
    });
  }
  return out;
}
