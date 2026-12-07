import { describe, it, expect, afterEach, vi } from 'vitest';
import { anchorFromPoint, locateAnchor, openToAnchor, missingItemEdge, pathTo, type PrettyAnchor } from './anchors';
import { partLabel, partName } from './parts';

// jsdom has no layout: every box below is set by hand. Boxes are client coordinates.
function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

/** Each character of every text node in `root` gets a box: `w` px wide, on one line at `top`, from `left`. */
function charBoxes(root: HTMLElement, left: number, top: number, w = 8, h = 16) {
  const boxes = new Map<Text, number>();
  let x = left;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) { boxes.set(n, x); x += n.data.length * w; }
  return { boxes, w, h, top };
}

type Boxes = ReturnType<typeof charBoxes>;
const pages: Boxes[] = [];
const realCreateRange = document.createRange.bind(document);

/** Range boxes come from the text maps above (a one-character range: that character's box). */
function installRangeBoxes() {
  document.createRange = () => {
    const r = realCreateRange();
    r.getBoundingClientRect = () => {
      const n = r.startContainer;
      for (const p of pages) {
        const x0 = p.boxes.get(n as Text);
        if (x0 !== undefined) return rect(x0 + r.startOffset * p.w, p.top, (r.endOffset - r.startOffset) * p.w, p.h);
      }
      return rect(0, 0, 0, 0);
    };
    return r;
  };
}

/** A caret API: the text node whose character box holds the point. */
function installCaret() {
  (document as unknown as { caretRangeFromPoint: (x: number, y: number) => Range | null }).caretRangeFromPoint = (x, y) => {
    for (const p of pages) {
      if (y < p.top || y > p.top + p.h) continue;
      for (const [n, x0] of p.boxes) {
        const x1 = x0 + n.data.length * p.w;
        if (x >= x0 && x <= x1) {
          const r = realCreateRange();
          r.setStart(n, Math.min(n.data.length, Math.round((x - x0) / p.w)));
          return r;
        }
      }
    }
    return null;
  };
}

/** A transcript item with a tool call whose output is open, as both pages draw it. */
function page(opts: { left: number; top: number; outputOpen: boolean; tab?: 'input' | 'output' }) {
  const c = document.createElement('div');
  const t = partName('tool', 'toolu_01')!;
  const shelf = opts.outputOpen
    ? `<div><button data-share-open="${t}:input">Input</button><button data-share-open="${t}:output">Output</button></div>`
      + `<pre data-share-part="${t}:${opts.tab ?? 'output'}">Tests 12 passed</pre>`
    : '';
  c.innerHTML = `<div data-share-item="11514"><div data-share-md=""><p>First line.</p><p>Second words here.</p></div>`
    + `<div data-share-part="${t}"><button data-share-toggle="" aria-expanded="${opts.outputOpen}">Bash npm test</button>${shelf}</div></div>`
    + `<div data-share-item="11515"><p>Next</p></div>`;
  document.body.appendChild(c);
  const { left, top } = opts;
  box(c, rect(left, top, 800, 600));
  const item = c.querySelector('[data-share-item="11514"]')!;
  box(item, rect(left, top, 800, 200));
  box(c.querySelector('[data-share-item="11515"]')!, rect(left, top + 210, 800, 40));
  const md = c.querySelector('[data-share-md]')!;
  const [p1, p2] = Array.from(md.children);
  box(p1, rect(left, top, 800, 20));
  box(p2, rect(left, top + 30, 800, 20));
  pages.push(charBoxes(p2 as HTMLElement, left, top + 32));
  const row = c.querySelector(`[data-share-part="${t}"]`)!;
  box(row, rect(left, top + 60, 800, opts.outputOpen ? 120 : 30));
  box(row.querySelector('[data-share-toggle]')!, rect(left, top + 60, 800, 30));
  const pre = c.querySelector('pre');
  if (pre) { box(pre, rect(left + 20, top + 120, 760, 40)); pages.push(charBoxes(pre, left + 31, top + 129)); }
  for (const b of Array.from(c.querySelectorAll('[data-share-open]'))) box(b, rect(left + 20, top + 95, 60, 20));
  return { c, row, pre };
}

afterEach(() => {
  document.body.innerHTML = '';
  pages.length = 0;
  document.createRange = realCreateRange;
  delete (document as unknown as { caretRangeFromPoint?: unknown }).caretRangeFromPoint;
  delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
});

/** The element under a point: the deepest of the given candidates whose box holds it. */
function installElementAt(els: Element[]) {
  document.elementFromPoint = (x: number, y: number) => {
    let hit: Element | null = null;
    for (const el of els) {
      const b = el.getBoundingClientRect();
      if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom && (!hit || hit.contains(el))) hit = el;
    }
    return hit;
  };
}

describe('precise anchor: encode', () => {
  it('a point on a word of a paragraph: the Markdown block, the character and the pixel offset', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true });
    installRangeBoxes(); installCaret();
    const p2 = c.querySelectorAll('[data-share-md] > p')[1];
    installElementAt([c.querySelector('[data-share-item]')!, p2]);
    // "Second words here." starts at x 100; character 7 ("w") spans 156..164, line top 82.
    const a = anchorFromPoint(c, 159, 90)!;
    expect(a.item).toBe('11514');
    expect(a.path).toEqual(['md:0.1']);
    expect(a.ch).toBe(7);
    expect(a.dx).toBe(3);
    expect(a.dy).toBe(8);
    expect(a.px).toBeCloseTo(59 / 800);
  });

  it('a point in a tool output: the tool part, then its output part', () => {
    const { c, row, pre } = page({ left: 100, top: 50, outputOpen: true });
    installRangeBoxes(); installCaret();
    installElementAt([c.querySelector('[data-share-item]')!, row, pre!]);
    const a = anchorFromPoint(c, 131 + 6 * 8 + 2, 185)!; // "Tests 12 passed": the "1" of 12
    expect(a.path).toEqual(['tool:toolu_01', 'tool:toolu_01:output']);
    expect(a.ch).toBe(6);
    expect(a.dx).toBe(2);
  });

  it('without a caret API or over no text: the part fractions only (old receivers keep fx, fy)', () => {
    const { c, row } = page({ left: 100, top: 50, outputOpen: true });
    installElementAt([c.querySelector('[data-share-item]')!, row]);
    const a = anchorFromPoint(c, 500, 175)!;
    expect(a.path).toEqual(['tool:toolu_01']);
    expect(a.ch).toBeUndefined();
    expect(a.px).toBeCloseTo(0.5);
    expect(a.fx).toBeCloseTo(0.5);
  });

  it('pathTo stops at the item element', () => {
    const { c, pre } = page({ left: 0, top: 0, outputOpen: true });
    const item = c.querySelector<HTMLElement>('[data-share-item]')!;
    expect(pathTo([item], item, pre!).path).toEqual(['tool:toolu_01', 'tool:toolu_01:output']);
    expect(pathTo([item], item, item).path).toEqual([]);
  });
});

describe('precise anchor: decode', () => {
  it('lands on the same character on a page laid out elsewhere (other column left, other scroll)', () => {
    const sender = page({ left: 100, top: 50, outputOpen: true });
    installRangeBoxes(); installCaret();
    installElementAt([sender.c.querySelector('[data-share-item]')!, sender.row, sender.pre!]);
    const a = anchorFromPoint(sender.c, 131 + 6 * 8 + 2, 185)!;
    const receiver = page({ left: 400, top: 300, outputOpen: true });
    receiver.c.scrollTop = 40;
    const at = locateAnchor(receiver.c, a)!;
    // The "1" on the receiver: x 431 + 48 = 479, top 429; plus (2, 6). Container-local, with the scroll.
    expect(at.dock).toBeUndefined();
    expect(at.point).toEqual({ x: 479 + 2 - 400, y: 429 + 6 - 300 + 40 });
  });

  it('an old anchor (no detail) still uses the item fractions', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true });
    expect(locateAnchor(c, { item: '11514', fx: 0.5, fy: 0.5 })!.point).toEqual({ x: 400, y: 100 });
  });

  it('a path this page does not have and cannot open: the item fractions', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true });
    expect(locateAnchor(c, { item: '11514', fx: 0.25, fy: 0.5, path: ['tool:other'], ch: 3 })!).toEqual({ point: { x: 200, y: 100 } });
  });

  it('a text that is shorter here: the part fractions', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true });
    installRangeBoxes();
    const at = locateAnchor(c, { item: '11514', fx: 0, fy: 0, path: ['tool:toolu_01', 'tool:toolu_01:output'], ch: 999, px: 0.5, py: 0.5 })!;
    expect(at.point).toEqual({ x: 20 + 380, y: 120 + 20 });
  });

  it('the item is not drawn: null', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true });
    expect(locateAnchor(c, { item: '99', fx: 0, fy: 0 })).toBeNull();
  });
});

describe('a pointer inside a part that is closed here', () => {
  const inOutput: PrettyAnchor = { item: '11514', fx: 0.3, fy: 0.7, path: ['tool:toolu_01', 'tool:toolu_01:output'], ch: 6, dx: 2, dy: 6 };

  it('docks on the closed tool call header, with "in output"', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: false });
    const at = locateAnchor(c, inOutput)!;
    // The row that hides it, container-local: the indication goes on it (no pointer glyph).
    expect(at.dock).toMatchObject({ part: 'tool:toolu_01:output', label: 'in output' });
    expect(at.dock!.box).toEqual({ x: 0, y: 60, width: 800, height: 30 });
    expect(at.point).toEqual({ x: 16, y: 60 + 15 });
  });

  it('the other tab is open here: docks on the Output tab', () => {
    const { c } = page({ left: 100, top: 50, outputOpen: true, tab: 'input' });
    const at = locateAnchor(c, inOutput)!;
    expect(at.dock?.label).toBe('in output');
    expect(at.point).toEqual({ x: 20 + 16, y: 95 + 10 });
  });

  it('openToAnchor clicks what opens it, step by step, and nothing when it is shown', () => {
    const { c, row } = page({ left: 100, top: 50, outputOpen: false });
    const header = row.querySelector<HTMLElement>('[data-share-toggle]')!;
    const click = vi.fn(() => {
      header.setAttribute('aria-expanded', 'true');
      const pre = document.createElement('pre');
      pre.setAttribute('data-share-part', 'tool:toolu_01:output');
      pre.textContent = 'Tests 12 passed';
      box(pre, rect(120, 170, 760, 40));
      row.appendChild(pre);
    });
    header.addEventListener('click', click);
    expect(openToAnchor(c, inOutput)).toBe(true);
    expect(click).toHaveBeenCalledTimes(1);
    expect(locateAnchor(c, inOutput)!.dock).toBeUndefined();
    expect(openToAnchor(c, inOutput)).toBe(false);
  });
});

describe('an item this page has not drawn', () => {
  it('is above or below the drawn journal seqs', () => {
    const { c } = page({ left: 0, top: 0, outputOpen: false });
    expect(missingItemEdge(c, '100')).toBe('above');
    expect(missingItemEdge(c, '20000')).toBe('below');
    expect(missingItemEdge(c, '11514')).toBeNull();
    expect(missingItemEdge(c, 'abc')).toBeNull();
  });
});

describe('part names', () => {
  it('builds safe names and labels', () => {
    expect(partName('tool', 'toolu_01', 'output')).toBe('tool:toolu_01:output');
    expect(partName('tool', 'has space')).toBeUndefined();
    expect(partName('tool', undefined)).toBeUndefined();
    expect(partLabel('tool:x:input')).toBe('in input');
    expect(partLabel('tool:x')).toBe('in a tool call');
  });
});
