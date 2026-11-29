import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThreadMenu } from './ThreadMenu';
import { NewThreadModal, handoffHarnesses } from './NewThreadModal';
import { usePluginRegistry } from '../../plugins/registry';
import { useTabs } from '../../stores/tabs';
import { api } from '../../api/client';
import { HARNESSES } from '../../lib/harnesses';
import type { ProviderStatus, Terminal } from '../../api/types';

// "Hand off to" (owner, 2026-11-28): the tile beside Branch opens the New Thread dialog itself, in
// handoff mode: the harness AND model picker, only harnesses that can take a replayed conversation
// (never the plain Terminal, never the source's own), and Start sends `handoffFrom`.

const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the login bug', config: {}, status: 'waiting', createdAt: '2026-11-28T00:00:00Z', ...over } as Terminal);
const prov = (name: ProviderStatus['name']): ProviderStatus => ({ name, installed: true, signedIn: true });

function asPhone(on: boolean) {
  Object.defineProperty(window, 'innerWidth', { value: on ? 390 : 1024, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: on, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
  vi.spyOn(api, 'getHarnessCapabilities').mockResolvedValue(HARNESSES.map((h) => ({ ...h, capabilities: { resume: true, branch: false, permissions: true, telemetry: { structured: true, pty: true }, coordinator: false } })) as any);
  vi.spyOn(api, 'recheckProviders').mockResolvedValue([prov('claude'), prov('codex'), prov('grok'), prov('opencode')]);
  vi.spyOn(api, 'getHarnessSettings').mockResolvedValue({ settings: {}, opencodeKey: { secret: 'OPENROUTER_API_KEY', present: true }, opencodeModels: [{ label: 'Kimi', model: 'openrouter/moonshot/kimi' }] } as any);
  vi.spyOn(api, 'getAccounts').mockRejectedValue(new Error('no accounts route'));
  vi.spyOn(api, 'getGitStatus').mockResolvedValue({ branch: 'main', files: [] } as any);
  vi.spyOn(api, 'recentCcSessions').mockResolvedValue([]);
  vi.spyOn(api, 'recentCodexSessions').mockResolvedValue([]);
  vi.spyOn(useTabs.getState(), 'loadTabs').mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const strip = () => screen.getAllByRole('button').filter((b) => ['Claude Code', 'Codex', 'Grok', 'OpenCode', 'Terminal'].includes(b.getAttribute('aria-label') ?? b.textContent ?? ''));
const stripNames = () => strip().map((b) => b.getAttribute('aria-label') ?? b.textContent);

describe('handoffHarnesses', () => {
  it('keeps only chat agents, never the plain shell, never the source harness', () => {
    expect(handoffHarnesses(HARNESSES, 'claude-code').map((h) => h.type)).toEqual(['codex', 'grok', 'opencode', 'antigravity']);
    expect(handoffHarnesses(HARNESSES, 'codex').map((h) => h.type)).toEqual(['claude-code', 'grok', 'opencode', 'antigravity']);
    // Antigravity is chat-only, so it takes a handoff and gives one; it is never its own target.
    expect(handoffHarnesses(HARNESSES, 'antigravity').map((h) => h.type)).toEqual(['claude-code', 'codex', 'grok', 'opencode']);
    expect(handoffHarnesses(HARNESSES, 'grok').some((h) => h.type === 'shell')).toBe(false);
  });
});

for (const phone of [true, false]) {
  describe(phone ? 'on a phone' : 'on the desktop', () => {
    beforeEach(() => asPhone(phone));

    it('the Hand off tile opens the New Thread dialog in handoff mode: no Terminal, no source harness', async () => {
      render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Hand off to…' }));
      expect(await screen.findByTestId('handoff-intro')).toHaveTextContent('Fix the login bug');
      await waitFor(() => expect(screen.getByRole('button', { name: /^Hand off to Codex$/ })).toBeEnabled());
      expect(screen.queryByText('Terminal')).toBeNull();
      expect(screen.queryByText('Claude Code')).toBeNull();
      expect(screen.getByRole('combobox', { name: 'Model' })).toBeInTheDocument();
      // No mode, worktree or resume in a handoff: it is always Pretty, in the source's folder.
      expect(screen.queryByRole('button', { name: 'CLI mode' })).toBeNull();
      expect(screen.queryByRole('switch', { name: 'Run in a new worktree' })).toBeNull();
      expect(screen.queryByText(/resume a recent/i)).toBeNull();
    });
  });
}

it('Start sends the picked harness and model with handoffFrom, and opens the new thread', async () => {
  asPhone(false);
  const create = vi.spyOn(api, 'createTerminal').mockResolvedValue({ id: 't2' } as Terminal);
  const made = tab({ id: 't2', type: 'codex' });
  vi.spyOn(api, 'getTerminal').mockResolvedValue(made);
  const onBranched = vi.fn();
  render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={onBranched} />);
  fireEvent.click(screen.getByRole('button', { name: 'Hand off to…' }));
  await waitFor(() => expect(screen.getByRole('button', { name: /^Hand off to Codex$/ })).toBeEnabled());
  fireEvent.click(screen.getByRole('combobox', { name: 'Model' }));
  fireEvent.click(screen.getByRole('option', { name: /^GPT-6 Astra/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Hand off to Codex$/ }));
  await waitFor(() => expect(create).toHaveBeenCalledWith('s1', {
    type: 'codex', externalId: undefined, handoffFrom: 't1',
    config: { transport: 'structured', model: 'gpt-6-astra' },
  }));
  await waitFor(() => expect(onBranched).toHaveBeenCalledWith(made));
});

it('a Codex source hands off to Claude Code, Grok or OpenCode, never Codex', async () => {
  asPhone(false);
  render(<NewThreadModal sessionId="s1" handoff={tab({ type: 'codex' })} onClose={() => {}} onCreated={() => {}} />);
  await waitFor(() => expect(screen.getByRole('button', { name: /^Hand off to Claude Code$/ })).toBeEnabled());
  const dialog = screen.getByTestId('handoff-intro').parentElement!;
  expect(within(dialog).queryByText('Codex')).toBeNull();
  expect(within(dialog).queryByText('Terminal')).toBeNull();
});

it('the plain New Thread dialog still offers Terminal', async () => {
  asPhone(false);
  render(<NewThreadModal sessionId="s1" onClose={() => {}} onCreated={() => {}} />);
  await waitFor(() => expect(screen.getByRole('button', { name: /start new thread/i })).toBeEnabled());
  expect(screen.getByText('Terminal')).toBeInTheDocument();
  expect(screen.queryByTestId('handoff-intro')).toBeNull();
});

it('a shell thread has no Hand off tile', () => {
  asPhone(true);
  render(<ThreadMenu at={{ tab: tab({ type: 'shell' }), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
  expect(screen.queryByRole('button', { name: 'Hand off to…' })).toBeNull();
});
