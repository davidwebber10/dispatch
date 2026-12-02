import { useEffect } from 'react';
import { create } from 'zustand';
import { shareApi, type ShareInfo } from '../api/share';
import type { ServerEvent } from '../api/events-socket';
import { can } from '../lib/profile';

/**
 * The live shares of the owner's threads (spec 2026-12-01, "share a thread live").
 *
 * `live` is the list of `GET /api/shares` (live shares only), keyed by thread: the Sharing chip in
 * the thread header, the mark on the sidebar row and the viewer-prompt cards read it. It loads the
 * first time a view asks for it (useShareListSync), again on every `share:changed` event (the one
 * events socket in App.tsx routes it here) and after a reconnect, since a missed event never replays.
 *
 * A daemon without the share routes answers 404: the list stays empty and nothing shows.
 */
interface SharesState {
  live: Record<string, ShareInfo>;
  /** The list has loaded once (or is loading): a second view does not ask again. */
  started: boolean;
  loadList: () => Promise<void>;
  /** One thread's share, read again (`GET /api/terminals/:tid/share`), written into `live`. */
  loadThread: (terminalId: string) => Promise<ShareInfo | null>;
  /** Put a share the caller already has (an answer of start or change) into `live`; null removes it. */
  put: (terminalId: string, share: ShareInfo | null) => void;
  /** `share:changed` { terminalId } → read that thread and the list again. */
  applyEvent: (e: ServerEvent) => void;
  /** After a reconnect: the list again, if a view has asked for it. */
  resync: () => Promise<void>;
}

let listRequest = 0;

export const useShares = create<SharesState>((set, get) => ({
  live: {},
  started: false,
  loadList: async () => {
    const request = ++listRequest;
    set({ started: true });
    try {
      const { shares } = await shareApi.listShares();
      if (request !== listRequest) return;
      const live: Record<string, ShareInfo> = {};
      for (const s of shares ?? []) live[s.terminalId] = s;
      set({ live });
    } catch { /* an older daemon (no share routes) or offline: keep what we have */ }
  },
  loadThread: async (terminalId) => {
    try {
      const { share } = await shareApi.getThreadShare(terminalId);
      get().put(terminalId, share ?? null);
      return share ?? null;
    } catch { return get().live[terminalId] ?? null; }
  },
  put: (terminalId, share) => {
    const live = { ...get().live };
    if (share) live[terminalId] = share;
    else delete live[terminalId];
    set({ live });
  },
  applyEvent: (e) => {
    if (e.type !== 'share:changed' || typeof (e as { terminalId?: unknown }).terminalId !== 'string') return;
    const terminalId = (e as { terminalId: string }).terminalId;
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

/** The live share of one thread, or null. */
export function useLiveShare(terminalId: string | null | undefined): ShareInfo | null {
  useShareListSync();
  return useShares((s) => (terminalId ? s.live[terminalId] : undefined) ?? null);
}
