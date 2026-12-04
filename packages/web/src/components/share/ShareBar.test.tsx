import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { useShares } from '../../stores/shares';
import { useTabs } from '../../stores/tabs';
import { useViewing } from '../../stores/viewing';
import { sharesFixture } from '../../test/shareFixture';
import { setShareSocketFactory, type ShareSocketLike } from '../../api/share-socket';
import { DRAFT_STALE_MS } from './liveDrafts';
import { BAR_SIDE, ShareBar, VIEWER_TURN_NOTICE } from './ShareBar';
import { colorFor } from '../../share/protocol';

let sockets: (ShareSocketLike & { sent: string[]; url: string })[] = [];
function fakeWs(url: string) {
  const ws = { url, sent: [] as string[], onopen: null, onclose: null, onmessage: null, send(d: string) { ws.sent.push(d); }, close() {} } as ShareSocketLike & { sent: string[]; url: string };
  sockets.push(ws);
  queueMicrotask(() => ws.onopen?.());
  return ws;
}
const frame = (f: unknown) => act(() => { sockets[0].onmessage?.({ data: JSON.stringify(f) }); });
const sentDrafts = () => sockets[0].sent.map((d) => JSON.parse(d)).filter((f) => f.t === 'draft').map((f) => f.text);

beforeEach(() => {
  sockets = [];
  useViewing.setState({ id: 't1' });
  setShareSocketFactory(fakeWs);
  useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', config: {} } as unknown as Terminal] } } as never);
  useShares.setState({ live: { t1: sharesFixture({ interact: { id: 'abcdefghjkmn', viewers: [{ vid: 'a', name: 'Ann Lee' }, { vid: 'b', name: 'Bo' }] } }) }, started: true });
});
afterEach(() => { useViewing.setState({ id: null }); setShareSocketFactory(null); useShares.setState({ live: {}, started: false }); localStorage.clear(); vi.useRealTimers(); });

describe('ShareBar', () => {
  it('shows nothing without a live share', () => {
    const { container } = render(<ShareBar terminalId="t2" />);
    expect(container.textContent).toBe('');
  });

  it('lists the owner and each viewer, the mode and Live, and opens the share socket of the thread', async () => {
    render(<ShareBar terminalId="t1" />);
    const people = screen.getAllByTestId('share-bar-person');
    // Viewers in join order, You last.
    expect(people.map((p) => p.dataset.person)).toEqual(['a', 'b', 'owner']);
    expect(people.map((p) => p.textContent)).toEqual(['AL', 'B', 'You']);
    expect(screen.getByTestId('share-bar-mode').textContent).toBe('Interact');
    expect(screen.getByTestId('share-bar-status').textContent).toBe('Live');
    expect(sockets[0].url).toMatch(/\/api\/terminals\/t1\/share\/ws$/);
  });

  it("a viewer's draft: dots over their circle (not the text in the bar); a click shows the live text; dots go after 5 s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ShareBar terminalId="t1" />);
    frame({ t: 'draft', who: { id: 'a', name: 'Ann Lee', color: 'var(--term-magenta)' }, text: 'can you run the tests' });
    const ann = () => screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'a')!;
    expect(within(ann()).getByTestId('share-typing-dots')).toBeTruthy();
    expect(screen.getByTestId('share-bar').textContent).not.toContain('can you run the tests');
    fireEvent.click(ann());
    expect(screen.getByTestId('share-person-text').textContent).toBe('can you run the tests');
    fireEvent.click(ann());
    act(() => { vi.advanceTimersByTime(DRAFT_STALE_MS + 10); });
    expect(screen.queryByTestId('share-typing-dots')).toBeNull();
  });

  it('the panel closes by itself when the typist sends (an empty draft)', () => {
    render(<ShareBar terminalId="t1" />);
    frame({ t: 'draft', who: { id: 'a', name: 'Ann Lee', color: 'var(--term-magenta)' }, text: 'run it' });
    fireEvent.click(screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'a')!);
    expect(screen.getByTestId('share-person-panel')).toBeTruthy();
    frame({ t: 'draft', who: { id: 'a', name: 'Ann Lee', color: 'var(--term-magenta)' }, text: '' });
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
  });

  it('activity: "Viewing now" from the viewer page, else "Last active"; a viewer who leaves stays dimmed with "Left"', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ShareBar terminalId="t1" />);
    await act(async () => { await Promise.resolve(); });
    frame({ t: 'activity', who: { id: 'a', name: 'Ann Lee', color: 'var(--term-magenta)' }, visible: true, ago: 0, mode: 'interact', shareId: 'abcdefghjkmn' });
    frame({ t: 'activity', who: { id: 'b', name: 'Bo', color: 'var(--term-cyan)' }, visible: false, ago: 4 * 60_000, mode: 'interact', shareId: 'abcdefghjkmn' });
    const circle = (id: string) => screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === id)!;
    expect(circle('a').getAttribute('aria-label')).toBe('Ann Lee, viewing now');
    expect(circle('b').getAttribute('aria-label')).toBe('Bo, last active 4 min ago');
    frame({ t: 'viewers', mode: 'interact', shareId: 'abcdefghjkmn', list: [{ vid: 'a', name: 'Ann Lee' }] });
    expect(circle('b').dataset.left).toBe('1');
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    fireEvent.click(circle('b'));
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Left 10 min ago');
  });

  it("the bar's content lines up with the composer's 768 px column (its top line stays full width)", () => {
    expect(BAR_SIDE).toBe('max(12px, calc((100% - 768px) / 2))');
    render(<ShareBar terminalId="t1" />);
    expect(screen.getByTestId('share-bar').getAttribute('style')).toContain('768px');
  });

  it('the bar stays one line: no wrap, and the "Visible to N people" pill is gone', () => {
    render(<ShareBar terminalId="t1" ownerDraft="" />);
    expect(screen.getByTestId('share-bar').style.flexWrap).toBe('nowrap');
    expect(screen.getByTestId('share-bar').textContent).not.toMatch(/Visible to|typing is private/);
  });

  it("each viewer's circle is the viewer's own colour, the colour of their pointer, whatever a frame says", () => {
    render(<ShareBar terminalId="t1" />);
    // A frame with a near-black colour (or any colour that is not the room's) changes nothing.
    frame({ t: 'presence', who: { id: 'a', name: 'Ann Lee', color: '#000000' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null, mode: 'interact' });
    frame({ t: 'draft', who: { id: 'b', name: 'Bo', color: '#000000' }, text: 'hm', mode: 'interact' });
    const css = (c: string) => { const el = document.createElement('span'); el.style.color = c; return el.style.color; };
    for (const id of ['a', 'b']) {
      const p = screen.getAllByTestId('share-bar-person').find((x) => x.dataset.person === id)!;
      expect(within(p).getByTestId('share-bar-avatar').style.background).toBe(css(colorFor(id)));
    }
  });

  it('shows a red Always allow tag only while the policy is Always allow', () => {
    const { unmount } = render(<ShareBar terminalId="t1" />);
    expect(screen.queryByTestId('share-bar-allow')).toBeNull();
    unmount();
    useShares.setState({ live: { t1: sharesFixture({ interact: { approval: 'allow' } }) } });
    render(<ShareBar terminalId="t1" />);
    expect(screen.getByTestId('share-bar-allow').textContent).toBe('Always allow');
  });

  it("while a viewer's turn runs, the owner sees that their message waits", () => {
    const { unmount } = render(<ShareBar terminalId="t1" />);
    expect(screen.queryByTestId('share-viewer-turn-notice')).toBeNull();
    unmount();
    useShares.setState({ live: { t1: sharesFixture({ interact: { viewerTurn: { phase: 'open', name: 'Ann' } } }) } });
    render(<ShareBar terminalId="t1" />);
    expect(screen.getByTestId('share-viewer-turn-notice').textContent).toBe(VIEWER_TURN_NOTICE);
    expect(VIEWER_TURN_NOTICE).toBe("A viewer's message is running. Your message waits until it ends.");
  });

  it('two links: the viewers of both, each panel names its link, one socket', () => {
    useShares.setState({ live: { t1: sharesFixture({
      view: { viewers: [{ vid: 'v1', name: 'Vera' }, { vid: 'v2', name: 'Will' }] },
      interact: { viewers: [{ vid: 'i1', name: 'Ivan' }] },
    }) } });
    render(<ShareBar terminalId="t1" ownerDraft="" />);
    const people = screen.getAllByTestId('share-bar-person');
    expect(people.map((p) => p.dataset.person)).toEqual(['v1', 'v2', 'i1', 'owner']);
    expect(people.map((p) => p.dataset.mode ?? '')).toEqual(['view', 'view', 'interact', '']);
    fireEvent.click(people[2]);
    expect(screen.getByTestId('share-person-meta').textContent).toBe('Interact link · Only you see this.');
    fireEvent.click(people[0]);
    expect(screen.getByTestId('share-person-meta').textContent).toBe('View only link: cannot send messages.');
    expect(screen.getByTestId('share-bar-mode').textContent).toBe('View + Interact');
    expect(sockets).toHaveLength(1);
  });

  it('a viewers frame with a mode replaces that link\'s list only', async () => {
    useShares.setState({ live: { t1: sharesFixture({ view: { viewers: [{ vid: 'v1', name: 'Vera' }] }, interact: { viewers: [] } }) } });
    render(<ShareBar terminalId="t1" />);
    await act(async () => { await Promise.resolve(); });
    frame({ t: 'viewers', mode: 'interact', shareId: 'pqrstvwxyz23', list: [{ vid: 'i9', name: 'Iris' }] });
    const people = screen.getAllByTestId('share-bar-person');
    expect(people.map((p) => `${p.dataset.mode ?? ''}:${p.dataset.person}`)).toEqual(['view:v1', 'interact:i9', ':owner']);
  });

  it('a View only link alone: the tag says View only', () => {
    useShares.setState({ live: { t1: sharesFixture({ view: { viewers: [{ vid: 'v1', name: 'Vera' }] } }) } });
    render(<ShareBar terminalId="t1" />);
    expect(screen.getByTestId('share-bar-mode').textContent).toBe('View only');
  });

  it('no typing switch on a CLI thread (no ownerDraft)', () => {
    render(<ShareBar terminalId="t1" />);
    fireEvent.click(screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'owner')!);
    expect(screen.queryByTestId('share-typing-toggle')).toBeNull();
  });

  it('the typing switch is off by default and sends nothing; on, it sends the draft; off again, an empty draft', async () => {
    const { rerender } = render(<ShareBar terminalId="t1" ownerDraft="" />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'owner')!);
    const toggle = () => screen.getByTestId('share-typing-toggle');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().textContent).toContain('Viewers see me type');
    expect(screen.getByTestId('share-owner-eye').dataset.on).toBe('0');
    rerender(<ShareBar terminalId="t1" ownerDraft="secret plan" />);
    expect(sentDrafts()).toEqual([]);
    fireEvent.click(toggle());
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('share-owner-eye').dataset.on).toBe('1');
    expect(sentDrafts()).toEqual(['secret plan']);
    expect(localStorage.getItem('dispatch:share:ownerDrafts:abcdefghjkmn')).toBe('1');
    fireEvent.click(toggle());
    expect(sentDrafts()).toEqual(['secret plan', '']);
  });

  it('remembers the switch for the share', async () => {
    localStorage.setItem('dispatch:share:ownerDrafts:abcdefghjkmn', '1');
    render(<ShareBar terminalId="t1" ownerDraft="" />);
    expect(screen.getByTestId('share-owner-eye').dataset.on).toBe('1');
    fireEvent.click(screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'owner')!);
    expect(screen.getByTestId('share-typing-toggle').getAttribute('aria-checked')).toBe('true');
  });
});

describe('a share belongs to one thread', () => {
  const frames = () => sockets.flatMap((w) => w.sent.map((d) => ({ url: w.url, ...JSON.parse(d) })));

  it('an unshared thread opens no socket and sends nothing; leaving the shared one sends one clear, then silence', async () => {
    useTabs.setState({ byProject: { s1: [
      { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Shared', config: {} },
      { id: 't2', sessionId: 's1', type: 'claude-code', label: 'Private', config: {} },
    ] as unknown as Terminal[] } } as never);
    localStorage.setItem('dispatch:share:ownerDrafts:abcdefghjkmn', '1');
    const { rerender } = render(<><ShareBar terminalId="t1" ownerDraft="" /><ShareBar terminalId="t2" ownerDraft="" /></>);
    await act(async () => { await Promise.resolve(); });
    // Only the shared thread has a socket, and the unshared one has no bar.
    expect(sockets.map((w) => w.url)).toHaveLength(1);
    expect(sockets[0].url).toMatch(/\/t1\/share\/ws$/);
    expect(screen.getAllByTestId('share-bar')).toHaveLength(1);

    rerender(<><ShareBar terminalId="t1" ownerDraft="hello" /><ShareBar terminalId="t2" ownerDraft="" /></>);
    expect(sentDrafts()).toEqual(['hello']);

    // The owner switches to the unshared thread.
    act(() => { useViewing.setState({ id: 't2' }); });
    const after = frames().slice(1);
    expect(after).toEqual([
      { url: sockets[0].url, t: 'presence', cursor: null, sel: null },
      { url: sockets[0].url, t: 'draft', text: '' },
    ]);
    // Typing on, but nothing more goes out while the owner is away.
    rerender(<><ShareBar terminalId="t1" ownerDraft="hello there" /><ShareBar terminalId="t2" ownerDraft="other thread text" /></>);
    act(() => { useViewing.setState({ id: null }); });
    expect(frames()).toHaveLength(3);

    // Back on the shared thread: the draft goes out again.
    act(() => { useViewing.setState({ id: 't1' }); });
    await waitFor(() => expect(sentDrafts().at(-1)).toBe('hello there'));
  });

  it('a hidden page counts as leaving', async () => {
    render(<ShareBar terminalId="t1" ownerDraft="x" />);
    await act(async () => { await Promise.resolve(); });
    const vis = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(sockets[0].sent.map((d) => JSON.parse(d).t)).toEqual(['presence', 'draft']);
    vis.mockRestore();
  });
});
