// packages/core/src/inbox/auto-delete.ts
// Inbox auto-delete (Settings > Inbox): the owner can let the daemon delete Inbox drops older than a
// period. The feature belongs to the bundled Inbox plugin (`previews`): while that plugin is off (or
// broken) the sweep does nothing, and the saved settings stay, so turning the plugin on resumes them. OFF by default, so an upgrade deletes nothing. The period is 30 days unless the owner picks
// another one of INBOX_AUTO_DELETE_DAYS.
//
// Kept rules: a drop the owner has not opened yet (no `seenAt`) stays, whatever its age, unless the
// owner also turned on "Also delete unread items" (`includeUnread`, off by default; it works only
// while auto-delete is on, with the same period). A drop with no clear date always stays. Secrets sent with Inbox > Send a secret are a separate store (inbox/secret-store.ts)
// with their own lifetime: this sweep never touches them.
//
// A sweep deletes a drop with `deleteInboxDrop`, the same function the DELETE route calls, so the
// file references and their snapshots go too, and every open Inbox drops the row live.
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import * as pluginData from '../db/plugin-data.js';
import { removeSnapshot } from '../plugins/snapshots.js';

export const INBOX_PLUGIN = 'previews';
export const INBOX_DOC_PREFIX = 'preview:';

/** The periods the Settings picker offers, in days. */
export const INBOX_AUTO_DELETE_DAYS: readonly number[] = [7, 14, 30, 60, 90];
export const DEFAULT_INBOX_AUTO_DELETE_DAYS = 30;
const DAY_MS = 86_400_000;
const KEY_ENABLED = 'inbox_auto_delete_enabled';
const KEY_DAYS = 'inbox_auto_delete_days';
const KEY_UNREAD = 'inbox_auto_delete_unread';

export interface InboxAutoDeleteSettings { enabled: boolean; days: number; includeUnread: boolean }

export function getInboxAutoDelete(db: Database.Database): InboxAutoDeleteSettings {
  const enabled = appState.get(db, KEY_ENABLED) === '1';
  const days = Number(appState.get(db, KEY_DAYS));
  const includeUnread = appState.get(db, KEY_UNREAD) === '1';
  return { enabled, days: INBOX_AUTO_DELETE_DAYS.includes(days) ? days : DEFAULT_INBOX_AUTO_DELETE_DAYS, includeUnread };
}

/** Throws on a period that is not one of INBOX_AUTO_DELETE_DAYS. A missing field keeps its value. */
export function setInboxAutoDelete(db: Database.Database, patch: Partial<InboxAutoDeleteSettings>): InboxAutoDeleteSettings {
  if (patch.days !== undefined && !INBOX_AUTO_DELETE_DAYS.includes(patch.days)) throw new Error(`days must be one of ${INBOX_AUTO_DELETE_DAYS.join(', ')}`);
  if (patch.enabled !== undefined) appState.set(db, KEY_ENABLED, patch.enabled ? '1' : '0');
  if (patch.days !== undefined) appState.set(db, KEY_DAYS, String(patch.days));
  if (patch.includeUnread !== undefined) appState.set(db, KEY_UNREAD, patch.includeUnread ? '1' : '0');
  return getInboxAutoDelete(db);
}

export type InboxBroadcast = (event: { type: string; [k: string]: unknown }) => void;

/**
 * Delete one drop: its file references, their snapshots, then the document, and tell every view.
 * The DELETE /api/inbox/drops/:dropId route and the sweep both call this. False: no such drop.
 */
export function deleteInboxDrop(db: Database.Database, dataDir: string, dropId: string, broadcast?: InboxBroadcast): boolean {
  const key = `${INBOX_DOC_PREFIX}${dropId}`;
  const doc = pluginData.getDoc(db, INBOX_PLUGIN, key);
  if (!doc) return false;
  const value = (doc.value && typeof doc.value === 'object' ? doc.value : {}) as Record<string, unknown>;
  for (const f of Array.isArray(value.files) ? value.files : []) {
    const id = (f as Record<string, unknown> | null)?.fileId;
    if (typeof id !== 'string' || !id) continue;
    const snap = pluginData.getFileSnapshot(db, INBOX_PLUGIN, id);
    if (pluginData.removeFile(db, INBOX_PLUGIN, id)) removeSnapshot(dataDir, INBOX_PLUGIN, snap);
  }
  pluginData.deleteDoc(db, INBOX_PLUGIN, key);
  try { broadcast?.({ type: 'plugin:data', id: INBOX_PLUGIN, key, deleted: true }); } catch { /* best effort */ }
  return true;
}

/** True when the bundled Inbox plugin is on and loads (a registry row: `enabled` and no `error`). */
export function inboxPluginOn(plugins: { get(id: string): { enabled: boolean; error?: string } | undefined }): boolean {
  const row = plugins.get(INBOX_PLUGIN);
  return !!row && row.enabled && !row.error;
}

/**
 * One sweep (no timers; tests call it). Inbox plugin off (`inboxOn` false) or the switch off: nothing. On: every READ drop whose `createdAt` is older
 * than the period goes, and an unread one too when `includeUnread` is on. A drop with no clear date stays. Returns the ids it deleted.
 */
export function inboxAutoDeleteTick(db: Database.Database, opts: { dataDir: string; inboxOn: () => boolean; broadcast?: InboxBroadcast; now?: number }): string[] {
  if (!opts.inboxOn()) return [];
  const s = getInboxAutoDelete(db);
  if (!s.enabled) return [];
  const cutoff = (opts.now ?? Date.now()) - s.days * DAY_MS;
  const deleted: string[] = [];
  for (const d of pluginData.listDocs(db, INBOX_PLUGIN, { values: true }) as pluginData.PluginDoc[]) {
    try {
      if (!d.key.startsWith(INBOX_DOC_PREFIX)) continue;
      const v = (d.value && typeof d.value === 'object' ? d.value : null) as Record<string, unknown> | null;
      const id = d.key.slice(INBOX_DOC_PREFIX.length);
      if (!v || v.id !== id) continue;
      if (!s.includeUnread && (typeof v.seenAt !== 'string' || !v.seenAt)) continue; // unread: kept unless includeUnread
      const created = Date.parse(String(v.createdAt ?? ''));
      if (!Number.isFinite(created) || created >= cutoff) continue;
      if (deleteInboxDrop(db, opts.dataDir, id, opts.broadcast)) deleted.push(id);
    } catch (err) {
      console.error(`inbox auto-delete: drop ${d.key} failed`, err);
    }
  }
  return deleted;
}

/** The loop: a first sweep a minute after boot, then each hour. Returns the stop function. */
export function startInboxAutoDeleteLoop(db: Database.Database, opts: { dataDir: string; inboxOn: () => boolean; broadcast?: InboxBroadcast }, everyMs = 3_600_000): () => void {
  const run = () => { try { inboxAutoDeleteTick(db, opts); } catch (err) { console.error('inbox auto-delete sweep failed', err); } };
  const first = setTimeout(run, 60_000);
  const every = setInterval(run, everyMs);
  first.unref?.(); every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
