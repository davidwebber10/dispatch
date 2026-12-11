import { create } from 'zustand';
import { api } from '../api/client';
import type { MemoryLogProject, MemoryLogThread, MemoryLogEvent, MemoryLogHit, MemoryLogKind } from '../api/types';
import { useMemory } from './memory';
import { useNavigation } from './navigation';
import type { MemoryCite } from '../lib/routes';

/**
 * The memory browser (spec 2026-11-17-memory-design.md, section 5.2): the projects that have a log,
 * the threads of one log, and the events of one thread, in order and verbatim. Its other entries are
 * the You and project scopes of pages and notes (the `useMemory` store shows those).
 *
 * A cite link in a Chat answer (`/memory/<project>/<thread>/<from>-<to>`, web lib/docLinks.ts) opens
 * the browser here: `openCite` goes to the cite's address, and `showCite` selects the project and the
 * thread, loads the events around the range, and highlights it. The same address pasted into the
 * address bar calls `showCite` (stores/navigation.ts `showAddressCite`).
 *
 * A subagent's turns are a log thread of their own (`<parent>~<agent>`), left out of the thread list
 * (`subagentThreads` counts them). The tool call that started one names it (`subagent`); `openSubagent`
 * opens it and keeps the way back to that call (`back`).
 *
 * Events load in pages of PAGE events by event number (ord) through GET /api/memory/log/read; Older and
 * Newer add a page before or after. A response older than the newest request of its kind is dropped.
 */
export const PAGE = 50;
/** How many events before a cited range the browser shows, so the range has its context. */
const LEAD = 5;
/** The desktop reader (2026-12-10): about 5 events before a passage and 10 after, then 20 more at a time. */
export const READER_AFTER = 10;
export const READER_STEP = 20;

export type KindFilter = 'all' | MemoryLogKind;
export type BrowserSelection = { kind: 'log'; project: string } | { kind: 'scope' };
export type Cite = MemoryCite;

export interface MemoryBrowserState {
  projects: MemoryLogProject[] | null;
  selection: BrowserSelection;
  threads: MemoryLogThread[] | null;
  /** How many subagent threads the project's log has, left out of `threads`. */
  subagentThreads: number;
  /** The project's name, as the daemon gives it (a deleted project has a stand-in name). */
  projectName: string | null;
  thread: string | null;
  /** The open thread as the daemon read it (a subagent's thread is not in `threads`; it names its parent). */
  threadInfo: MemoryLogThread | null;
  /** The way back from a subagent's thread: its parent thread, and the event number of the call that started it. */
  back: { thread: string; ord: number | null } | null;
  events: MemoryLogEvent[];
  /** The thread's highest event number. */
  lastOrd: number;
  highlight: { from: number; to: number } | null;
  kinds: KindFilter;
  query: string;
  hits: MemoryLogHit[] | null;
  loading: boolean;
  error: string | null;
  loadProjects: () => Promise<void>;
  selectProject: (project: string) => Promise<void>;
  selectScope: (scope: string) => void;
  selectThread: (thread: string | null, range?: { from: number; to: number }, after?: number) => Promise<void>;
  /** Open the subagent thread that the tool call at `ord` started; `goBack` returns to that call. */
  openSubagent: (thread: string, ord: number) => Promise<void>;
  /** From a subagent's thread to its parent, at the call that started it when known. */
  goBack: () => Promise<void>;
  /** `count`: how many events to add (default PAGE; the desktop reader adds READER_STEP). */
  loadOlder: (count?: number) => Promise<void>;
  loadNewer: (count?: number) => Promise<void>;
  /**
   * The desktop reader (2026-12-10): open a passage of any project's log without loading that
   * project's thread list: about LEAD events before it and READER_AFTER after it, the passage lit.
   */
  openPassage: (c: Cite) => Promise<void>;
  /** The desktop reader: a stored thread from its first event (a row of the Memory tab's list). */
  openThreadStart: (project: string, thread: string) => Promise<void>;
  /** The reader is closed: nothing is open (the Memory tab then shows "Recently retrieved"). */
  closeReader: () => void;
  setKinds: (k: KindFilter) => void;
  search: (q: string) => Promise<void>;
  /** A cite link: go to its address (the Memory view), then `showCite`. */
  openCite: (c: Cite) => Promise<void>;
  /** Select the cite's project and thread, load the range, highlight it. A pasted cite address calls this alone. */
  showCite: (c: Cite) => Promise<void>;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
let threadsReq = 0;
let eventsReq = 0;
let searchReq = 0;

/** Merge a page of events into the loaded ones, in ord order, without twins. */
function merge(a: MemoryLogEvent[], b: MemoryLogEvent[]): MemoryLogEvent[] {
  const by = new Map<number, MemoryLogEvent>();
  for (const e of a) by.set(e.ord, e);
  for (const e of b) by.set(e.ord, e);
  return [...by.values()].sort((x, y) => x.ord - y.ord);
}

export const useMemoryBrowser = create<MemoryBrowserState>((set, get) => ({
  projects: null,
  selection: { kind: 'scope' },
  threads: null,
  subagentThreads: 0,
  projectName: null,
  thread: null,
  threadInfo: null,
  back: null,
  events: [],
  lastOrd: 0,
  highlight: null,
  kinds: 'all',
  query: '',
  hits: null,
  loading: false,
  error: null,

  loadProjects: async () => {
    try {
      const { projects } = await api.memoryLogProjects();
      set({ projects });
    } catch (e) { set({ error: message(e) }); }
  },

  selectProject: async (project) => {
    const mine = ++threadsReq;
    eventsReq++;
    set({ selection: { kind: 'log', project }, threads: null, subagentThreads: 0, thread: null, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: null, query: '', hits: null, error: null });
    try {
      const r = await api.memoryLogThreads(project);
      if (mine === threadsReq) set({ threads: r.threads, subagentThreads: r.subagentThreads ?? 0, projectName: r.project.name });
    } catch (e) { if (mine === threadsReq) set({ error: message(e), threads: [] }); }
  },

  selectScope: (scope) => {
    threadsReq++; eventsReq++;
    set({ selection: { kind: 'scope' }, threads: null, subagentThreads: 0, thread: null, threadInfo: null, back: null, events: [], highlight: null, query: '', hits: null, error: null });
    if (useMemory.getState().scope !== scope) useMemory.getState().setScope(scope);
  },

  selectThread: async (thread, range, after) => {
    const sel = get().selection;
    if (sel.kind !== 'log') return;
    const mine = ++eventsReq;
    // Any open other than openSubagent's drops the way back (openSubagent sets it again after this).
    if (!thread) { set({ thread: null, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: null }); return; }
    const from = range ? Math.max(1, range.from - LEAD) : 1;
    // A range (a cite or a search hit) shows every kind, so the range keeps its context.
    set({ thread, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: range ?? null, loading: true, error: null, ...(range ? { kinds: 'all' as const } : {}) });
    try {
      // `after` (the reader): the range and that many events after it; else a page from the lead.
      const to = range && after !== undefined ? Math.max(range.to, range.from) + after : from + PAGE - 1;
      const r = await api.memoryLogRead(sel.project, thread, from, to);
      if (mine !== eventsReq) return;
      let events = r.events;
      // A long cited range may need more than one page.
      if (range && events.length && events[events.length - 1].ord < range.to && r.next) {
        const more = await api.memoryLogRead(sel.project, thread, r.next, range.to);
        if (mine !== eventsReq) return;
        events = merge(events, more.events);
      }
      // A subagent's thread opened another way (a cite) still leads back to its parent.
      const back = get().back ?? (r.thread?.parent ? { thread: r.thread.parent.thread, ord: null } : null);
      set({ events, lastOrd: r.last, loading: false, threadInfo: r.thread ?? null, back, ...(r.project?.name ? { projectName: r.project.name } : {}) });
    } catch (e) { if (mine === eventsReq) set({ error: message(e), loading: false }); }
  },

  openSubagent: async (thread, ord) => {
    const parent = get().thread;
    const p = get().selectThread(thread);
    if (parent) set({ back: { thread: parent, ord } });
    await p;
  },

  goBack: async () => {
    const back = get().back;
    if (!back) return;
    await get().selectThread(back.thread, back.ord ? { from: back.ord, to: back.ord } : undefined);
  },

  loadOlder: async (count = PAGE) => {
    const { selection: sel, thread, events } = get();
    if (sel.kind !== 'log' || !thread || !events.length || events[0].ord <= 1) return;
    const mine = ++eventsReq;
    const to = events[0].ord - 1;
    set({ loading: true });
    try {
      const r = await api.memoryLogRead(sel.project, thread, Math.max(1, to - count + 1), to);
      if (mine === eventsReq) set({ events: merge(r.events, get().events), lastOrd: r.last, loading: false });
    } catch (e) { if (mine === eventsReq) set({ error: message(e), loading: false }); }
  },

  loadNewer: async (count = PAGE) => {
    const { selection: sel, thread, events, lastOrd } = get();
    if (sel.kind !== 'log' || !thread) return;
    const from = events.length ? events[events.length - 1].ord + 1 : 1;
    if (events.length && from > lastOrd) return;
    const mine = ++eventsReq;
    set({ loading: true });
    try {
      const r = await api.memoryLogRead(sel.project, thread, from, from + count - 1);
      if (mine === eventsReq) set({ events: merge(get().events, r.events), lastOrd: r.last, loading: false });
    } catch (e) { if (mine === eventsReq) set({ error: message(e), loading: false }); }
  },

  setKinds: (kinds) => set({ kinds }),

  search: async (q) => {
    const sel = get().selection;
    set({ query: q });
    const mine = ++searchReq;
    if (sel.kind !== 'log' || !q.trim()) { set({ hits: null }); return; }
    try {
      const { results } = await api.memorySearchLog(q, sel.project);
      if (mine === searchReq) set({ hits: results });
    } catch (e) { if (mine === searchReq) set({ error: message(e), hits: [] }); }
  },

  openPassage: async (c) => {
    // Another project: its thread list is not loaded here (the reader does not need it); a later
    // selectProject (the phone's list) loads it.
    if (get().selection.kind !== 'log' || (get().selection as { project: string }).project !== c.project) {
      threadsReq++;
      set({ selection: { kind: 'log', project: c.project }, threads: null, subagentThreads: 0, projectName: null, query: '', hits: null, error: null });
    }
    await get().selectThread(c.thread, { from: c.from, to: Math.max(c.from, c.to) }, READER_AFTER);
  },

  openThreadStart: async (project, thread) => {
    if (get().selection.kind !== 'log' || (get().selection as { project: string }).project !== project) {
      threadsReq++;
      set({ selection: { kind: 'log', project }, threads: null, subagentThreads: 0, projectName: null, query: '', hits: null, error: null });
    }
    await get().selectThread(thread);
  },

  closeReader: () => {
    eventsReq++;
    set({ thread: null, threadInfo: null, back: null, events: [], lastOrd: 0, highlight: null, loading: false });
  },

  openCite: async (c) => {
    useNavigation.getState().navigate({ view: 'memory', cite: c });
    await get().showCite(c);
  },

  showCite: async (c) => {
    // A cite is a fresh look: an earlier search in the browser no longer applies.
    searchReq++;
    set({ query: '', hits: null });
    if (get().selection.kind !== 'log' || (get().selection as { project: string }).project !== c.project || get().threads === null) {
      await get().selectProject(c.project);
    }
    await get().selectThread(c.thread, { from: c.from, to: Math.max(c.from, c.to) });
  },
}));

/** The words for an event's kind (the filter and the event row). */
export const KIND_LABEL: Record<MemoryLogKind, string> = { user: 'You', assistant: 'Agent', tool_call: 'Tool call', tool_result: 'Tool result' };
