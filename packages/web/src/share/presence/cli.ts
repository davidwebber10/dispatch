// Presence anchors for a CLI thread (an xterm terminal).
//
// A cell is { col, row }. `row` counts from the top line of the LIVE screen (xterm's buffer.baseY):
// 0..rows-1 is the screen the program draws, a negative row is scrollback. The owner and a viewer keep
// different amounts of scrollback (a viewer gets the last 512 KB), so an absolute buffer line would
// point at different text on each side; a row from the live screen points at the same line on both,
// because the viewer's terminal has the host's size.

import type { PresenceRect } from './anchors';
import type { Edge } from './offscreen';

export type Cell = { col: number; row: number };
export type CellRange = { start: Cell; end: Cell };

/** The part of an xterm Terminal that the math needs (a real Terminal satisfies it). */
export interface CellGrid {
  cols: number;
  rows: number;
  buffer: { active: { viewportY: number; baseY: number } };
  getSelectionPosition(): { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  /** Scroll the viewport so this buffer line is at the top (xterm's Terminal has it). */
  scrollToLine?(line: number): void;
}

function cellSize(term: CellGrid, screen: HTMLElement) {
  const r = screen.getBoundingClientRect();
  return { r, cw: r.width / Math.max(1, term.cols), ch: r.height / Math.max(1, term.rows) };
}

/** The cell under a client point, or null when the point is off the terminal's screen. */
export function cellFromPoint(term: CellGrid, screen: HTMLElement, clientX: number, clientY: number): Cell | null {
  const { r, cw, ch } = cellSize(term, screen);
  if (cw <= 0 || ch <= 0) return null;
  if (clientX < r.left || clientX >= r.right || clientY < r.top || clientY >= r.bottom) return null;
  const col = Math.min(term.cols - 1, Math.floor((clientX - r.left) / cw));
  const vrow = Math.min(term.rows - 1, Math.floor((clientY - r.top) / ch));
  const b = term.buffer.active;
  return { col, row: b.viewportY + vrow - b.baseY };
}

/** The terminal's selection as cells (end column exclusive), or null. */
export function cellRangeFromSelection(term: CellGrid): CellRange | null {
  const p = term.getSelectionPosition();
  if (!p) return null;
  const base = term.buffer.active.baseY;
  const start = { col: p.start.x, row: p.start.y - base };
  const end = { col: p.end.x, row: p.end.y - base };
  if (start.row === end.row && start.col === end.col) return null;
  return { start, end };
}

function local(container: HTMLElement, clientX: number, clientY: number) {
  const c = container.getBoundingClientRect();
  return { x: clientX - c.left - container.clientLeft + container.scrollLeft, y: clientY - c.top - container.clientTop + container.scrollTop };
}

/** The centre-left of a cell on this screen (container-local), or null when the row is scrolled out of view. */
export function pointFromCell(container: HTMLElement, term: CellGrid, screen: HTMLElement, cell: Cell): { x: number; y: number } | null {
  const { r, cw, ch } = cellSize(term, screen);
  const b = term.buffer.active;
  const vrow = cell.row + b.baseY - b.viewportY;
  if (vrow < 0 || vrow >= term.rows) return null;
  return local(container, r.left + Math.min(cell.col, term.cols) * cw + cw / 2, r.top + vrow * ch + ch / 2);
}

/** One rectangle per visible row of a cell range (container-local). */
export function rectsFromCells(container: HTMLElement, term: CellGrid, screen: HTMLElement, range: CellRange): PresenceRect[] {
  const { r, cw, ch } = cellSize(term, screen);
  let { start, end } = range;
  if (end.row < start.row || (end.row === start.row && end.col < start.col)) [start, end] = [end, start];
  const b = term.buffer.active;
  const out: PresenceRect[] = [];
  for (let row = start.row; row <= end.row; row++) {
    const vrow = row + b.baseY - b.viewportY;
    if (vrow < 0 || vrow >= term.rows) continue;
    const c0 = row === start.row ? start.col : 0;
    const c1 = row === end.row ? end.col : term.cols;
    if (c1 <= c0) continue;
    const p = local(container, r.left + c0 * cw, r.top + vrow * ch);
    out.push({ x: p.x, y: p.y, width: (c1 - c0) * cw, height: ch });
  }
  return out;
}

/** A cell's row scrolled out of the terminal's viewport: above or below it (null = on screen). */
export function cellEdge(term: CellGrid, cell: Cell): Edge | null {
  const b = term.buffer.active;
  const vrow = cell.row + b.baseY - b.viewportY;
  return vrow < 0 ? 'above' : vrow >= term.rows ? 'below' : null;
}

/** Scroll the terminal so a cell's row is in the middle of its viewport. */
export function scrollToCell(term: CellGrid, cell: Cell): void {
  const b = term.buffer.active;
  term.scrollToLine?.(Math.max(0, Math.min(b.baseY, cell.row + b.baseY - Math.floor(term.rows / 2))));
}
