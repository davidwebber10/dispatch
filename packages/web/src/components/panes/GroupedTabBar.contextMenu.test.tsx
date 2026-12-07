import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, within, createEvent } from '@testing-library/react';
import { GroupedTabBar } from './GroupedTabBar';
import { useGroups } from './store';
import { useTabs } from '../../stores/tabs';
import { useSettings } from '../../stores/settings';
import { usePluginRegistry } from '../../plugins/registry';
import * as push from '../../lib/push';
import type { Terminal } from '../../api/types';

/* Right-click on a tab in the top strip opens the left column's thread menu (ThreadMenu): the same
   component, so the same items and actions, aimed at the thread of the tab that was clicked. */

const term = (id: string, label: string): Terminal =>
  ({ id, sessionId: 's1', type: 'claude-code', label, status: 'idle', config: {}, createdAt: '2026-12-01T00:00:00Z' } as unknown as Terminal);

function asDesktop() {
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

const chip = (id: string) => document.querySelector(`[data-tab-id="${id}"]`) as HTMLElement;

beforeEach(() => {
  asDesktop();
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
  vi.spyOn(push, 'canReceiveAlerts').mockReturnValue(true);
  useGroups.setState({ groups: {}, tabGroup: {} });
  useTabs.setState({
    byProject: { s1: [term('t1', 'Fix the login bug'), term('t2', 'Write the release note')] },
    openTabIds: ['t1', 't2'],
    activeTabId: 't1',
    tabSession: { t1: 's1', t2: 's1' },
    dirtyTabs: {},
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe.each([true, false])('tab right-click (multiPane %s)', (multiPane) => {
  beforeEach(() => { useSettings.setState({ multiPane }); });

  it('opens the thread menu and blocks the browser menu', () => {
    render(<GroupedTabBar />);
    expect(screen.queryByRole('menu', { name: 'Thread options' })).toBeNull();
    const ev = createEvent.contextMenu(chip('t2'), { clientX: 300, clientY: 20 });
    fireEvent(chip('t2'), ev);
    expect(ev.defaultPrevented).toBe(true);
    const menu = screen.getByRole('menu', { name: 'Thread options' });
    // The same rows as the left column's menu.
    expect(within(menu).getByRole('button', { name: 'Rename thread' })).toBeInTheDocument();
    expect(within(menu).getByRole('button', { name: 'Archive thread' })).toBeInTheDocument();
    // A right-click does not switch tabs.
    expect(useTabs.getState().activeTabId).toBe('t1');
  });

  it('aims its actions at the thread of the clicked tab', () => {
    render(<GroupedTabBar />);
    fireEvent.contextMenu(chip('t2'), { clientX: 300, clientY: 20 });
    fireEvent.click(screen.getByRole('button', { name: 'Rename thread' }));
    expect(screen.getByPlaceholderText('Thread name')).toHaveValue('Write the release note');
  });

  it('left-click still selects and middle-click still closes', () => {
    render(<GroupedTabBar />);
    fireEvent.click(chip('t2'));
    expect(useTabs.getState().activeTabId).toBe('t2');
    fireEvent(chip('t1'), new MouseEvent('auxclick', { bubbles: true, button: 1 }));
    expect(useTabs.getState().openTabIds).toEqual(['t2']);
  });
});
