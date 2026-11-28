import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThreadMenu } from './ThreadMenu';
import { handoffTargets } from './HandoffModal';
import { usePluginRegistry } from '../../plugins/registry';
import { useTabs } from '../../stores/tabs';
import { api } from '../../api/client';
import type { ProviderStatus, Terminal } from '../../api/types';

// "Hand off to" (2026-11-28): a tile beside Branch opens a picker of the OTHER installed harnesses;
// a pick makes a new thread on that harness, seeded with this thread's history.

const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the login bug', config: {}, status: 'waiting', createdAt: '2026-11-28T00:00:00Z', ...over } as Terminal);
const prov = (name: ProviderStatus['name'], installed: boolean): ProviderStatus => ({ name, installed, signedIn: true });
const PROVIDERS = [prov('claude', true), prov('codex', true), prov('grok', false), prov('opencode', true)];

function asPhone(on: boolean) {
  Object.defineProperty(window, 'innerWidth', { value: on ? 390 : 1024, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: on, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('handoffTargets', () => {
  it('lists only installed harnesses, never the source one, and nothing before the check answers', () => {
    expect(handoffTargets('claude-code', PROVIDERS).map((h) => h.type)).toEqual(['codex', 'opencode']);
    expect(handoffTargets('codex', PROVIDERS).map((h) => h.type)).toEqual(['claude-code', 'opencode']);
    expect(handoffTargets('claude-code', null)).toEqual([]);
  });
});

for (const phone of [true, false]) {
  describe(phone ? 'on a phone' : 'on the desktop', () => {
    beforeEach(() => asPhone(phone));

    it('the Hand off tile opens the picker, and a pick makes the new thread and opens it', async () => {
      vi.spyOn(api, 'recheckProviders').mockResolvedValue(PROVIDERS);
      const made = tab({ id: 't2', type: 'codex', label: 'Fix the login bug (→ Codex)' });
      const handoff = vi.spyOn(api, 'handoffTerminal').mockResolvedValue(made);
      const loadTabs = vi.fn(async () => {});
      const markLoading = vi.fn();
      useTabs.setState({ loadTabs, markLoading } as any);
      const onBranched = vi.fn();
      render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={onBranched} />);

      fireEvent.click(screen.getByRole('button', { name: 'Hand off to…' }));
      const picker = await screen.findByTestId('handoff-picker');
      await waitFor(() => expect(within(picker).getAllByRole('listitem')).toHaveLength(2));
      expect(within(picker).queryByRole('button', { name: 'Hand off to Claude Code' })).toBeNull();
      expect(within(picker).queryByRole('button', { name: 'Hand off to Grok' })).toBeNull();

      fireEvent.click(within(picker).getByRole('button', { name: 'Hand off to Codex' }));
      await waitFor(() => expect(onBranched).toHaveBeenCalledWith(made));
      expect(handoff).toHaveBeenCalledWith('t1', 'codex');
      expect(loadTabs).toHaveBeenCalledWith('s1');
      expect(markLoading).toHaveBeenCalledWith('t2');
    });

    it('a refused handoff shows the server\'s reason and keeps the picker open', async () => {
      vi.spyOn(api, 'recheckProviders').mockResolvedValue(PROVIDERS);
      vi.spyOn(api, 'handoffTerminal').mockRejectedValue(new Error('POST /api/terminals/t1/handoff failed: 422 — The thread has no history to hand off yet'));
      render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Hand off to…' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Hand off to OpenCode' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('The thread has no history to hand off yet');
      expect(screen.getByTestId('handoff-picker')).toBeInTheDocument();
    });
  });
}

it('a shell thread has no Hand off tile', () => {
  asPhone(true);
  render(<ThreadMenu at={{ tab: tab({ type: 'shell' }), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Hand off to…' })).toBeNull();
});
