// The owner's presence layer (share a thread live, 2026-12-01): on a desktop, while the thread has a
// live link, the owner sees each viewer's pointer and highlight (both links), and sends their own.
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useShares } from '../../stores/shares';
import { useViewing } from '../../stores/viewing';
import { sharesFixture } from '../../test/shareFixture';
import { setShareSocketFactory, type ShareSocketLike } from '../../api/share-socket';
import { colorFor } from '../../share/protocol';
import type { CellGrid } from '../../share/presence';
import { OwnerPresence, OwnerPresenceInParent, peersReducer, NO_PEERS } from './OwnerPresence';

type FakeWs = ShareSocketLike & { sent: string[]; url: string };
let sockets: FakeWs[] = [];
function fakeWs(url: string) {
  const ws = { url, sent: [] as string[], onopen: null, onclose: null, onmessage: null, send(d: string) { ws.sent.push(d); }, close() {} } as FakeWs;
  sockets.push(ws);
  queueMicrotask(() => ws.onopen?.());
  return ws;
}
const frame = (f: unknown) => act(() => { sockets[0].onmessage?.({ data: JSON.stringify(f) }); });
const sentPresence = () => (sockets[0]?.sent ?? []).map((d) => JSON.parse(d)).filter((f) => f.t === 'presence');

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return {}; } } as DOMRect;
}
function box(el: Element, r: DOMRect) { (el as HTMLElement).getBoundingClientRect = () => r; }

/** The owner's chat: item 12 at (0,0) 400x100, item 13 at (0,120) 400x100. */
function chatDom() {
  const c = document.createElement('div');
  c.innerHTML = '<div data-share-item="12"><p>First message</p></div><div data-share-item="13 14"><p>Second</p></div>';
  document.body.appendChild(c);
  box(c, rect(0, 0, 400, 600));
  const [a, b] = Array.from(c.querySelectorAll('[data-share-item]'));
  box(a, rect(0, 0, 400, 100));
  box(b, rect(0, 120, 400, 100));
  return c;
}

let desktop = true;
let finePointer = true;
function media() {
  window.matchMedia = ((q: string) => ({
    matches: q.includes('pointer: fine') ? finePointer : q.includes('max-width') ? !desktop : false,
    addEventListener() {}, removeEventListener() {},
  })) as never;
}
let focused = true;

beforeEach(() => {
  sockets = [];
  desktop = true; finePointer = true; focused = true;
  media();
  document.hasFocus = () => focused;
  useViewing.setState({ id: 't1' });
  setShareSocketFactory(fakeWs);
  useShares.setState({ live: { t1: sharesFixture({ view: { viewers: [{ vid: 'v1', name: 'Ana' }] }, interact: { viewers: [{ vid: 'v2', name: 'Bo' }] } }) }, started: true });
});
afterEach(() => {
  useViewing.setState({ id: null }); setShareSocketFactory(null); useShares.setState({ live: {}, started: false });
  document.body.innerHTML = ''; vi.useRealTimers();
});

const ana = { id: 'v1', name: 'Ana', color: '#000000' };
const bo = { id: 'v2', name: 'Bo', color: '#000000' };
const opened = () => act(async () => { await Promise.resolve(); });

describe('peersReducer', () => {
  it('a presence frame adds the viewer with the colour of their id; null and null removes them', () => {
    let s = peersReducer(NO_PEERS, { t: 'presence', who: ana, cursor: { item: '12', fx: 0.5, fy: 0.5 }, sel: null, mode: 'view' }, 1);
    expect(s.v1.who).toEqual({ id: 'v1', name: 'Ana', color: colorFor('v1') });
    expect(s.v1.at).toBe(1);
    s = peersReducer(s, { t: 'presence', who: ana, cursor: null, sel: null, mode: 'view' }, 2);
    expect(s.v1).toBeUndefined();
  });

  it('a viewers frame of one link drops that link\'s people who left, and keeps the other link\'s', () => {
    let s = peersReducer(NO_PEERS, { t: 'presence', who: ana, cursor: { item: '12', fx: 0, fy: 0 }, sel: null, mode: 'view' }, 1);
    s = peersReducer(s, { t: 'presence', who: bo, cursor: { item: '12', fx: 0, fy: 0 }, sel: null, mode: 'interact' }, 1);
    s = peersReducer(s, { t: 'viewers', list: [], mode: 'view' }, 2);
    expect(Object.keys(s)).toEqual(['v2']);
  });

  it('drops malformed frames, the owner, and frames that are not presence', () => {
    expect(peersReducer(NO_PEERS, { t: 'presence', who: { id: '' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null }, 1)).toBe(NO_PEERS);
    expect(peersReducer(NO_PEERS, { t: 'presence', who: { id: 'owner', name: 'Me' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null }, 1)).toBe(NO_PEERS);
    expect(peersReducer(NO_PEERS, { t: 'draft', who: ana, text: 'x' }, 1)).toBe(NO_PEERS);
  });
});

describe('OwnerPresence, Pretty', () => {
  it('draws a viewer pointer with the name under it at the item, and removes it on cursor null', async () => {
    const c = chatDom();
    const { container } = render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    frame({ t: 'presence', who: ana, cursor: { item: '12', fx: 0.5, fy: 0.5 }, sel: null, mode: 'view', shareId: 'abcdefghjkmn' });
    const ptr = container.querySelector('[data-presence-peer="v1"]') as HTMLElement;
    expect(ptr).toBeTruthy();
    expect(ptr.textContent).toBe('Ana');
    expect(ptr.style.transform).toBe('translate(200px, 50px)');
    expect(ptr.querySelector('path')?.getAttribute('fill')).toBe(colorFor('v1'));
    frame({ t: 'presence', who: ana, cursor: null, sel: null, mode: 'view' });
    expect(container.querySelector('[data-presence-peer="v1"]')).toBeNull();
  });

  it('a pointer on an item the owner draws inside a list of ids lands on it', async () => {
    const c = chatDom();
    const { container } = render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    frame({ t: 'presence', who: bo, cursor: { item: '14', fx: 0.25, fy: 0.5 }, sel: null, mode: 'interact' });
    expect((container.querySelector('[data-presence-peer="v2"]') as HTMLElement).style.transform).toBe('translate(100px, 170px)');
  });

  it('shows the viewers of both links at once, and drops one who leaves their room', async () => {
    const c = chatDom();
    const { container } = render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    frame({ t: 'presence', who: ana, cursor: { item: '12', fx: 0.1, fy: 0.1 }, sel: null, mode: 'view' });
    frame({ t: 'presence', who: bo, cursor: { item: '13', fx: 0.9, fy: 0.9 }, sel: null, mode: 'interact' });
    expect(Array.from(container.querySelectorAll('[data-presence-peer]')).map((e) => e.getAttribute('data-presence-peer')).sort()).toEqual(['v1', 'v2']);
    frame({ t: 'viewers', list: [], mode: 'interact' });
    expect(Array.from(container.querySelectorAll('[data-presence-peer]')).map((e) => e.getAttribute('data-presence-peer'))).toEqual(['v1']);
  });

  it('sends the owner pointer while live, here and focused; on blur sends null and then stops', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const c = chatDom();
    render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 25 }));
    expect(sentPresence().at(-1)).toEqual({ t: 'presence', cursor: { item: '12', fx: 0.25, fy: 0.25 }, sel: null });
    // At most 20 a second.
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 200, clientY: 25 }));
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 300, clientY: 25 }));
    expect(sentPresence()).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(60); });
    expect(sentPresence()).toHaveLength(2);
    // The window loses focus: one clear, then nothing.
    focused = false;
    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(sentPresence().at(-1)).toEqual({ t: 'presence', cursor: null, sel: null });
    const n = sentPresence().length;
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 150 }));
    act(() => { vi.advanceTimersByTime(100); });
    expect(sentPresence()).toHaveLength(n);
    // Back: it sends again.
    focused = true;
    act(() => { window.dispatchEvent(new Event('focus')); });
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 150 }));
    expect(sentPresence().at(-1)).toEqual({ t: 'presence', cursor: { item: '13', fx: 0.25, fy: 0.3 }, sel: null });
  });

  it('the owner on another thread sends nothing', async () => {
    const c = chatDom();
    useViewing.setState({ id: 't2' });
    render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 25 }));
    expect(sentPresence()).toEqual([]);
  });

  it('a thread with no live share opens no socket, draws nothing and sends nothing', async () => {
    useShares.setState({ live: {}, started: true });
    const c = chatDom();
    const { container } = render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
    await opened();
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 25 }));
    expect(sockets).toHaveLength(0);
    expect(container.querySelector('.presence-layer')).toBeNull();
  });

  it('on a phone (no fine pointer, or a narrow screen) nothing mounts and nothing is sent', async () => {
    for (const phone of [{ d: true, f: false }, { d: false, f: true }]) {
      desktop = phone.d; finePointer = phone.f; media();
      const c = chatDom();
      const { container, unmount } = render(<OwnerPresence terminalId="t1" kind="pretty" container={c} />);
      await opened();
      if (sockets[0]) frame({ t: 'presence', who: ana, cursor: { item: '12', fx: 0.5, fy: 0.5 }, sel: null, mode: 'view' });
      c.dispatchEvent(new MouseEvent('mousemove', { clientX: 100, clientY: 25 }));
      expect(container.querySelector('.presence-layer')).toBeNull();
      expect(sentPresence()).toEqual([]);
      unmount();
      sockets = [];
    }
  });
});

describe('OwnerPresenceInParent', () => {
  // The chat's viewport is a function component that takes no ref on React 18: the layer finds its
  // container as the parent element of its own marker.
  it('uses the element it is rendered in as the container', async () => {
    const { getByTestId } = render(
      <div data-testid="vp"><div data-share-item="12"><p>First message</p></div><OwnerPresenceInParent terminalId="t1" kind="pretty" /></div>,
    );
    const vp = getByTestId('vp');
    box(vp, rect(0, 0, 400, 600));
    box(vp.querySelector('[data-share-item]')!, rect(0, 0, 400, 100));
    await opened();
    frame({ t: 'presence', who: ana, cursor: { item: '12', fx: 0.5, fy: 0.5 }, sel: null, mode: 'view' });
    const ptr = vp.querySelector('[data-presence-peer="v1"]') as HTMLElement;
    expect(ptr.closest('.presence-layer')?.parentElement).toBe(vp);
    expect(ptr.style.transform).toBe('translate(200px, 50px)');
  });
});

describe('OwnerPresence, CLI', () => {
  // 80x24 cells of 8x16 drawn at (10, 20); at the live screen (viewportY = baseY).
  const term = (): CellGrid & { onSelectionChange: () => { dispose(): void } } => ({
    cols: 80, rows: 24, buffer: { active: { viewportY: 100, baseY: 100 } }, getSelectionPosition: () => undefined,
    onSelectionChange: () => ({ dispose() {} }),
  });
  function termDom() {
    const c = document.createElement('div');
    const screen = document.createElement('div');
    screen.className = 'xterm-screen';
    c.appendChild(screen);
    document.body.appendChild(c);
    box(c, rect(0, 0, 800, 600));
    box(screen, rect(10, 20, 640, 384));
    return c;
  }

  it('draws a viewer pointer at their cell, and sends the owner cell', async () => {
    const c = termDom();
    const t = term();
    const { container } = render(<OwnerPresence terminalId="t1" kind="cli" container={c} term={t} />);
    await opened();
    frame({ t: 'presence', who: ana, cursor: { col: 5, row: 3 }, sel: null, mode: 'view' });
    expect((container.querySelector('[data-presence-peer="v1"]') as HTMLElement).style.transform).toBe(`translate(${10 + 40 + 4}px, ${20 + 48 + 8}px)`);
    c.dispatchEvent(new MouseEvent('mousemove', { clientX: 10 + 8 * 2 + 1, clientY: 20 + 16 * 4 + 1 }));
    expect(sentPresence().at(-1)).toEqual({ t: 'presence', cursor: { col: 2, row: 4 }, sel: null });
  });
});
