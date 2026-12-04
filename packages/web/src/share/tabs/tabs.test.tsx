// Share tabs on the viewer page (docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md): the tabs
// state folded from the room's frames, the card renderers and the Files browser.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { Card, RoomToViewerFrame, ShareConfig } from '../protocol';
import { initialTabs, tabsReducer, visibleTabs, type TabsState } from './state';
import { CardList } from './CardList';
import { FilesPanel } from './FilesPanel';
import { TabBar } from './TabBar';

afterEach(() => { vi.useRealTimers(); });

const cfg = (tabs: string[]): ShareConfig => ({ mode: 'view', tools: [], expiresAt: null, title: 'T', tabs });
const fold = (frames: RoomToViewerFrame[], s: TabsState = initialTabs): TabsState =>
  frames.reduce((acc, frame) => tabsReducer(acc, { type: 'frame', frame, now: 0 }), s);
const card = (id: string, over: Partial<Card> = {}): Card => ({ id, title: `Card ${id}`, kind: 'text', at: '2026-12-02T10:00:00.000Z', body: `body ${id}`, ...over } as Card);
const hello = (tabs: string[]): RoomToViewerFrame => ({ t: 'hello', vid: 'v', name: 'Ana', color: '#e5484d', kind: 'pretty', config: cfg(tabs), hostOnline: true });
const INBOX = { id: 'previews:inbox', label: 'Inbox', icon: 'tray' as const };
const FILES = { id: 'files', label: 'Files', icon: 'folder' as const };

describe('tabs state', () => {
  it('shows a tab only while the config has it on and the owner sent its label', () => {
    let s = fold([hello(['previews:inbox', 'files'])]);
    expect(visibleTabs(s)).toEqual([]);
    s = fold([{ t: 'tabs', tabs: [INBOX, FILES, { id: 'x:y', label: 'X', icon: 'tray' }] }, { t: 'tab', tab: 'previews:inbox', cards: [card('a'), { bad: true } as never] }], s);
    expect(visibleTabs(s).map((t) => t.id)).toEqual(['previews:inbox', 'files']);
    expect(s.cards['previews:inbox']).toEqual([card('a')]);
  });

  it('Fable L4: a hint comes from the sealed meta only; a hint in the plain list is dropped', () => {
    let s = fold([hello(['previews:inbox', 'files']), { t: 'tabs', tabs: [{ ...INBOX, hint: 'from the relay' }, FILES] }]);
    expect(visibleTabs(s)[0]).not.toHaveProperty('hint');
    s = fold([{ t: 'meta', title: 'T', hints: { 'previews:inbox': 'What the thread sent you.' } } as never], s);
    expect(visibleTabs(s)[0]).toEqual({ ...INBOX, hint: 'What the thread sent you.' });
    expect(visibleTabs(s)[1]).toEqual(FILES);
  });

  it('a config without the tab removes it and its cards at once', () => {
    let s = fold([hello(['previews:inbox']), { t: 'tabs', tabs: [INBOX] }, { t: 'tab', tab: 'previews:inbox', cards: [card('a')] }]);
    s = fold([{ t: 'config', config: cfg([]) }], s);
    expect(visibleTabs(s)).toEqual([]);
    expect(s.cards).toEqual({});
    // A late tab frame for a tab that is off is ignored.
    s = fold([{ t: 'tab', tab: 'previews:inbox', cards: [card('b')] }], s);
    expect(s.cards).toEqual({});
  });

  it('keeps Files answers by request id, a bounded number of them', () => {
    let s = fold([hello(['files'])]);
    for (let i = 0; i < 40; i++) s = fold([{ t: 'files-res', rid: `r${i}`, path: '', ok: true, entries: [] }], s);
    expect(Object.keys(s.files).length).toBeLessThanOrEqual(20);
    expect(s.files.r39).toBeTruthy();
    s = fold([{ t: 'files-res', rid: 'bad', path: '', ok: true } as never], s);
    expect(s.files.bad).toBeUndefined();
  });

  it('the end of the share clears everything', () => {
    const s = tabsReducer(fold([hello(['files']), { t: 'tabs', tabs: [FILES] }]), { type: 'ended', reason: 'revoked' });
    expect(visibleTabs(s)).toEqual([]);
  });
});

describe('the tab bar', () => {
  it('has the thread first, then each tab with its label and count; picks one', () => {
    const onPick = vi.fn();
    render(<TabBar tabs={[INBOX, FILES]} counts={{ 'previews:inbox': 3 }} active="thread" onPick={onPick} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Thread', 'Inbox3', 'Files']);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tabs[1]);
    expect(onPick).toHaveBeenCalledWith('previews:inbox');
  });
});

describe('cards', () => {
  it('newest first; each kind drawn as data, never as HTML', () => {
    const cards: Card[] = [
      card('1', { at: '2026-12-02T10:00:00.000Z', body: '<img src=x onerror=alert(1)>' }),
      card('2', { kind: 'command', body: ['npm test', 'npm run build'], at: '2026-12-02T10:01:00.000Z' } as Partial<Card>),
      card('3', { kind: 'link', body: 'https://example.com/a', at: '2026-12-02T10:02:00.000Z' } as Partial<Card>),
      card('4', { kind: 'table', body: [['h1', 'h2'], ['a', 'b']], at: '2026-12-02T10:03:00.000Z' } as Partial<Card>),
      card('5', { kind: 'steps', body: [{ text: 'Do it', command: 'ls' }], at: '2026-12-02T10:04:00.000Z' } as Partial<Card>),
      card('6', { kind: 'diff', body: '+added\n-removed', at: '2026-12-02T10:05:00.000Z' } as Partial<Card>),
      card('7', { kind: 'image', body: { mediaType: 'image/png', data: 'iVBORw0KGgo=' }, at: '2026-12-02T10:06:00.000Z' } as Partial<Card>),
      card('8', { kind: 'code', body: 'const a = 1;', lang: 'ts', note: 'A note', at: '2026-12-02T10:07:00.000Z' } as Partial<Card>),
    ];
    const { container } = render(<CardList cards={cards} empty="Nothing" />);
    const titles = [...container.querySelectorAll('[data-testid="share-tab-card"]')].map((el) => el.getAttribute('data-card'));
    expect(titles).toEqual(['8', '7', '6', '5', '4', '3', '2', '1']);
    expect(container.querySelector('img[src="x"]')).toBeNull();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    const a = screen.getByRole('link', { name: 'https://example.com/a' });
    expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    expect(a.getAttribute('target')).toBe('_blank');
    expect(container.querySelector('table th')?.textContent).toBe('h1');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(screen.getByText('A note')).toBeTruthy();
    expect(screen.getByText('npm run build')).toBeTruthy();
  });

  it('a card that fails the checks is not drawn (a javascript: link, an svg image)', () => {
    const { container } = render(<CardList cards={[
      card('x', { kind: 'link', body: 'javascript:alert(1)' } as Partial<Card>),
      card('y', { kind: 'image', body: { mediaType: 'image/svg+xml', data: 'PHN2Zz4=' } } as unknown as Partial<Card>),
    ]} empty="Nothing" />);
    expect(container.querySelectorAll('[data-testid="share-tab-card"]')).toHaveLength(0);
    expect(screen.getByText('Nothing')).toBeTruthy();
  });
});

describe('the Files browser', () => {
  it('asks for the top folder, opens a folder, opens a file, and goes back', () => {
    const send = vi.fn(() => true);
    const { rerender } = render(<FilesPanel answers={{}} send={send} online />);
    expect(send).toHaveBeenLastCalledWith({ t: 'files', rid: expect.any(String), op: 'list', path: '' });
    const rid1 = (send.mock.calls.at(-1) as unknown as [{ rid: string }])[0].rid;
    rerender(<FilesPanel answers={{ [rid1]: { rid: rid1, path: '', ok: true, entries: [{ name: 'src', dir: true }, { name: 'README.md', dir: false, size: 9 }] } }} send={send} online />);
    fireEvent.click(screen.getByRole('button', { name: /src/ }));
    expect(send).toHaveBeenLastCalledWith({ t: 'files', rid: expect.any(String), op: 'list', path: 'src' });
    const rid2 = (send.mock.calls.at(-1) as unknown as [{ rid: string }])[0].rid;
    rerender(<FilesPanel answers={{ [rid2]: { rid: rid2, path: 'src', ok: true, entries: [{ name: 'a.ts', dir: false, size: 3 }] } }} send={send} online />);
    fireEvent.click(screen.getByRole('button', { name: /a\.ts/ }));
    expect(send).toHaveBeenLastCalledWith({ t: 'files', rid: expect.any(String), op: 'read', path: 'src/a.ts' });
    const rid3 = (send.mock.calls.at(-1) as unknown as [{ rid: string }])[0].rid;
    rerender(<FilesPanel answers={{ [rid3]: { rid: rid3, path: 'src/a.ts', ok: true, file: { name: 'a.ts', text: 'const a = 1;', size: 12 } } }} send={send} online />);
    expect(screen.getByText('const a = 1;')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'src' }));
    expect(send).toHaveBeenLastCalledWith({ t: 'files', rid: expect.any(String), op: 'list', path: 'src' });
  });

  it('shows the refusal text, and a note when no answer comes', () => {
    vi.useFakeTimers();
    const send = vi.fn(() => true);
    const { rerender } = render(<FilesPanel answers={{}} send={send} online />);
    const rid = (send.mock.calls.at(-1) as unknown as [{ rid: string }])[0].rid;
    act(() => { vi.advanceTimersByTime(11_000); });
    expect(screen.getByRole('status').textContent).toMatch(/No answer/);
    rerender(<FilesPanel answers={{ [rid]: { rid, path: '', ok: false, error: 'The owner turned Files off.' } }} send={send} online />);
    expect(screen.getByText('The owner turned Files off.')).toBeTruthy();
  });
});

// Right column (owner, 2026-12-02): "inbox should look like inbox in Dispatch same layout please compacted";
// "i am unable to enlarge images in Inbox in lookwith.me".
describe('the compact Inbox (the same row layout as Dispatch’s Inbox)', () => {
  const img = (id: string, title: string, data: string, at = '2026-12-02T10:06:00.000Z'): Card => ({ id, title, kind: 'image', at, body: { mediaType: 'image/png', data } } as Card);

  it('one row per item, newest first: kind icon, one-line title, the note on a second line, the time', async () => {
    const { InboxRows } = await import('./InboxRows');
    const { container } = render(<InboxRows cards={[
      card('a', { at: '2026-12-02T10:00:00.000Z', note: 'Round on the total.' }),
      img('b:0', 'Two shots', 'AAAA'), img('b:1', 'Two shots', 'BBBB'),
      card('c', { kind: 'command', body: ['npm test'], at: '2026-12-02T10:07:00.000Z' } as Partial<Card>),
    ]} empty="Nothing" />);
    const rows = [...container.querySelectorAll('[data-testid="inbox-row"]')];
    expect(rows.map((r) => r.getAttribute('data-item'))).toEqual(['c', 'b', 'a']);
    expect(rows.map((r) => r.getAttribute('data-kind'))).toEqual(['command', 'images', 'text']);
    for (const r of rows) {
      expect(r.querySelector('[data-inbox-kind] svg')).not.toBeNull();
      expect(r.querySelector('.share-inbox__title')).not.toBeNull();
      expect(r.querySelector('time')).not.toBeNull();
    }
    expect(rows[2].querySelector('.share-inbox__sub')?.textContent).toBe('Round on the total.');
  });

  it('a tap opens an item to its content, and again closes it', async () => {
    const { InboxRows } = await import('./InboxRows');
    render(<InboxRows cards={[card('a', { body: 'the body text' })]} empty="Nothing" />);
    expect(screen.queryByText('the body text')).toBeNull();
    const head = screen.getByRole('button', { name: /Card a/ });
    fireEvent.click(head);
    expect(head.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('the body text')).toBeTruthy();
    fireEvent.click(head);
    expect(screen.queryByText('the body text')).toBeNull();
  });

  it('an image opens large in the lightbox; arrows step through the item’s images; Escape closes', async () => {
    const { InboxRows } = await import('./InboxRows');
    render(<InboxRows cards={[img('b:0', 'Two shots', 'AAAA'), img('b:1', 'Two shots', 'BBBB')]} empty="Nothing" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open 2 images' }));
    const dialog = screen.getByRole('dialog');
    // The current picture is the one the strip marks; it is shown full size from the same address.
    const shown = () => {
      const src = screen.getByRole('dialog').querySelector('[role="tablist"] [aria-selected="true"] img')?.getAttribute('src');
      expect(screen.getByRole('dialog').querySelector(`img[alt="Two shots"][src="${src}"]`)).not.toBeNull();
      return src;
    };
    expect(shown()).toBe('data:image/png;base64,AAAA');
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(shown()).toBe('data:image/png;base64,BBBB');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    // Inside the open item, each picture opens at its own place.
    fireEvent.click(screen.getByRole('button', { name: /Two shots/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open image 2 of 2' }));
    expect(shown()).toBe('data:image/png;base64,BBBB');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('an image card in another plugin tab opens large too', () => {
    render(<CardList cards={[img('z', 'Chart', 'CCCC')]} empty="Nothing" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open image 1 of 1' }));
    expect(screen.getByRole('dialog').querySelector('img[src="data:image/png;base64,CCCC"]')).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('the right column', () => {
  const body = (id: string) => <div>panel {id}</div>;

  it('both tabs on: a small switch picks Inbox or Files', async () => {
    const { SideColumn } = await import('./SideColumn');
    render(<SideColumn tabs={[INBOX, FILES]} counts={{ 'previews:inbox': 2 }} render={body} />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map((r) => r.textContent)).toEqual(['Inbox2', 'Files']);
    expect(screen.getByText('panel previews:inbox')).toBeTruthy();
    fireEvent.click(radios[1]);
    expect(screen.getByText('panel files')).toBeTruthy();
    expect(radios[1].getAttribute('aria-checked')).toBe('true');
  });

  it('one tab on: no switch, the tab itself', async () => {
    const { SideColumn } = await import('./SideColumn');
    render(<SideColumn tabs={[FILES]} counts={{}} render={body} />);
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.getByText('panel files')).toBeTruthy();
  });

  it('no tab on: nothing', async () => {
    const { SideColumn } = await import('./SideColumn');
    const { container } = render(<SideColumn tabs={[]} counts={{}} render={body} />);
    expect(container.innerHTML).toBe('');
  });
});
