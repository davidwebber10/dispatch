import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

// The desktop shell itself, with the threads' own content replaced by a small stand-in: what is under test
// is which pane is active and what follows it (2026-12-30).
vi.mock('../tabs/LazyTabHost', () => ({
  TabHost: ({ terminalId }: { terminalId: string }) => <div><p>text of {terminalId}</p><input aria-label={`composer ${terminalId}`} /><iframe title={`frame ${terminalId}`} /></div>,
  preloadTabHost: () => {},
}));
vi.mock('../sidebar/ProjectSidebar', () => ({ ProjectSidebar: () => <div /> }));
vi.mock('../inspector/DetailsPane', () => ({ DetailsPane: ({ terminalId, projectId }: { terminalId: string | null; projectId: string | null }) => <div data-testid="details">{projectId}/{terminalId}</div> }));
vi.mock('../../plugins/PluginDialogs', () => ({ PluginDialogs: () => null }));

import { DesktopShell } from '../layout/DesktopShell';
import { ThreadMenu } from '../sidebar/ThreadMenu';
import { useGroups } from './store';
import { useTabs } from '../../stores/tabs';
import { useUI } from '../../stores/ui';
import { useProjects } from '../../stores/projects';
import { useAccounts } from '../../stores/accounts';
import { useUsageLimits } from '../../stores/usageLimits';
import { useSettings } from '../../stores/settings';
import { usePluginRegistry } from '../../plugins/registry';
import { api } from '../../api/client';

const w = (u: number) => ({ five_hour: { usedPercent: u, resetsAt: Date.now() + 3600_000 } });
const thread = (id: string, sessionId: string, type: string, accountId?: string) => ({ id, sessionId, type, label: `Thread ${id}`, status: 'waiting', config: accountId ? { accountId } : {} });

beforeEach(() => {
  localStorage.clear();
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.spyOn(api, 'listTerminals').mockResolvedValue([] as never);
  useSettings.setState({ multiPane: true });
  useUI.setState({ view: 'workspace', inspectorTab: 'details' });
  useProjects.setState({ activeId: 'p1', sessions: [{ id: 'p1', name: 'One' }, { id: 'p2', name: 'Two' }] as never });
  useUsageLimits.setState({ summary: { warnPercent: 80, paused: [], providers: [
    { provider: 'claude-code', accountId: 'one', label: 'Ultra 1', asOf: Date.now(), windows: w(10) },
    { provider: 'claude-code', accountId: 'two', label: 'Ultra 2', asOf: Date.now(), windows: w(20) },
    { provider: 'codex', accountId: 'cli', asOf: Date.now(), windows: w(30) },
  ] } as never });
  useAccounts.setState({ view: { claude: [{ id: 'one', label: 'Ultra 1' }, { id: 'two', label: 'Ultra 2' }], codex: [{ id: 'cli', label: 'CLI login' }], defaults: { claude: 'one', codex: 'cli' } } as never, loading: false, load: async () => {} } as never);
  useTabs.setState({
    byProject: { p1: [thread('a', 'p1', 'claude-code', 'one'), thread('b', 'p1', 'claude-code', 'two'), thread('c', 'p1', 'codex')], p2: [thread('d', 'p2', 'claude-code', 'two')] } as never,
    openTabIds: ['a', 'b', 'c', 'd'], activeTabId: 'a', tabSession: { a: 'p1', b: 'p1', c: 'p1', d: 'p2' }, activatedInPane: false,
  });
  useGroups.setState({ groups: {}, tabGroup: {} });
});
afterEach(() => { vi.restoreAllMocks(); usePluginRegistry.setState(usePluginRegistry.getInitialState()); });

function group(...ids: string[]) {
  const gid = useGroups.getState().merge('p1', ids[0], ids[1]);
  for (const id of ids.slice(2)) useGroups.getState().addToGroup(gid, id);
  return gid;
}
const pane = (id: string) => screen.getAllByTestId('pane-frame').find((p) => p.dataset.paneId === id)!;
const highlighted = () => screen.queryAllByTestId('pane-frame').filter((p) => p.dataset.active).map((p) => p.dataset.paneId);
const railAccount = () => { const r = screen.getByTestId('usage-ring-current').querySelector('[data-testid="usage-ring"]') as HTMLElement; return `${r.dataset.provider}/${r.dataset.account}`; };

describe('the active pane of a grouped tab', () => {
  test('a click anywhere in a pane highlights that pane alone', () => {
    group('a', 'b', 'c', 'd');
    render(<DesktopShell />);
    expect(highlighted()).toEqual(['a']);
    fireEvent.pointerDown(within(pane('b')).getByText('text of b')); // the content
    expect(highlighted()).toEqual(['b']);
    fireEvent.pointerDown(within(pane('c')).getByText('Thread c')); // the title bar
    expect(highlighted()).toEqual(['c']);
    fireEvent.pointerDown(within(pane('d')).getByTitle('Move pane')); // the grip
    expect(highlighted()).toEqual(['d']);
    fireEvent.pointerDown(within(pane('a')).getByLabelText('composer a')); // the composer
    expect(highlighted()).toEqual(['a']);
  });

  test('the keyboard focus that enters a pane makes it the active one', () => {
    group('a', 'b');
    render(<DesktopShell />);
    act(() => screen.getByLabelText('composer b').focus());
    expect(highlighted()).toEqual(['b']);
  });

  test('a click inside an iframe pane, which this document cannot see, makes it the active one', async () => {
    group('a', 'b');
    render(<DesktopShell />);
    const frame = screen.getByTitle('frame b');
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => frame });
    try {
      await act(async () => { window.dispatchEvent(new Event('blur')); await new Promise((r) => setTimeout(r, 5)); });
    } finally { delete (document as { activeElement?: unknown }).activeElement; }
    expect(highlighted()).toEqual(['b']);
  });

  test('one thread alone has no pane frame and no highlight', () => {
    render(<DesktopShell />);
    expect(screen.getByText('text of a')).toBeTruthy();
    expect(screen.queryAllByTestId('pane-frame')).toHaveLength(0);
  });

  test('the account rail marks the account of the clicked pane\'s thread', () => {
    group('a', 'b', 'c');
    render(<DesktopShell />);
    expect(railAccount()).toBe('claude-code/one');
    fireEvent.pointerDown(within(pane('b')).getByText('text of b'));
    expect(railAccount()).toBe('claude-code/two');
    fireEvent.pointerDown(within(pane('c')).getByText('text of c'));
    expect(railAccount()).toBe('codex/cli');
  });

  test('the right column shows the clicked pane\'s thread, and its project', () => {
    group('a', 'b', 'd');
    render(<DesktopShell />);
    expect(screen.getByTestId('details').textContent).toBe('p1/a');
    fireEvent.pointerDown(within(pane('b')).getByText('text of b'));
    expect(screen.getByTestId('details').textContent).toBe('p1/b');
    fireEvent.pointerDown(within(pane('d')).getByText('text of d'));
    expect(screen.getByTestId('details').textContent).toBe('p2/d');
  });

  // Owner, 2026-12-30: "remove the X and replace it with an ungroup button".
  describe('the Ungroup button', () => {
    const button = (id: string) => within(pane(id)).getByRole('button', { name: 'Ungroup window' });
    const ungroup = (id: string) => { const b = button(id); fireEvent.pointerDown(b); act(() => b.focus()); fireEvent.click(b); };

    test('stands in each pane\'s title bar in place of the X, with a tooltip', () => {
      group('a', 'b', 'c');
      render(<DesktopShell />);
      for (const id of ['a', 'b', 'c']) {
        expect(button(id).title).toMatch(/^Ungroup/);
        expect(within(pane(id)).queryByTitle('Close pane')).toBeNull();
      }
    });

    test('takes the thread out and leaves it open; the other panes stay grouped and the active one stays active', () => {
      group('a', 'b', 'c');
      render(<DesktopShell />);
      ungroup('c');
      expect(screen.getAllByTestId('pane-frame').map((e) => e.dataset.paneId)).toEqual(['a', 'b']);
      expect(useTabs.getState().openTabIds).toContain('c');
      expect(useGroups.getState().tabGroup.c).toBeUndefined();
      expect(highlighted()).toEqual(['a']);
    });

    test('on the active pane: the highlight, the account rail and the right column move to a pane that is left', () => {
      group('a', 'b', 'c');
      render(<DesktopShell />);
      fireEvent.pointerDown(within(pane('b')).getByText('text of b'));
      ungroup('b');
      expect(highlighted()).toEqual(['c']);
      expect(railAccount()).toBe('codex/cli');
      expect(screen.getByTestId('details').textContent).toBe('p1/c');
    });

    test('a group with one pane left becomes a normal single view', () => {
      group('a', 'b');
      render(<DesktopShell />);
      ungroup('a');
      expect(screen.queryAllByTestId('pane-frame')).toHaveLength(0);
      expect(useGroups.getState().groups).toEqual({});
      expect(useTabs.getState().activeTabId).toBe('b');
      expect(screen.getByText('text of b')).toBeTruthy();
      expect(useTabs.getState().openTabIds).toEqual(expect.arrayContaining(['a', 'b']));
    });

    test('a touch screen has no hover: the button says its name', () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(hover: none)', media: q, addEventListener: () => {}, removeEventListener: () => {} }));
      try {
        group('a', 'b');
        render(<DesktopShell />);
        expect(button('a').textContent).toBe('Ungroup');
      } finally { vi.unstubAllGlobals(); }
    });
  });

  // Owner, 2026-12-30: a grouped window has the chats' own right-click menu, with "Ungroup Window" at its top.
  describe('the menu of a pane\'s title', () => {
    const names = () => within(screen.getByRole('menu', { name: 'Thread options' })).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent);
    const openAt = (id: string) => fireEvent.contextMenu(within(pane(id)).getByText(`Thread ${id}`), { clientX: 40, clientY: 40 });

    test('a right-click opens the options that a chat has, with "Ungroup Window" first', () => {
      const alone = render(<ThreadMenu at={{ tab: thread('b', 'p1', 'claude-code', 'two') as never, x: 0, y: 0 }} onClose={() => {}} onBranched={() => {}} />);
      const chat = names();
      alone.unmount();
      expect(chat).not.toContain('Ungroup Window');
      group('a', 'b', 'c');
      render(<DesktopShell />);
      openAt('b');
      expect(names()).toEqual(['Ungroup Window', ...chat]);
    });

    test('"Ungroup Window" takes that thread out and closes the menu', () => {
      group('a', 'b', 'c');
      render(<DesktopShell />);
      openAt('b');
      fireEvent.click(screen.getByRole('button', { name: 'Ungroup Window' }));
      expect(screen.queryByRole('menu', { name: 'Thread options' })).toBeNull();
      expect(screen.getAllByTestId('pane-frame').map((e) => e.dataset.paneId)).toEqual(['a', 'c']);
      expect(useTabs.getState().openTabIds).toContain('b');
    });

    test('Enter on the title opens it, a mouse click does not, and it keeps the focus', () => {
      group('a', 'b');
      render(<DesktopShell />);
      const title = within(pane('b')).getByRole('button', { name: 'Thread b' });
      expect(title.getAttribute('aria-haspopup')).toBe('menu');
      fireEvent.click(title, { detail: 1 });
      expect(screen.queryByRole('menu', { name: 'Thread options' })).toBeNull();
      act(() => title.focus());
      fireEvent.click(title, { detail: 0 }); // what Enter, Space and a screen reader send
      expect(document.activeElement?.textContent).toBe('Ungroup Window');
      expect(useTabs.getState().activatedInPane).toBe(true); // the terminal or the composer does not take the focus
    });
  });

  test('a click on the group\'s own tab keeps the active pane', () => {
    group('a', 'b', 'c');
    render(<DesktopShell />);
    fireEvent.pointerDown(within(pane('b')).getByText('text of b'));
    fireEvent.click(screen.getByText('3 Tabs'));
    expect(highlighted()).toEqual(['b']);
  });

  // The composer takes the focus when its thread becomes the open tab. Inside a pane the click decides.
  test('a click in the content does not ask the composer to take the focus; the title bar and the sidebar do', () => {
    group('a', 'b');
    render(<DesktopShell />);
    fireEvent.pointerDown(within(pane('b')).getByText('text of b'));
    expect(useTabs.getState().activatedInPane).toBe(true);
    fireEvent.pointerDown(within(pane('a')).getByText('Thread a'));
    expect(useTabs.getState().activatedInPane).toBe(false);
    act(() => useTabs.getState().setActiveTab('b'));
    expect(useTabs.getState().activatedInPane).toBe(false);
  });
});
