import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import { createPluginSdk } from './facade';
import { useProjects } from '../stores/projects';
// The bundled Inbox plugin (id previews) is plain JS.
import activate, { filterPreviews, unreadIds } from '../../../plugins/previews/web.js';

// Inbox 1.4.0 (Dispatch 4.19.0): an Unread-only filter beside Project and Thread, kept in the plugin's
// settings, and Mark all as read for the items in the current view, with Undo.

const NOW = Date.now();
const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
const doc = (id: string, extra: Record<string, unknown> = {}) => ({
  id, sessionId: 's1', sessionName: 'Alpha', terminalId: 't1', terminalLabel: 'Perf', title: `Item ${id}`, note: null, text: null, files: [],
  createdAt: at(1), seenAt: null, ...extra,
});
const DOCS = [
  doc('a', { title: 'Alpha unread one', createdAt: at(1) }),
  doc('b', { title: 'Alpha unread two', createdAt: at(2) }),
  doc('c', { title: 'Alpha read', createdAt: at(3), seenAt: at(3) }),
  doc('d', { title: 'Beta unread', sessionId: 's2', sessionName: 'Beta', terminalId: 't2', terminalLabel: 'Release', createdAt: at(4) }),
];

function setup(saved: unknown = null) {
  useProjects.setState({ sessions: [{ id: 's1', name: 'Alpha' }, { id: 's2', name: 'Beta' }] as never });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ secrets: [] }) })));
  const store = { value: saved };
  const settings = {
    get: vi.fn(async (fallback?: unknown) => store.value ?? fallback ?? null),
    set: vi.fn(async (v: unknown) => { store.value = v; }),
  };
  const written = new Map<string, any>();
  const set = vi.fn(async (k: string, v: unknown) => { written.set(k, v); });
  const handlers: Record<string, (e: unknown) => void> = {};
  const reg: Record<string, any> = { views: [], inspectorTabs: [], projectMenu: [], slots: [] };
  const sdk = createPluginSdk('previews');
  const d = {
    ...sdk,
    settings,
    docs: { ...sdk.docs, entries: vi.fn(async () => DOCS.map((v) => ({ key: `preview:${v.id}`, value: { ...v } }))), set },
    events: { on: (name: string, fn: (e: unknown) => void) => { handlers[name] = fn; return () => {}; } },
    register: (c: Record<string, any[]>) => { for (const k of Object.keys(reg)) reg[k].push(...(c[k] ?? [])); },
  };
  activate(d as never);
  return { History: reg.views[0].Component, Sheet: reg.slots.find((s: { id: string }) => s.id === 'sheet').Component,
    openSheet: () => act(() => reg.projectMenu[0].onPick({ session: { id: 's1' } })), settings, store, written };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const titles = () => Array.from(document.querySelectorAll('[data-testid="preview-item"]')).map((el) => el.textContent ?? '');
const shows = (t: string) => titles().some((x) => x.includes(t));
const openFilters = () => fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
const pickUnread = () => fireEvent.click(screen.getByRole('radio', { name: /^Unread/ }));
const pickAll = () => fireEvent.click(screen.getByRole('radio', { name: /^All$/ }));

describe('filterPreviews: unread only (1.4.0)', () => {
  it('keeps the unread items, and a read item that the keep set holds', () => {
    expect(filterPreviews(DOCS as never, { unread: true }).map((x) => x.id)).toEqual(['a', 'b', 'd']);
    expect(filterPreviews(DOCS as never, { unread: true, keep: new Set(['c']) }).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
    expect(filterPreviews(DOCS as never, { unread: true, project: 's2' }).map((x) => x.id)).toEqual(['d']);
    expect(filterPreviews(DOCS as never, {}).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });
  it('unreadIds skips read items and sent secrets', () => {
    expect(unreadIds([...DOCS, { id: 'inbox-secret:x', seenAt: null, secret: {} }] as never)).toEqual(['a', 'b', 'd']);
  });
});

describe('Inbox: the Unread filter', () => {
  it('sits in the Filters panel beside Project and Thread, shows only unread items, shows a pill, and is saved', async () => {
    const { History, store } = setup();
    render(<History />);
    await screen.findByText('Alpha read');
    openFilters();
    expect(screen.getByRole('radiogroup', { name: 'Show' })).toBeTruthy();
    pickUnread();
    await waitFor(() => expect(shows('Alpha read')).toBe(false));
    expect(shows('Alpha unread one') && shows('Alpha unread two') && shows('Beta unread')).toBe(true);
    await waitFor(() => expect(store.value).toEqual({ view: 'rows', unreadOnly: true }));
    fireEvent.click(screen.getByRole('button', { name: /^Show 3 items/ }));
    expect(screen.getByTestId('applied-filters').textContent).toContain('Unread');
  });

  it('comes back on after the owner leaves and comes back (the saved setting)', async () => {
    const { History } = setup({ view: 'rows', unreadOnly: true });
    render(<History />);
    await screen.findByText('Alpha unread one');
    await waitFor(() => expect(shows('Alpha read')).toBe(false));
  });

  it('All turns it off and removes the key', async () => {
    const { History, store } = setup({ view: 'cards', unreadOnly: true, other: 1 });
    render(<History />);
    await screen.findByText('Alpha unread one');
    openFilters();
    pickAll();
    await waitFor(() => expect(shows('Alpha read')).toBe(true));
    await waitFor(() => expect(store.value).toEqual({ view: 'cards', other: 1 }));
  });

  it('a tap that marks an item read leaves it in place while the filter is on', async () => {
    const { History } = setup({ view: 'rows', unreadOnly: true });
    render(<History />);
    await screen.findByText('Alpha unread one');
    await waitFor(() => expect(shows('Alpha read')).toBe(false));
    fireEvent.click(screen.getByText('Alpha unread one'));
    await act(async () => {});
    expect(shows('Alpha unread one')).toBe(true);
  });
});

describe('Inbox: Mark all as read', () => {
  it('marks the unread items of the current view only (the Project filter), then Undo puts them back', async () => {
    const { History, written } = setup();
    render(<History />);
    await screen.findByText('Alpha read');
    expect(screen.getByTestId('inbox-mark-all').textContent).toContain('Mark all 3 as read');
    openFilters();
    // Project and Thread stay unfolded beside the new Show section (three facets fold by default).
    expect(screen.getByRole('group', { name: 'Project filter' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Thread filter' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Alpha/ }));
    await waitFor(() => expect(shows('Beta unread')).toBe(false));
    expect(screen.getByTestId('inbox-mark-all').textContent).toContain('Mark all 2 as read');
    await act(async () => { fireEvent.click(screen.getByTestId('inbox-mark-all')); });
    expect(screen.getByTestId('inbox-marked').textContent).toContain('Marked 2 items as read.');
    expect([...written.keys()].sort()).toEqual(['preview:a', 'preview:b']);
    expect(written.get('preview:a').seenAt).toBeTruthy();
    expect(written.has('preview:d')).toBe(false); // another project's item stays unread
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });
    expect(written.get('preview:a').seenAt).toBeNull();
    expect(written.get('preview:b').seenAt).toBeNull();
    expect(written.has('preview:c')).toBe(false); // an item that was read before stays read
    expect(screen.getByTestId('inbox-mark-all').textContent).toContain('Mark all 2 as read');
  });

  it('with the Unread filter on, the list empties after Mark all, and Undo brings the items back', async () => {
    const { History } = setup({ view: 'rows', unreadOnly: true });
    render(<History />);
    await screen.findByText('Alpha unread one');
    await act(async () => { fireEvent.click(screen.getByTestId('inbox-mark-all')); });
    expect(titles()).toEqual([]);
    expect(screen.getByText('No unread items.')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Undo' })); });
    await waitFor(() => expect(shows('Alpha unread one')).toBe(true));
  });

  it('the Undo notice closes after 10 seconds; no button shows when nothing is unread', async () => {
    const { History } = setup();
    render(<History />);
    await screen.findByText('Alpha read');
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByTestId('inbox-mark-all')); });
    expect(screen.getByTestId('inbox-marked')).toBeTruthy();
    await act(async () => { vi.advanceTimersByTime(10_000); });
    expect(screen.queryByTestId('inbox-marked')).toBeNull();
    expect(screen.queryByTestId('inbox-mark-all')).toBeNull();
  });

  it('the project sheet has it too, for that project only', async () => {
    const { Sheet, openSheet, written } = setup();
    render(<Sheet />);
    openSheet();
    await screen.findByText('Alpha read');
    expect(screen.getByTestId('inbox-mark-all').textContent).toContain('Mark all 2 as read');
    await act(async () => { fireEvent.click(screen.getByTestId('inbox-mark-all')); });
    expect([...written.keys()].sort()).toEqual(['preview:a', 'preview:b']);
  });
});
