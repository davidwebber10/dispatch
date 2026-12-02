import { render, waitFor, act, fireEvent, screen, within } from '@testing-library/react';
import { vi, test, expect, beforeEach, afterEach, type Mock } from 'vitest';

// A minimal fake xterm Terminal that models just enough async behaviour to make
// the rebuild ordering/anchor tests meaningful:
//  - write(data, cb) records the call SYNCHRONOUSLY (so ordering assertions are
//    reliable) but only applies it to buffer.active.length on a later microtask
//    and invokes cb then — mirroring real xterm's async parse. A component that
//    reads buffer.active.length synchronously right after calling write() (the
//    documented gotcha) would compute the OLD length, not the new one.
//  - reset() clears the buffer, scrollToLine() records the requested line.
//  - onScroll() registers a handler fireScroll() can invoke to simulate the
//    reader scrolling the viewport (set buffer.active.viewportY first).
const { instances, fakeDom, fitState } = vi.hoisted(() => ({ instances: [] as any[], fakeDom: { viewport: false }, fitState: { dims: null as null | { cols: number; rows: number; font: number } } }));
vi.mock('@xterm/xterm', () => {
  class FakeTerminal {
    cols = 80;
    rows = 24;
    options: Record<string, unknown> = {};
    buffer = { active: { length: 0, viewportY: 0, baseY: 0, type: 'normal' as 'normal' | 'alternate' } };
    written: string[] = [];
    scrolledToBottom = 0;
    scrolledLines = 0;
    dataHandler: ((d: string) => void) | null = null;
    private scrollHandlers: Array<() => void> = [];
    // Minimal stand-in for xterm's parser: registered handlers run before the built-in ones, and
    // write() below answers any query a handler did not swallow, like real xterm. It runs when
    // the write is PARSED (a microtask), so a handler sees the state of that moment.
    csiHandlers: Array<{ id: { prefix?: string; intermediates?: string; final: string }; cb: (p: number[]) => boolean }> = [];
    oscHandlers: Array<{ ident: number; cb: (d: string) => boolean }> = [];
    dcsHandlers: Array<{ id: { intermediates?: string; final: string }; cb: (d: string) => boolean }> = [];
    parser = {
      registerCsiHandler: (id: { prefix?: string; intermediates?: string; final: string }, cb: (p: number[]) => boolean) => {
        const h = { id, cb }; this.csiHandlers.push(h);
        return { dispose: () => { this.csiHandlers = this.csiHandlers.filter((x) => x !== h); } };
      },
      registerOscHandler: (ident: number, cb: (d: string) => boolean) => {
        const h = { ident, cb }; this.oscHandlers.push(h);
        return { dispose: () => { this.oscHandlers = this.oscHandlers.filter((x) => x !== h); } };
      },
      registerDcsHandler: (id: { intermediates?: string; final: string }, cb: (d: string) => boolean) => {
        const h = { id, cb }; this.dcsHandlers.push(h);
        return { dispose: () => { this.dcsHandlers = this.dcsHandlers.filter((x) => x !== h); } };
      },
    };
    private answerQueries(data: string) {
      const reply = (r: string) => this.dataHandler?.(r);
      for (const m of data.matchAll(/\x1b\](\d+);([^\x07\x1b]*)\x07|\x1b\[([?>]?)([\d;]*)(\$?)([a-z])|\x1bP\$q[^\x1b]*\x1b\\/g)) {
        if (m[1]) { // OSC: a colour query is every slot "?"
          const ident = Number(m[1]);
          if (!this.oscHandlers.some((h) => h.ident === ident && h.cb(m[2]))) {
            if (m[2].split(';').every((x) => x === '?')) reply(`\x1b]${ident};rgb:1e1e/1e1e/1e1e\x07`);
          }
        } else if (m[6]) { // CSI
          const [, , , prefix, args, inter, final] = m;
          const params = args ? args.split(';').map(Number) : [0];
          if (this.csiHandlers.some((h) => (h.id.prefix ?? '') === prefix && (h.id.intermediates ?? '') === inter && h.id.final === final && h.cb(params))) continue;
          const key = `${prefix}${inter}${final}`;
          if (key === 'n' && params[0] === 6) reply('\x1b[12;34R');
          else if (key === 'n' && params[0] === 5) reply('\x1b[0n');
          else if (key === '?n' && params[0] === 6) reply('\x1b[?12;34R');
          else if ((key === 'c' || key === '>c') && !(params[0] > 0)) reply(key === 'c' ? '\x1b[?1;2c' : '\x1b[>0;276;0c');
          else if (key === '$p' || key === '?$p') reply(`\x1b[${prefix}${params[0]};2$y`);
        } else { // DCS $ q
          if (!this.dcsHandlers.some((h) => h.id.intermediates === '$' && h.id.final === 'q' && h.cb(''))) reply('\x1bP1$r0m\x1b\\');
        }
      }
    }
    constructor(opts?: Record<string, unknown>) { if (opts) this.options = opts; instances.push(this); }
    // Clipboard surface for the custom key handler (Ctrl+C copy / Ctrl+V release):
    // tests place a selection with `selection` and drive `keyHandler` directly.
    selection = '';
    keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
    attachCustomKeyEventHandler(cb: (ev: KeyboardEvent) => boolean) { this.keyHandler = cb; }
    hasSelection() { return this.selection.length > 0; }
    getSelection() { return this.selection; }
    clearSelection() { this.selection = ''; }
    loadAddon(addon?: { activate?: (t: unknown) => void }) { addon?.activate?.(this); }
    resizes: Array<[number, number]> = [];
    resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; this.resizes.push([cols, rows]); }
    // With fakeDom.viewport, open() adds the .xterm-viewport element real xterm creates, so a
    // test can fire the browser's own scroll event on it.
    open(host?: HTMLElement) {
      if (fakeDom.viewport && host) { const vp = document.createElement('div'); vp.className = 'xterm-viewport'; host.appendChild(vp); }
    }
    focusCalls = 0;
    focus() { this.focusCalls++; }
    dispose() {}
    // Captures the component's term.onData((d) => sock.send(d)) registration so
    // tests can simulate a keystroke and see which socket it was routed to.
    onData(cb: (d: string) => void) { this.dataHandler = cb; return { dispose: () => {} }; }
    onScroll(cb: () => void) { this.scrollHandlers.push(cb); return { dispose: () => {} }; }
    onRender() { return { dispose() {} }; }
    scrollLines(n = 0) { this.scrolledLines += n; }
    scrollToBottom() { this.scrolledToBottom++; }
    scrollToLine(line: number) { this.buffer.active.viewportY = line; }
    reset() { this.buffer.active.length = 0; this.buffer.active.viewportY = 0; this.buffer.active.baseY = 0; }
    write(data: string, cb?: () => void) {
      this.written.push(data);
      queueMicrotask(() => {
        this.answerQueries(data);
        this.buffer.active.length += data.length;
        this.buffer.active.baseY = Math.max(0, this.buffer.active.length - this.rows);
        cb?.();
      });
    }
    fireScroll() { this.scrollHandlers.forEach((h) => h()); }
  }
  return { Terminal: FakeTerminal };
});
// With fitState.dims set, the fake FitAddon fits like the real one: the host holds dims.cols × dims.rows
// at dims.font, and proportionally more at a smaller font. Unset (most tests), fit() does nothing.
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class {
  t: any = null;
  activate(t: any) { this.t = t; }
  proposeDimensions() {
    const d = fitState.dims;
    if (!d || !this.t) return undefined;
    const f = (this.t.options.fontSize as number) || d.font;
    return { cols: Math.floor(d.cols * d.font / f), rows: Math.floor(d.rows * d.font / f) };
  }
  fit() { const d = this.proposeDimensions(); if (d) { this.t.cols = d.cols; this.t.rows = d.rows; } }
} }));

const { isMobileMock } = vi.hoisted(() => ({ isMobileMock: vi.fn(() => false) }));
vi.mock('../../hooks/useIsMobile', () => ({ useIsMobile: isMobileMock }));

const { copyTextMock } = vi.hoisted(() => ({ copyTextMock: vi.fn((_t: string) => Promise.resolve()) }));
vi.mock('../../lib/clipboard', async (orig) => ({ ...(await orig<typeof import('../../lib/clipboard')>()), copyText: copyTextMock }));

import { TerminalTab } from './TerminalTab';
import { api } from '../../api/client';
import { useSettings } from '../../stores/settings';
import { useThreadStatus } from '../../stores/threadStatus';
import { useProjects } from '../../stores/projects';
import { useDocViewer } from '../../stores/docViewer';
import { INITIAL_REPLAY_DESKTOP, INITIAL_REPLAY_MOBILE, MAX_REPLAY, nextReplayStep } from '../../api/terminal-socket';
import { PAGE_UP, WHEEL_UP } from '../../lib/ptyWheel';

type FakeMeta = { startOffset: number; totalWritten: number; complete: boolean; hasReplay?: boolean };
type FakeOpts = { terminalId: string; replayBytes?: number; onData: (c: string) => void; onMeta?: (m: FakeMeta) => void; onReset?: () => void; onClose?: () => void;
  onSize?: (s: { cols: number; rows: number; owner: string | null }) => void; clientId?: string; size?: () => { cols: number; rows: number } | null };

function makeSocketFactory() {
  const created: { opts: FakeOpts; close: Mock; send: Mock; resize: Mock; setReplayBytes: Mock }[] = [];
  const factory = (opts: FakeOpts) => {
    const entry = { opts, close: vi.fn(), send: vi.fn(), resize: vi.fn(), setReplayBytes: vi.fn() };
    created.push(entry);
    return { send: entry.send, resize: entry.resize, close: entry.close, setReplayBytes: entry.setReplayBytes };
  };
  return { factory, created };
}

const meta = (startOffset: number, over: Partial<FakeMeta> = {}): FakeMeta =>
  ({ startOffset, totalWritten: 10_000_000, complete: false, ...over });

const tick = () => new Promise((r) => setTimeout(r, 0));

/** The keyboard button right of the composer's + (2026-11-07: out of the + menu), then its key pager. */
async function openKeys() {
  fireEvent.click(await screen.findByRole('button', { name: 'Keys' }));
  return screen.getByRole('dialog', { name: 'Keys' });
}

beforeEach(() => {
  instances.length = 0;
  isMobileMock.mockReturnValue(false);
  // The settings store is module-level, so a test that flips the toggle would leak
  // into every test after it.
  useSettings.setState({ ptyAutocorrect: true });
  vi.spyOn(api, 'getTerminal').mockResolvedValue({ id: 't1', sessionId: 's1', workingDir: '/p/x', pid: 4242, status: 'working' } as any);
  vi.spyOn(api, 'getGitInfo').mockResolvedValue({ branch: 'main' });
  vi.spyOn(api, 'getScrollbackSize').mockResolvedValue(0);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); fakeDom.viewport = false; fitState.dims = null; });

test('mounts the terminal and wires the socket for replayed output', async () => {
  let onData!: (c: string) => void;
  const fakeFactory = (opts: any) => { onData = opts.onData; return { send: vi.fn(), resize: vi.fn(), close: vi.fn() }; };

  render(<TerminalTab terminalId="t1" socketFactory={fakeFactory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  // The socket's onData is wired through to the terminal without throwing.
  expect(() => onData('hello-from-pty')).not.toThrow();
});

// The thread's details are optional (the header's working directory and branch). A failed read
// (daemon away, thread gone) must not become an unhandled rejection: in a test run Vitest turns
// one into a failed run even when every test passes (CI, 2026-11-09 to 11-12: a slow first render
// ran this effect after a test had restored its api mock, and the real fetch rejected).
test('a failed read of the thread details raises no unhandled rejection', async () => {
  const seen: unknown[] = [];
  const onRej = (e: unknown) => { seen.push(e); };
  process.on('unhandledRejection', onRej);
  try {
    vi.spyOn(api, 'getTerminal').mockRejectedValue(new TypeError('Failed to parse URL from /api/terminals/t1'));
    const { factory } = makeSocketFactory();
    render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
    await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRej);
  }
});

// ---- themes: the terminal wears the theme's terminal palette and follows a change live ----

test("the terminal gets the theme's terminal palette, and a theme change repaints it live", async () => {
  const { getTheme, dispatchDark } = await import('../../themes');
  useSettings.getState().setTheme('dispatch-dark');
  const { factory } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(instances.length).toBe(1));
  expect(instances[0].options.theme).toEqual(dispatchDark.terminal);
  act(() => useSettings.getState().setTheme('dracula'));
  expect(instances[0].options.theme).toEqual(getTheme('dracula')!.terminal);
  act(() => useSettings.getState().setTheme('dispatch-dark'));
  expect(instances[0].options.theme).toEqual(dispatchDark.terminal);
});

// ---- clipboard: Ctrl+C copies a selection instead of interrupting, Ctrl+V is released ----

// keyCode defaults to the Latin letter's code — the field xterm maps Ctrl+letter by.
const kbd = (key: string, mods: Partial<KeyboardEvent> = {}) =>
  ({ type: 'keydown', key, keyCode: key.toUpperCase().charCodeAt(0), ctrlKey: false, altKey: false, metaKey: false, shiftKey: false, preventDefault: vi.fn(), ...mods }) as unknown as KeyboardEvent;

async function mountTerm() {
  const { factory } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(instances).toHaveLength(1));
  return instances[0];
}

test('Ctrl+C with a selection copies it and clears it, so the next Ctrl+C is SIGINT again', async () => {
  copyTextMock.mockClear();
  const term = await mountTerm();

  term.selection = 'SELECT * FROM orders';
  const ev = kbd('c', { ctrlKey: true });
  expect(term.keyHandler(ev)).toBe(false);
  expect(ev.preventDefault).toHaveBeenCalled();
  expect(copyTextMock).toHaveBeenCalledWith('SELECT * FROM orders');
  // xterm clears a selection only on user input or a click. Left in place, every later
  // Ctrl+C would copy again and a runaway process could never be interrupted.
  expect(term.hasSelection()).toBe(false);
  expect(term.keyHandler(kbd('c', { ctrlKey: true }))).toBe(true);
});

test('Ctrl+C and Ctrl+V match by keyCode, so non-Latin layouts get them too', async () => {
  copyTextMock.mockClear();
  const term = await mountTerm();

  term.selection = 'x';
  expect(term.keyHandler(kbd('с', { ctrlKey: true, keyCode: 67 }))).toBe(false); // Cyrillic es
  expect(copyTextMock).toHaveBeenCalledWith('x');
  expect(term.keyHandler(kbd('м', { ctrlKey: true, keyCode: 86 }))).toBe(false); // Cyrillic em
});

test('a failed copy says so instead of silently eating the keystroke', async () => {
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  copyTextMock.mockRejectedValueOnce(new Error('the browser refused the copy'));
  const term = await mountTerm();

  term.selection = 'x';
  term.keyHandler(kbd('c', { ctrlKey: true }));
  await waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringContaining('the browser refused the copy')));
});

test('after a copy, focus returns to the terminal only if nothing else took it', async () => {
  const term = await mountTerm();
  // Mount focuses the terminal on the next animation frame. Let that land first, or under a
  // loaded suite it fires mid-test and is counted as the copy's refocus.
  await waitFor(() => expect(term.focusCalls).toBeGreaterThan(0));
  const other = document.createElement('input');
  document.body.appendChild(other);
  try {
    // The user moved to another field while the clipboard write was pending: leave them there.
    let release!: () => void;
    copyTextMock.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    term.selection = 'x';
    term.keyHandler(kbd('c', { ctrlKey: true }));
    other.focus();
    const before = term.focusCalls;
    await act(async () => { release(); await tick(); });
    expect(term.focusCalls).toBe(before);

    // The insecure-context fallback focused (then removed) its own textarea, so focus fell
    // to <body>: hand it back to the terminal.
    other.blur();
    term.selection = 'y';
    term.keyHandler(kbd('c', { ctrlKey: true }));
    await act(async () => { await tick(); });
    expect(term.focusCalls).toBe(before + 1);
  } finally {
    other.remove();
  }
});

test('Macs keep stock xterm keys: no custom key handler is attached', async () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  const term = await mountTerm();
  expect(term.keyHandler).toBeNull();
});

test('Ctrl+V and Ctrl+Shift+V are released to the browser; other keys pass through', async () => {
  const term = await mountTerm();

  expect(term.keyHandler(kbd('v', { ctrlKey: true }))).toBe(false);
  expect(term.keyHandler(kbd('V', { ctrlKey: true, shiftKey: true }))).toBe(false);
  expect(term.keyHandler(kbd('c', { ctrlKey: true, shiftKey: true }))).toBe(true); // DevTools' key, not ours
  expect(term.keyHandler(kbd('a'))).toBe(true);
  expect(term.keyHandler(kbd('v', { ctrlKey: true, altKey: true }))).toBe(true);
});

// ---- initial replay size: mobile small, desktop unchanged ----

test('mobile mount requests the small initial replay (256_000)', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  expect(created[0].opts.replayBytes).toBe(INITIAL_REPLAY_MOBILE);
});

// W2-I changed this on purpose: desktop asked for the full 4 MB ring on every connect.
test('desktop mount requests 1 MB (INITIAL_REPLAY_DESKTOP), not the full ring', async () => {
  isMobileMock.mockReturnValue(false);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  expect(created[0].opts.replayBytes).toBe(INITIAL_REPLAY_DESKTOP);
  expect(INITIAL_REPLAY_DESKTOP).toBe(1_000_000);
});

// ---- mobile composer: spell check on by default, toggleable, capitalisation never ----

test('the mobile composer spell-checks and autocorrects by default, but never auto-capitalises', async () => {
  isMobileMock.mockReturnValue(true);
  useSettings.setState({ ptyAutocorrect: true });
  const { factory } = makeSocketFactory();

  const { getByPlaceholderText } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));

  const input = getByPlaceholderText('Message or /command');
  // Prose typed to the agent gets the keyboard's spelling help...
  expect(input.getAttribute('spellcheck')).toBe('true');
  expect(input.getAttribute('autocorrect')).toBe('on');
  // ...but `git`, `rg` and paths must survive untouched at the start of a line.
  expect(input.getAttribute('autocapitalize')).toBe('off');
});

test('the "Aa" key turns the composer\'s spelling help off, and leaves capitalisation off', async () => {
  isMobileMock.mockReturnValue(true);
  useSettings.setState({ ptyAutocorrect: true });
  const { factory } = makeSocketFactory();

  const { getByPlaceholderText, getByLabelText } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));

  fireEvent.click(getByLabelText('More input options')); // the toggle lives in the + menu now
  const toggle = getByLabelText('Autocorrect');
  expect(toggle.getAttribute('aria-pressed')).toBe('true');

  act(() => { fireEvent.click(toggle); });

  const input = getByPlaceholderText('Message or /command');
  expect(input.getAttribute('spellcheck')).toBe('false');
  expect(input.getAttribute('autocorrect')).toBe('off');
  expect(input.getAttribute('autocapitalize')).toBe('off');
  expect(getByLabelText('Autocorrect').getAttribute('aria-pressed')).toBe('false');
  // The choice is remembered, not per-render.
  expect(useSettings.getState().ptyAutocorrect).toBe(false);
});

test('the mobile composer wraps and grows with its text up to half the screen, and Return sends', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  const { getByPlaceholderText } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  const box = getByPlaceholderText('Message or /command') as HTMLTextAreaElement;
  expect(box.tagName).toBe('TEXTAREA');

  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  let content = 120;
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => content });
  act(() => { fireEvent.change(box, { target: { value: 'a few wrapped lines' } }); });
  expect(box.style.height).toBe('120px');
  content = 2000; // far past half the screen: capped, and the box scrolls
  act(() => { fireEvent.change(box, { target: { value: 'a very long message '.repeat(80) } }); });
  expect(box.style.height).toBe('400px');
  expect(box.style.overflowY).toBe('auto');

  act(() => { fireEvent.keyDown(box, { key: 'Enter', shiftKey: true }); });
  expect(created[0].send).not.toHaveBeenCalled();
  act(() => { fireEvent.keyDown(box, { key: 'Enter' }); });
  expect(created[0].send).toHaveBeenCalledWith('a very long message '.repeat(80));
  expect(box.value).toBe('');
});

test('the phone composer grows over the terminal, not into it; a handle shrinks it to two lines and back (2026-11-07)', async () => {
  // jsdom has no PointerEvent: a MouseEvent stand-in carries clientY.
  if (typeof (window as any).PointerEvent === 'undefined') (window as any).PointerEvent = class extends MouseEvent { pointerId: number; constructor(t: string, init: any = {}) { super(t, init); this.pointerId = init.pointerId ?? 1; } };
  isMobileMock.mockReturnValue(true);
  const { factory } = makeSocketFactory();
  const { getByPlaceholderText } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  const box = getByPlaceholderText('Message or /command') as HTMLTextAreaElement;
  // The dock keeps its place in the column; the composer sits on its bottom edge and grows upward over the terminal.
  const dock = screen.getByTestId('term-composer-dock');
  const overlay = screen.getByTestId('term-composer-overlay');
  expect(dock.style.position).toBe('relative');
  expect(overlay.style.position).toBe('absolute');
  expect(overlay.style.bottom).toBe('0px');
  expect(dock).toContainElement(box);
  expect(screen.queryByRole('button', { name: 'Resize the message box' })).toBeNull();

  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 300 });
  act(() => { fireEvent.change(box, { target: { value: 'a long message\n'.repeat(12) } }); });
  expect(box.style.height).toBe('300px');
  const handle = screen.getByRole('button', { name: 'Resize the message box' });
  // One box, not a box in a box (owner, 2026-11-07): the handle sits inside the message box, and
  // the dock around it draws nothing of its own.
  expect(screen.getByTestId('pill-composer')).toContainElement(handle);
  expect(overlay.style.borderTop).toBe('');
  expect(overlay.style.boxShadow).toBe('');
  expect(overlay.style.background === '' || overlay.style.background === 'transparent').toBe(true);
  // The handle drags (owner, 2026-11-07): the box follows the finger while it moves, and stays where it is let go.
  act(() => { fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 }); fireEvent.pointerMove(handle, { clientY: 160, pointerId: 1 }); });
  expect(box.style.height).toBe('240px'); // 300 - 60, live, before the release
  act(() => { fireEvent.pointerUp(handle, { clientY: 160, pointerId: 1 }); });
  expect(box.style.height).toBe('240px');
  expect(box.value).toBe('a long message\n'.repeat(12));
  // A tap does nothing: it is a drag handle, not a switch.
  act(() => { fireEvent.pointerDown(handle, { clientY: 50, pointerId: 1 }); fireEvent.pointerUp(handle, { clientY: 52, pointerId: 1 }); });
  expect(box.style.height).toBe('240px');
  // Down as far as you like: two lines at least. Up: no taller than the text (or the cap).
  act(() => { fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 }); fireEvent.pointerMove(handle, { clientY: 900, pointerId: 1 }); fireEvent.pointerUp(handle, { clientY: 900, pointerId: 1 }); });
  expect(box.style.height).toBe('64px');
  act(() => { fireEvent.pointerDown(handle, { clientY: 500, pointerId: 1 }); fireEvent.pointerMove(handle, { clientY: 0, pointerId: 1 }); fireEvent.pointerUp(handle, { clientY: 0, pointerId: 1 }); });
  expect(box.style.height).toBe('300px');
});

test('the keys live in a sheet behind the +: no always-on row, and Clear input empties the prompt', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  expect(screen.queryByTitle('Escape')).toBeNull(); // no key row under the terminal

  const sheet = await openKeys();
  for (const title of ['Escape', 'Enter', 'Up', 'Down', 'Left', 'Right', 'Tab', 'Clear the typed input']) {
    expect(within(sheet).getByTitle(title)).toBeInTheDocument();
  }
  fireEvent.click(within(sheet).getByTitle('Clear the typed input'));
  // End of line, cut the line, join the line above; repeated so a multi-line prompt empties too.
  expect(created[0].send).toHaveBeenCalledWith('\x05\x15\x7f'.repeat(30));
  fireEvent.click(within(sheet).getByTitle('Escape'));
  expect(created[0].send).toHaveBeenLastCalledWith('\x1b');
  expect(screen.getByRole('dialog', { name: 'Keys' })).toBeInTheDocument(); // stays open between taps
  fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog', { name: 'Keys' })).toBeNull();
});

// ---- scroll-to-top rebuild: triggers once, at the next step ----

test('scroll-to-top with more history triggers exactly one rebuild, at the next step', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000); // more than the 256K requested
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });
  expect(created[1].opts.replayBytes).toBe(nextReplayStep(INITIAL_REPLAY_MOBILE));

  // A second scroll event while the rebuild is still in flight must NOT start another.
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  await tick();
  expect(created).toHaveLength(2);
});

// ---- live output arriving mid-rebuild: buffered, written after the replay, in order ----

test('live frames arriving mid-rebuild are written after the replay, in arrival order', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // The new socket's FIRST message is the replay frame. Before its write callback
  // fires, simulate live output arriving on BOTH the old (still open) socket and
  // the new one — this must all be buffered, not written immediately.
  //
  // NOTE the distinct labels are a TEST FICTION. In production both sockets are subscribed to
  // the SAME pty (ws/terminal.ts adds one 'data' listener per connection), so these two frames
  // are byte-identical: 'LIVE_OLD' and 'LIVE_NEW' are the same chunk arriving twice. Writing
  // both — which this test used to assert — duplicated every mid-rebuild chunk, and a doubled
  // cursor/scroll-region escape moves the cursor twice as far, overwriting lines that should
  // have survived. Only the NEW socket's copy is written: it is the one contiguous with the
  // fresh replay snapshot this rebuild just reset to.
  act(() => {
    created[1].opts.onData('REPLAY2');
    created[0].opts.onData('LIVE_OLD');
    created[1].opts.onData('LIVE_NEW');
  });

  // Rebuild completes (old socket closed) once everything has drained.
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());

  expect(term.written).toEqual(['INITIAL_REPLAY', 'REPLAY2', 'LIVE_NEW']);
});

test('a rebuild that stalls out replays the frames withheld from the OLD socket (no lost output)', async () => {
  // The data-loss bug: while a rebuild is in flight the primary socket's frames are withheld
  // from the terminal. Abort used to drop them, and since the old view is never reset nothing
  // ever replayed them — up to 10s of PTY output silently gone.
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick();

  const term = instances[0];
  term.buffer.active.viewportY = 0;

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() => { term.fireScroll(); });   // starts the rebuild
    expect(created).toHaveLength(2);

    // Live output lands on the PRIMARY socket while the rebuild is pending — buffered, not shown.
    act(() => { created[0].opts.onData('WITHHELD_1'); created[0].opts.onData('WITHHELD_2'); });
    expect(term.written).toEqual(['INITIAL_REPLAY']);

    // The new socket never delivers its replay, so the stall guard aborts.
    act(() => { vi.advanceTimersByTime(10_000); });

    // Both withheld frames are recovered, in arrival order, onto the still-intact old view.
    expect(term.written).toEqual(['INITIAL_REPLAY', 'WITHHELD_1', 'WITHHELD_2']);
    expect(created[0].close).not.toHaveBeenCalled();  // the old socket stayed primary
  } finally {
    vi.useRealTimers();
  }
});

// ---- anchor restore uses the POST-write length (computed in the write callback) ----

test('anchor restoration is computed from the post-write buffer length, not read synchronously after write()', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('I'.repeat(10)); }); // buffer.active.length settles at 10
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  const scrollSpy = vi.spyOn(term, 'scrollToLine');

  await waitFor(() => {
    term.buffer.active.viewportY = 0; // rebuild only triggers exactly at the top
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  act(() => { created[1].opts.onData('B'.repeat(200)); }); // the bigger replay
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());

  // oldLength=10, newLength=200, oldViewportY=0 -> scrollToLine(190). If the
  // implementation read buffer.active.length synchronously right after write()
  // instead of in its callback, newLength would still read as 10 (our fake only
  // applies the write on a later microtask) and this would be called with 0.
  expect(scrollSpy).toHaveBeenCalledWith(190);
});

// ---- ceiling: no further rebuild once at MAX_REPLAY, or once delivered === totalBytes ----

// W2-I: desktop starts at 1 MB, so it now uses the phone's step-up path (it started at MAX_REPLAY before).
test('desktop: a scroll to the top steps 1 MB up to MAX_REPLAY, and at MAX_REPLAY no further rebuild is attempted', async () => {
  isMobileMock.mockReturnValue(false);
  (api.getScrollbackSize as Mock).mockResolvedValue(MAX_REPLAY + 1_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick();

  const term = instances[0];
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  await tick();
  expect(created).toHaveLength(2);
  expect(created[1].opts.replayBytes).toBe(MAX_REPLAY);

  // The bigger replay lands; the view is now at MAX_REPLAY.
  act(() => { created[1].opts.onData('BIGGER REPLAY'); });
  await tick();
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  await tick();
  expect(created).toHaveLength(2);
});

test('no rebuild when the delivered bytes already equal the reported total', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(INITIAL_REPLAY_MOBILE); // no more history than requested
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick();

  const term = instances[0];
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  await tick();
  expect(created).toHaveLength(1);
});

// ---- rebuild failure handling: abortable, self-clearing, never stuck ----
//
// A rebuild's new socket can die (error or close) before ever delivering its
// replay frame, or simply never deliver one (hang). All three must: clear the
// `rebuilding` guard, discard any buffered live frames, close only the NEW
// socket, and leave the OLD socket + current terminal content untouched — a
// failed speculative rebuild must never cost the user their existing view, and
// must never leave "load older" permanently dead for the rest of the session.

test('new socket closing before its replay arrives aborts the rebuild and preserves the current view', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // The new socket's underlying connection closes (cleanly) before it ever
  // delivers a replay frame.
  act(() => { created[1].opts.onClose?.(); });

  expect(created[1].close).toHaveBeenCalled();      // the failed socket is discarded
  expect(created[0].close).not.toHaveBeenCalled();   // the old socket survives untouched
  expect(term.written).toEqual(['INITIAL_REPLAY']);  // terminal content untouched — no reset, no partial write

  // Anti-stuck-flag: scrolling to the top again must start a fresh rebuild —
  // the `rebuilding` guard must have been cleared, not left permanently set.
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  expect(created).toHaveLength(3);
});

test('new socket erroring before its replay arrives aborts the rebuild and preserves the current view', async () => {
  // The socket abstraction (openTerminalSocket) has no separate "error" event —
  // a WebSocket error always surfaces through its close event (per the WHATWG
  // spec, a fatal error triggers the close algorithm), which is exactly what
  // `onClose` here represents. So a connection-refused / TLS failure / abrupt
  // network error on the new socket is exercised the same way as a graceful
  // close: both must abort the rebuild identically.
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // Simulate an immediate connection error on the new socket (e.g. cellular
  // handoff killed it before the TCP/TLS handshake even completed) — surfaced
  // as onClose, per the note above.
  act(() => { created[1].opts.onClose?.(); });

  expect(created[1].close).toHaveBeenCalled();
  expect(created[0].close).not.toHaveBeenCalled();
  expect(term.written).toEqual(['INITIAL_REPLAY']);

  // Anti-stuck-flag.
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  expect(created).toHaveLength(3);
});

test('a rebuild that never delivers a replay times out (10s), aborts, and a later scroll starts a fresh rebuild', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick(); // let the getScrollbackSize().then callback flip hasOlder=true (still real timers)

  const term = instances[0];
  term.buffer.active.viewportY = 0;

  // Only fake setTimeout/clearTimeout — leave Date, microtasks, and RAF alone so
  // the rest of the harness (xterm's queueMicrotask-based write, testing-library)
  // keeps working normally. Switched to fake BEFORE starting the rebuild so its
  // internal setTimeout(abort, 10_000) is the one we control below.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() => { term.fireScroll(); }); // starts the rebuild synchronously
    expect(created).toHaveLength(2);

    // The new socket connects (already happened above) but never sends anything.
    act(() => { vi.advanceTimersByTime(10_000); });

    expect(created[1].close).toHaveBeenCalled();
    expect(created[0].close).not.toHaveBeenCalled();
    expect(term.written).toEqual(['INITIAL_REPLAY']);

    // Anti-stuck-flag: the guard was cleared by the timeout, not left stuck.
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(3);
  } finally {
    vi.useRealTimers();
  }
});

test('onReset firing on the primary socket mid-rebuild aborts the rebuild (discarding buffered frames) before the normal reset proceeds', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // Some live output arrives on the (still-primary) old socket while the
  // rebuild's new socket hasn't delivered its replay yet — this gets buffered
  // for eventual replay-then-catch-up ordering.
  act(() => { created[0].opts.onData('LIVE_BUFFERED'); });

  // Now the PRIMARY connection itself drops and auto-reconnects (the socket
  // module's own onReset, unrelated to the rebuild) WHILE the rebuild is still
  // in flight. This must abort the rebuild (discarding the buffered frame —
  // writing it after a reset would duplicate/interleave content) before doing
  // the ordinary reset-on-reconnect.
  act(() => { created[0].opts.onReset?.(); });

  expect(created[1].close).toHaveBeenCalled();      // the in-flight rebuild's new socket is discarded

  // Now that the primary has "reconnected" and reset, its next replay must land
  // clean — NOT preceded or followed by the discarded 'LIVE_BUFFERED' frame,
  // which would prove buffered content leaked across the reset.
  act(() => { created[0].opts.onData('FRESH_REPLAY'); });
  expect(term.written).toEqual(['INITIAL_REPLAY', 'FRESH_REPLAY']); // no 'LIVE_BUFFERED' anywhere

  // Anti-stuck-flag: a later scroll-to-top still starts a fresh rebuild.
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  expect(created).toHaveLength(3);
});

// ---- post-settle regressions: the promoted socket must stay ALIVE ----
//
// Every test above stops asserting at the moment the rebuild settles (old
// socket closed). These three cover what happens AFTER that point, which is
// exactly the gap that let two live defects ship: the promoted socket's
// onData handler still guarded on `settled` (dropping all future live
// frames forever), and the terminal's own onData kept sending typed input
// to the original (now-closed) socket instead of sockRef.current.

test('a live frame delivered to the promoted socket AFTER a rebuild settles is written to the terminal, not dropped', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // Deliver the new socket's replay frame and let the rebuild fully settle:
  // the old socket gets closed once finishRebuild() has run and promoted the
  // new socket to primary (sockRef.current = newSock).
  act(() => { created[1].opts.onData('REPLAY2'); });
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());

  // The rebuild is now fully settled. A further live frame arrives on that
  // SAME (now-primary) socket — this must be written to the terminal like
  // any other live output, not silently swallowed because a one-shot
  // "settled" flag from the finished rebuild attempt is still gating it.
  act(() => { created[1].opts.onData('LIVE_AFTER_SETTLE'); });
  await tick();

  expect(term.written).toContain('LIVE_AFTER_SETTLE');
});

test('after a rebuild settles, typed input goes through the CURRENT primary socket, not the closed original', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  act(() => { created[1].opts.onData('REPLAY2'); });
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());

  // Rebuild settled: created[1] is now primary, created[0] is closed.
  // Simulate a keystroke typed directly into the terminal.
  act(() => { term.dataHandler?.('x'); });

  expect(created[1].send).toHaveBeenCalledWith('x');
  expect(created[0].send).not.toHaveBeenCalledWith('x');
});

// ---- scrollback-offset protocol: only a STRICTLY older window may replace the view ----
//
// Without the offset there is no way to tell whether a freshly replayed window is
// older, newer, or the very same bytes — yet the rebuild always reset the screen
// before writing it. The `dispatch:replay-meta` frame arrives BEFORE the replay
// bytes, so a worthless rebuild can be refused before anything is destroyed.

test('a rebuild whose replay is not older than the view aborts: no reset, no write, withheld output recovered', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  // What is on screen begins 5000 bytes into the PTY's lifetime output.
  act(() => { created[0].opts.onMeta?.(meta(5000)); });
  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  const resetSpy = vi.spyOn(term, 'reset');
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // Live output on the primary socket is withheld while the rebuild is in flight.
  act(() => { created[0].opts.onData('WITHHELD'); });

  // The larger request comes back starting at the SAME offset — the ring's head is
  // already on screen, so this window holds nothing older.
  act(() => { created[1].opts.onMeta?.(meta(5000, { complete: true })); });

  expect(created[1].close).toHaveBeenCalled();       // the pointless rebuild is discarded
  expect(created[0].close).not.toHaveBeenCalled();   // the old socket stays primary
  expect(resetSpy).not.toHaveBeenCalled();           // the view was never cleared
  // The old view survives and simply continues: its withheld frame is recovered.
  expect(term.written).toEqual(['INITIAL_REPLAY', 'WITHHELD']);

  // A replay frame the server had already queued before our close() landed must not
  // resurrect the aborted rebuild and blow away the view we just kept.
  act(() => { created[1].opts.onData('LATE_REPLAY'); });
  expect(resetSpy).not.toHaveBeenCalled();
  expect(term.written).toEqual(['INITIAL_REPLAY', 'WITHHELD']);

  // Nothing older exists, so scrolling to the top must stop offering it.
  term.buffer.active.viewportY = 0;
  act(() => { term.fireScroll(); });
  await tick();
  expect(created).toHaveLength(2);
});

test('a strictly older replay replaces the view, and its offset becomes the new floor', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onMeta?.(meta(5000)); });
  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  // 1000 < 5000: genuinely older history, so the rebuild proceeds as normal.
  act(() => { created[1].opts.onMeta?.(meta(1000)); });
  act(() => { created[1].opts.onData('OLDER_REPLAY'); });
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());
  expect(term.written).toEqual(['INITIAL_REPLAY', 'OLDER_REPLAY']);

  // A later rebuild is compared against 1000 — the offset now on screen — not the
  // stale 5000. Same offset means nothing older, so it must abort.
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(3);
  });
  act(() => { created[2].opts.onMeta?.(meta(1000)); });

  expect(created[2].close).toHaveBeenCalled();
  expect(created[1].close).not.toHaveBeenCalled(); // the promoted socket survives
  expect(term.written).toEqual(['INITIAL_REPLAY', 'OLDER_REPLAY']);
});

test('a successful rebuild tells the surviving socket to reconnect at the LARGER replay size', async () => {
  // Otherwise the next network blip reconnects at the original window and silently
  // throws away every line the reader just paged back to.
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));

  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  act(() => { created[1].opts.onData('REPLAY2'); });
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());

  expect(created[1].setReplayBytes).toHaveBeenCalledWith(nextReplayStep(INITIAL_REPLAY_MOBILE));
});

// ---- xterm's own ceiling ----

test('no rebuild once xterm is at its scrollback cap — a bigger replay cannot show more', async () => {
  // xterm keeps at most `options.scrollback` lines and trims the head. At the cap a
  // bigger replay adds no visible history, but still resets the screen and (because
  // newLength - oldLength collapses to ~0) yanks the viewport to the top.
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick(); // let getScrollbackSize().then flip hasOlder=true

  const term = instances[0];
  const resetSpy = vi.spyOn(term, 'reset');
  // Saturated: the line buffer is sitting on the configured ceiling.
  term.options.scrollback = 100;
  term.buffer.active.length = 100;
  term.buffer.active.viewportY = 0;

  act(() => { term.fireScroll(); });
  await tick();

  // Identical to the "triggers exactly one rebuild" test above except for the cap,
  // which is the only reason no second socket exists here.
  expect(created).toHaveLength(1);
  expect(resetSpy).not.toHaveBeenCalled();
  expect(term.written).toEqual(['INITIAL_REPLAY']);
});

test('a rebuild still runs while the buffer is well under the scrollback cap', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick();

  const term = instances[0];
  term.options.scrollback = 100;
  term.buffer.active.length = 40; // plenty of room left
  term.buffer.active.viewportY = 0;

  act(() => { term.fireScroll(); });
  expect(created).toHaveLength(2);
});

test('unmounting mid-rebuild clears the pending stall timer — no abort fires after unmount', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();

  const { unmount } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  await tick(); // let getScrollbackSize().then flip hasOlder=true (still real timers)

  const term = instances[0];
  term.buffer.active.viewportY = 0;

  // Fake only setTimeout/clearTimeout, as the existing timeout test does, so
  // the rest of the harness (queueMicrotask-based fake write, RTL) is unaffected.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() => { term.fireScroll(); }); // starts the rebuild; schedules the 10s stall timer
    expect(created).toHaveLength(2);

    act(() => { unmount(); }); // unmount mid-rebuild, before the replay ever lands
    const closeCallsAtUnmount = created[1].close.mock.calls.length;
    expect(closeCallsAtUnmount).toBeGreaterThanOrEqual(1); // cleanup closes the in-flight new socket

    // Advancing past the 10s stall timeout after unmount must be a no-op: no
    // throw, and no SECOND close from a stray abort() firing off a timer that
    // outlived the effect (which would also call a dead setLoadingOlder setter).
    expect(() => { act(() => { vi.advanceTimersByTime(10_000); }); }).not.toThrow();
    expect(created[1].close.mock.calls.length).toBe(closeCallsAtUnmount);
  } finally {
    vi.useRealTimers();
  }
});

// ---- opening a CLI thread lands on the NEWEST output, not the top ----

test('the initial replay pins the view to the bottom (a CLI thread opens at its newest output)', async () => {
  // Pretty threads have always done this (MessageScroller defaultScrollPosition="end" plus its
  // post-mount pin); a PTY thread did nothing, so it opened wherever xterm's viewport landed
  // after a big replay — usually the top, leaving the reader to scroll down. Codex threads hit
  // this every time because they are always PTY.
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[0];
  expect(term.scrolledToBottom).toBe(0);

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(0));
});

test('ordinary live frames do NOT yank the viewport back down', async () => {
  // Only the replay pins. Otherwise a reader scrolled up reading history would be dragged to
  // the bottom by every frame the agent emits.
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[0];

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(0));
  const afterReplay = term.scrolledToBottom;

  act(() => { created[0].opts.onData('later output'); created[0].opts.onData('more output'); });
  await tick();
  expect(term.scrolledToBottom).toBe(afterReplay);
});

test('a reconnect re-pins: the replayed scrollback lands at the bottom again', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[0];

  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(0));
  const afterFirst = term.scrolledToBottom;

  // Reconnect: the socket resets the view, then the server replays everything.
  act(() => { created[0].opts.onReset?.(); });
  act(() => { created[0].opts.onData('FULL_REPLAY_AGAIN'); });
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(afterFirst));
});

// ---- a reprint after a scrollback clear (Codex inline TUI) keeps a reader at the bottom ----
// Codex with --no-alt-screen answers every resize by clearing the screen AND the scrollback
// (CSI 3 J) and printing about 1000 lines of history again. In the browser the clear shrinks
// xterm's scroll area; the browser clamps scrollTop and fires a scroll event that xterm takes
// for the reader's own scroll, so the view stops following and lands thousands of lines up.

const CLEAR = '\x1b[H\x1b[2J\x1b[3J';

async function mountAtBottom() {
  const { factory, created } = makeSocketFactory();
  const utils = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[0];
  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(0));
  term.buffer.active.viewportY = term.buffer.active.baseY; // the reader is at the bottom
  return { term, send: (c: string) => act(() => { created[0].opts.onData(c); }), ...utils };
}

test('a reprint that starts with a scrollback clear keeps a reader who was at the bottom there, until it goes quiet', async () => {
  const { term, send } = await mountAtBottom();
  const start = term.scrolledToBottom;

  send(`${CLEAR}Earlier messages are available\n${'line\n'.repeat(5)}`);
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(start));

  // The browser's clamp moved the view up; the rest of the reprint still lands at the bottom.
  term.buffer.active.viewportY = 0;
  const mid = term.scrolledToBottom;
  send('line\n'.repeat(50));
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(mid));

  // Once the reprint is quiet, ordinary frames no longer pin.
  await new Promise((r) => setTimeout(r, 600));
  const quiet = term.scrolledToBottom;
  send('a later frame');
  await tick();
  expect(term.scrolledToBottom).toBe(quiet);
});

test('a reader scrolled up when the scrollback clear comes is not moved', async () => {
  const { term, send } = await mountAtBottom();
  term.buffer.active.baseY += 100;
  term.buffer.active.viewportY = 10; // reading history, far above the bottom
  const start = term.scrolledToBottom;
  send(`${CLEAR}${'line\n'.repeat(5)}`);
  await tick(); await tick();
  expect(term.scrolledToBottom).toBe(start);
});

test('the reader\'s own wheel during a reprint ends the follow at once', async () => {
  const { term, send, getByTestId } = await mountAtBottom();
  send(`${CLEAR}${'line\n'.repeat(5)}`);
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(1));
  fireEvent.wheel(getByTestId('term-host'), { deltaY: -120 });
  const afterWheel = term.scrolledToBottom;
  send('line\n'.repeat(50));
  await tick(); await tick();
  expect(term.scrolledToBottom).toBe(afterWheel);
});

// Review round 1 (2026-10-12): keyboard scrolling ends the follow too, and a clear split across
// two frames still starts it.
test('Shift+PageUp during a reprint ends the follow, also for the quiet timer', async () => {
  const { term, send, getByTestId } = await mountAtBottom();
  send(`${CLEAR}${'line\n'.repeat(5)}`);
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(1));
  fireEvent.keyDown(getByTestId('term-host'), { key: 'PageUp', shiftKey: true });
  const afterKey = term.scrolledToBottom;
  send('line\n'.repeat(50));
  await new Promise((r) => setTimeout(r, 600));
  expect(term.scrolledToBottom).toBe(afterKey);
});

test('a scrollback clear split across two frames still keeps a reader at the bottom', async () => {
  const { term, send } = await mountAtBottom();
  const start = term.scrolledToBottom;
  send('\x1b[H\x1b[2J\x1b[3');
  send(`J${'line\n'.repeat(5)}`);
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(start));
});

test('during a reprint, the browser\'s own scroll event on the viewport puts the view back at the bottom', async () => {
  fakeDom.viewport = true;
  const { term, send, getByTestId } = await mountAtBottom();
  send(`${CLEAR}${'line\n'.repeat(5)}`);
  await waitFor(() => expect(term.scrolledToBottom).toBeGreaterThan(1));
  const before = term.scrolledToBottom;
  fireEvent.scroll(getByTestId('term-host').querySelector('.xterm-viewport')!);
  expect(term.scrolledToBottom).toBeGreaterThan(before);
});

// ---- mobile swipe: alt-screen TUI (Grok) vs normal xterm scrollback ----

function swipe(el: Element, fromY: number, toY: number) {
  fireEvent.touchStart(el, { touches: [{ clientX: 10, clientY: fromY }] });
  fireEvent.touchMove(el, { touches: [{ clientX: 10, clientY: toY }] });
  fireEvent.touchEnd(el);
}

test('on an alt-screen TUI, a mobile swipe sends PageUp to the PTY instead of scrolling xterm', async () => {
  // Grok's prompt swallows mouse-wheel; PageUp/PageDown work in both focus modes.
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  const term = instances[0];
  term.buffer.active.type = 'alternate';
  const overlay = getByTestId('term-scroll-overlay');
  act(() => { swipe(overlay, 200, 290); }); // 90px finger-down → one PageUp

  expect(created[0].send).toHaveBeenCalled();
  const bytes = created[0].send.mock.calls.map((c) => c[0]).join('');
  expect(bytes).toContain(PAGE_UP);
  expect(term.scrolledLines).toBe(0);
});

test('on the normal buffer, a mobile swipe still scrolls xterm and does not write page keys', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  instances[0].buffer.active.type = 'normal';
  // Give xterm somewhere to scroll so the gesture is not just a rubber-band.
  instances[0].buffer.active.baseY = 40;
  instances[0].buffer.active.viewportY = 20;
  act(() => { swipe(getByTestId('term-scroll-overlay'), 200, 290); });

  expect(instances[0].scrolledLines).not.toBe(0);
  const bytes = created[0].send.mock.calls.map((c) => c[0]).join('');
  expect(bytes).not.toContain(PAGE_UP);
  expect(bytes).not.toContain(WHEEL_UP);
});

test('a Grok thread on the normal buffer still pages the PTY (it is a TUI either way)', async () => {
  isMobileMock.mockReturnValue(true);
  vi.spyOn(api, 'getTerminal').mockResolvedValue({ id: 't1', sessionId: 's1', type: 'grok', workingDir: '/p/x', pid: 1, status: 'working' } as any);
  const { factory, created } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  const sheet = await openKeys();
  await waitFor(() => expect(within(sheet).getByTitle('Page up')).toBeInTheDocument()); // the grok keys: meta has loaded
  fireEvent.click(within(sheet).getByRole('button', { name: 'Close' }));

  instances[0].buffer.active.type = 'normal';
  instances[0].buffer.active.baseY = 40;
  instances[0].buffer.active.viewportY = 20;
  act(() => { swipe(getByTestId('term-scroll-overlay'), 200, 290); });

  const bytes = created[0].send.mock.calls.map((c) => c[0]).join('');
  expect(bytes).toContain(PAGE_UP);
  expect(instances[0].scrolledLines).toBe(0);
});

test('a Grok thread offers Page Up / Page Down in the Keys sheet', async () => {
  isMobileMock.mockReturnValue(true);
  vi.spyOn(api, 'getTerminal').mockResolvedValue({ id: 't1', sessionId: 's1', type: 'grok', workingDir: '/p/x', pid: 1, status: 'working' } as any);
  const { factory } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  const sheet = await openKeys();
  expect(await within(sheet).findByTitle('Page up')).toBeTruthy();
  expect(within(sheet).getByTitle('Page down')).toBeTruthy();
});

test('returning to the foreground refits and notifies the PTY so a TUI redraws', async () => {
  // iOS often restores the same layout box, so the size-check in scheduleFit
  // would skip. Grok then keeps the drawing it made for the backgrounded
  // viewport — a tiny card in a sea of empty rows.
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  const host = getByTestId('term-host');
  Object.defineProperty(host, 'clientWidth', { configurable: true, value: 390 });
  Object.defineProperty(host, 'clientHeight', { configurable: true, value: 640 });
  // Drain the mount-time fit so the assertion below is only the resume path.
  await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });
  const before = created[0].resize.mock.calls.length;

  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => { await new Promise((r) => requestAnimationFrame(r)); });

  expect(created[0].resize.mock.calls.length).toBeGreaterThan(before);
});

test('a Grok thread on mobile is flush — no card margin or host inset', async () => {
  isMobileMock.mockReturnValue(true);
  vi.spyOn(api, 'getTerminal').mockResolvedValue({ id: 't1', sessionId: 's1', type: 'grok', workingDir: '/p/x', pid: 1, status: 'working' } as any);
  const { factory } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(['0', '0px']).toContain(getByTestId('term-host').style.inset));
  expect(getByTestId('term-frame').style.margin).toBe('');
  expect(getByTestId('term-frame').style.borderRadius).toBe('');
});

// ---- declared viewer size: the socket must learn the fitted size so the server can
// resize the pty BEFORE replaying (the width-scramble fix) ----

test('passes a size getter to the socket that reports the fitted terminal size', async () => {
  // jsdom boxes have zero dimensions and the component (correctly) refuses to fit —
  // and therefore to declare a size — for a zero-sized host. Give the host real ones.
  // jsdom defines these on Element.prototype; shadowing them on HTMLElement.prototype
  // means restore = delete the shadow (there is no own descriptor to put back).
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
  try {
    const { factory, created } = makeSocketFactory();
    render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
    await waitFor(() => expect(created.length).toBeGreaterThan(0));
    const size = (created[0].opts as any).size;
    expect(typeof size).toBe('function');
    // The fake terminal reports 80×24 and the pre-connect fit has run.
    expect(size()).toEqual({ cols: 80, rows: 24 });
  } finally {
    delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
  }
});

test('the size getter reports null when the host never had dimensions (no false 80×24 declare)', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created.length).toBeGreaterThan(0));
  const size = (created[0].opts as any).size;
  expect(typeof size).toBe('function');
  // jsdom: clientWidth/Height are 0, so no fit ever succeeded — declaring xterm's
  // 80×24 default would resize the real pty to a size nobody is rendering at.
  expect(size()).toBeNull();
});

// ---- 2026-10-12: the ask strip and the footer sit BELOW the terminal ----
// In a Pretty thread the outcome and the ask are at the bottom, by the composer; in a CLI thread
// they sat above the terminal. Both now go under the terminal frame, in the turn footer.
test('the footer renders below the terminal frame, inside the turn footer; no ask strip even while the thread waits on a question (2026-11-07)', async () => {
  useThreadStatus.setState({ byTerminal: { t1: { threadStatus: 'needs_input', activity: 'Which store first?' } } } as any);
  const { factory } = makeSocketFactory();
  const { getByTestId } = render(<TerminalTab terminalId="t1" socketFactory={factory as any} footer={<div data-testid="footer-x" />} />);
  await waitFor(() => expect(instances).toHaveLength(1));
  const frame = getByTestId('term-frame');
  const footer = getByTestId('turn-footer');
  expect(document.querySelector('[data-testid="thread-ask-banner"]')).toBeNull();
  expect(footer).toContainElement(getByTestId('footer-x'));
  expect(frame.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  useThreadStatus.setState({ byTerminal: {} } as any);
});

// A replayed ring buffer holds every colour and cursor query the CLI ever sent. Answering
// them again feeds the CLI replies it no longer expects, which it reads as typed text.
// (lib/replayQueries.test.ts runs the same suppression against the real xterm parser.)
const QUERIES = 'before\x1b]11;?\x07mid\x1b[6nafter';
const isReply = (c: unknown) => typeof c === 'string' && (c.startsWith('\x1b]11;rgb') || /R$/.test(c));
const replies = (created: { send: Mock }) => created.send.mock.calls.map((c: unknown[]) => c[0]).filter(isReply);

test('queries inside the replay frame are not answered, but a later live query is', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[instances.length - 1];

  act(() => { created[0].opts.onMeta?.(meta(0, { hasReplay: true })); });
  act(() => { created[0].opts.onData(QUERIES); });
  await tick();
  expect(term.written).toContain(QUERIES);
  expect(replies(created[0])).toEqual([]);

  // The replay write has been parsed, so a live query is answered again.
  act(() => { created[0].opts.onData('\x1b[6n'); });
  await tick();
  expect(created[0].send).toHaveBeenCalledWith('\x1b[12;34R');
});

test('typed keystrokes still reach the socket while a replay is parsing', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  const term = instances[instances.length - 1];
  const realHandler = term.dataHandler;

  act(() => { created[0].opts.onData(QUERIES); });
  realHandler?.('ls -la\r');
  await tick();
  expect(created[0].send).toHaveBeenCalledWith('ls -la\r');
  // and the replay's own queries were still held back while that happened
  expect(replies(created[0])).toEqual([]);
});

test('an empty ring: the first live frame is the CLI\'s startup query and IS answered', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  // The server says no replay follows, so the next frame is live.
  act(() => { created[0].opts.onMeta?.(meta(0, { totalWritten: 0, complete: true, hasReplay: false })); });
  act(() => { created[0].opts.onData('\x1b[6n\x1b]11;?\x07'); });
  await tick();
  expect(replies(created[0])).toEqual(['\x1b[12;34R', '\x1b]11;rgb:1e1e/1e1e/1e1e\x07']);
});

test('a daemon that does not say (no hasReplay) keeps the old rule: the first frame is the replay', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));

  act(() => { created[0].opts.onMeta?.(meta(0)); });
  act(() => { created[0].opts.onData(QUERIES); });
  await tick();
  expect(replies(created[0])).toEqual([]);
});

test('a reconnect with a replay holds its queries back; a reconnect with an empty ring does not', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  act(() => { created[0].opts.onMeta?.(meta(0, { hasReplay: true })); });
  act(() => { created[0].opts.onData('first replay'); });
  await tick();

  act(() => { created[0].opts.onReset?.(); });
  act(() => { created[0].opts.onMeta?.(meta(0, { hasReplay: true })); });
  act(() => { created[0].opts.onData(QUERIES); });
  await tick();
  expect(replies(created[0])).toEqual([]);

  act(() => { created[0].opts.onReset?.(); });
  act(() => { created[0].opts.onMeta?.(meta(0, { totalWritten: 0, hasReplay: false })); });
  act(() => { created[0].opts.onData('\x1b[6n'); });
  await tick();
  expect(replies(created[0])).toEqual(['\x1b[12;34R']);
});

test('replay, live query, replay: the live query queued between two replays is still answered', async () => {
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  act(() => { created[0].opts.onMeta?.(meta(0, { hasReplay: true })); });

  act(() => {
    created[0].opts.onData(QUERIES);
    created[0].opts.onData('\x1b[6n'); // live, queued while replay A is still unparsed
    created[0].opts.onReset?.();
    created[0].opts.onMeta?.(meta(0, { hasReplay: true }));
    created[0].opts.onData(QUERIES); // replay B queued right behind it
  });
  await tick();
  expect(replies(created[0])).toEqual(['\x1b[12;34R']);
});

test('a rebuild replay holds its queries back (the old socket\'s withheld frames are dropped, so no reply at all)', async () => {
  isMobileMock.mockReturnValue(true);
  (api.getScrollbackSize as Mock).mockResolvedValue(2_000_000);
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(created).toHaveLength(1));
  act(() => { created[0].opts.onMeta?.(meta(5000, { hasReplay: true })); });
  act(() => { created[0].opts.onData('INITIAL_REPLAY'); });
  await waitFor(() => expect(api.getScrollbackSize).toHaveBeenCalledWith('t1'));
  const term = instances[0];
  await waitFor(() => {
    term.buffer.active.viewportY = 0;
    act(() => { term.fireScroll(); });
    expect(created).toHaveLength(2);
  });

  act(() => { created[1].opts.onMeta?.(meta(1000, { hasReplay: true })); });
  act(() => {
    // The old socket's frames are withheld during the rebuild; none is written before the replay.
    created[0].opts.onData('\x1b[6n');
    created[1].opts.onData(QUERIES);
  });
  await waitFor(() => expect(created[0].close).toHaveBeenCalled());
  await tick();
  expect(replies(created[0])).toEqual([]);
  expect(replies(created[1])).toEqual([]);
});

// ---- links the CLI prints (OSC 8): a doc opens in the doc viewer, a web link in a new tab, the rest nothing ----

test('an OSC 8 link in the terminal routes like a link in a message', async () => {
  useProjects.setState({ sessions: [{ id: 's1', workingDir: '/Users/me/dev/app' }] as any });
  vi.spyOn(api, 'endlessDoc').mockReturnValue(new Promise(() => {}));
  act(() => useDocViewer.getState().close());
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  const term = await mountTerm();
  const handler = term.options.linkHandler as { allowNonHttpProtocols: boolean; activate: (e: MouseEvent, uri: string) => void };
  const click = new MouseEvent('click');
  // file:// links are ignored by xterm unless the handler allows them.
  expect(handler.allowNonHttpProtocols).toBe(true);

  await waitFor(() => expect(useProjects.getState().sessions).toHaveLength(1));
  act(() => handler.activate(click, 'file:///Users/me/dev/app/docs/plan.md'));
  expect(useDocViewer.getState().open).toMatchObject({ project: 's1', path: '/Users/me/dev/app/docs/plan.md', origin: 't1' });

  act(() => useDocViewer.getState().close());
  act(() => handler.activate(click, 'http://localhost:3456/Users/me/dev/app/docs/plan.md'));
  expect(useDocViewer.getState().open).toMatchObject({ project: 's1', path: '/Users/me/dev/app/docs/plan.md' });
  expect(open).not.toHaveBeenCalled();

  act(() => useDocViewer.getState().close());
  act(() => handler.activate(click, 'https://example.com/a'));
  expect(open).toHaveBeenCalledWith('https://example.com/a', '_blank', 'noopener,noreferrer');
  act(() => handler.activate(click, 'javascript:alert(1)'));
  act(() => handler.activate(click, 'file:///etc/passwd'));
  expect(open).toHaveBeenCalledTimes(1);
  expect(useDocViewer.getState().open).toBeNull();
});


test('keys have their own keyboard button right of the +, not a + menu row; the panel is short and pages left and right (2026-11-07)', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  fireEvent.click(await screen.findByRole('button', { name: 'More input options' }));
  expect(screen.queryByRole('button', { name: /^Keys$/ , hidden: false })?.closest('[role="menu"]') ?? null).toBeNull();
  expect(screen.queryByRole('menuitem', { name: /Keys/ })).toBeNull();
  fireEvent.keyDown(document, { key: 'Escape' });
  const panel = await openKeys();
  expect(panel.getAttribute('data-variant')).toBe('pager');
  const pages = within(panel).getAllByRole('group');
  expect(pages.length).toBeGreaterThanOrEqual(2); // Keys, then the harness's own keys
  for (const pg of pages) expect(within(pg).getAllByRole('button').length).toBeLessThanOrEqual(8); // two rows of four at most
  expect(within(panel).getByTestId('keys-pager').style.scrollSnapType).toContain('x');
  // Tapping the keyboard button again closes it.
  fireEvent.click(screen.getByRole('button', { name: 'Keys' }));
  expect(screen.queryByRole('dialog', { name: 'Keys' })).toBeNull();
});

test('a tap outside the key panel closes it; a tap on a key or the keyboard button does not count as outside (2026-11-07)', async () => {
  isMobileMock.mockReturnValue(true);
  const { factory, created } = makeSocketFactory();
  render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
  await waitFor(() => expect(api.getTerminal).toHaveBeenCalledWith('t1'));
  const panel = await openKeys();
  fireEvent.pointerDown(within(panel).getByTitle('Escape'));
  fireEvent.click(within(panel).getByTitle('Escape'));
  expect(created[0].send).toHaveBeenLastCalledWith('\x1b');
  expect(screen.getByRole('dialog', { name: 'Keys' })).toBeInTheDocument();
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('dialog', { name: 'Keys' })).toBeNull();
  // The keyboard button still toggles: its own press is not an outside tap.
  const btn = screen.getByRole('button', { name: 'Keys' });
  fireEvent.pointerDown(btn); fireEvent.click(btn);
  expect(screen.getByRole('dialog', { name: 'Keys' })).toBeInTheDocument();
  fireEvent.pointerDown(btn); fireEvent.click(btn);
  expect(screen.queryByRole('dialog', { name: 'Keys' })).toBeNull();
});

// ---- text scale reaches the running terminal ----

test('xterm font size is the terminal size times the text scale, rounded to 0.5, live, without a remount', async () => {
  useSettings.setState({ textScale: 1, fontSize: 13 });
  const term = await mountTerm();
  expect(term.options.fontSize).toBe(13);
  act(() => useSettings.setState({ textScale: 1.2 }));
  await waitFor(() => expect(term.options.fontSize).toBe(15.5)); // 13 × 1.2 = 15.6
  expect(instances).toHaveLength(1);
  act(() => useSettings.setState({ textScale: 1 }));
  await waitFor(() => expect(term.options.fontSize).toBe(13));
});

test('a new terminal starts at the scaled size', async () => {
  useSettings.setState({ textScale: 1.5, fontSize: 14 });
  const term = await mountTerm();
  expect(term.options.fontSize).toBe(21);
  act(() => useSettings.setState({ textScale: 1 }));
});

// Owner, 2026-11-16: a CLI thread has no composer on the desktop (you type at the CLI's own prompt), so
// opening its tab gives the terminal the focus and pulses the terminal's frame. Nothing on a phone.
describe('opening a CLI tab on the desktop', () => {
  const frames = async () => { await act(async () => { await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null)))); }); };
  const sock = () => ({ send: vi.fn(), resize: vi.fn(), close: vi.fn() });

  test('focuses the terminal and pulses its frame', async () => {
    const { useTabs } = await import('../../stores/tabs');
    useTabs.setState({ activeTabId: null } as any);
    render(<TerminalTab terminalId="t1" socketFactory={sock as any} />);
    await waitFor(() => expect(instances.length).toBe(1));
    await frames();
    const before = instances[0].focusCalls;
    act(() => { useTabs.setState({ activeTabId: 't1' } as any); });
    await frames();
    expect(instances[0].focusCalls).toBeGreaterThan(before);
    expect(screen.getByTestId('term-frame').getAttribute('data-flash')).toBe('true');
  });

  test('a phone gets no pulse', async () => {
    isMobileMock.mockReturnValue(true);
    const { useTabs } = await import('../../stores/tabs');
    useTabs.setState({ activeTabId: null } as any);
    render(<TerminalTab terminalId="t1" socketFactory={sock as any} />);
    await waitFor(() => expect(instances.length).toBe(1));
    act(() => { useTabs.setState({ activeTabId: 't1' } as any); });
    await frames();
    expect(screen.getByTestId('term-frame').getAttribute('data-flash')).toBeNull();
  });
});


// ---- 2026-12-01: the active device owns the pty size ----
// A phone that opens a thread already open on the desktop must not shrink the desktop. A passive viewer
// lays its terminal out at the pty's size and fits it with the font; only activity claims the size.
describe('pty size: the active device owns it', () => {
  const baseFont = () => { const s = useSettings.getState(); return Math.round(s.fontSize * s.textScale * 2) / 2; };
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 400 });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 600 });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    fitState.dims = { cols: 50, rows: 40, font: baseFont() };
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
  });
  const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const claims = (resize: Mock) => resize.mock.calls.filter((c) => c[2]?.claim === true);

  async function mount() {
    const { factory, created } = makeSocketFactory();
    const utils = render(<TerminalTab terminalId="t1" socketFactory={factory as any} />);
    await waitFor(() => expect(created).toHaveLength(1));
    await act(async () => { await frame(); });
    const term = instances[0];
    const sock = created[0];
    expect(typeof sock.opts.onSize).toBe('function');
    expect(typeof sock.opts.clientId).toBe('string');
    return { ...utils, term, sock, created };
  }

  test('a passive viewer of a WIDER pty lays out at the pty size with a smaller font, and sends no resize', async () => {
    const { term, sock } = await mount();
    const before = sock.resize.mock.calls.length;
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    expect([term.cols, term.rows]).toEqual([200, 20]);
    expect(term.options.fontSize).toBeLessThan(baseFont());
    // The grid fits: at the chosen font the host holds at least 200 columns.
    expect(Math.floor(50 * baseFont() / (term.options.fontSize as number))).toBeGreaterThanOrEqual(200);
    // A window resize while passive refits locally only.
    act(() => { window.dispatchEvent(new Event('resize')); });
    await act(async () => { await frame(); await wait(200); });
    expect(sock.resize.mock.calls.length).toBe(before);
    expect([term.cols, term.rows]).toEqual([200, 20]);
  });

  test('a passive viewer of a NARROWER pty draws it at the normal font, not stretched', async () => {
    const { term, sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 30, rows: 10, owner: 'phone' }); });
    expect([term.cols, term.rows]).toEqual([30, 10]);
    expect(term.options.fontSize).toBe(baseFont());
  });

  test('the declared size on a passive reconnect is the viewer\'s own fitted size, not the pty\'s', async () => {
    const { sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    expect(sock.opts.size!()).toEqual({ cols: 50, rows: 40 });
  });

  test('typing claims the size: one claim per burst, at the viewer\'s own size, with a repaint', async () => {
    const { term, sock, getByTestId } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    const host = getByTestId('term-host');
    act(() => { for (let i = 0; i < 5; i++) host.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })); });
    expect(claims(sock.resize)).toHaveLength(0); // debounced
    await act(async () => { await wait(200); });
    expect(claims(sock.resize)).toEqual([[50, 40, { claim: true, repaint: true }]]);
    expect([term.cols, term.rows]).toEqual([50, 40]);
    expect(term.options.fontSize).toBe(baseFont());
  });

  test('window focus with the thread on screen claims the size', async () => {
    const { sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'phone' }); });
    act(() => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { await frame(); await wait(200); });
    expect(claims(sock.resize)).toHaveLength(1);
  });

  test('a passive attach with no activity never claims', async () => {
    const { sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    await act(async () => { await wait(400); });
    expect(claims(sock.resize)).toHaveLength(0);
  });

  test('a claim from a hidden page does not happen', async () => {
    const { sock, getByTestId } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    act(() => { getByTestId('term-host').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true })); });
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    try {
      await act(async () => { await wait(200); });
      expect(claims(sock.resize)).toHaveLength(0);
    } finally {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    }
  });

  test('the owner refits as before: a frame naming this viewer keeps the own size and resizes on a refit', async () => {
    const { term, sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 50, rows: 40, owner: sock.opts.clientId! }); });
    expect([term.cols, term.rows]).toEqual([50, 40]);
    fitState.dims = { cols: 60, rows: 40, font: baseFont() };
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 480 });
    act(() => { window.dispatchEvent(new Event('resize')); });
    await act(async () => { await frame(); });
    expect(sock.resize).toHaveBeenLastCalledWith(60, 40, undefined);
  });

  test('losing the size to another device turns this viewer passive; a later frame naming it again restores its own size', async () => {
    const { term, sock } = await mount();
    act(() => { sock.opts.onSize!({ cols: 50, rows: 40, owner: sock.opts.clientId! }); });
    act(() => { sock.opts.onSize!({ cols: 30, rows: 12, owner: 'phone' }); });
    expect([term.cols, term.rows]).toEqual([30, 12]);
    act(() => { sock.opts.onSize!({ cols: 50, rows: 40, owner: sock.opts.clientId! }); });
    expect([term.cols, term.rows]).toEqual([50, 40]);
  });

  test('on the phone: sending from the composer claims the size', async () => {
    isMobileMock.mockReturnValue(true);
    const { sock, getByPlaceholderText } = await mount();
    act(() => { sock.opts.onSize!({ cols: 200, rows: 20, owner: 'desktop' }); });
    const input = getByPlaceholderText('Message or /command') as HTMLTextAreaElement;
    fireEvent.focus(input);
    await act(async () => { await wait(200); });
    expect(claims(sock.resize)).toHaveLength(1);
  });
});
