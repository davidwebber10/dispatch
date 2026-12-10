import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { MemoryView, MemorySection } from './MemoryView';
import { api } from '../../api/client';
import { useMemory } from '../../stores/memory';
import { useMemoryBrowser } from '../../stores/memoryBrowser';
import type { MemoryNote, MemoryPage, MemoryPageSummary, MemorySettings, MemoryProviderInfo, MemoryEntry } from '../../api/types';
import { ApiError } from '../../api/client';
import { pickOption, selectedText } from '../../test/select';

const page: MemoryPage = {
  id: 1, scope: 'project:p1', slug: 'deploy', description: 'How to deploy', body: '# Deploy\n\nUse the workflow.', pinned: true, status: 'active',
  createdAt: '2026-11-19T10:00:00Z', updatedAt: '2026-11-19T10:00:00Z', updatedBy: 'user', verifiedAt: null, readCount: 2, lastReadAt: null, sha: 'abc',
};
const summary: MemoryPageSummary = (({ body: _b, ...rest }) => ({ ...rest, bytes: 30 }))(page);
const note: MemoryNote = { id: 7, scope: 'project:p1', text: 'Tests need FOO=1.', aboutSlug: null, origin: 'thread', terminalId: 't1', harness: 'codex', askedByUser: false, externalContext: false, sourceRef: null, createdAt: '2026-11-19T11:00:00Z', status: 'new' };
let settings: MemorySettings;
const prov = (id: MemoryProviderInfo['id'], label: string, state: MemoryProviderInfo['status']['state'], reading = true): MemoryProviderInfo => ({
  id, label, reading, entries: id === 'claude' ? 1 : 0, status: { native: id !== 'opencode', state, location: null },
  capabilities: { scopes: id === 'opencode' ? [] : id === 'codex' ? ['you'] : ['project'], write: id === 'opencode' ? 'none' : id === 'codex' ? 'instructions' : 'memory', delete: id === 'claude', loadedByHarness: id !== 'dispatch' },
});
const entry: MemoryEntry = { id: 5, provider: 'claude', scope: 'project:p1', rel: 'testing.md', sha: 's1', mtimeMs: 0, title: 'testing', description: 'How to run tests', text: '---\nname: testing\n---\nRun with FOO=1.\n', writable: true, syncedAt: '' };

beforeEach(() => {
  settings = { enabled: true, paused: false, blockChars: 4000, projectsOff: [], available: true };
  useMemory.setState({ scopes: null, settings: null, scope: 'project:p1', pages: null, notes: null, block: null, error: null });
  useMemoryBrowser.setState({ projects: null, selection: { kind: 'scope' }, threads: null, thread: null, events: [], highlight: null, hits: null, query: '', error: null });
  vi.spyOn(api, 'memoryLogProjects').mockResolvedValue({ projects: [] });
  vi.spyOn(api, 'memoryRecent').mockResolvedValue({ threads: [], more: false });
  vi.spyOn(api, 'memoryRetrievals').mockResolvedValue({ items: [], week: { lookups: 0, threads: 0, empty: 0 } });
  vi.spyOn(api, 'memoryScopes').mockResolvedValue({ scopes: [
    { scope: 'you', label: 'You', projectId: null, pages: 0, newNotes: 0, remembered: true, archived: false },
    { scope: 'project:p1', label: 'web-app', projectId: 'p1', pages: 1, newNotes: 1, remembered: true, archived: false },
  ] });
  vi.spyOn(api, 'memorySettings').mockImplementation(async () => settings);
  vi.spyOn(api, 'memoryUpdateSettings').mockImplementation(async (p) => { settings = { ...settings, ...p }; return settings; });
  vi.spyOn(api, 'memoryPages').mockResolvedValue({ pages: [summary] });
  vi.spyOn(api, 'memoryNotes').mockResolvedValue({ notes: [note] });
  vi.spyOn(api, 'memoryBlock').mockResolvedValue({ text: '## Memory\n\nYou have a memory…', chars: 1234, cap: 4000 });
  vi.spyOn(api, 'memoryPage').mockResolvedValue({ page, notes: [] });
  vi.spyOn(api, 'memoryAddNote').mockResolvedValue({ ...note, id: 8, origin: 'user', text: 'by hand' });
  vi.spyOn(api, 'memoryDeleteNote').mockResolvedValue({ ok: true });
  vi.spyOn(api, 'memoryUpdatePage').mockResolvedValue({ ...page, body: 'new text', sha: 'def' });
  vi.spyOn(api, 'memoryProviders').mockResolvedValue({ providers: [prov('dispatch', 'Dispatch', 'on'), prov('claude', 'Claude Code', 'on'), prov('codex', 'Codex', 'off'), prov('grok', 'Grok', 'not-installed'), prov('opencode', 'OpenCode', 'not-supported', false)] });
  vi.spyOn(api, 'memoryEntries').mockResolvedValue({ entries: [entry] });
  vi.spyOn(api, 'memorySetProviderRead').mockResolvedValue({ providers: [] });
  vi.spyOn(api, 'memoryAddEntry').mockResolvedValue({ ok: true, entry });
  vi.spyOn(api, 'memoryUpdateEntry').mockRejectedValue(new ApiError('PUT failed: 409', 409));
});
afterEach(() => { vi.restoreAllMocks(); });

// Since the redesign (2026-12-10) scopes, pages, notes, providers and switches live in Settings ›
// Memory (MemorySection); the desktop Memory tab searches, reads and asks the stored threads.
describe('Settings › Memory: scopes, pages, notes, providers (spec 2026-11-17, part 5)', () => {
  it('shows the scope picker, what threads see, the pages and the new notes of the scope', async () => {
    render(<MemorySection />);
    expect(await screen.findByText(/What threads see \(1,234 of 4,000 characters\)/)).toBeTruthy();
    expect(selectedText('Show')).toContain('web-app: pages and notes');
    expect(screen.getByRole('button', { name: 'deploy: open' })).toBeTruthy();
    expect(screen.getByText('Tests need FOO=1.')).toBeTruthy();
    expect(api.memoryBlock).toHaveBeenCalledWith('p1');
  });

  it('the desktop Memory tab no longer shows them', async () => {
    render(<MemoryView />);
    expect(await screen.findByRole('complementary', { name: 'Memory' })).toBeTruthy();
    expect(screen.queryByText(/What threads see/)).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'deploy: open' })).toBeNull();
  });

  it('adds and deletes a note; pauses memory; turns the project off', async () => {
    render(<MemorySection />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'New note' }), { target: { value: 'by hand' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.memoryAddNote).toHaveBeenCalledWith({ scope: 'project:p1', text: 'by hand' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete note 7' }));
    await waitFor(() => expect(api.memoryDeleteNote).toHaveBeenCalledWith(7));
    fireEvent.click(screen.getByRole('switch', { name: 'Pause' }));
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenCalledWith({ paused: true }));
    fireEvent.click(screen.getByRole('switch', { name: 'Remember this project' }));
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenCalledWith({ projectsOff: ['p1'] }));
  });

  it('Conversations search shows the kind of each log event and opens the browser at that event', async () => {
    vi.spyOn(api, 'memorySearchLog').mockResolvedValue({ results: [
      { project: 'p1', projectName: 'web-app', seq: 3, thread: 't1', threadName: 'Deploy thread', ord: 3, kind: 'tool_result', tool: 'Bash', at: '2026-12-01T10:00:00Z', snippet: 'rolled \u0002out\u0003' },
      { project: 'p1', projectName: 'web-app', seq: 1, thread: 't1', threadName: 'Deploy thread', ord: 1, kind: 'user', tool: null, at: '2026-12-01T09:59:00Z', snippet: 'roll \u0002out\u0003 please' },
    ] });
    render(<MemorySection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Conversations' }));
    fireEvent.change(screen.getByPlaceholderText('Search past conversations…'), { target: { value: 'out' } });
    expect(await screen.findByText('Deploy thread · tool result Bash')).toBeTruthy();
    expect(screen.getByText('Deploy thread · you')).toBeTruthy();
    expect(api.memorySearchLog).toHaveBeenCalledWith('out', 'p1');
    const open = vi.spyOn(useMemoryBrowser.getState(), 'openCite').mockResolvedValue();
    fireEvent.click(screen.getByRole('button', { name: 'Open Deploy thread at event 3' }));
    expect(open).toHaveBeenCalledWith({ project: 'p1', thread: 't1', from: 3, to: 3 });
  });

  it('forgets a project\'s log after a confirmation', async () => {
    vi.spyOn(api, 'memoryForgetLog').mockResolvedValue({ erased: ['p1'] });
    render(<MemorySection />);
    fireEvent.click(await screen.findByRole('button', { name: "Forget this project's log" }));
    fireEvent.click(await screen.findByRole('button', { name: 'Forget' }));
    await waitFor(() => expect(api.memoryForgetLog).toHaveBeenCalledWith('p1'));
  });

  it('off (the default): one row with its switch and one sentence; the switch turns memory on', async () => {
    settings = { ...settings, enabled: false, available: false };
    render(<MemoryView />);
    expect(await screen.findByText(/When memory is on, threads keep notes between threads/)).toBeTruthy();
    expect(screen.queryByRole('complementary', { name: 'Memory' })).toBeNull();
    fireEvent.click(screen.getByRole('switch', { name: 'Memory' }));
    await waitFor(() => expect(api.memoryUpdateSettings).toHaveBeenCalledWith({ enabled: true }));
    expect(await screen.findByRole('complementary', { name: 'Memory' })).toBeTruthy();
  });

  it('Settings > Memory (the phone) is the same: off shows only the switch', async () => {
    settings = { ...settings, enabled: false, available: false };
    render(<MemorySection />);
    expect(await screen.findByRole('switch', { name: 'Memory' })).toBeTruthy();
    expect(screen.queryByRole('switch', { name: 'Pause' })).toBeNull();
  });

  it('providers: a state chip per provider and the "Dispatch reads it" switch; entries grouped with their source', async () => {
    render(<MemorySection />);
    expect(await screen.findByTestId('provider-state-claude')).toHaveTextContent('On');
    expect(screen.getByTestId('provider-state-codex')).toHaveTextContent('Off in Codex');
    expect(screen.getByTestId('provider-state-grok')).toHaveTextContent('Not installed');
    expect(screen.getByTestId('provider-state-opencode')).toHaveTextContent('Not supported');
    expect(screen.getByText(/No own memory; uses Dispatch memory/)).toBeTruthy();
    expect(screen.getByText('From Claude Code')).toBeTruthy();
    fireEvent.click(screen.getByRole('switch', { name: 'Dispatch reads Claude Code' }));
    await waitFor(() => expect(api.memorySetProviderRead).toHaveBeenCalledWith('claude', false));
  });

  it('Add memory saves to Claude Code (this project) through the provider', async () => {
    render(<MemorySection />);
    fireEvent.change(await screen.findByRole('textbox', { name: 'New note' }), { target: { value: 'Deploy to stage first' } });
    pickOption('Save to', 'Claude Code (this project)');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.memoryAddEntry).toHaveBeenCalledWith('claude', { scope: 'project:p1', title: 'Deploy to stage first', text: 'Deploy to stage first' }));
    expect(api.memoryAddNote).not.toHaveBeenCalled();
  });

  it('an entry edit from a stale copy is refused: the screen says the file changed and nothing is overwritten', async () => {
    render(<MemorySection />);
    fireEvent.click(await screen.findByRole('button', { name: 'testing: open' }));
    expect(await screen.findByTestId('memory-entry-text')).toHaveTextContent('Run with FOO=1.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Entry text' }), { target: { value: 'mine' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The file changed since you opened it');
    expect(api.memoryUpdateEntry).toHaveBeenCalledWith(5, 'mine', 's1');
  });

  it('opens a page and saves an edit with the sha it started from', async () => {
    render(<MemorySection />);
    fireEvent.click(await screen.findByRole('button', { name: 'deploy: open' }));
    expect(await screen.findByTestId('memory-page-body')).toHaveTextContent('Use the workflow.');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Page text' }), { target: { value: 'new text' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.memoryUpdatePage).toHaveBeenCalledWith(1, { description: 'How to deploy', body: 'new text', expectedSha: 'abc' }));
  });
});
