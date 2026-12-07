// The viewer's settings menu (owner 2026-12-02): a gear right of the people circles in the share bar. Three
// switches, all off by default: follow the owner's scroll, hide other cursors, don't show my cursor.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { SettingsMenu } from './SettingsMenu';
import { HIDE_CURSORS_KEY, HIDE_MY_CURSOR_KEY, loadFlag, saveFlag, useViewerFlag } from './viewerSettings';
import { FOLLOW_KEY } from '../follow/scroll';
import { useFollowSetting } from '../follow/FollowToggle';

// The page's end-to-end layer is tested in e2e.test.ts and useShareSocket.test.tsx (with the real seals): here the
// frames pass as they are, so these tests stay about the page. The tab has the link's key and the PIN it joined with.
vi.mock('../e2e', () => ({
  PageSeal: { create: async () => ({ vid: null, failedOpens: 0, plainFrame: (f: unknown) => f, openRoom: async (f: unknown) => f, sealViewer: async (f: unknown) => f, sealImage: async (b: Uint8Array) => b }) },
}));
const TEST_KEY = 'A'.repeat(43);
beforeEach(() => { sessionStorage.setItem('lookwith:pin:abcdefgh2345', 'K7Q2M4XP'); });


// A still pointer in jsdom has no layout to anchor to: every point is item 1.
vi.mock('../presence/anchors', async (orig) => ({
  ...(await orig<typeof import('../presence/anchors')>()),
  anchorFromPoint: (_c: HTMLElement, x: number) => ({ item: '1', fx: Math.min(1, x / 1000), fy: 0 }),
}));

beforeEach(() => { try { localStorage.clear(); } catch { /* none */ } });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); document.body.innerHTML = ''; });

/** The menu wired to the real stored settings, as ShareApp does. */
function Harness({ followAvailable = true, ownerName = 'David Webber' }: { followAvailable?: boolean; ownerName?: string | null }) {
  const [follow, setFollow] = useFollowSetting();
  const [hideOthers, setHideOthers] = useViewerFlag(HIDE_CURSORS_KEY);
  const [hideMine, setHideMine] = useViewerFlag(HIDE_MY_CURSOR_KEY);
  const [, force] = useState(0);
  return (
    <div>
      <button type="button" onClick={() => force((n) => n + 1)}>outside</button>
      <SettingsMenu ownerName={ownerName} followAvailable={followAvailable}
        follow={follow} onFollow={setFollow} hideOthers={hideOthers} onHideOthers={setHideOthers} hideMine={hideMine} onHideMine={setHideMine} />
    </div>
  );
}

const gear = () => screen.getByRole('button', { name: 'Settings' });
const sw = (name: string | RegExp) => screen.getByRole('switch', { name });

describe('the stored settings', () => {
  it('are off by default and each one persists on its own key', () => {
    expect(loadFlag(HIDE_CURSORS_KEY)).toBe(false);
    expect(loadFlag(HIDE_MY_CURSOR_KEY)).toBe(false);
    saveFlag(HIDE_CURSORS_KEY, true);
    expect(localStorage.getItem('lookwith.hide-cursors')).toBe('1');
    expect(loadFlag(HIDE_MY_CURSOR_KEY)).toBe(false);
    saveFlag(HIDE_MY_CURSOR_KEY, true);
    expect(localStorage.getItem('lookwith.hide-my-cursor')).toBe('1');
    saveFlag(HIDE_CURSORS_KEY, false);
    expect(localStorage.getItem('lookwith.hide-cursors')).toBeNull();
  });

  it('survive storage that throws', () => {
    const get = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    expect(loadFlag(HIDE_CURSORS_KEY)).toBe(false);
    expect(() => saveFlag(HIDE_CURSORS_KEY, true)).not.toThrow();
    get.mockRestore(); set.mockRestore();
  });
});

describe('the settings menu', () => {
  it('a gear named Settings; closed at first; three switches, all off', () => {
    render(<Harness />);
    expect(gear()).toHaveAttribute('aria-expanded', 'false');
    expect(gear().querySelector('svg')).not.toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(gear());
    expect(gear()).toHaveAttribute('aria-expanded', 'true');
    const all = screen.getAllByRole('switch');
    expect(all.map((s) => s.textContent)).toEqual(["Follow David's scroll", 'Hide other cursors', "Don't show my cursor"]);
    for (const s of all) expect(s).toHaveAttribute('aria-checked', 'false');
  });

  it('each switch persists and is still on after a reload', () => {
    const first = render(<Harness />);
    fireEvent.click(gear());
    fireEvent.click(sw(/Follow/));
    fireEvent.click(sw('Hide other cursors'));
    fireEvent.click(sw("Don't show my cursor"));
    expect(localStorage.getItem(FOLLOW_KEY)).toBe('1');
    expect(localStorage.getItem('lookwith.follow-scroll')).toBe('1');
    expect(localStorage.getItem('lookwith.hide-cursors')).toBe('1');
    expect(localStorage.getItem('lookwith.hide-my-cursor')).toBe('1');
    first.unmount();
    render(<Harness />);
    fireEvent.click(gear());
    for (const s of screen.getAllByRole('switch')) expect(s).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(sw('Hide other cursors'));
    expect(localStorage.getItem('lookwith.hide-cursors')).toBeNull();
  });

  it('closes on a click outside and on Escape (focus back on the gear)', () => {
    render(<Harness />);
    fireEvent.click(gear());
    fireEvent.pointerDown(screen.getByRole('button', { name: 'outside' }));
    expect(screen.queryByRole('switch')).toBeNull();
    fireEvent.click(gear());
    fireEvent.pointerDown(sw('Hide other cursors')); // inside: stays open
    expect(screen.getAllByRole('switch')).toHaveLength(3);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('switch')).toBeNull();
    expect(document.activeElement).toBe(gear());
  });

  it('keyboard: opening focuses the first switch; arrows move; Space toggles', () => {
    render(<Harness />);
    gear().focus();
    fireEvent.click(gear());
    expect(document.activeElement).toBe(sw(/Follow/));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(sw('Hide other cursors'));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' }); // wraps
    expect(document.activeElement).toBe(sw(/Follow/));
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(sw("Don't show my cursor"));
    // A switch is a button: Space and Enter press it.
    expect(document.activeElement!.tagName).toBe('BUTTON');
  });

  it("the follow switch: the owner's first name, or a plain label without one", () => {
    render(<Harness ownerName={null} />);
    fireEvent.click(gear());
    expect(sw("Follow the owner's scroll")).toBeInTheDocument();
  });

  it('a CLI share: the follow switch is disabled with a short reason', () => {
    render(<Harness followAvailable={false} />);
    fireEvent.click(gear());
    const f = sw(/Follow/);
    expect(f).toBeDisabled();
    expect(screen.getByText('Chat threads only.')).toBeInTheDocument();
    fireEvent.click(f);
    expect(localStorage.getItem(FOLLOW_KEY)).toBeNull();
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

describe('ShareApp: the settings at work', () => {
  const snap = { t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', seq: 1, payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'Hi' }] } } }] };
  const owner = { t: 'presence', who: { id: 'owner', name: 'David', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null };

  beforeEach(() => {
    FakeWS.last = null;
    vi.stubGlobal('WebSocket', FakeWS);
    // A desktop with a mouse: pointers are drawn and sent.
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: !q.includes('max-width') && !q.includes('reduce'), media: q, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({ ok: true, status: 200, json: async () => (url.endsWith('/info') ? { exists: true, title: 'T' } : { ok: true, name: 'Ana' }) })));
  });

  async function connect(kind: 'pretty' | 'cli' = 'pretty') {
    const { ShareApp } = await import('../ShareApp');
    render(<ShareApp id="abcdefgh2345" linkKey={TEST_KEY} />);
    await waitFor(() => expect(FakeWS.last).not.toBeNull());
    const ws = FakeWS.last!;
    act(() => {
      ws.open();
      ws.frame({ t: 'hello', vid: 'v1', name: 'Ana', color: '#e5484d', kind, config: { mode: 'view', tools: [], expiresAt: null, title: 'T' }, hostOnline: true });
      if (kind === 'pretty') ws.frame(snap);
    });
    return ws;
  }
  const presenceSent = (ws: FakeWS) => ws.sent.map((s) => JSON.parse(s)).filter((f) => f.t === 'presence');

  it('the gear sits right of the people circles; the old follow checkbox is gone', async () => {
    await connect();
    const bar = screen.getByRole('region', { name: 'People on this share' });
    const people = bar.querySelector('[data-testid="share-bar-people"]')!;
    expect(people.nextElementSibling?.contains(gear())).toBe(true);
    expect(bar.querySelector('input[type="checkbox"]')).toBeNull();
  });

  it('Hide other cursors: the pointer layer goes, and comes back when off', async () => {
    const ws = await connect();
    act(() => { ws.frame(owner); });
    expect(document.querySelector('.presence-layer')).not.toBeNull();
    fireEvent.click(gear());
    fireEvent.click(sw('Hide other cursors'));
    expect(document.querySelector('.presence-layer')).toBeNull();
    expect(document.querySelector('[data-presence-edge]')).toBeNull();
    fireEvent.click(sw('Hide other cursors'));
    expect(document.querySelector('.presence-layer')).not.toBeNull();
  });

  it("Don't show my cursor: one clear goes out at once, then no pointer is sent; off sends again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const ws = await connect();
    const item = () => document.querySelector('[data-share-item="1"]')!;
    fireEvent.mouseMove(item(), { clientX: 100, clientY: 10 });
    act(() => { vi.advanceTimersByTime(100); });
    expect(presenceSent(ws).at(-1)).toEqual({ t: 'presence', cursor: { item: '1', fx: 0.1, fy: 0 }, sel: null });
    fireEvent.click(gear());
    const before = presenceSent(ws).length;
    fireEvent.click(sw("Don't show my cursor"));
    expect(presenceSent(ws).slice(before)).toEqual([{ t: 'presence', cursor: null, sel: null }]);
    fireEvent.mouseMove(item(), { clientX: 300, clientY: 10 });
    act(() => { vi.advanceTimersByTime(500); });
    expect(presenceSent(ws)).toHaveLength(before + 1);
    fireEvent.click(sw("Don't show my cursor"));
    fireEvent.mouseMove(item(), { clientX: 400, clientY: 10 });
    act(() => { vi.advanceTimersByTime(100); });
    expect(presenceSent(ws).at(-1)).toEqual({ t: 'presence', cursor: { item: '1', fx: 0.4, fy: 0 }, sel: null });
  });

  it("Don't show my cursor, stored from before: nothing is sent at all", async () => {
    localStorage.setItem('lookwith.hide-my-cursor', '1');
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const ws = await connect();
    fireEvent.mouseMove(document.querySelector('[data-share-item="1"]')!, { clientX: 100, clientY: 10 });
    act(() => { vi.advanceTimersByTime(200); });
    expect(presenceSent(ws)).toEqual([]);
  });

  it('the follow switch drives following: on, the view goes where the owner scrolls', async () => {
    const ws = await connect();
    fireEvent.click(gear());
    fireEvent.click(sw(/Follow/));
    expect(localStorage.getItem(FOLLOW_KEY)).toBe('1');
    expect(sw(/Follow/)).toHaveAttribute('aria-checked', 'true');
    // The owner's position arrives; a wheel turn of mine detaches, with the quiet line.
    act(() => { ws.frame({ t: 'scroll', item: '1', fy: 0, bottom: false }); });
    fireEvent.wheel(document.querySelector('.share-scroll')!, { deltaY: 40 });
    await waitFor(() => expect(screen.getByText(/Stopped following/)).toBeInTheDocument());
    expect(sw(/Follow/)).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Follow again' }));
    expect(sw(/Follow/)).toHaveAttribute('aria-checked', 'true');
  });

  it('a CLI share: the follow switch is disabled', async () => {
    await connect('cli');
    fireEvent.click(gear());
    expect(sw(/Follow/)).toBeDisabled();
  });
});
