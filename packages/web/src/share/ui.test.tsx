import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { Gate, pinInput, pinDisplay, pinHint, validName } from './Gate';
import { truncateBytes } from './ShareApp';
import { cleanAnchor, cleanWho } from './state';
import { colorFor } from './protocol';
import { safeMarkdownHtml, PrettyView } from './PrettyView';
import { PersonBubble } from './PersonBubble';
import { useDraftSender } from './drafts';
import { shareIdFrom } from './Splash';
import { shareIdFromPath, socketUrl } from './api';
import { initialState, shareReducer, draftsAfterMessages } from './state';
import { fitFont } from './CliView';

// The page's end-to-end layer is tested in e2e.test.ts and useShareSocket.test.tsx (with the real seals): here the
// frames pass as they are, so these tests stay about the page. The tab has the link's key and the PIN it joined with.
vi.mock('./e2e', () => ({
  PageSeal: {
    create: async () => {
      // `test-lost` plays a stream problem (e2e.ts streamProblems, Fable M3).
      const seal = {
        vid: null, failedOpens: 0, streamProblems: 0,
        plainFrame: (f: { t?: string }) => (f.t === 'test-lost' ? undefined : f),
        openRoom: async (f: { t?: string }) => { if (f.t === 'test-lost') { seal.streamProblems++; return null; } return f; },
        sealViewer: async (f: unknown) => f, sealImage: async (b: Uint8Array) => b,
      };
      return seal;
    },
  },
}));
const TEST_KEY = 'A'.repeat(43);
beforeEach(() => { sessionStorage.setItem('lookwith:pin:abcdefgh2345', 'K7Q2M4XP'); });


function mockFetch(handler: (url: string, init?: RequestInit) => { status: number; body: unknown }) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(url, init);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body } as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

// The canvas step needs a real browser (jsdom has none): the attach tests get a prepared image and a fake upload.
const imagesMock = vi.hoisted(() => ({
  blob: new Blob([new Uint8Array(3)], { type: 'image/png' }),
  upload: null as null | ((id: string, b: Blob) => Promise<{ ok: true; imageId: string } | { ok: false; error: string }>),
}));
vi.mock('./images', async (orig) => ({
  ...(await orig<typeof import('./images')>()),
  prepareImage: async () => ({ blob: imagesMock.blob, type: 'image/png', width: 10, height: 10 }),
  uploadImage: (id: string, b: Blob) => imagesMock.upload!(id, b),
}));
beforeEach(() => { URL.createObjectURL = vi.fn(() => 'blob:preview'); URL.revokeObjectURL = vi.fn(); });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); localStorage.clear(); });

describe('the PIN gate', () => {
  const setup = () => {
    const onJoined = vi.fn();
    const onEnded = vi.fn();
    render(<Gate id="abcdefgh2345" onJoined={onJoined} onEnded={onEnded} />);
    return { onJoined, onEnded, pin: screen.getByLabelText('PIN') as HTMLInputElement, name: screen.getByLabelText('Your name') as HTMLInputElement };
  };

  it('focuses the PIN, takes a pasted lower-case PIN with a dash, joins and remembers the name', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: { ok: true, name: 'Ana' } }));
    const { onJoined, pin, name } = setup();
    expect(document.activeElement).toBe(pin);
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.paste(pin, { clipboardData: { getData: () => ' k7q2-m4xp ' } });
    await waitFor(() => expect(onJoined).toHaveBeenCalledWith('Ana', 'K7Q2M4XP'));
    expect(fetchFn).toHaveBeenCalledWith('/api/shares/abcdefgh2345/join', expect.objectContaining({ method: 'POST', body: JSON.stringify({ pin: 'K7Q2M4XP', name: 'Ana' }) }));
    expect(localStorage.getItem('lookwith:name')).toBe('Ana');
  });

  it('requires a name', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    const { pin } = setup();
    fireEvent.change(pin, { target: { value: 'K7Q2M4XP' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Type your name');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('wrong PIN: says so and clears the PIN', async () => {
    mockFetch(() => ({ status: 401, body: { error: 'wrong_pin' } }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'AAAA2222' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Wrong PIN');
    expect(pin.value).toBe('');
  });

  it('locked: shows the minutes and disables the PIN', async () => {
    mockFetch(() => ({ status: 429, body: { error: 'locked', retryAfterMs: 7 * 60_000 + 1 } }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'AAAA2222' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again in 8 minutes');
    expect(pin).toBeDisabled();
  });

  it('name taken: says so in plain words and focuses the name', async () => {
    mockFetch(() => ({ status: 409, body: { error: 'name_taken' } }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'AAAA2222' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Someone in this share already uses the name Ana. Type another name.');
    expect(document.activeElement).toBe(name);
  });

  it('a name that mixes scripts or copies a reserved name is refused before the request', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'The owner.' } });
    fireEvent.change(pin, { target: { value: 'K7Q2M4XP' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Some names, like "Owner", are taken');
    fireEvent.change(name, { target: { value: 'D\u0430vid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('one alphabet');
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('ended: hands over to the ended screen', async () => {
    mockFetch(() => ({ status: 410, body: { error: 'ended' } }));
    const { onEnded, pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'AAAA2222' } });
    await waitFor(() => expect(onEnded).toHaveBeenCalled());
  });

  it('the PIN field: upper case, no spaces or dashes, 8 at most, shown as XXXX-XXXX; a hint for a look-alike', () => {
    expect(pinInput('k7q2 - m4xp99')).toBe('K7Q2M4XP');
    expect(pinDisplay('K7Q2M4')).toBe('K7Q2-M4');
    expect(pinDisplay('K7Q')).toBe('K7Q');
    expect(pinHint('K7Q2')).toBeNull();
    expect(pinHint('K0O1')).toMatch(/never uses 0, O, 1, I or L/);
  });

  it('a look-alike in the PIN shows the hint before submitting, and Join does not call the server', async () => {
    const fetchFn = mockFetch(() => ({ status: 200, body: {} }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'k7q2-m4x0' } });
    expect(screen.getByText(/never uses 0, O, 1, I or L/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    [429, { error: 'rate_limited' }, 'Too many tries. Wait a minute.'],
    [429, { error: 'full' }, 'This share is full.'],
    [400, { error: 'bad_name' }, 'Some names, like "Owner", are taken.'],
    [400, { error: 'bad_pin_format' }, 'The PIN has 8 letters and digits'],
  ])('join answer %i %j shows "%s"', async (status, body, text) => {
    mockFetch(() => ({ status, body }));
    const { pin, name } = setup();
    fireEvent.change(name, { target: { value: 'Ana' } });
    fireEvent.change(pin, { target: { value: 'K7Q2M4XP' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(text);
  });

  it('the name rule matches the relay: letters, digits, space . - _, 1 to 40, NFKC', async () => {
    expect(validName('  Ana  María ')).toBe('Ana María');
    expect(validName('Ｂｏ')).toBe('Bo'); // NFKC folds full-width letters
    expect(validName('j.doe_2-x')).toBe('j.doe_2-x');
    expect(validName('<b>hi</b>')).toBeNull();
    expect(validName('Owner')).toBeNull(); // reserved
    expect(validName('a'.repeat(41))).toBeNull();
    mockFetch(() => ({ status: 200, body: {} }));
    const { name, pin } = setup();
    fireEvent.change(name, { target: { value: 'Ana!' } });
    fireEvent.change(pin, { target: { value: 'K7Q2M4XP' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Use 1 to 40 letters, digits, spaces and . - _');
  });

  it('the gate shows no thread title', () => {
    setup();
    expect(screen.getByRole('heading')).toHaveTextContent('A shared thread');
  });
});

describe('live drafts', () => {
  const who = { id: 'v2', name: 'Bo', color: '#46a758' };

  it('the reducer keeps others\' drafts, drops empty ones and mine, and a real message ends a draft', () => {
    let s = shareReducer(initialState, { type: 'frame', now: 1, frame: { t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config: { mode: 'interact', tools: [], expiresAt: null, title: '' }, hostOnline: true } });
    s = shareReducer(s, { type: 'frame', now: 5, frame: { t: 'draft', who, text: 'hel' } });
    s = shareReducer(s, { type: 'frame', now: 6, frame: { t: 'draft', who: { id: 'v1', name: 'Ana', color: '#e5484d' }, text: 'mine' } });
    s = shareReducer(s, { type: 'frame', now: 7, frame: { t: 'draft', who: { id: 'owner', name: 'David', color: '#0090ff' }, text: 'ok' } });
    expect(Object.keys(s.drafts)).toEqual(['v2', 'owner']);
    expect(s.drafts.v2).toMatchObject({ text: 'hel', at: 5 });
    s = shareReducer(s, { type: 'frame', now: 8, frame: { t: 'draft', who, text: '' } });
    expect(Object.keys(s.drafts)).toEqual(['owner']);
    // The owner's own message arrives: the owner's draft goes.
    s = shareReducer(s, { type: 'frame', now: 9, frame: { t: 'items', items: [{ id: '1', seq: 1, payload: { type: 'user', message: { content: 'ok go' } } }] } });
    expect(s.drafts).toEqual({});
  });

  it('a viewer message ends that viewer\'s draft only', () => {
    const drafts = { v2: { who, text: 'x', at: 1 }, owner: { who: { id: 'owner', name: 'D', color: '#000' }, text: 'y', at: 1 } };
    const out = draftsAfterMessages(drafts, [{ id: '1', seq: 1, payload: { type: 'user', meta: { source: 'viewer', viewerName: 'Bo' }, message: { content: '[Shared viewer Bo] x' } } }]);
    expect(Object.keys(out)).toEqual(['owner']);
  });

  function Probe({ text, send, enabled }: { text: string; send: (t: string) => void; enabled: boolean }) {
    useDraftSender(text, send, enabled);
    return null;
  }

  it('sends the composer text at most 10 times a second, the last text always', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const send = vi.fn();
    const { rerender } = render(<Probe text="h" send={send} enabled />);
    expect(send).toHaveBeenLastCalledWith('h');
    rerender(<Probe text="he" send={send} enabled />);
    rerender(<Probe text="hel" send={send} enabled />);
    expect(send).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(120); });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith('hel');
  });

  it('view-only: never sends a draft', () => {
    const send = vi.fn();
    const { rerender, unmount } = render(<Probe text="a" send={send} enabled={false} />);
    rerender(<Probe text="ab" send={send} enabled={false} />);
    unmount();
    expect(send).not.toHaveBeenCalled();
  });
});

// The viewer share bar's tests are in ShareBar.test.tsx (people as circles, 2026-12-02).

describe('untrusted frame content', () => {
  it('who: a bad colour falls back to the id colour, a name is plain and capped', () => {
    expect(cleanWho({ id: 'v1', name: 'Ana', color: 'url(https://evil/x)' })?.color).toMatch(/^#[0-9a-f]{6}$/);
    // A colour that is not a room colour is not taken: a viewer always has the one viewer colour.
    expect(cleanWho({ id: 'v1', name: 'x'.repeat(100), color: '#123456', extra: 1 })).toEqual({ id: 'v1', name: 'x'.repeat(40), color: colorFor('v1') });
    expect(cleanWho({ name: 'no id' })).toBeNull();
  });

  it('anchors are clamped and stripped of unknown keys', () => {
    expect(cleanAnchor({ item: '1', fx: 1.4, fy: -0.2, evil: 1 })).toEqual({ item: '1', fx: 1.4, fy: -0.2 });
    expect(cleanAnchor({ item: '1', fx: 99, fy: 0 })).toBeNull(); // out of the protocol range: dropped
    expect(cleanAnchor({ col: 3, row: -5, x: 1 })).toEqual({ col: 3, row: -5 });
  });

  it('markdown goes through the sanitizer and remote images are never kept', () => {
    const html = safeMarkdownHtml('hi <img src="https://evil.example/p.png" alt="pix"> <script>alert(1)</script> ![a](data:image/png;base64,AAAA)');
    expect(html).not.toContain('evil.example');
    expect(html).not.toContain('<script');
    expect(html).toContain('pix');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
  });

  it('a draft never exceeds 8 KB', () => {
    const t = 'é'.repeat(9000);
    const out = truncateBytes(t, 8128);
    expect(new TextEncoder().encode(out).length).toBeLessThanOrEqual(8128);
    expect(truncateBytes('short', 10)).toBe('short');
  });
});

describe('links and paths', () => {
  it('reads a share id from the page path, a pasted link or a bare code', () => {
    expect(shareIdFromPath('/abcdefgh2345')).toBe('abcdefgh2345');
    expect(shareIdFromPath('/')).toBeNull();
    expect(shareIdFromPath('/about')).toBeNull();
    expect(shareIdFrom('https://lookwith.me/abcdefgh2345')).toBe('abcdefgh2345');
    expect(shareIdFrom('  ABCDEFGH2345 ')).toBe('abcdefgh2345');
    expect(shareIdFrom('abcdefgh234')).toBeNull();
    expect(shareIdFrom('https://x.y/abcdefgh2345?pin=1')).toBe('abcdefgh2345');
  });

  it('socket URL: wss on https, ws on http', () => {
    expect(socketUrl('abcdefgh2345', { protocol: 'https:', host: 'a.b' })).toBe('wss://a.b/api/shares/abcdefgh2345/ws');
    expect(socketUrl('abcdefgh2345', { protocol: 'http:', host: 'localhost:8798' })).toBe('ws://localhost:8798/api/shares/abcdefgh2345/ws');
  });
});

describe('CLI fit', () => {
  it('scales the font down to fit, never up past 13 px, never below 4 px', () => {
    expect(fitFont(13, 1300, 650)).toBe(6.5);
    expect(fitFont(13, 400, 1000)).toBe(13);
    expect(fitFont(13, 5000, 100)).toBe(4);
  });
});

// ---- the whole page over a fake socket ------------------------------------------------------------

class FakeWS {
  static OPEN = 1;
  static last: FakeWS | null = null;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(public url: string) { FakeWS.last = this; }
  send(s: string) { this.sent.push(s); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  frame(f: unknown) { this.onmessage?.({ data: JSON.stringify(f) }); }
}

const xtermCalls = vi.hoisted(() => ({ resize: [] as [number, number][], created: [] as { cols: number; rows: number }[] }));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols: number; rows: number;
    options: Record<string, unknown> = {};
    buffer = { active: { viewportY: 0, baseY: 0 } };
    constructor(o: { cols: number; rows: number }) { this.cols = o.cols; this.rows = o.rows; xtermCalls.created.push({ cols: o.cols, rows: o.rows }); }
    open(el: HTMLElement) { const s = document.createElement('div'); s.className = 'xterm-screen'; el.appendChild(s); }
    write() {}
    reset() {}
    resize(c: number, r: number) { this.cols = c; this.rows = r; xtermCalls.resize.push([c, r]); }
    dispose() {}
    getSelectionPosition() { return undefined; }
  },
}));

describe('ShareApp', () => {
  beforeEach(() => {
    FakeWS.last = null;
    vi.stubGlobal('WebSocket', FakeWS);
    mockFetch((url) => (url.endsWith('/info') ? { status: 200, body: { exists: true, title: 'T' } } : { status: 200, body: { ok: true, name: 'Ana' } }));
  });

  async function connect(kind: 'pretty' | 'cli', mode: 'view' | 'interact' = 'interact') {
    const { ShareApp } = await import('./ShareApp');
    const view = render(<ShareApp id="abcdefgh2345" linkKey={TEST_KEY} />);
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    const ws = FakeWS.last!;
    act(() => {
      ws.open();
      ws.frame({ t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind, config: { mode, tools: [], expiresAt: null, title: 'T' }, hostOnline: true });
    });
    return { ws, view };
  }

  it('a CLI share takes the host size and never sends a resize', async () => {
    const { ws } = await connect('cli');
    act(() => { ws.frame({ t: 'snapshot', kind: 'cli', title: 'T', busy: false, data: btoa('hello'), cols: 120, rows: 40 }); });
    await waitFor(() => expect(xtermCalls.created.length).toBeGreaterThan(0));
    act(() => { ws.frame({ t: 'resize', cols: 100, rows: 30 }); });
    await waitFor(() => expect(xtermCalls.resize).toContainEqual([100, 30]));
    expect(xtermCalls.created.at(-1)).toEqual({ cols: 120, rows: 40 });
    // Window resizes change nothing on the host side.
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(xtermCalls.resize.every(([c, r]) => (c === 100 && r === 30) || (c === 120 && r === 40))).toBe(true);
    expect(ws.sent.map((s) => JSON.parse(s).t)).not.toContain('resize');
  });

  it('Pretty, interact: a prompt goes through Checking, Waiting for the owner, Sent; the composer text goes out as drafts', async () => {
    const { ws } = await connect('pretty');
    act(() => { ws.frame({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', seq: 1, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } } }] }); });
    expect(document.querySelector('[data-share-item="1"]')).toHaveTextContent('Hi');
    const box = screen.getByLabelText(/Message to/);
    fireEvent.change(box, { target: { value: 'please check' } });
    await waitFor(() => expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ t: 'draft', text: 'please check' }));
    fireEvent.keyDown(box, { key: 'Enter' });
    // A prompt and a draft are sealed on the way out (async): they leave in order.
    await waitFor(() => expect(ws.sent.map((s) => JSON.parse(s)).at(-1)).toEqual({ t: 'draft', text: '' }));
    expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ t: 'prompt', text: 'please check' });
    act(() => { ws.frame({ t: 'prompt-ack', pid: 'p1', text: 'please check' }); });
    expect(screen.getByText('Checking')).toBeInTheDocument();
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'waiting' }); });
    expect(screen.getByText('Waiting for the owner')).toBeInTheDocument();
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'sent' }); });
    expect(screen.getByText('Sent')).toBeInTheDocument();
  });

  it('interact: a message that waits can be edited or withdrawn; a sent one cannot', async () => {
    const { ws } = await connect('pretty');
    const box = screen.getByLabelText(/Message to/);
    fireEvent.change(box, { target: { value: 'first words' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    act(() => { ws.frame({ t: 'prompt-ack', pid: 'p1', text: 'first words' }); });
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull(); // still checking
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'waiting', reason: 'The owner will review it.' }); });
    expect(screen.queryByText('The owner will review it.')).toBeNull();
    expect(screen.getByTestId('share-prompt-line').textContent).toBe('Waiting for the owner·Edit·Withdraw');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const edit = screen.getByLabelText('Edit your message');
    expect(edit).toHaveValue('first words');
    fireEvent.change(edit, { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(edit, { target: { value: 'better words' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const sent = () => ws.sent.map((x) => JSON.parse(x));
    await waitFor(() => expect(sent()).toContainEqual({ t: 'edit-prompt', pid: 'p1', text: 'better words' }));
    expect(screen.queryByLabelText('Edit your message')).toBeNull();
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'checking', text: 'better words' }); });
    expect(screen.getByText('better words')).toBeInTheDocument();
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'queued', reason: 'It goes in when the thread finishes its turn.' }); });
    // One quiet line: the state, Edit and Withdraw. No icon, no colour, no default sentence.
    expect(screen.getByText('Next, after this turn')).toBeInTheDocument();
    expect(screen.queryByText('It goes in when the thread finishes its turn.')).toBeNull();
    const line = screen.getByTestId('share-prompt-line');
    expect(line.textContent).toBe('Next, after this turn·Edit·Withdraw');
    expect(line.querySelectorAll('svg')).toHaveLength(0);
    // Edit, then Cancel the edit: nothing is sent.
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(sent().filter((f) => f.t === 'edit-prompt')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    expect(sent()).toContainEqual({ t: 'cancel-prompt', pid: 'p1' });
    act(() => { ws.frame({ t: 'prompt-state', pid: 'p1', state: 'cancelled', reason: 'You cancelled it.' }); });
    expect(screen.getByText('Withdrawn')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('images: the attach button shows only when the room says images are on (Pretty); an image goes up, then the prompt names it', async () => {
    const { ws } = await connect('pretty');
    expect(screen.queryByRole('button', { name: 'Attach an image' })).toBeNull();
    act(() => { ws.frame({ t: 'images', on: true }); });
    const attach = screen.getByRole('button', { name: 'Attach an image' });
    expect(attach.querySelector('svg')).not.toBeNull(); // an icon, no text
    const upload = vi.fn(async () => ({ ok: true as const, imageId: 'b'.repeat(32) }));
    imagesMock.upload = upload;
    const input = screen.getByTestId('share-attach-input') as HTMLInputElement;
    expect(input.accept).toBe('image/png,image/jpeg');
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(4)], 'p.png', { type: 'image/png' })] } });
    const chip = await screen.findByTestId('share-attach-chip');
    expect(chip.querySelector('img')?.getAttribute('src')).toBe('blob:preview');
    // An image with no text can go.
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).not.toBeDisabled();
    fireEvent.click(send);
    await waitFor(() => expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ t: 'prompt', text: '', imageId: 'b'.repeat(32) }));
    expect(upload).toHaveBeenCalledWith('abcdefgh2345', imagesMock.blob);
    expect(screen.queryByTestId('share-attach-chip')).toBeNull();
    // My waiting message shows the image I sent.
    act(() => { ws.frame({ t: 'prompt-ack', pid: 'p1', text: '' }); });
    expect(screen.getByAltText('Your image')).toHaveAttribute('src', 'blob:preview');
  });

  it('images: a refused upload keeps the image attached and says why; Remove takes it off; images off hides the button', async () => {
    const { ws } = await connect('pretty');
    act(() => { ws.frame({ t: 'images', on: true }); });
    imagesMock.upload = vi.fn(async () => ({ ok: false as const, error: 'Too many images. Wait a few minutes.' }));
    fireEvent.change(screen.getByTestId('share-attach-input'), { target: { files: [new File([new Uint8Array(4)], 'p.png', { type: 'image/png' })] } });
    await screen.findByTestId('share-attach-chip');
    fireEvent.change(screen.getByLabelText(/Message to/), { target: { value: 'look' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Too many images. Wait a few minutes.')).toBeInTheDocument();
    expect(ws.sent.map((s) => JSON.parse(s).t)).not.toContain('prompt');
    expect(screen.getByTestId('share-attach-chip')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove the image' }));
    expect(screen.queryByTestId('share-attach-chip')).toBeNull();
    act(() => { ws.frame({ t: 'images', on: false }); });
    expect(screen.queryByRole('button', { name: 'Attach an image' })).toBeNull();
  });

  it('images: a CLI share never shows the attach button', async () => {
    const { ws } = await connect('cli');
    act(() => { ws.frame({ t: 'images', on: true }); });
    expect(screen.queryByRole('button', { name: 'Attach an image' })).toBeNull();
  });

  it('a newer tab replaces this one (4002): no reconnect, "Use here" reconnects', async () => {
    const { ws } = await connect('pretty');
    act(() => { ws.onclose?.({ code: 4002, reason: 'replaced' }); });
    expect(screen.getByText('This share is open in another tab.')).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 30));
    expect(FakeWS.last).toBe(ws); // no reconnect by itself
    fireEvent.click(screen.getByRole('button', { name: 'Use here' }));
    await waitFor(() => expect(FakeWS.last).not.toBe(ws));
  });

  describe('pointers: desktop only (owner 2026-12-02: "phone never shows pointer")', () => {
    const screenIs = (fine: boolean, width: number) => vi.stubGlobal('matchMedia', (q: string) => ({
      matches: (!q.includes('pointer: fine') || fine) && (!q.includes('min-width: 601px') || width >= 601),
      media: q, addEventListener() {}, removeEventListener() {},
    }));
    const snap = { t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', seq: 1, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } } }] };
    const owner = { t: 'presence', who: { id: 'owner', name: 'David', color: '#0090ff' }, cursor: { item: '99999', fx: 0, fy: 0 }, sel: null };

    it('a desktop with a mouse draws the other people', async () => {
      screenIs(true, 1280);
      const { ws } = await connect('pretty', 'view');
      act(() => { ws.frame(snap); ws.frame(owner); });
      expect(document.querySelector('.presence-layer')).not.toBeNull();
    });

    it('a touch screen draws no pointer, no highlight and no edge marker', async () => {
      screenIs(false, 1280);
      const { ws } = await connect('pretty', 'view');
      act(() => { ws.frame(snap); ws.frame(owner); });
      expect(document.querySelector('.presence-layer')).toBeNull();
      expect(document.querySelector('[data-presence-edge]')).toBeNull();
    });

    it('a phone width draws none either, even with a fine pointer', async () => {
      screenIs(true, 390);
      const { ws } = await connect('pretty', 'view');
      act(() => { ws.frame(snap); ws.frame(owner); });
      expect(document.querySelector('.presence-layer')).toBeNull();
      expect(document.querySelector('[data-presence-edge]')).toBeNull();
    });
  });

  // The page width: a phone (600 px and less) keeps the three tabs; wider shows a right column.
  const widthIs = (width: number) => {
    vi.stubGlobal('innerWidth', width);
    vi.stubGlobal('matchMedia', (q: string) => {
      const max = /max-width:\s*(\d+)px/.exec(q); const min = /min-width:\s*(\d+)px/.exec(q);
      return { matches: (!max || width <= Number(max[1])) && (!min || width >= Number(min[1])) && !q.includes('pointer: fine'), media: q, addEventListener() {}, removeEventListener() {} };
    });
  };
  const tabsCfg = (tabs: string[]) => ({ mode: 'view', tools: [], expiresAt: null, title: 'T', tabs });
  const withTabs = (ws: FakeWS, on: string[]) => act(() => {
    ws.frame({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', seq: 1, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } } }] });
    ws.frame({ t: 'config', config: tabsCfg(on) });
    ws.frame({ t: 'tabs', tabs: [{ id: 'previews:inbox', label: 'Inbox', icon: 'tray' }, { id: 'files', label: 'Files', icon: 'folder' }] });
    if (on.includes('previews:inbox')) ws.frame({ t: 'tab', tab: 'previews:inbox', cards: [{ id: 'c1', title: 'Run the tests', kind: 'command', at: '2026-12-02T10:00:00.000Z', body: ['npm test'] }] });
  });

  describe('desktop: the thread in the middle, Inbox and Files in a right column (owner, 2026-12-02)', () => {
    it('both on: no tabs; the thread shows; the column has a switch; Inbox rows are the compact Inbox', async () => {
      widthIs(1280);
      const { ws } = await connect('pretty', 'view');
      withTabs(ws, ['previews:inbox', 'files']);
      expect(screen.queryByRole('tablist')).toBeNull();
      const side = screen.getByRole('complementary');
      expect(document.querySelector('.share-main--hidden')).toBeNull();
      expect(document.querySelector('[data-share-item="1"]')).not.toBeNull();
      expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['Inbox1', 'Files']);
      expect(side.querySelector('[data-testid="inbox-row"][data-item="c1"]')).not.toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: /Files/ }));
      await waitFor(() => expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ t: 'files', rid: expect.any(String), op: 'list', path: '' }));
    });

    it('only Inbox on: the column shows it with no switch', async () => {
      widthIs(1280);
      const { ws } = await connect('pretty', 'view');
      withTabs(ws, ['previews:inbox']);
      expect(screen.getByRole('complementary')).toBeInTheDocument();
      expect(screen.queryByRole('radio')).toBeNull();
      expect(screen.getByText('Run the tests')).toBeInTheDocument();
    });

    it('neither on: no column; the thread takes the width', async () => {
      widthIs(1280);
      const { ws } = await connect('pretty', 'view');
      withTabs(ws, []);
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(screen.queryByRole('tablist')).toBeNull();
    });
  });

  it('share tabs: the owner turns Inbox on, a viewer opens it; off sends the viewer back to the thread at once', async () => {
    widthIs(390);
    const { ws } = await connect('pretty', 'view');
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
    const cfg = (tabs: string[]) => ({ mode: 'view', tools: [], expiresAt: null, title: 'T', tabs });
    act(() => {
      ws.frame({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', seq: 1, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } } }] });
      ws.frame({ t: 'config', config: cfg(['previews:inbox', 'files']) });
      ws.frame({ t: 'tabs', tabs: [{ id: 'previews:inbox', label: 'Inbox', icon: 'tray' }, { id: 'files', label: 'Files', icon: 'folder' }] });
      ws.frame({ t: 'tab', tab: 'previews:inbox', cards: [{ id: 'c1', title: 'Run the tests', kind: 'command', at: '2026-12-02T10:00:00.000Z', body: ['npm test'] }] });
    });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Thread', 'Inbox1', 'Files']);
    expect(screen.queryByRole('complementary')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Inbox/ }));
    expect(screen.getByText('Run the tests')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="inbox-row"][data-item="c1"]')).not.toBeNull();
    // The transcript stays mounted under the tab.
    expect(document.querySelector('[data-share-item="1"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Files/ }));
    await waitFor(() => expect(ws.sent.map((s) => JSON.parse(s))).toContainEqual({ t: 'files', rid: expect.any(String), op: 'list', path: '' }));
    act(() => { ws.frame({ t: 'config', config: cfg(['previews:inbox']) }); });
    expect(screen.queryByRole('tab', { name: /Files/ })).toBeNull();
    expect(screen.getByRole('tab', { name: 'Thread' })).toHaveAttribute('aria-selected', 'true');
    act(() => { ws.frame({ t: 'config', config: cfg([]) }); });
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByText('Run the tests')).toBeNull();
  });

  it('Fable M3: lost updates: the page says so and reconnects (the room sends its snapshot again)', async () => {
    const { ws } = await connect('pretty', 'view');
    act(() => { ws.frame({ t: 'test-lost' }); });
    await waitFor(() => expect(screen.getByText('Some updates were lost. Reloading…')).toBeInTheDocument());
    await waitFor(() => expect(FakeWS.last).not.toBe(ws), { timeout: 4000 });
    const ws2 = FakeWS.last!;
    act(() => {
      ws2.open();
      ws2.frame({ t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind: 'pretty', config: { mode: 'view', tools: [], expiresAt: null, title: 'T' }, hostOnline: true });
    });
    expect(screen.queryByText('Some updates were lost. Reloading…')).toBeNull();
  });

  it('view only: no composer, no drafts; offline banner; ended screen', async () => {
    const { ws } = await connect('pretty', 'view');
    expect(screen.queryByLabelText(/Message to/)).toBeNull();
    expect(screen.getAllByText('View only').length).toBeGreaterThan(0);
    act(() => { ws.frame({ t: 'presence', who: { id: 'owner', name: 'Owner', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null }); });
    act(() => { ws.frame({ t: 'host', online: false }); });
    // The owner's name comes from the sealed meta only (Fable M1).
    expect(screen.getByText('The owner is offline. The thread resumes when their Mac is back.')).toBeInTheDocument();
    act(() => { ws.frame({ t: 'meta', title: 'T', ownerName: 'David' }); });
    expect(screen.getByText('David is offline. The thread resumes when their Mac is back.')).toBeInTheDocument();
    act(() => { ws.frame({ t: 'ended', reason: 'expired' }); });
    expect(screen.getByText('This share has ended or does not exist')).toBeInTheDocument();
    expect(ws.sent.map((s) => JSON.parse(s).t)).not.toContain('draft');
  });

  it('Fable L7: when the share ends, the tab forgets its key and PIN', async () => {
    const { ws } = await connect('pretty', 'view');
    expect(sessionStorage.getItem('lookwith:pin:abcdefgh2345')).not.toBeNull();
    act(() => { ws.frame({ t: 'ended', reason: 'revoked' }); });
    expect(screen.getByText('This share has ended or does not exist')).toBeInTheDocument();
    expect(sessionStorage.getItem('lookwith:pin:abcdefgh2345')).toBeNull();
    expect(sessionStorage.getItem('lookwith:key:abcdefgh2345')).toBeNull();
  });
});

describe('human messages (PersonBubble)', () => {
  const u = (seq: number, text: string, viewerName?: string) => ({
    id: String(seq), seq, kind: 'event', at: 0,
    payload: { type: 'user', ...(viewerName ? { meta: { source: 'viewer', viewerName } } : {}), message: { content: viewerName ? `[Shared viewer ${viewerName}] ${text}` : text } },
  });

  it('my own message is the plain user bubble with no name; another person gets a tinted bubble under their name in their colour', () => {
    const { container } = render(<>
      <PersonBubble text="mine" own />
      <PersonBubble text="theirs" from={{ name: 'Mia Ross', color: '#ff8800' }} />
    </>);
    const [own, other] = Array.from(container.querySelectorAll('.person-msg'));
    expect(own.querySelector('.person-bubble--own')).not.toBeNull();
    expect(own.querySelector('.person-msg__from')).toBeNull();
    expect(other.querySelector('.person-bubble--own')).toBeNull();
    const from = other.querySelector<HTMLElement>('.person-msg__from')!;
    expect(from.textContent).toBe('MRMia Ross');
    expect(from.style.color).toBe('rgb(255, 136, 0)');
  });

  it('PrettyView asks senderOf: the owner (null) and other viewers are other people, my own echo is mine', () => {
    const senderOf = (n: string | null) => (n === 'Ana' ? null : { name: n ?? 'David', color: '#0090ff' });
    // The transcript is the owner's own timeline (viewer parity): my echo is the owner's user bubble,
    // the owner and other viewers get the owner's person bubble (ViewerBubble) under their name.
    render(<PrettyView items={[u(1, 'from the owner'), u(2, 'from me', 'Ana'), u(3, 'from Bo', 'Bo')]} busy={false} senderOf={senderOf} />);
    expect(screen.getAllByTestId('user-bubble').map((b) => b.textContent)).toEqual(['from me']);
    const senders = screen.getAllByTestId('viewer-sender');
    // A name row on every message (owner 2026-12-02): "You" above my own.
    expect(senders.map((s) => s.textContent)).toEqual(['DDavid', 'YYou', 'BBo']);
    expect(screen.getAllByTestId('viewer-bubble').map((b) => b.textContent)).toEqual(['from the owner', 'from Bo']); // the prefix is gone
  });

  it('a name is plain text, never markup', () => {
    const { container } = render(<PersonBubble text="<b>x</b>" from={{ name: '<img src=x>', color: '#123456' }} />);
    expect(container.querySelector('img, b')).toBeNull();
  });
});
