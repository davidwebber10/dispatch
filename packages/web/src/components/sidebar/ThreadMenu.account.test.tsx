import { render, screen, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThreadMenu } from './ThreadMenu';
import { usePluginRegistry } from '../../plugins/registry';
import { useAccounts } from '../../stores/accounts';
import * as push from '../../lib/push';
import type { AccountsView, Terminal } from '../../api/types';

// "Switch account…" in the thread menu reads the provider table (plan 2026-12-08): a Grok or
// Antigravity thread shows it when the daemon sent that provider's list and it holds an added
// account. Claude Code and Codex threads keep it as before. Alerts do not change.

const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the login bug', config: {}, status: 'waiting', createdAt: '2026-12-08T00:00:00Z', ...over } as Terminal);
const cli = { id: 'cli', label: 'CLI login (this computer)', isCli: true, addedAt: null };
const base: AccountsView = { claude: [cli], codex: [cli], defaults: { claude: 'cli', codex: 'cli' } };
const withLists = (over: Partial<AccountsView>): AccountsView => ({ ...base, ...over, defaults: { ...base.defaults, grok: 'cli', agy: 'cli' } });

const open = (t: Terminal) => render(<ThreadMenu at={{ tab: t, x: 40, y: 60 }} onClose={() => {}} onBranched={() => {}} />);
const tiles = () => within(screen.getByRole('group', { name: 'Quick actions' })).getAllByRole('button').map((b) => b.getAttribute('aria-label'));

beforeEach(() => {
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
  vi.spyOn(push, 'canReceiveAlerts').mockReturnValue(true);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); useAccounts.setState({ view: null, loading: false }); });

describe('Switch account… in the thread menu', () => {
  it('a Grok thread shows it when Grok has an added account', () => {
    useAccounts.setState({ view: withLists({ grok: [cli, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }] }), loading: false });
    open(tab({ type: 'grok' }));
    expect(tiles()).toContain('Switch account…');
    // Alerts stay what they were for a Grok thread.
    expect(tiles()).not.toContain('Enable alerts');
  });

  it('an Antigravity thread shows it when Antigravity has an added account', () => {
    useAccounts.setState({ view: withLists({ agy: [cli, { id: 'a2', label: 'Google two', isCli: false, addedAt: '2026-12-08' }] }), loading: false });
    open(tab({ type: 'antigravity' }));
    expect(tiles()).toContain('Switch account…');
  });

  it('a Grok thread with only the CLI login has no Switch account…', () => {
    useAccounts.setState({ view: withLists({ grok: [cli] }), loading: false });
    open(tab({ type: 'grok' }));
    expect(tiles()).not.toContain('Switch account…');
  });

  it('a Grok thread on an older daemon (no grok list), or with no list loaded, has no Switch account…', () => {
    useAccounts.setState({ view: base, loading: false });
    const first = open(tab({ type: 'grok' }));
    expect(tiles()).not.toContain('Switch account…');
    first.unmount();
    useAccounts.setState({ view: null, loading: true }); // loading: no request from this test
    open(tab({ type: 'antigravity' }));
    expect(tiles()).not.toContain('Switch account…');
  });

  it('Claude Code and Codex threads keep it, with or without a list', () => {
    useAccounts.setState({ view: null, loading: true });
    const first = open(tab({ type: 'claude-code' }));
    expect(tiles()).toEqual(expect.arrayContaining(['Switch account…', 'Enable alerts']));
    first.unmount();
    open(tab({ type: 'codex' }));
    expect(tiles()).toContain('Switch account…');
  });

  it('an OpenCode thread or a shell has no Switch account…', () => {
    useAccounts.setState({ view: withLists({ grok: [cli, { id: 'g2', label: 'Second', isCli: false, addedAt: '2026-12-08' }] }), loading: false });
    const first = open(tab({ type: 'opencode' }));
    expect(tiles()).not.toContain('Switch account…');
    first.unmount();
    open(tab({ type: 'shell' }));
    expect(tiles()).not.toContain('Switch account…');
  });
});
