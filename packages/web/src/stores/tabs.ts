import { create } from 'zustand';
import { api } from '../api/client';
import type { Terminal } from '../api/types';
import type { ServerEvent } from '../api/events-socket';
import { useProjects } from './projects';
import { useHint } from './hint';
import { useSettings } from './settings';
import { clearDraft } from '../lib/fileDrafts';
import { readSnapshot } from '../lib/launchSnapshot';

const STORAGE_KEY = 'dispatch:tabs';

export const AUTO_NAME_TTL_MS = 3000;

/** A live default -> auto label transition, awaiting a mounted label to animate it. */
export interface AutoNameEntry { from: string; to: string; at: number }

interface TabsState {
  byProject: Record<string, Terminal[]>;
  openTabIds: string[];          // tabs open in the top tab bar, in order
  /**
   * THE current thread on the desktop: the open tab and, in a grouped tab, the pane in use. Everything that shows
   * "the current thread" (the account rail, the right column, the sidebar, the address, presence) reads this one value.
   */
  activeTabId: string | null;
  /** True while the last activation was a click or a focus INSIDE its pane (activatePane): the focus is already right. */
  activatedInPane: boolean;
  tabSession: Record<string, string>; // tabId -> sessionId, so open tabs survive a refresh
  loading: Record<string, boolean>;   // terminals that just started / reloaded (transient spinner)
  /** Tabs with unsaved edits — closing one prompts first. */
  dirtyTabs: Record<string, boolean>;
  autoNamed: Record<string, AutoNameEntry>;
  setTabDirty: (id: string, dirty: boolean) => void;
  markLoading: (id: string) => void;
  clearLoading: (id: string) => void;
  loadTabs: (projectId: string) => Promise<void>;
  /**
   * Archive a thread (W2-I). The row and its tab go at once; the request follows. When the request
   * fails the row and the tab come back and a hint says so. Resolves true when the daemon archived it.
   */
  archive: (id: string) => Promise<boolean>;
  /**
   * Rename a thread (W2-I). The label changes at once; the request follows. When it fails the old
   * label comes back and a hint says so. Of two renames in flight, the one asked for last wins.
   */
  rename: (id: string, label: string) => Promise<boolean>;
  consumeAutoName: (id: string) => { from: string; to: string } | null;
  reorder: (projectId: string, orderedIds: string[]) => Promise<boolean>;
  setAlertsEnabled: (id: string, enabled: boolean) => Promise<void>; // per-thread push alerts (config.alertsEnabled)
  setActiveTab: (id: string) => void;                       // open + focus
  /** The user clicked or focused something inside this thread's pane: it is the current thread, and the focus stays where they put it. */
  activatePane: (id: string) => void;
  openTab: (id: string, background?: boolean) => void;       // open (optionally without switching)
  openDispatch: (sessionId: string) => void;                 // open + focus the project's virtual Dispatch tab
  closeTab: (id: string, opts?: { force?: boolean }) => void;
  hydrate: () => Promise<void>;                              // restore open tabs after a page refresh
  applyEvent: (e: ServerEvent) => void;
}

export function findTerminal(byProject: Record<string, Terminal[]>, id: string): Terminal | undefined {
  for (const list of Object.values(byProject)) {
    const t = list.find((x) => x.id === id);
    if (t) return t;
  }
  return undefined;
}

/* ── Virtual "Dispatch" tab ──────────────────────────────────────────────
   The Dispatch (coordinator/overseer) surface opens as a tab in the main
   window, but it is NOT a backend terminal — it's a client-only virtual tab
   whose id encodes the project it belongs to (`dispatch:<sessionId>`). This
   keeps it out of `byProject` (so it never leaks into the sidebar thread list
   or status counts) while still flowing through the normal open/close/persist
   paths. One Dispatch tab per project. */
export const DISPATCH_PREFIX = 'dispatch:';
export const dispatchTabId = (sessionId: string): string => `${DISPATCH_PREFIX}${sessionId}`;
export const isDispatchTab = (id: string | null | undefined): boolean => !!id && id.startsWith(DISPATCH_PREFIX);
export const dispatchSessionId = (id: string): string => id.slice(DISPATCH_PREFIX.length);

/**
 * Display label for a tab id: the coordinator name from Settings for the virtual tab ('Control Plane'
 * when the name is blank), else the terminal's label. A component that must follow a live change of
 * the name uses `useDispatchName()` instead.
 */
export function tabLabel(id: string, byProject: Record<string, Terminal[]>): string {
  if (isDispatchTab(id)) return useSettings.getState().coordinatorName.trim() || 'Control Plane';
  return findTerminal(byProject, id)?.label ?? 'tab';
}

/** The project (session) id a tab belongs to — works for the virtual Dispatch tab too. */
export function tabProjectId(id: string, byProject: Record<string, Terminal[]>): string | undefined {
  if (isDispatchTab(id)) return dispatchSessionId(id);
  return findTerminal(byProject, id)?.sessionId;
}

function pruneAutoNamed(entries: Record<string, AutoNameEntry>, now: number): Record<string, AutoNameEntry> {
  const kept: Record<string, AutoNameEntry> = {};
  for (const [id, e] of Object.entries(entries)) if (now - e.at <= AUTO_NAME_TTL_MS) kept[id] = e;
  return kept;
}

/** A rename is animatable only when the daemon just switched this label from its default to a generated one. */
function detectAutoNames(prev: Terminal[] | undefined, next: Terminal[], now: number): Record<string, AutoNameEntry> {
  if (!prev) return {}; // first load for this project — nothing to diff, so a reload can never animate
  const byId = new Map(prev.map((t) => [t.id, t]));
  const found: Record<string, AutoNameEntry> = {};
  for (const n of next) {
    const p = byId.get(n.id);
    if (!p) continue;
    if ((p.labelSource ?? 'user') !== 'default') continue;
    if (n.labelSource !== 'auto') continue;
    if (p.label === n.label) continue;
    found[n.id] = { from: p.label, to: n.label, at: now };
  }
  return found;
}

// module scope, transient (deliberately not store state — it must not persist or trigger renders):
// tracks the most recent loadTabs() request per project so a superseded response can be
// discarded instead of applied.
const loadEpoch: Record<string, number> = {};
// The in-flight (or most recently settled) loadTabs() promise per project. A superseded call
// awaits this instead of just returning, so "await loadTabs()" keeps meaning "state reflects at
// least as fresh a response as the one I awaited" for every one of the ~20 call sites that rely
// on it — see loadTabs() below for why this can never deadlock.
const inflight: Record<string, Promise<void>> = {};
// The epoch of the newest list applied per project. When the newest request fails, an older call that
// succeeded may still apply its answer (a failed request never drops a good one), but never over a newer one.
const appliedEpoch: Record<string, number> = {};
// The ids of threads whose status came in before any list showed them: each is looked up once (no loop).
const lookedUp = new Set<string>();

// W2-I: the optimistic changes whose request is still open. A list that the daemon built before it
// handled the request must not undo what the owner already sees: loadTabs passes each list through
// `withPending`. An entry is removed when its request ends, so the next list is the plain truth.
const archiving = new Set<string>();
const renaming = new Map<string, { label: string; seq: number }>();
let renameSeq = 0;
function withPending(tabs: Terminal[]): Terminal[] {
  if (!archiving.size && !renaming.size) return tabs;
  return tabs.filter((t) => !archiving.has(t.id)).map((t) => {
    const r = renaming.get(t.id);
    return r && t.label !== r.label ? { ...t, label: r.label, labelSource: 'user' as const } : t;
  });
}

/** A row that the project's thread list shows: not archived, not an agent run's runner (core listTerminals). */
function isListed(t: Terminal): boolean {
  return !t.archivedAt && !(t.config as { runner?: boolean } | undefined)?.runner;
}

/** True when ISO stamp `a` is later than `b` (or `b` is absent or unreadable). */
function isNewer(a: string, b: string | undefined): boolean {
  const ta = Date.parse(a);
  if (Number.isNaN(ta)) return false;
  const tb = b ? Date.parse(b) : NaN;
  return Number.isNaN(tb) || ta > tb;
}

function persist(s: Pick<TabsState, 'openTabIds' | 'activeTabId' | 'tabSession'>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ openTabIds: s.openTabIds, activeTabId: s.activeTabId, tabSession: s.tabSession }));
  } catch { /* ignore */ }
}

export const useTabs = create<TabsState>((set, get) => ({
  loading: {},
  markLoading: (id) => {
    set({ loading: { ...get().loading, [id]: true } });
    setTimeout(() => {
      if (!get().loading[id]) return;
      const next = { ...get().loading };
      delete next[id];
      set({ loading: next });
    }, 5000);
  },
  clearLoading: (id) => {
    if (!get().loading[id]) return;
    const next = { ...get().loading };
    delete next[id];
    set({ loading: next });
  },
  // The last thread lists seen on this device, drawn at once at launch; loadTabs replaces each.
  byProject: readSnapshot()?.byProject ?? {},
  openTabIds: [],
  activeTabId: null,
  activatedInPane: false,
  tabSession: {},
  dirtyTabs: {},
  autoNamed: {},
  setTabDirty: (id, dirty) => {
    const next = { ...get().dirtyTabs };
    if (dirty) next[id] = true; else delete next[id];
    set({ dirtyTabs: next });
  },
  loadTabs: (projectId) => {
    // Bump the epoch and stake out inflight[projectId] SYNCHRONOUSLY, before the first await.
    // Deadlock-freedom depends on this ordering: whichever call most recently executed these two
    // lines owns the current loadEpoch[projectId] AND inflight[projectId] together, atomically —
    // JS never interleaves another loadTabs() call in between. So when a call later wakes up and
    // finds loadEpoch[projectId] has moved on, inflight[projectId] is GUARANTEED to already point
    // at a strictly newer call's promise, never at its own or an older one. Awaiting it below can
    // therefore never await-your-own-promise and never cycle — the chain of "superseded, so await
    // the next one" hops strictly forward in epoch order and must terminate. Do not simplify this
    // back into a bare `if (loadEpoch[projectId] !== epoch) return;` — that drops the "awaiting
    // loadTabs() means state has been applied" guarantee ~20 call sites depend on.
    const epoch = (loadEpoch[projectId] = (loadEpoch[projectId] ?? 0) + 1);
    const run = (async () => {
      const listed = await api.listTerminals(projectId);
      if (loadEpoch[projectId] !== epoch) {
        // Superseded — don't apply a stale response (it would regress byProject to an older
        // label, which a later ordinary refresh could then misread as a fresh default->auto
        // transition and replay an animation for a rename that already happened). Instead, wait
        // on the call that IS current so our own promise still resolves only once real state has
        // caught up to at least this request.
        try { await inflight[projectId]; return; }
        catch {
          // The newer request failed. Our answer is good: apply it, unless a newer one is already applied.
          if ((appliedEpoch[projectId] ?? 0) >= epoch) return;
        }
      }
      appliedEpoch[projectId] = epoch;
      const tabs = withPending(listed);
      const now = Date.now();
      const prev = get().byProject[projectId];
      const tabSession = { ...get().tabSession };
      for (const t of tabs) tabSession[t.id] = t.sessionId;
      const autoNamed = { ...pruneAutoNamed(get().autoNamed, now), ...detectAutoNames(prev, tabs, now) };
      set({ byProject: { ...get().byProject, [projectId]: tabs }, tabSession, autoNamed });
      persist(get()); // note: persist() intentionally omits byProject and autoNamed
    })();
    inflight[projectId] = run;
    return run;
  },
  consumeAutoName: (id) => {
    const entry = get().autoNamed[id];
    if (!entry) return null;
    const rest = { ...get().autoNamed };
    delete rest[id];
    set({ autoNamed: rest });
    if (Date.now() - entry.at > AUTO_NAME_TTL_MS) return null;
    return { from: entry.from, to: entry.to };
  },
  reorder: async (projectId, orderedIds) => {
    const current = get().byProject[projectId] ?? [];
    const byId = new Map(current.map((t) => [t.id, t]));
    const reordered = orderedIds.map((id) => byId.get(id)).filter((t): t is NonNullable<typeof t> => !!t);
    // keep any rows not present in orderedIds (defensive) appended in their old order
    for (const t of current) if (!orderedIds.includes(t.id)) reordered.push(t);
    set({ byProject: { ...get().byProject, [projectId]: reordered } });
    try { await api.reorderTerminals(projectId, orderedIds); return true; }
    catch (e) {
      console.error('useTabs.reorder: reorderTerminals failed, reverting', e);
      await get().loadTabs(projectId);  // restore server truth on failure
      return false;
    }
  },
  archive: async (id) => {
    const t = findTerminal(get().byProject, id);
    const pid = t?.sessionId ?? get().tabSession[id];
    const rowIndex = t ? (get().byProject[t.sessionId] ?? []).findIndex((x) => x.id === id) : -1;
    const openBefore = get().openTabIds;
    const tabIndex = openBefore.indexOf(id);
    const wasActive = get().activeTabId === id;
    archiving.add(id);
    if (t) set({ byProject: { ...get().byProject, [t.sessionId]: (get().byProject[t.sessionId] ?? []).filter((x) => x.id !== id) } });
    // The tab goes too, and its neighbour takes its place. Not through closeTab: that also drops the
    // tab's unsaved draft, which a failed archive must be able to bring back.
    let neighbour: string | null = null;
    if (tabIndex >= 0) {
      const next = openBefore.filter((x) => x !== id);
      neighbour = next[Math.min(tabIndex, next.length - 1)] ?? null;
      set({ openTabIds: next, activeTabId: wasActive ? neighbour : get().activeTabId });
      persist(get());
    }
    try {
      await api.archiveTerminal(id);
    } catch (e) {
      console.error('useTabs.archive: archiveTerminal failed', e);
      archiving.delete(id);
      // The request can fail on its way back (a timeout, a dropped link) after the daemon archived the
      // thread. So the daemon says what is true, and nothing is put back before it answers.
      const known = pid ? await get().loadTabs(pid).then(() => true, () => false) : false;
      if (known && pid && !(get().byProject[pid] ?? []).some((x) => x.id === id)) {
        // The daemon did archive it: the row and the tab stay away, as after a success.
        get().closeTab(id, { force: true });
        return true;
      }
      // Still active (the list above has its row again), or the daemon is out of reach: then the row
      // goes back where it was, because the request most likely never arrived.
      if (!known && t && rowIndex >= 0) {
        const list = (get().byProject[t.sessionId] ?? []).slice();
        if (!list.some((x) => x.id === id)) { list.splice(Math.min(rowIndex, list.length), 0, t); set({ byProject: { ...get().byProject, [t.sessionId]: list } }); }
      }
      if (tabIndex >= 0 && !get().openTabIds.includes(id)) {
        const open = get().openTabIds.slice();
        open.splice(Math.min(tabIndex, open.length), 0, id);
        // Active again only when the owner is still on the tab that took its place.
        set({ openTabIds: open, activeTabId: wasActive && get().activeTabId === neighbour ? id : get().activeTabId });
        persist(get());
      }
      useHint.getState().show('The thread could not be archived.');
      return false;
    }
    archiving.delete(id);
    get().closeTab(id, { force: true }); // the tab's draft, dirty flag and session mapping go now
    if (pid) await get().loadTabs(pid).catch(() => { /* the terminal:removed event reloads the list too */ });
    return true;
  },
  rename: async (id, label) => {
    const v = label.trim();
    if (!v) return false;
    const before = findTerminal(get().byProject, id);
    if (before && before.label === v && !renaming.has(id)) return true;
    const patch = (fields: Partial<Terminal>) => {
      const t = findTerminal(get().byProject, id);
      if (!t) return;
      set({ byProject: { ...get().byProject, [t.sessionId]: (get().byProject[t.sessionId] ?? []).map((x) => (x.id === id ? { ...x, ...fields } : x)) } });
    };
    const seq = ++renameSeq;
    renaming.set(id, { label: v, seq });
    patch({ label: v, labelSource: 'user' });
    try {
      const saved = await api.updateTerminal(id, { label: v });
      if (renaming.get(id)?.seq !== seq) return true; // a later rename owns the label now
      renaming.delete(id);
      if (saved && typeof saved.label === 'string' && saved.label !== v) patch({ label: saved.label }); // the daemon's spelling wins
      return true;
    } catch (e) {
      if (renaming.get(id)?.seq !== seq) return false; // a later rename is open: its label stays, and it reports for itself
      console.error('useTabs.rename: updateTerminal failed, putting the label back', e);
      renaming.delete(id);
      if (before) patch({ label: before.label, labelSource: before.labelSource });
      const pid = before?.sessionId ?? get().tabSession[id];
      if (pid) await get().loadTabs(pid).catch(() => { /* offline: the label put back above stays */ });
      useHint.getState().show('The thread could not be renamed.');
      return false;
    }
  },
  setAlertsEnabled: async (id, enabled) => {
    const t = findTerminal(get().byProject, id);
    if (!t) return;
    // Dedicated merge endpoint (NOT the generic PATCH — that clobbers config);
    // optimistic local merge so the bell flips instantly.
    const config = { ...t.config } as Record<string, unknown>;
    if (enabled) config.alertsEnabled = true; else delete config.alertsEnabled;
    const byProject = { ...get().byProject };
    byProject[t.sessionId] = (byProject[t.sessionId] ?? []).map((x) => (x.id === id ? { ...x, config } : x));
    set({ byProject });
    try { await api.setTerminalAlerts(id, enabled); }
    catch (e) { console.error('useTabs.setAlertsEnabled: failed, reverting', e); await get().loadTabs(t.sessionId); }
  },
  openTab: (id, background = false) => {
    const { openTabIds, activeTabId, byProject } = get();
    const next = openTabIds.includes(id) ? openTabIds : [...openTabIds, id];
    const t = findTerminal(byProject, id);
    // Virtual Dispatch tabs have no backend terminal; fall back to the sessionId
    // recorded in tabSession so they still follow into their project + persist.
    const sessionId = t?.sessionId ?? get().tabSession[id];
    const tabSession = sessionId ? { ...get().tabSession, [id]: sessionId } : get().tabSession;
    set({ openTabIds: next, activeTabId: background ? activeTabId : id, tabSession, ...(background ? {} : { activatedInPane: false }) });
    if (!background && sessionId) useProjects.getState().setActive(sessionId);   // follow the tab into its project
    persist(get());
  },
  setActiveTab: (id) => get().openTab(id, false),
  activatePane: (id) => {
    if (get().activeTabId === id) return;
    get().openTab(id, false);
    set({ activatedInPane: true });
  },
  openDispatch: (sessionId) => {
    const id = dispatchTabId(sessionId);
    // Seed the session mapping first so openTab can follow it into the project.
    set({ tabSession: { ...get().tabSession, [id]: sessionId } });
    get().openTab(id, false);
  },
  closeTab: (id, opts) => {
    // Single choke point for EVERY close path (tab bar, grouped tab bar, close-group), so a new
    // call site can't accidentally bypass the guard. `force` is for the server-initiated
    // terminal:removed event, where the file is already gone and prompting would be absurd.
    if (!opts?.force && get().dirtyTabs[id]) {
      if (!window.confirm('This file has unsaved changes. Close the tab and discard them?')) return;
    }
    // Past the guard the tab is really going away, so its unsaved draft goes too — reopening the
    // file must show what is on disk, not resurrect edits the user just chose to discard.
    clearDraft(id);
    const { openTabIds, activeTabId, tabSession } = get();
    const idx = openTabIds.indexOf(id);
    const next = openTabIds.filter((x) => x !== id);
    const active = activeTabId === id ? (next[Math.min(idx, next.length - 1)] ?? null) : activeTabId;
    const ts = { ...tabSession }; delete ts[id];
    const dirtyTabs = { ...get().dirtyTabs }; delete dirtyTabs[id];
    set({ openTabIds: next, activeTabId: active, tabSession: ts, dirtyTabs });
    persist(get());
  },
  hydrate: async () => {
    let saved: { openTabIds?: unknown; activeTabId?: unknown; tabSession?: Record<string, string> } | null = null;
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch { /* ignore */ }
    if (!saved || !Array.isArray(saved.openTabIds) || !saved.openTabIds.length) return;
    const wantIds = saved.openTabIds as string[];
    const tabSession = (saved.tabSession ?? {}) as Record<string, string>;
    const wantActive = typeof saved.activeTabId === 'string' ? saved.activeTabId : null;
    set({ openTabIds: wantIds, activeTabId: wantActive, tabSession });

    // Reload the terminals for every project that had an open tab, then drop any that vanished.
    const sessionIds = [...new Set(wantIds.map((id) => tabSession[id]).filter(Boolean))];
    await Promise.all(sessionIds.map((sid) => get().loadTabs(sid).catch(() => { /* project gone */ })));

    const { byProject } = get();
    // Keep virtual Dispatch tabs (no backend terminal) alongside surviving real tabs.
    const alive = wantIds.filter((id) => isDispatchTab(id) || findTerminal(byProject, id));
    const active = wantActive && alive.includes(wantActive) ? wantActive : (alive[0] ?? null);
    set({ openTabIds: alive, activeTabId: active });
    persist(get());

    if (active) {
      const sid = tabProjectId(active, get().byProject);
      if (sid) useProjects.getState().setActive(sid);
    }
  },
  applyEvent: (e) => {
    if (e.type === 'terminal:status' || e.type === 'terminal:exit' || e.type === 'terminal:activity') {
      // These events fire constantly while agents flip working<->idle. Replace only the one
      // row and the one array that holds it; every other project's array keeps its identity,
      // so a selector on another project (stores/tabsSelectors.ts) does not notify. An equal
      // status with no newer activity stamp, or a terminal this client has not loaded, changes nothing.
      // The stamp (`lastActivityAt`) rides on a status edge that counted as activity and on the PTY's
      // idle edge after real output: the Threads view sorts and filters by it.
      const status = e.type === 'terminal:exit' ? 'waiting' : e.type === 'terminal:status' ? (e.status as Terminal['status']) : undefined;
      const carried = e.type === 'terminal:exit' ? undefined : (e as { lastActivityAt?: unknown }).lastActivityAt;
      const stamp = typeof carried === 'string' ? carried : undefined;
      if (status === undefined && stamp === undefined) return;
      const prev = get().byProject;
      for (const pid of Object.keys(prev)) {
        const list = prev[pid];
        const idx = list.findIndex((t) => t.id === e.terminalId);
        if (idx < 0) continue;
        const row = list[idx];
        const newerStamp = stamp !== undefined && isNewer(stamp, row.lastActivityAt);
        if ((status === undefined || row.status === status) && !newerStamp) return;
        const next = list.slice();
        next[idx] = { ...row, ...(status !== undefined ? { status } : {}), ...(newerStamp ? { lastActivityAt: stamp } : {}) };
        set({ byProject: { ...prev, [pid]: next } });
        return;
      }
      // A status for a thread that no loaded list shows: a terminal:created or a list reload was missed.
      // Look up its project and reload that list, once for each id. Before any list is here, the first
      // load brings every row, so nothing is looked up then.
      const id = e.terminalId;
      if (e.type === 'terminal:status' && typeof id === 'string' && Object.keys(prev).length > 0 && !lookedUp.has(id)) {
        lookedUp.add(id);
        void api.getTerminal(id).then((t) => {
          if (!t || !isListed(t) || findTerminal(get().byProject, t.id)) return;
          return get().loadTabs(t.sessionId);
        }).catch(() => { /* gone, or offline: the next resync reloads every list */ });
      }
    } else if (e.type === 'terminal:created') {
      // The event carries the row: it goes into its project's list at once, with no request that can fail.
      const t = e.terminal as Terminal;
      if (!t || typeof t.id !== 'string' || typeof t.sessionId !== 'string' || !isListed(t)) return;
      const [row] = withPending([t]);
      if (!row) return;
      const prev = get().byProject;
      const list = prev[t.sessionId] ?? [];
      const idx = list.findIndex((x) => x.id === t.id);
      const next = list.slice();
      if (idx >= 0) next[idx] = { ...list[idx], ...row }; else next.push(row);
      set({ byProject: { ...prev, [t.sessionId]: next }, tabSession: { ...get().tabSession, [t.id]: t.sessionId } });
      persist(get());
    } else if (e.type === 'terminal:removed' && typeof e.terminalId === 'string') {
      get().closeTab(e.terminalId, { force: true });
      if (typeof e.sessionId === 'string') void get().loadTabs(e.sessionId);
    } else if (e.type === 'session:tabs-changed' && typeof e.sessionId === 'string') {
      void get().loadTabs(e.sessionId);
    }
  },
}));
