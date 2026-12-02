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
  const r = unionBox(itemElements(container, id)) ?? best.el.getBoundingClientRect();
  return {
    item: id,
    fx: clampFrac(r.width > 0 ? (clientX - r.left) / r.width : 0),
    fy: clampFrac(r.height > 0 ? (clientY - r.top) / r.height : 0),
  };
}

/** Where an anchor is on this screen (container-local), or null when its item is not rendered here. */
export function pointFromAnchor(container: HTMLElement, anchor: PrettyAnchor): Point | null {
  const r = unionBox(itemElements(container, anchor.item));
  if (!r) return null;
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
