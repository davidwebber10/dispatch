import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { useShares } from '../../stores/shares';
import { useTabs } from '../../stores/tabs';
import { shareFixture } from '../../test/shareFixture';
import { setShareSocketFactory, type ShareSocketLike } from '../../api/share-socket';
import { DRAFT_STALE_MS } from './liveDrafts';
import { ShareBar } from './ShareBar';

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
  setShareSocketFactory(fakeWs);
  useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', config: {} } as unknown as Terminal] } } as never);
  useShares.setState({ live: { t1: shareFixture({ mode: 'interact', viewers: [{ vid: 'a', name: 'Ann Lee' }, { vid: 'b', name: 'Bo' }] }) }, started: true });
});
afterEach(() => { setShareSocketFactory(null); useShares.setState({ live: {}, started: false }); localStorage.clear(); vi.useRealTimers(); });

describe('ShareBar', () => {
  it('shows nothing without a live share', () => {
    const { container } = render(<ShareBar terminalId="t2" />);
    expect(container.textContent).toBe('');
  });

  it('lists the owner and each viewer, the mode and Live, and opens the share socket of the thread', async () => {
    render(<ShareBar terminalId="t1" />);
    const people = screen.getAllByTestId('share-bar-person');
    expect(people.map((p) => p.textContent)).toEqual(['YYou', 'ALAnn Lee', 'BBo']);
    expect(screen.getByTestId('share-bar-mode').textContent).toBe('Interact');
    expect(screen.getByTestId('share-bar-status').textContent).toBe('Live');
    expect(sockets[0].url).toMatch(/\/api\/terminals\/t1\/share\/ws$/);
  });

  it("a viewer's draft shows on their line, with the color from the room, and leaves after 5 s", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<ShareBar terminalId="t1" />);
    frame({ t: 'draft', who: { id: 'a', name: 'Ann Lee', color: 'var(--term-magenta)' }, text: 'can you run the tests' });
    const ann = screen.getAllByTestId('share-bar-person').find((p) => p.dataset.person === 'a')!;
    expect(within(ann).getByTestId('share-bar-draft').textContent).toBe('can you run the tests');
    act(() => { vi.advanceTimersByTime(DRAFT_STALE_MS + 10); });
    expect(screen.queryByTestId('share-bar-draft')).toBeNull();
  });

  it('no typing switch on a CLI thread (no ownerDraft)', () => {
    render(<ShareBar terminalId="t1" />);
    expect(screen.queryByTestId('share-typing-toggle')).toBeNull();
  });

  it('the typing switch is off by default and sends nothing; on, it sends the draft; off again, an empty draft', async () => {
    const { rerender } = render(<ShareBar terminalId="t1" ownerDraft="" />);
    await act(async () => { await Promise.resolve(); });
    const toggle = screen.getByTestId('share-typing-toggle');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toBe('Your typing is private');
    rerender(<ShareBar terminalId="t1" ownerDraft="secret plan" />);
    expect(sentDrafts()).toEqual([]);
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe('Visible to 2 people');
    expect(sentDrafts()).toEqual(['secret plan']);
    expect(localStorage.getItem('dispatch:share:ownerDrafts:abcdefghjkmn')).toBe('1');
    fireEvent.click(toggle);
    expect(sentDrafts()).toEqual(['secret plan', '']);
  });

  it('remembers the switch for the share', async () => {
    localStorage.setItem('dispatch:share:ownerDrafts:abcdefghjkmn', '1');
    render(<ShareBar terminalId="t1" ownerDraft="" />);
    expect(screen.getByTestId('share-typing-toggle').getAttribute('aria-checked')).toBe('true');
  });
});
