import { useEffect } from 'react';
import { create } from 'zustand';
import { shareApi, type ShareInfo, type ShareMode, type ShareQueuedPrompt, type ShareRelayNotice, type ThreadShares } from '../api/share';
import type { ServerEvent } from '../api/events-socket';
import { can } from '../lib/profile';

/**
 * The live shares of the owner's threads (spec 2026-12-01, "share a thread live").
 *
 * A thread has at most two live links at once, one per mode (owner decision 2026-12-01): a View only
 * link and an Interact link, each with its own id, URL, PIN, end time, viewers and approvals. `live`
 * keys them by thread, then by mode. A thread with no live link has no entry.
 *
 * `live` comes from `GET /api/shares` (live shares only; a thread can be there twice). The share
 * marks (tab, sidebar row), the share bar and the viewer-prompt cards read it. It loads the first
 * time a view asks for it (useShareListSync), again on every `share:changed` event (the one events
 * socket in App.tsx routes it here) and after a reconnect, since a missed event never replays.
 *
 * A daemon without the share routes answers 404: the list stays empty and nothing shows.
 */
interface SharesState {
  live: Record<string, ThreadShares>;
  /** The free relay ended a link of the thread (budget, quota, ban): why, until the next link of that mode. */
  notices: Record<string, ShareRelayNotice>;
  /** The list has loaded once (or is loading): a second view does not ask again. */
  started: boolean;
  loadList: () => Promise<void>;
  /** One thread's links, read again (`GET /api/terminals/:tid/share`), written into `live`. */
  loadThread: (terminalId: string) => Promise<ThreadShares>;
  /** Put one link the caller already has (an answer of start or change) into `live`; null removes that mode's link only. */
  put: (terminalId: string, mode: ShareMode, share: ShareInfo | null) => void;
  /** `share:changed` { terminalId, mode } → read that thread and the list again. */
  applyEvent: (e: ServerEvent) => void;
  /** After a reconnect: the list again, if a view has asked for it. */
  resync: () => Promise<void>;
}

/** The value for a thread with no live link. One object, so a selector that returns it is stable. */
export const NO_SHARES: ThreadShares = Object.freeze({ view: null, interact: null }) as ThreadShares;

const empty = (t: ThreadShares | undefined) => !t || (!t.view && !t.interact);

function withThread(live: Record<string, ThreadShares>, terminalId: string, t: ThreadShares): Record<string, ThreadShares> {
  const next = { ...live };
  if (empty(t)) delete next[terminalId];
  else next[terminalId] = t;
  return next;
}

let listRequest = 0;

export const useShares = create<SharesState>((set, get) => ({
  live: {},
  notices: {},
  started: false,
  loadList: async () => {
    const request = ++listRequest;
    set({ started: true });
    try {
      const { shares } = await shareApi.listShares();
      if (request !== listRequest) return;
      const live: Record<string, ThreadShares> = {};
      for (const s of shares ?? []) {
        const mode: ShareMode = s.mode === 'interact' ? 'interact' : 'view';
        live[s.terminalId] = { ...(live[s.terminalId] ?? NO_SHARES), [mode]: s };
      }
      set({ live });
    } catch { /* an older daemon (no share routes) or offline: keep what we have */ }
  },
  loadThread: async (terminalId) => {
    try {
      const t = await shareApi.getThreadShares(terminalId);
      const notices = { ...get().notices };
      if (t.notice) notices[terminalId] = t.notice; else delete notices[terminalId];
      set({ live: withThread(get().live, terminalId, t), notices });
      return t;
    } catch { return get().live[terminalId] ?? NO_SHARES; }
  },
  put: (terminalId, mode, share) => {
    const t = { ...(get().live[terminalId] ?? NO_SHARES), [mode]: share };
    set({ live: withThread(get().live, terminalId, t) });
  },
  applyEvent: (e) => {
    const terminalId = (e as { terminalId?: unknown }).terminalId;
    if (e.type !== 'share:changed' || typeof terminalId !== 'string') return;
    // The event names the mode too; one read brings both links, so the mode is not needed here.
    void get().loadThread(terminalId);
    if (get().started) void get().loadList();
  },
  resync: async () => { if (get().started) await get().loadList(); },
}));

/** Load the live-share list once, for a view that shows share marks. */
export function useShareListSync(): void {
  useEffect(() => {
    if (!can('share')) return;
    if (!useShares.getState().started) void useShares.getState().loadList();
  }, []);
}

/** Both live links of one thread (`{ view, interact }`, each null while that mode is not shared). */
export function useLiveShares(terminalId: string | null | undefined): ThreadShares {
  useShareListSync();
  return useShares((s) => (terminalId ? s.live[terminalId] : undefined) ?? NO_SHARES);
}

/** The live links of a thread as a list: View only first, then Interact. */
export function liveLinks(t: ThreadShares): ShareInfo[] {
  return [t.view, t.interact].filter((x): x is ShareInfo => !!x);
}

/** Does the thread have any live link (either mode)? */
export function useHasLiveShare(terminalId: string | null | undefined): boolean {
  useShareListSync();
  return useShares((s) => !empty(terminalId ? s.live[terminalId] : undefined));
}

/** What a share mark shows for a thread: the viewers of both links, connected, and a waiting prompt. */
export type ShareTotals = { viewers: number; live: boolean; waiting: boolean };
export function shareTotals(t: ThreadShares): ShareTotals | null {
  const links = liveLinks(t);
  if (links.length === 0) return null;
  return {
    viewers: links.reduce((n, s) => n + s.viewers.length, 0),
    // Dimmed when any live link has lost the room: one of the two links is down.
    live: links.every((s) => s.hostOnline),
    // Approvals come only from the Interact link.
    waiting: (t.interact?.pending.length ?? 0) > 0,
  };
}

/** The Interact link's messages that are let in and wait for the thread to finish its turn, oldest first. */
export function queuedPrompts(t: ThreadShares): ShareQueuedPrompt[] {
  return t.interact?.queued ?? [];
}
