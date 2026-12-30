import { render, waitFor, act } from '@testing-library/react';
import { vi, test, expect, beforeEach, afterEach } from 'vitest';
import type { Terminal } from '@xterm/xterm';
import recording from '../../test-fixtures/claude-code-resizes.json';

// The phone's "ghost lines" (2026-12-30): lines that a message holds once stood in the terminal several
// times. This plays a REAL Claude Code recording (text that streams while the keyboard opens and closes and
// the daemon nudges a repaint) through the real xterm. After each resize the CLI draws "the last N rows"
// again, so the terminal must have N rows, with the bottom of its text kept in place, when that arrives.
const h = vi.hoisted(() => ({ terms: [] as unknown[], fit: { cols: 45, rows: 24 } }));
vi.mock('@xterm/xterm', async (orig) => {
  const real = await orig<typeof import('@xterm/xterm')>();
  class Recorded extends real.Terminal { constructor(o?: ConstructorParameters<typeof real.Terminal>[0]) { super(o); h.terms.push(this); } }
  return { ...real, Terminal: Recorded };
});
// The size of the host box, in cells: what the real addon works out from the DOM.
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {
  t!: Terminal;
  activate(t: Terminal) { this.t = t; }
  dispose() {}
  proposeDimensions() { return { ...h.fit }; }
  fit() { this.t.resize(h.fit.cols, h.fit.rows); }
} }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: () => true }));

import { TerminalTab } from './TerminalTab';
import { api } from '../../api/client';

const MESSAGE = [
  '⏺ Here is where the AWS move stands right', '  now.',
  '  - The new software works on stage, and', '    almost all old parts are gone.',
  '  - AWS waited for almost an hour to remove', '    the last network part, and that wait is', '    over now.',
  '  Next I will check the production plan. The', '  plan has three steps, and each step has its', '  own check so that nothing is removed', '  before the replacement answers requests.',
  '  - First, the database copy is made and', '    compared row by row with the original', '    one.',
  '  - Second, the traffic moves over in small', '    parts while I watch the error rate.',
  '  - Third, the old parts are deleted and the', '    bill is checked the day after.',
  '  I will report again when the first step is', '  done.',
].map((l) => l.replace('⏺', '●')); // displayFix (lib/replayQueries.ts)

const events = recording.events as (string | [number, number])[];
const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));

beforeEach(() => {
  h.terms.length = 0;
  h.fit = { cols: recording.cols, rows: recording.rows };
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 390 });
  // The box follows the fit, so that a "keyboard" is a real change of the host's height.
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => h.fit.rows * 17 });
  vi.spyOn(api, 'getTerminal').mockResolvedValue({ id: 't1', sessionId: 's1', type: 'claude-code' } as never);
  vi.spyOn(api, 'getScrollbackSize').mockResolvedValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
  delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
});

interface Opts { onData: (c: string) => void; onMeta: (m: object) => void; onGrid?: (g: { cols: number; rows: number }) => void }
async function open() {
  let opts!: Opts;
  const resize = vi.fn();
  render(<TerminalTab terminalId="t1" socketFactory={((o: Opts) => { opts = o; return { send: vi.fn(), resize, close: vi.fn() }; }) as never} />);
  await waitFor(() => expect(h.terms).toHaveLength(1));
  await act(async () => { await frame(); });
  return { opts, resize, term: h.terms[0] as Terminal };
}
const settle = (term: Terminal) => new Promise<void>((r) => term.write('', () => r()));
/** How many times each line of the message stands in the terminal, its scrollback included. */
function copies(term: Terminal): Record<string, number> {
  const b = term.buffer.active;
  const lines = Array.from({ length: b.length }, (_, i) => b.getLine(i)!.translateToString(true).trimEnd());
  return Object.fromEntries(MESSAGE.map((m) => [m, lines.filter((l) => l === m).length]));
}
const once = Object.fromEntries(MESSAGE.map((m) => [m, 1]));

/** Play the recording live. A nudge (one row off, then back) is the daemon's; any other resize is this phone's keyboard. */
async function playLive(o: Awaited<ReturnType<typeof open>>, onSize: (g: { cols: number; rows: number }) => Promise<void>) {
  o.opts.onMeta({ startOffset: 0, totalWritten: 0, complete: true, hasReplay: false, sizes: [] });
  for (const e of events) {
    if (typeof e === 'string') { act(() => o.opts.onData(e)); await settle(o.term); continue; }
    await onSize({ cols: e[0], rows: e[1] });
  }
}
const isNudge = (rows: number) => rows === recording.rows - 1;

test('text that streams while the keyboard opens and closes stands in the terminal once', async () => {
  const o = await open();
  await playLive(o, async (g) => {
    if (!isNudge(g.rows) && g.rows !== h.fit.rows) { // the keyboard: this viewer refits and tells the daemon
      h.fit = g;
      await act(async () => { window.dispatchEvent(new Event('resize')); await frame(); await frame(); });
      expect(o.resize).toHaveBeenLastCalledWith(g.cols, g.rows, undefined);
    }
    act(() => o.opts.onGrid?.(g));
    await settle(o.term);
  });
  expect(copies(o.term)).toEqual(once);
  expect(o.term.rows).toBe(recording.rows);
});

test('a second viewer of the same width follows heights that another device set', async () => {
  const o = await open();
  await playLive(o, async (g) => { act(() => o.opts.onGrid?.(g)); await settle(o.term); });
  expect(copies(o.term)).toEqual(once);
});

// Reopening the thread: the whole history comes back in one frame, with every height it was drawn at.
test.each([24, 18, 34])('a replay into a terminal of %i rows shows each line once', async (rows) => {
  h.fit = { cols: recording.cols, rows };
  const o = await open();
  let data = '';
  const sizes = [{ at: 0, cols: recording.cols, rows: recording.rows }];
  for (const e of events) { if (typeof e === 'string') data += e; else sizes.push({ at: data.length, cols: e[0], rows: e[1] }); }
  o.opts.onMeta({ startOffset: 0, totalWritten: data.length, complete: true, hasReplay: true, sizes });
  act(() => o.opts.onData(data));
  await settle(o.term);
  expect(copies(o.term)).toEqual(once);
  expect(o.term.rows).toBe(rows); // back at this viewer's own height
});

test('a fit during a replay waits for its end', async () => {
  const o = await open();
  const half = events.findIndex((e) => typeof e !== 'string');
  const data = events.slice(0, half).join('');
  o.opts.onMeta({ startOffset: 0, totalWritten: data.length, complete: true, hasReplay: true, sizes: [{ at: 0, cols: 45, rows: 40 }] });
  o.opts.onData(data);
  h.fit = { cols: 45, rows: 14 };
  await act(async () => { window.dispatchEvent(new Event('resize')); await frame(); await frame(); });
  await settle(o.term);
  expect(o.term.rows).toBe(14);
  expect(o.resize).toHaveBeenLastCalledWith(45, 14, undefined);
});
