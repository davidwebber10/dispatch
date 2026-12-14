import { useThreadStatus } from '../stores/threadStatus';
import { useProjects } from '../stores/projects';
import { useTabs } from '../stores/tabs';
import { useLedgerCard } from '../stores/ledgerCard';
import { useMemory } from '../stores/memory';
import { useUsageLimits } from '../stores/usageLimits';
import { useShares } from '../stores/shares';
import { resyncWithBootstrap } from './bootstrap';

/**
 * Reconcile board/live state after the events socket reconnects.
 *
 * The live-status store (`useThreadStatus`) is a write-only overlay of
 * `terminal:status` broadcasts — there is no snapshot on connect and no replay of
 * what we missed. While the socket was down (iOS suspends it in the background, a
 * network blip, a laptop asleep) we can miss a thread's working→settled edge. The
 * daemon still settles the persisted row to `waiting`, but our in-memory overlay
 * stays frozen at `working`, and `boardColumn` trusts the live overlay over the
 * row — so a finished thread is pinned in the active/Working column until a full
 * reload wipes the overlay.
 *
 * So on every reconnect we do exactly what a reload does, without the reload: drop
 * the overlay and re-pull the authoritative rows. Fresh events then layer back on
 * top. A genuinely-working thread's refetched row is still `working`, so this never
 * mis-files an active thread as done.
 *
 * The pinned decision cards load again too: a `ledger:changed` missed while the socket was down
 * never replays (pinned card spec 2026-10-08, Unit 6).
 *
 * The usage gauge reloads too: a `usage-limits` broadcast missed while down never replays (#127).
 *
 * The project list loads again too: a `session:created` missed while down never replays, and Android
 * drops it while the PWA is in the background.
 *
 * The stall flags load again too: a `terminal:stall` missed while down never replays (W1-D).
 *
 * One request (W2-H): the thread lists of every project, the stall flags and the usage gauge come in
 * one answer (`GET /api/bootstrap?parts=…`, lib/bootstrap.ts). Before, a reconnect sent one list
 * request for each project: with 20 projects on a slow link, four rounds of requests each time the
 * phone woke. Each store still runs its own loader on its part. An older daemon, or a part the answer
 * lacks, gets the old request.
 */
// Each resync has a generation; the answer of an older one is dropped, so two overlapping resyncs
// (the socket closed and opened twice in a row) cannot let the slower, older answer replace newer lists.
let generation = 0;
// A resync whose reads failed (offline, a daemon restart) is owed: it runs again at the next chance
// that the app already has (the events socket opens, the app resumes, the browser is online again).
// No timer: an event hook only.
let owed = false;

/** True when the last resync failed and has not run again since. */
export function resyncIsOwed(): boolean { return owed; }

/** The next chance (socket open, resume, `online`): run the resync that failed, once. Nothing owed, nothing sent. */
export async function resyncIfOwed(): Promise<void> {
  if (!owed) return;
  await resyncAfterReconnect();
}

export async function resyncAfterReconnect(): Promise<void> {
  const gen = ++generation;
  owed = false;
  let failed = false;
  useThreadStatus.getState().reset();
  try {
    await resyncWithBootstrap(['sessions', 'terminalsByProject', 'stalls', 'usageSummary'], async () => {
      if (gen !== generation) return; // a newer resync started while this answer was on its way
      // A session:created missed while down never replays: reload the projects first, so a new one's tabs load below.
      await useProjects.getState().load().catch(() => { failed = true; /* offline: go on with the projects we know */ });
      if (gen !== generation) return;
      const ids = useProjects.getState().sessions.map((s) => s.id);
      await Promise.all([
        ...ids.map((id) => useTabs.getState().loadTabs(id).catch(() => { failed = true; /* project gone — skip it */ })),
        useLedgerCard.getState().reloadAll(),
        useMemory.getState().reloadAll(),
        useUsageLimits.getState().load(),
        useThreadStatus.getState().loadStalls(),
        // A share:changed missed while down never replays (share a thread live, 2026-12-01).
        useShares.getState().resync(),
      ]);
    });
  } catch { failed = true; }
  // Only the newest resync says whether one is owed.
  if (gen === generation && failed) owed = true;
}
