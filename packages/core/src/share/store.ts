// The `thread_shares` table (migration `thread-shares` in db/schema.ts).
import type Database from 'better-sqlite3';
import type { ShareKind, ShareMode } from './protocol.js';
import { APPROVAL_MODES, type ApprovalMode } from './pipeline.js';

export interface ShareRow {
  id: string;
  terminalId: string;
  kind: ShareKind;
  mode: ShareMode;
  tools: string[];
  approval: ApprovalMode;
  /** True: viewers see the thread from its start. Changeable while live (a new snapshot goes to the room). */
  history: boolean;
  /** True (the default): the known secret values are masked for the viewers. Dispatch's own keys always are. */
  maskSecrets: boolean;
  /** "Allow images": an Interact viewer may attach an image (off by default; never with approval `allow`). */
  images: boolean;
  /** The journal seq when the share began (Pretty, history off: only later items are sent). */
  startSeq: number;
  /** The viewer tabs this link shows (share tabs, 2026-12-02): `files`, `<plugin>:<tab>`. Off by default. */
  tabs: string[];
  /** The owner's "show or hide tool calls" choice for the thread (true: shown), as the owner's page last sent it. */
  toolCalls: boolean;
  pin: string;
  /** The end-to-end key (protocol 2; e2e.ts): only in the link's `#k=`. Null: a protocol 1 row, or an ended share. */
  key: string | null;
  /** The last prompt counter seen per viewer vid (e2e.ts ReplayGuard), kept across a daemon restart. */
  seen: Record<string, number>;
  /** The host counter's stored high-water mark (e2e.ts ShareSeal, Fable L9). */
  hwm: number;
  /** The share server this share was made on (Fable L8): its link and its host socket go there. Null on an older row. */
  server: string | null;
  expiresAt: number | null;
  createdAt: number;
  endedAt: number | null;
}

interface Raw { id: string; terminal_id: string; kind: string; mode: string; tools: string; approval: string; history: number; mask_secrets?: number; images?: number; tabs?: string; tool_calls?: number; start_seq: number; pin: string; e2e_key?: string | null; e2e_seen?: string; e2e_hwm?: number; server_url?: string | null; expires_at: number | null; created_at: number; ended_at: number | null }

function toRow(r: Raw): ShareRow {
  let tools: string[] = [];
  try { const t = JSON.parse(r.tools); if (Array.isArray(t)) tools = t.filter((x): x is string => typeof x === 'string'); } catch { /* an unreadable list is an empty one */ }
  let tabs: string[] = [];
  try { const t = JSON.parse(r.tabs ?? '[]'); if (Array.isArray(t)) tabs = t.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
  const seen: Record<string, number> = {};
  try {
    const o = JSON.parse(r.e2e_seen ?? '{}') as unknown;
    if (o && typeof o === 'object' && !Array.isArray(o)) for (const [k, v] of Object.entries(o)) if (Number.isSafeInteger(v)) seen[k] = v as number;
  } catch { /* none */ }
  return {
    id: r.id, terminalId: r.terminal_id, kind: r.kind === 'cli' ? 'cli' : 'pretty', mode: r.mode === 'interact' ? 'interact' : 'view',
    tools, approval: (APPROVAL_MODES as readonly string[]).includes(r.approval) ? r.approval as ApprovalMode : 'filter', history: r.history === 1, maskSecrets: r.mask_secrets !== 0, images: r.images === 1, tabs, toolCalls: r.tool_calls === 1, startSeq: r.start_seq ?? 0, pin: r.pin, key: r.e2e_key ?? null, seen, hwm: Number.isSafeInteger(r.e2e_hwm) ? r.e2e_hwm! : 0, server: r.server_url ?? null, expiresAt: r.expires_at, createdAt: r.created_at, endedAt: r.ended_at,
  };
}

export function insertShare(db: Database.Database, s: Omit<ShareRow, 'endedAt' | 'maskSecrets' | 'images' | 'tabs' | 'toolCalls' | 'key' | 'seen' | 'hwm' | 'server'> & { maskSecrets?: boolean; images?: boolean; tabs?: string[]; toolCalls?: boolean; key?: string | null; server?: string | null }): void {
  db.prepare(`INSERT INTO thread_shares (id, terminal_id, kind, mode, tools, approval, history, mask_secrets, images, tabs, tool_calls, start_seq, pin, e2e_key, server_url, expires_at, created_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(s.id, s.terminalId, s.kind, s.mode, JSON.stringify(s.tools), s.approval, s.history ? 1 : 0, s.maskSecrets === false ? 0 : 1, s.images ? 1 : 0, JSON.stringify(s.tabs ?? []), s.toolCalls ? 1 : 0, s.startSeq, s.pin, s.key ?? null, s.server ?? null, s.expiresAt, s.createdAt);
}

/** Keep the host counter's high-water mark (e2e.ts ShareSeal onHwm, Fable L9). */
export function saveHwm(db: Database.Database, id: string, hwm: number): void {
  db.prepare('UPDATE thread_shares SET e2e_hwm = ? WHERE id = ? AND ended_at IS NULL').run(hwm, id);
}

/** Keep the last prompt counter seen per viewer (e2e.ts ShareSeal onPromptSeen). */
export function saveSeen(db: Database.Database, id: string, seen: Record<string, number>): void {
  db.prepare('UPDATE thread_shares SET e2e_seen = ? WHERE id = ? AND ended_at IS NULL').run(JSON.stringify(seen), id);
}

export function getShare(db: Database.Database, id: string): ShareRow | null {
  const r = db.prepare('SELECT * FROM thread_shares WHERE id = ?').get(id) as Raw | undefined;
  return r ? toRow(r) : null;
}

/** The live share of a thread in one mode (at most one per mode: owner decision 2026-12-01), or null. */
export function liveShareFor(db: Database.Database, terminalId: string, mode: ShareMode): ShareRow | null {
  const r = db.prepare('SELECT * FROM thread_shares WHERE terminal_id = ? AND mode = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1').get(terminalId, mode) as Raw | undefined;
  return r ? toRow(r) : null;
}

/** Every live share of a thread (a view one and an interact one at most). */
export function liveSharesFor(db: Database.Database, terminalId: string): ShareRow[] {
  return (db.prepare('SELECT * FROM thread_shares WHERE terminal_id = ? AND ended_at IS NULL ORDER BY created_at').all(terminalId) as Raw[]).map(toRow);
}

export function listLiveShares(db: Database.Database): ShareRow[] {
  return (db.prepare('SELECT * FROM thread_shares WHERE ended_at IS NULL ORDER BY created_at').all() as Raw[]).map(toRow);
}

/** The mode is fixed when the share is made; a change of mode is a new share. */
export function updateShare(db: Database.Database, id: string, patch: { tools: string[]; approval: ApprovalMode; expiresAt: number | null; maskSecrets?: boolean; images?: boolean; tabs?: string[]; history?: boolean }): void {
  const bit = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
  db.prepare('UPDATE thread_shares SET tools = ?, approval = ?, expires_at = ?, mask_secrets = COALESCE(?, mask_secrets), images = COALESCE(?, images), tabs = COALESCE(?, tabs), history = COALESCE(?, history) WHERE id = ?').run(JSON.stringify(patch.tools), patch.approval, patch.expiresAt, bit(patch.maskSecrets), bit(patch.images), patch.tabs === undefined ? null : JSON.stringify(patch.tabs), bit(patch.history), id);
}

/** Keep the owner's tool-calls choice of a share. */
export function setShareToolCalls(db: Database.Database, id: string, shown: boolean): void {
  db.prepare('UPDATE thread_shares SET tool_calls = ? WHERE id = ?').run(shown ? 1 : 0, id);
}

/**
 * Mark a share ended, and drop its end-to-end key (a new link always gets a new key). False when it was not live.
 * Fable L7: The key is set to NULL, not overwritten first: SQLite keeps old page
 * images in the WAL and on the free list, so an overwrite does not make the old bytes unreadable either, and
 * `secure_delete` is a whole-database setting. The limit is documented in docs/sharing.md (no forward secrecy:
 * a key copied from this disk before the end opens what the relay stored).
 */
export function endShareRow(db: Database.Database, id: string, at: number): boolean {
  return db.prepare("UPDATE thread_shares SET ended_at = ?, e2e_key = NULL, e2e_seen = '{}' WHERE id = ? AND ended_at IS NULL").run(at, id).changes > 0;
}
