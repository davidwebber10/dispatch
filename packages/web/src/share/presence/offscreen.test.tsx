import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { centeredScrollTop, edgeOf, initials, rowSlots } from './offscreen';
import { cellEdge, scrollToCell, type CellGrid } from './cli';
import { PresenceLayer, type PresencePeer } from './PresenceLayer';

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('off-screen logic', () => {
  it('edgeOf: above, in view, below the visible band', () => {
    expect(edgeOf(90, 100, 400)).toBe('above');
    expect(edgeOf(100, 100, 400)).toBeNull();
    expect(edgeOf(300, 100, 400)).toBeNull();
    expect(edgeOf(500, 100, 400)).toBeNull();
    expect(edgeOf(501, 100, 400)).toBe('below');
  });

  it('centeredScrollTop puts the point in the middle, within the scroll range', () => {
    expect(centeredScrollTop(1000, 400, 3000)).toBe(800);
    expect(centeredScrollTop(50, 400, 3000)).toBe(0);
    expect(centeredScrollTop(2950, 400, 3000)).toBe(2600);
  });

  it('initials and side-by-side slots', () => {
    expect(initials('Jeff Hill')).toBe('JH');
    expect(initials('jason de tamore')).toBe('JT');
    expect(initials('ana')).toBe('A');
    expect(initials('  ')).toBe('?');
    expect(rowSlots(1, 100, 34, 6)).toEqual([83]);
    expect(rowSlots(2, 100, 34, 6)).toEqual([63, 103]);
  });

  it('CLI: a row scrolled out of the xterm viewport is above or below; reveal centres it', () => {
    const scrollToLine = vi.fn();
    const term: CellGrid = { cols: 80, rows: 24, buffer: { active: { viewportY: 100, baseY: 200 } }, getSelectionPosition: () => undefined, scrollToLine };
    // The viewport shows buffer lines 100..123, i.e. rows -100..-77 from the live screen.
    expect(cellEdge(term, { col: 0, row: -150 })).toBe('above');
    expect(cellEdge(term, { col: 0, row: -90 })).toBeNull();
    expect(cellEdge(term, { col: 0, row: 3 })).toBe('below');
    scrollToCell(term, { col: 0, row: -150 });
    expect(scrollToLine).toHaveBeenCalledWith(200 - 150 - 12);
  });
});

/** A scroller at (0, 100), 800 x 400, scrolled to 1000 of 4000; one item at content y 200..300 (far above). */
function scroller() {
  const c = document.createElement('div');
  c.innerHTML = '<div data-share-item="5"><p>Old message</p></div><div data-share-item="9"><p>In view</p></div>';
  document.body.appendChild(c);
  Object.defineProperty(c, 'clientHeight', { value: 400 });
  Object.defineProperty(c, 'scrollHeight', { value: 4000 });
  c.scrollTop = 1000;
  box(c, rect(0, 100, 800, 400));
  // Client y = content y - scrollTop + container top.
  box(c.querySelector('[data-share-item="5"]')!, rect(0, 200 - 1000 + 100, 800, 100));
  box(c.querySelector('[data-share-item="9"]')!, rect(0, 1100 - 1000 + 100, 800, 100));
  c.scrollTo = vi.fn() as unknown as typeof c.scrollTo;
  return c;
}

const who = (id: string, name: string, color = 'var(--color-status-red)') => ({ id, name, color });

describe('the layer: off-screen markers', () => {
  it('a pointer above the view: a circle with initials pinned to the top edge; a click scrolls it to the middle', () => {
    const c = scroller();
    const peers: PresencePeer[] = [{ who: who('v1', 'Jeff Hill'), cursor: { item: '5', fx: 0.5, fy: 0.5 }, sel: null, at: Date.now() }];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    const marker = document.querySelector<HTMLButtonElement>('[data-presence-edge="above"]')!;
    expect(marker).not.toBeNull();
    expect(marker.textContent).toBe('JH');
    expect(marker.style.top).toBe('108px');
    fireEvent.click(marker);
    // Their point is at content y 250: centred, the scroll goes to 250 - 200.
    expect(c.scrollTo).toHaveBeenCalledWith({ top: 50, behavior: 'smooth' });
  });

  it('a pointer in view: no marker; below: a bottom marker; several people stand side by side', () => {
    const c = scroller();
    const now = Date.now();
    const peers: PresencePeer[] = [
      { who: who('v1', 'Jeff Hill'), cursor: { item: '9', fx: 0.5, fy: 0.5 }, sel: null, at: now },
      { who: who('v2', 'Ana Ruiz'), cursor: { item: '20', fx: 0.5, fy: 0.5 }, sel: null, at: now },
      { who: who('v3', 'Mara Chen'), cursor: { item: '30', fx: 0.5, fy: 0.5 }, sel: null, at: now },
    ];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    expect(document.querySelectorAll('[data-presence-edge="above"]')).toHaveLength(0);
    const below = Array.from(document.querySelectorAll<HTMLElement>('[data-presence-edge="below"]'));
    expect(below.map((b) => b.textContent)).toEqual(['AR', 'MC']);
    expect(below.map((b) => b.style.left)).toEqual(['363px', '403px']);
    expect(below[0].style.top).toBe('492px');
    // Item 20 is not drawn here (newer than what this page shows): a click goes to the end.
    fireEvent.click(below[0]);
    expect(c.scrollTo).toHaveBeenCalledWith({ top: 4000, behavior: 'smooth' });
  });

  it('a pointer leaves (null cursor): its marker goes', () => {
    const c = scroller();
    const holder = c.appendChild(document.createElement('div'));
    const peer = (cursor: PresencePeer['cursor']): PresencePeer[] => [{ who: who('v1', 'Jeff Hill'), cursor, sel: null, at: Date.now() }];
    const { rerender } = render(<PresenceLayer peers={peer({ item: '5', fx: 0.5, fy: 0.5 })} container={c} />, { container: holder });
    expect(document.querySelector('[data-presence-edge]')).not.toBeNull();
    rerender(<PresenceLayer peers={peer(null)} container={c} />);
    expect(document.querySelector('[data-presence-edge]')).toBeNull();
  });
});

/** One item with a closed tool call row (0, 40, 800 x 30). `opens`: its click opens the output. */
function closedTool() {
  const c = document.createElement('div');
  c.innerHTML = '<div data-share-item="7"><div data-share-part="tool:t1"><button data-share-toggle="" aria-expanded="false">Bash</button></div></div>';
  document.body.appendChild(c);
  Object.defineProperty(c, 'clientHeight', { value: 400 });
  box(c, rect(0, 0, 800, 400));
  box(c.querySelector('[data-share-item]')!, rect(0, 40, 800, 30));
  const row = c.querySelector<HTMLElement>('[data-share-part]')!;
  box(row, rect(0, 40, 800, 30));
  const header = row.querySelector<HTMLElement>('button')!;
  box(header, rect(0, 40, 800, 30));
  const opened = vi.fn(() => {
    header.setAttribute('aria-expanded', 'true');
    const pre = document.createElement('pre');
    pre.setAttribute('data-share-part', 'tool:t1:output');
    box(pre, rect(20, 70, 760, 40));
    row.appendChild(pre);
  });
  header.addEventListener('click', opened);
  return { c, header, opened };
}
const inOutput = { item: '7', fx: 0.5, fy: 0.5, path: ['tool:t1', 'tool:t1:output'], px: 0.5, py: 0.5 };

describe('the layer: a person inside a part that is closed here (owner 2026-12-02)', () => {
  it('no pointer glyph: a thin ring of the closed row in their colour and their initials circle at its right end', () => {
    const { c } = closedTool();
    const peers: PresencePeer[] = [{ who: who('v1', 'Jeff Hill', 'var(--color-status-green)'), cursor: inOutput, sel: null, at: Date.now() }];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    expect(document.querySelector('.presence-pointer[data-presence-peer="v1"]')).toBeNull();
    expect(document.querySelector('[data-presence-dock]')).toBeNull();
    const ring = document.querySelector<HTMLElement>('[data-presence-inside]')!;
    expect(ring).not.toBeNull();
    expect(ring.style.transform).toBe('translate(0px, 40px)');
    expect(ring.style.width).toBe('800px');
    expect(ring.style.height).toBe('30px');
    expect(ring.style.boxShadow).toContain('var(--color-status-green)');
    const dot = document.querySelector<HTMLElement>('[data-presence-inside-peer="v1"]')!;
    expect(dot.textContent).toBe('JH');
    expect(dot.style.background).toBe('var(--color-status-green)');
    expect(dot.title).toBe('Jeff Hill is looking inside');
    // At the right end of the row, centred on it.
    const at = dot.getAttribute('data-x')!;
    expect(Number(at)).toBeGreaterThan(700);
  });

  it('the row opens here (my own toggle): the indication goes and their real pointer shows inside', () => {
    const { c, opened } = closedTool();
    const peers: PresencePeer[] = [{ who: who('v1', 'Jeff Hill'), cursor: inOutput, sel: null, at: Date.now() }];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    fireEvent.click(document.querySelector('[data-presence-inside-peer="v1"]')!);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-presence-inside]')).toBeNull();
    const pointer = document.querySelector<HTMLElement>('.presence-pointer[data-presence-peer="v1"]')!;
    expect(pointer.style.transform).toBe('translate(400px, 90px)');
  });

  it('several people inside one row: one ring with each colour, their circles stacked', () => {
    const { c } = closedTool();
    const now = Date.now();
    const peers: PresencePeer[] = [
      { who: who('v1', 'Jeff Hill', 'var(--color-status-green)'), cursor: inOutput, sel: null, at: now },
      { who: who('v2', 'Ana Ruiz', 'var(--color-status-blue)'), cursor: { ...inOutput, px: 0.1 }, sel: null, at: now },
    ];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    const rings = document.querySelectorAll<HTMLElement>('[data-presence-inside]');
    expect(rings).toHaveLength(1);
    expect(rings[0].style.boxShadow).toContain('var(--color-status-green)');
    expect(rings[0].style.boxShadow).toContain('var(--color-status-blue)');
    const dots = Array.from(document.querySelectorAll<HTMLElement>('[data-presence-inside-peer]'));
    expect(dots.map((d) => d.textContent)).toEqual(['JH', 'AR']);
    const xs = dots.map((d) => Number(d.getAttribute('data-x')));
    expect(xs[0]).not.toBe(xs[1]);
    expect(Math.abs(xs[0] - xs[1])).toBeLessThan(22); // they overlap a little: a stack
  });

  it('nested: inside a tool call inside a closed step fold, the indication is on the fold row', () => {
    const c = document.createElement('div');
    c.innerHTML = '<div data-share-item="8"><div data-testid="activity-fold"><button data-share-toggle="" aria-expanded="false" data-testid="activity-fold-row">Worked 5s</button></div></div>';
    document.body.appendChild(c);
    Object.defineProperty(c, 'clientHeight', { value: 400 });
    box(c, rect(0, 0, 800, 400));
    box(c.querySelector('[data-share-item]')!, rect(0, 100, 800, 44));
    box(c.querySelector('[data-testid="activity-fold"]')!, rect(0, 100, 800, 44));
    box(c.querySelector('button')!, rect(0, 100, 800, 44));
    const peers: PresencePeer[] = [{ who: who('v1', 'Jeff Hill'), cursor: { item: '8', fx: 0.5, fy: 0.5, path: ['tool:t9', 'tool:t9:output'], px: 0.5, py: 0.5 }, sel: null, at: Date.now() }];
    render(<PresenceLayer peers={peers} container={c} />, { container: c.appendChild(document.createElement('div')) });
    const ring = document.querySelector<HTMLElement>('[data-presence-inside]')!;
    expect(ring.style.transform).toBe('translate(0px, 100px)');
    expect(ring.style.height).toBe('44px');
    expect(document.querySelector('.presence-pointer')).toBeNull();
  });
});
