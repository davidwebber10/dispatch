import { create } from 'zustand';
import { api } from '../api/client';
import type { MemoryAskResult, MemoryAskSource, MemoryLogHit, MemoryRecentThread } from '../api/types';
import { useMemoryBrowser } from './memoryBrowser';

/**
 * The desktop Memory tab (redesign 2026-12-10, board "Results 2 riff B" and "Ask riff A"). The left
 * column lists stored threads (no query), passages grouped under their threads (a query in Search),
 * or the numbered sources of an answer (Ask). The reader on the right is the memory browser's thread
 * (stores/memoryBrowser.ts `openPassage`); this store holds the list, the filters and the answer.
 *
 * Filters: Project (any log, or Chat), Said by (You: the user's words; Thread: the thread's own turns,
 * its tool calls and their results; All), When (7 days, 30 days, All). The search API filters by
 * project only, so Said by and When filter the hits here; When also filters the stored threads.
 */
export type ExploreMode = 'search' | 'ask';
export type SaidBy = 'you' | 'thread';
export type WhenRange = '7d' | '30d';

/** Stored threads per page of GET /log/recent. */
export const RECENT_PAGE = 50;
/** Hits asked of the search: more than its default 20, since Said by and When can drop some. */
export const SEARCH_LIMIT = 60;

const DAY = 86_400_000;
const WHEN_MS: Record<WhenRange, number> = { '7d': 7 * DAY, '30d': 30 * DAY };

/** Whether a time is inside the When filter (null: no filter; a missing time stays in). */
export function withinWhen(iso: string | null | undefined, when: WhenRange | null, now = Date.now()): boolean {
  if (!when || !iso) return true;
  const t = Date.parse(iso);
  return Number.isNaN(t) || now - t <= WHEN_MS[when];
}

/** Whether a hit matches Said by: You is the user's words, Thread is everything else the thread logged. */
export function saidByMatches(kind: MemoryLogHit['kind'], saidBy: SaidBy | null): boolean {
  if (!saidBy) return true;
  return saidBy === 'you' ? kind === 'user' : kind !== 'user';
}

/** The newest time of a stored thread: the server's sort key (`lastAt ?? createdAt`), so days follow its order. */
export const threadTime = (t: Pick<MemoryRecentThread, 'lastAt' | 'createdAt'>): string | null => t.lastAt ?? t.createdAt;

/** Hits grouped under their thread, in the order of each thread's best hit. */
export interface HitGroup { key: string; project: string; projectName: string; thread: string; threadName: string; at: string | null; hits: MemoryLogHit[] }
export function groupHits(hits: MemoryLogHit[]): HitGroup[] {
  const by = new Map<string, HitGroup>();
  for (const h of hits) {
    const key = `${h.project}\u0000${h.thread}`;
    let g = by.get(key);
    if (!g) { g = { key, project: h.project, projectName: h.projectName ?? h.project, thread: h.thread, threadName: h.threadName || h.thread, at: h.at, hits: [] }; by.set(key, g); }
    g.hits.push(h);
    if (h.at && (!g.at || h.at > g.at)) g.at = h.at;
  }
  // In a thread, the passages read in their order in the thread.
  for (const g of by.values()) g.hits.sort((a, b) => a.ord - b.ord);
  return [...by.values()];
}

export interface AskState {
  q: string;
  busy: boolean;
  result: MemoryAskResult | null;
  error: string | null;
  /** "Ask about this thread": the thread the answer is restricted to. */
  about: { project: string; thread: string; name: string } | null;
}

export interface MemoryExploreState {
  mode: ExploreMode;
  query: string;
  project: string | null;
  saidBy: SaidBy | null;
  when: WhenRange | null;
  /** Stored threads (no query): newest first. Null until loaded. */
  recent: MemoryRecentThread[] | null;
  recentMore: boolean;
  recentLoading: boolean;
  /** The query the hits are for; null: no search on screen. */
  searched: string | null;
  hits: MemoryLogHit[] | null;
  searching: boolean;
  /** The keyboard's place in the passages (index into the shown hits), or -1. */
  cursor: number;
  ask: AskState;
  /** The source of the answer open in the reader. */
  activeSource: number | null;
  error: string | null;
  setMode: (m: ExploreMode) => void;
  setQuery: (q: string) => void;
  setProject: (p: string | null) => void;
  setSaidBy: (v: SaidBy | null) => void;
  setWhen: (v: WhenRange | null) => void;
  setCursor: (i: number) => void;
  loadRecent: () => Promise<void>;
  loadMoreRecent: () => Promise<void>;
  search: (q: string) => Promise<void>;
  askNow: (q: string, about?: AskState['about']) => Promise<void>;
  openSource: (s: MemoryAskSource) => Promise<void>;
  clearAsk: () => void;
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
let recentReq = 0;
let searchReq = 0;
let askReq = 0;

const NO_ASK: AskState = { q: '', busy: false, result: null, error: null, about: null };

export const useMemoryExplore = create<MemoryExploreState>((set, get) => ({
  mode: 'search',
  query: '',
  project: null,
  saidBy: null,
  when: null,
  recent: null,
  recentMore: false,
  recentLoading: false,
  searched: null,
  hits: null,
  searching: false,
  cursor: -1,
  ask: NO_ASK,
  activeSource: null,
  error: null,

  // The text stays when the mode changes (board ModeUX A).
  setMode: (mode) => set({ mode }),
  setQuery: (query) => set({ query }),
  setProject: (project) => {
    set({ project, cursor: -1 });
    void get().loadRecent();
    const q = get().searched;
    if (q) void get().search(q);
  },
  setSaidBy: (saidBy) => set({ saidBy, cursor: -1 }),
  setWhen: (when) => set({ when, cursor: -1 }),
  setCursor: (cursor) => set({ cursor }),

  loadRecent: async () => {
    const mine = ++recentReq;
    const project = get().project;
    set({ recentLoading: true, error: null });
    try {
      if (project) {
        // One project: its log's own list (the recent route has no project filter).
        const r = await api.memoryLogThreads(project);
        if (mine !== recentReq) return;
        const chat = useMemoryBrowser.getState().projects?.find((p) => p.id === project)?.chat;
        const threads = r.threads.map((t) => ({ ...t, project: { id: r.project.id, name: r.project.name, ...(chat ? { chat: true } : {}) } }))
          .sort((a, b) => (threadTime(b) ?? '').localeCompare(threadTime(a) ?? ''));
        set({ recent: threads, recentMore: false, recentLoading: false });
      } else {
        const r = await api.memoryRecent({ limit: RECENT_PAGE });
        if (mine !== recentReq) return;
        set({ recent: r.threads, recentMore: r.more, recentLoading: false });
      }
    } catch (e) { if (mine === recentReq) set({ error: message(e), recent: [], recentMore: false, recentLoading: false }); }
  },

  loadMoreRecent: async () => {
    const { recent, recentMore, recentLoading, project } = get();
    if (!recent || !recentMore || recentLoading || project) return;
    const last = recent[recent.length - 1];
    if (!last) return;
    const mine = ++recentReq;
    set({ recentLoading: true });
    try {
      // The cursor is the last row in the server's own order: its time (`lastAt ?? createdAt`, null when it has
      // none), its project and its thread id, so threads with the same time are neither skipped nor listed twice.
      const r = await api.memoryRecent({ limit: RECENT_PAGE, before: last.lastAt ?? last.createdAt ?? null, beforeProject: last.project.id, beforeThread: last.id });
      if (mine !== recentReq) return;
      const seen = new Set(recent.map((t) => `${t.project.id}\u0000${t.id}`));
      set({ recent: [...recent, ...r.threads.filter((t) => !seen.has(`${t.project.id}\u0000${t.id}`))], recentMore: r.more, recentLoading: false });
    } catch (e) { if (mine === recentReq) set({ error: message(e), recentLoading: false }); }
  },

  search: async (q) => {
    const mine = ++searchReq;
    const text = q.trim();
    if (!text) { set({ searched: null, hits: null, searching: false, cursor: -1 }); return; }
    set({ searching: true, error: null });
    try {
      const { results } = await api.memorySearchLog(text, get().project, SEARCH_LIMIT);
      if (mine === searchReq) set({ searched: text, hits: results, searching: false, cursor: -1 });
    } catch (e) { if (mine === searchReq) set({ searched: text, hits: [], searching: false, error: message(e) }); }
  },

  askNow: async (q, about = null) => {
    const text = q.trim();
    if (!text) return;
    const mine = ++askReq;
    // A new question starts clean: the reader opens again from the answer's cites. "Ask about this
    // thread" keeps that thread open under the answer.
    if (!about) useMemoryBrowser.getState().closeReader();
    set({ mode: 'ask', ask: { q: text, busy: true, result: null, error: null, about }, activeSource: null });
    try {
      const result = await api.memoryAsk({ q: text, project: about ? null : get().project, thread: about ? { project: about.project, thread: about.thread } : null });
      if (mine === askReq) set({ ask: { q: text, busy: false, result, error: null, about } });
    } catch (e) {
      if (mine !== askReq) return;
      const m = message(e);
      const error = /409/.test(m) ? 'Memory is off, so Ask cannot read it. Turn memory on in Settings › Memory.'
        : /504/.test(m) ? 'The answer took too long. Ask again, or ask a narrower question.'
          : m;
      set({ ask: { q: text, busy: false, result: null, error, about } });
    }
  },

  openSource: async (s) => {
    set({ activeSource: s.n });
    await useMemoryBrowser.getState().openPassage({ project: s.project, thread: s.thread, from: s.from, to: s.to });
  },

  clearAsk: () => { askReq++; set({ ask: NO_ASK, activeSource: null }); },
}));
