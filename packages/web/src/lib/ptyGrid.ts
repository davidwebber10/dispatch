import type { Terminal } from '@xterm/xterm';

/**
 * A terminal shows a TUI cleanly only while it has as many rows as the output was drawn for
 * (2026-12-30, the phone's "ghost lines"). After each resize Claude Code goes to the top left and draws
 * "the last N rows" of its screen again. When the viewer's top row is not the row the CLI expects, the
 * redraw lands beside the old lines and copies stay in the scrollback. So the viewer:
 *  - changes its height with the BOTTOM of the text kept in place (`keepBottom`), as a native terminal
 *    does. xterm does so only when the cursor is on the last line; Claude Code's cursor is in its input
 *    box, above the status lines, and xterm then adds empty rows at the bottom instead;
 *  - replays each part of the history at the height it was drawn for (`splitReplay`).
 */

/** The size a part of a replay was drawn at. `at` is an index into the replay string. */
export interface ReplaySize { at: number; cols: number; rows: number }
export interface PtyGrid { cols: number; rows: number }

interface InternalBuffer { y: number; ybase: number; lines: { get(i: number): { translateToString(trimRight?: boolean): string } | undefined } }
/** xterm's own buffer (FitAddon reads `_core` the same way): the public API cannot move the cursor synchronously. */
const internalBuffer = (term: Terminal): InternalBuffer | undefined =>
  (term as unknown as { _core?: { _bufferService?: { buffer?: InternalBuffer } } })._core?._bufferService?.buffer;

/** Run `change`, a change of the terminal's height alone, with the bottom of the text kept in place. */
export function keepBottom(term: Terminal, change: () => void): void {
  const buf = term.buffer?.active?.type === 'normal' ? internalBuffer(term) : undefined;
  if (!buf) { change(); return; }
  let last = term.rows - 1;
  while (last > buf.y && !buf.lines.get(buf.ybase + last)?.translateToString(true).trim()) last--;
  if (last <= buf.y) { change(); return; } // nothing under the cursor: xterm keeps the bottom itself
  // The empty line that ends a TUI's frame belongs to it.
  const bottom = Math.min(term.rows - 1, last + 1);
  const below = bottom - buf.y;
  buf.y = bottom; // xterm keeps the cursor's line: for the length of the change, that is the bottom line
  change();
  const after = internalBuffer(term) ?? buf;
  after.y = Math.max(0, after.y - below);
}

/** Give the terminal `rows` rows. */
export function setTermRows(term: Terminal, rows: number): void {
  if (rows < 1 || rows === term.rows) return;
  keepBottom(term, () => term.resize(term.cols, rows));
}

/**
 * The parts of a replay with the rows each was drawn for, or null when it can be written in one piece: the
 * daemon sent no sizes, it was all drawn for `own` rows, or for another width (which no height can repair).
 */
export function splitReplay(data: string, sizes: ReplaySize[] | undefined, own: PtyGrid | null): { rows: number; data: string }[] | null {
  if (!own || !sizes?.length || sizes.some((s) => s.cols !== own.cols || !(s.rows >= 1 && s.rows <= 500))) return null;
  if (sizes.every((s) => s.rows === own.rows)) return null;
  return sizes.map((s, i) => ({ rows: s.rows, data: data.slice(s.at, sizes[i + 1]?.at) }));
}
