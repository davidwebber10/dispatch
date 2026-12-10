import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemorySection } from './MemoryView';
import { api } from '../../api/client';
import { useMemory } from '../../stores/memory';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import { useAccounts } from '../../stores/accounts';
import { useUsageLimits } from '../../stores/usageLimits';
import type { MemorySettings } from '../../api/types';

/** Settings › Memory › Ask (2026-12-10): the account and the model the Memory tab's Ask runs on. */

let settings: MemorySettings;
const NOW = Date.now();
beforeEach(() => {
  settings = { enabled: true, paused: false, blockChars: 1000, projectsOff: [], available: true, askAccountId: null, askModel: null };
  useMemory.setState({ scopes: null, settings: null, scope: 'you', pages: null, notes: null, block: null, error: null });
  useMemoryBrowser.setState({ projects: null, selection: { kind: 'scope' }, threads: null, thread: null, events: [], highlight: null, hits: null, query: '', error: null });
  vi.spyOn(api, 'memorySettings').mockImplementation(async () => settings);
  vi.spyOn(api, 'memoryUpdateSettings').mockImplementation(async (p) => { settings = { ...settings, ...p }; return settings; });
  vi.spyOn(api, 'memoryScopes').mockResolvedValue({ scopes: [{ scope: 'you', label: 'You', projectId: null, pages: 0, newNotes: 0, remembered: true, archived: false }] });
  vi.spyOn(api, 'memoryProviders').mockResolvedValue({ providers: [] });
  vi.spyOn(api, 'memoryPages').mockResolvedValue({ pages: [] });
  vi.spyOn(api, 'memoryNotes').mockResolvedValue({ notes: [] });
  vi.spyOn(api, 'memoryBlock').mockResolvedValue({ text: '', chars: 0, cap: 1000 });
  vi.spyOn(api, 'memoryEntries').mockResolvedValue({ entries: [] });
  vi.spyOn(api, 'memoryLogProjects').mockResolvedValue({ projects: [] });
  useAccounts.setState({ view: {
    claude: [
      { id: 'cli', label: 'Work (this computer)', isCli: true, addedAt: null },
      { id: 'personal', label: 'Personal', email: 'me@example.com', isCli: false, addedAt: null },
    ],
    codex: [{ id: 'cx', label: 'Codex login', isCli: true, addedAt: null }],
    defaults: { claude: 'cli', codex: 'cx' },
  }, loading: false });
  vi.spyOn(useAccounts.getState(), 'load').mockResolvedValue();
  useUsageLimits.setState({ summary: { warnPercent: 80, paused: [], providers: [
    { provider: 'claude-code', accountId: 'personal', asOf: NOW, windows: { five_hour: { usedPercent: 78, resetsAt: NOW + 3_600_000 }, seven_day: { usedPercent: 92, resetsAt: NOW + 86_400_000 } } },
  ] } } as never);
  vi.spyOn(useUsageLimits.getState(), 'load').mockResolvedValue();
  vi.spyOn(useUsageLimits.getState(), 'refreshFor').mockResolvedValue();
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Settings › Memory › Ask', () => {
  it('the Account menu lists Default, then the Claude accounts only, with their usage; a pick saves askAccountId', async () => {
    render(<MemorySection />);
    const group = await screen.findByRole('group', { name: 'Ask' });
    const combo = within(group).getByRole('combobox', { name: 'Ask account' });
    expect(combo).toHaveTextContent('Default');
    fireEvent.click(combo);
    const list = screen.getByRole('listbox');
    const options = within(list).getAllByRole('option');
    expect(options[0]).toHaveTextContent('Default');
    expect(options[0]).toHaveTextContent('follows Settings › Accounts');
    expect(options.map((o) => o.textContent)).not.toContainEqual(expect.stringContaining('Codex login'));
    expect(options[2]).toHaveTextContent('Personal');
    expect(options[2]).toHaveTextContent('5h 78%');
    fireEvent.click(options[2]);
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenCalledWith({ askAccountId: 'personal' }));
    fireEvent.click(within(group).getByRole('combobox', { name: 'Ask account' }));
    fireEvent.click(within(screen.getByRole('listbox')).getAllByRole('option')[0]);
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenLastCalledWith({ askAccountId: null }));
  });

  it('the Model menu offers Default and the Claude models; a pick saves askModel', async () => {
    render(<MemorySection />);
    const group = await screen.findByRole('group', { name: 'Ask' });
    const combo = within(group).getByRole('combobox', { name: 'Ask model' });
    expect(combo).toHaveTextContent('Default');
    fireEvent.click(combo);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /Opus/ }));
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenCalledWith({ askModel: 'opus' }));
  });

  it('an older daemon that has no Ask settings shows no Ask group', async () => {
    delete settings.askAccountId;
    delete settings.askModel;
    render(<MemorySection />);
    await screen.findByRole('switch', { name: 'Pause' });
    expect(screen.queryByRole('group', { name: 'Ask' })).toBeNull();
  });
});
