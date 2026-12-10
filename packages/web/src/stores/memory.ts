import { useEffect } from 'react';
import { create } from 'zustand';
import { api } from '../api/client';
import type { MemoryScopeInfo, MemoryPageSummary, MemoryNote, MemorySettings, MemoryProviderInfo, MemoryEntry, MemoryRetrieval, MemoryRetrievals } from '../api/types';
import type { ServerEvent } from '../api/server-events';

/**
 * The Memory tab's data (docs/superpowers/specs/2026-11-17-memory-design.md, part 5). The scopes,
 * the settings, and the pages, new notes and block of the scope on screen. `memory:changed` loads
 * the scope list again, and the open scope when it changed. A response older than the newest
 * request for the same thing is dropped (the ledger card's pattern).
 */
export interface MemoryState {
  /** Null until the first load (the tab is the only place that loads it). */
  scopes: MemoryScopeInfo[] | null;
  settings: MemorySettings | null;
  /** The scope on screen. Remembered per device. */
  scope: string;
  pages: MemoryPageSummary[] | null;
  notes: MemoryNote[] | null;
  block: { text: string; chars: number; cap: number } | null;
  /** The memory providers (Dispatch and the harnesses), for the scope on screen. */
  providers: MemoryProviderInfo[] | null;
  /** The harness entries Dispatch mirrors for the scope on screen. */
  entries: MemoryEntry[] | null;
  error: string | null;
  /**
   * "Recently retrieved" (the Memory tab, 2026-12-10): the memory lookups threads made, newest
   * first, and the week's totals. Null until the tab loads it; then `memory:retrieval` adds each new one.
   */
  retrievals: MemoryRetrievals | null;
  retrievalsError: string | null;
  loadRetrievals: () => Promise<void>;
  setScope: (scope: string) => void;
  load: () => Promise<void>;
  /** The settings only (the rail asks: memory is off by default and its item shows only when on). */
  loadSettings: () => Promise<void>;
  loadScope: () => Promise<void>;
  updateSettings: (patch: Partial<Omit<MemorySettings, 'available'>>) => Promise<void>;
  applyEvent: (e: ServerEvent) => void;
  /** After a reconnect: load again, if the tab was ever shown. */
  reloadAll: () => Promise<void>;
}

const SCOPE_KEY = 'dispatch:memory-scope';
const loadScopeKey = (): string => { try { return localStorage.getItem(SCOPE_KEY) || 'you'; } catch { return 'you'; } };
const saveScopeKey = (v: string): void => { try { localStorage.setItem(SCOPE_KEY, v); } catch { /* ignore */ } };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let scopeRequest = 0;
let listRequest = 0;

/** The project id of a scope key, else null. */
export const projectOfScope = (scope: string): string | null => (scope.startsWith('project:') ? scope.slice(8) : null);

export const useMemory = create<MemoryState>((set, get) => ({
  scopes: null,
  settings: null,
  scope: loadScopeKey(),
  pages: null,
  notes: null,
  block: null,
  providers: null,
  entries: null,
  error: null,
  retrievals: null,
  retrievalsError: null,
  loadRetrievals: async () => {
    try { set({ retrievals: await api.memoryRetrievals(50), retrievalsError: null }); } catch (e) { set({ retrievalsError: message(e) }); }
  },
  setScope: (scope) => {
    saveScopeKey(scope);
    set({ scope, pages: null, notes: null, block: null, providers: null, entries: null });
    void get().loadScope();
  },
  load: async () => {
    const request = ++listRequest;
    try {
      const [{ scopes }, settings] = await Promise.all([api.memoryScopes(), api.memorySettings()]);
      if (request !== listRequest) return;
      set({ scopes, settings, error: null });
      // A remembered scope that is gone (a deleted project): back to You.
      if (!scopes.some((s) => s.scope === get().scope)) get().setScope('you');
    } catch (e) {
      if (request === listRequest) set({ error: message(e) });
    }
    await get().loadScope();
  },
  loadScope: async () => {
    const request = ++scopeRequest;
    const scope = get().scope;
    try {
      // The providers first: asking for them syncs the mirror (opening the tab is a sync point, spec 4.8).
      const { providers } = await api.memoryProviders(projectOfScope(scope));
      const [{ pages }, { notes }, block, { entries }] = await Promise.all([
        api.memoryPages(scope), api.memoryNotes(scope, 'new'), api.memoryBlock(projectOfScope(scope)), api.memoryEntries(scope),
      ]);
      if (request === scopeRequest && get().scope === scope) set({ pages, notes, block, providers, entries, error: null });
    } catch (e) {
      if (request === scopeRequest) set({ error: message(e) });
    }
  },
  loadSettings: async () => {
    try { set({ settings: await api.memorySettings() }); } catch { /* an older daemon, or offline: the item stays hidden */ }
  },
  updateSettings: async (patch) => {
    try {
      const settings = await api.memoryUpdateSettings(patch);
      set({ settings, error: null });
    } catch (e) { set({ error: message(e) }); }
  },
  applyEvent: (e) => {
    if (e.type === 'memory:retrieval') { addRetrieval(e as unknown as Record<string, unknown>); return; }
    if (e.type !== 'memory:changed' || typeof e.scope !== 'string') return;
    // A forget deletes retrieval rows too: the list on screen is read again.
    if (get().retrievals !== null) void get().loadRetrievals();
    if (get().scopes !== null) void get().load();
    else if (get().settings !== null) void get().loadSettings(); // the rail follows the switch
  },
  reloadAll: async () => {
    if (get().scopes !== null) await get().load();
    else if (get().settings !== null) await get().loadSettings();
  },
}));

/**
 * A `memory:retrieval` event: the new lookup goes on top (once), and the week's totals count it. A known id
 * replaces its row in place (the joined row of one memory_search).
 * The payload is the Retrieval itself or `{ retrieval }`; anything else is ignored (an older or newer daemon).
 */
function addRetrieval(e: Record<string, unknown>): void {
  const cur = useMemory.getState().retrievals;
  if (!cur) return;
  const r = (e.retrieval && typeof e.retrieval === 'object' ? e.retrieval : e) as Partial<MemoryRetrieval>;
  if (typeof r.id !== 'number' || typeof r.at !== 'string' || typeof r.tool !== 'string' || !r.thread || !Array.isArray(r.refs)) return;
  const item = r as MemoryRetrieval;
  const at = cur.items.findIndex((x) => x.id === item.id);
  if (at >= 0) {
    // The second call of one memory_search: the server sends the joined row again with the same id. It replaces
    // the row where it is; the week's lookups stay, and an empty row that now has results is no longer empty.
    const was = cur.items[at].resultCount === 0 ? 1 : 0;
    const now = item.resultCount === 0 ? 1 : 0;
    const items = cur.items.slice();
    items[at] = item;
    useMemory.setState({ retrievals: { items, week: { ...cur.week, empty: Math.max(0, cur.week.empty - was + now) } } });
    return;
  }
  useMemory.setState({ retrievals: {
    items: [item, ...cur.items].slice(0, 50),
    week: { ...cur.week, lookups: cur.week.lookups + 1, empty: cur.week.empty + (item.resultCount === 0 ? 1 : 0) },
  } });
}

let settingsAsked = false;
/**
 * Memory is on (owner, 2026-11-19: off by default). The rail, the hosted rail and the command palette
 * show Memory only then; Settings > Memory always shows, with its switch.
 */
export function useMemoryOn(): boolean {
  useEffect(() => {
    if (settingsAsked) return;
    settingsAsked = true;
    void useMemory.getState().loadSettings();
  }, []);
  return useMemory((s) => s.settings?.enabled === true);
}
