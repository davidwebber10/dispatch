import { describe, it, expect, afterEach } from 'vitest';
import { anchorFromPoint, pointFromAnchor, rangeFromSelection, rectsFromRange, itemElements } from './anchors';

// The owner's Pretty chat draws one journal item (one share item id) in more than one place (the
// prose in the turn, a tool call in the machinery strip), and one drawn unit can hold several items
// (a tool call and its result): `data-share-item` is then a space-separated list of ids.

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

/** Item 7 is drawn twice (prose at y 0..100, a tool row at y 120..160); the tool row also holds item 8. Item 9 wraps item 10. */
function ownerDom() {
  const c = document.createElement('div');
  c.innerHTML = [
    '<div data-share-item="7"><p>Hello world</p></div>',
    '<div data-share-item="7 8"><p>Bash npm test</p></div>',
    '<div data-share-item="9 10"><div data-share-item="10"><p>inner</p></div></div>',
  ].join('');
  document.body.appendChild(c);
  box(c, rect(0, 0, 400, 1000));
  const [p7, t7, o9, i10] = Array.from(c.querySelectorAll<HTMLElement>('[data-share-item]'));
  box(p7, rect(0, 0, 400, 100));
  box(t7, rect(0, 120, 400, 40));
  box(o9, rect(0, 200, 400, 200));
  box(i10, rect(0, 250, 400, 50));
  return { c, p7, t7, o9, i10 };
}

afterEach(() => { document.body.innerHTML = ''; });

describe('anchors with several elements per item (the owner side)', () => {
  it('itemElements matches an id in the list and keeps the innermost elements', () => {
    const { c, p7, t7, i10 } = ownerDom();
    expect(itemElements(c, '7')).toEqual([p7, t7]);
    expect(itemElements(c, '8')).toEqual([t7]);
    expect(itemElements(c, '10')).toEqual([i10]);
    expect(itemElements(c, 'nope')).toEqual([]);
  });

  it('an anchor is a fraction of the union box of all the elements of its item', () => {
    const { c } = ownerDom();
    // Union of item 7: y 0..160. The middle is y 80.
    expect(pointFromAnchor(c, { item: '7', fx: 0.5, fy: 0.5 })).toEqual({ x: 200, y: 80 });
    expect(anchorFromPoint(c, 100, 140)).toEqual({ item: '7', fx: 0.25, fy: 140 / 160 });
  });

  it('a point inside a nested item anchors to the innermost element, by its first id', () => {
    const { c } = ownerDom();
    expect(anchorFromPoint(c, 200, 275)).toEqual({ item: '10', fx: 0.5, fy: 0.5 });
    expect(anchorFromPoint(c, 200, 350)).toEqual({ item: '9', fx: 0.5, fy: 0.75 });
  });

  it('text offsets run over the elements of the item in page order', () => {
    const { c, t7 } = ownerDom();
    const sel = window.getSelection()!;
    const r = document.createRange();
    const text = t7.querySelector('p')!.firstChild!;
    r.setStart(text, 0); r.setEnd(text, 4); // "Bash", after "Hello world" (11 characters)
    sel.removeAllRanges(); sel.addRange(r);
    expect(rangeFromSelection(c, sel)).toEqual({ item: '7', start: 11, end: 15 });
    const seen: string[] = [];
    const orig = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function (this: Range) { seen.push(this.toString()); return [rect(10, 130, 30, 16)] as unknown as DOMRectList; } as typeof orig;
    try {
      expect(rectsFromRange(c, { item: '7', start: 11, end: 15 })).toEqual([{ x: 10, y: 130, width: 30, height: 16 }]);
      expect(seen).toEqual(['Bash']);
    } finally { Range.prototype.getClientRects = orig; }
  });

  it('a range across two elements of one item gives rects in both', () => {
    const { c } = ownerDom();
    const seen: string[] = [];
    const orig = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function (this: Range) { seen.push(this.toString()); return [rect(0, 0, 5, 5)] as unknown as DOMRectList; } as typeof orig;
    try {
      expect(rectsFromRange(c, { item: '7', start: 6, end: 15 })).toHaveLength(2);
      expect(seen).toEqual(['world', 'Bash']);
    } finally { Range.prototype.getClientRects = orig; }
  });
});
