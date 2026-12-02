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
  /** True: viewers see the thread from its start. */
  history: boolean;
  /** The journal seq when the share began (Pretty, history off: only later items are sent). */
  startSeq: number;
  pin: string;
  expiresAt: number | null;
  createdAt: number;
  endedAt: number | null;
}

interface Raw { id: string; terminal_id: string; kind: string; mode: string; tools: string; approval: string; history: number; start_seq: number; pin: string; expires_at: number | null; created_at: number; ended_at: number | null }

function toRow(r: Raw): ShareRow {
  let tools: string[] = [];
  try { const t = JSON.parse(r.tools); if (Array.isArray(t)) tools = t.filter((x): x is string => typeof x === 'string'); } catch { /* an unreadable list is an empty one */ }
  return {
    id: r.id, terminalId: r.terminal_id, kind: r.kind === 'cli' ? 'cli' : 'pretty', mode: r.mode === 'interact' ? 'interact' : 'view',
    tools, approval: (APPROVAL_MODES as readonly string[]).includes(r.approval) ? r.approval as ApprovalMode : 'filter', history: r.history === 1, startSeq: r.start_seq ?? 0, pin: r.pin, expiresAt: r.expires_at, createdAt: r.created_at, endedAt: r.ended_at,
  };
}

export function insertShare(db: Database.Database, s: Omit<ShareRow, 'endedAt'>): void {
  db.prepare(`INSERT INTO thread_shares (id, terminal_id, kind, mode, tools, approval, history, start_seq, pin, expires_at, created_at, ended_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`).run(s.id, s.terminalId, s.kind, s.mode, JSON.stringify(s.tools), s.approval, s.history ? 1 : 0, s.startSeq, s.pin, s.expiresAt, s.createdAt);
}

export function getShare(db: Database.Database, id: string): ShareRow | null {
  const r = db.prepare('SELECT * FROM thread_shares WHERE id = ?').get(id) as Raw | undefined;
  return r ? toRow(r) : null;
}

/** The live share of a thread (at most one), or null. */
export function liveShareFor(db: Database.Database, terminalId: string): ShareRow | null {
  const r = db.prepare('SELECT * FROM thread_shares WHERE terminal_id = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1').get(terminalId) as Raw | undefined;
  return r ? toRow(r) : null;
}

export function listLiveShares(db: Database.Database): ShareRow[] {
  return (db.prepare('SELECT * FROM thread_shares WHERE ended_at IS NULL ORDER BY created_at').all() as Raw[]).map(toRow);
}

export function updateShare(db: Database.Database, id: string, patch: { mode: ShareMode; tools: string[]; approval: ApprovalMode; expiresAt: number | null }): void {
  db.prepare('UPDATE thread_shares SET mode = ?, tools = ?, approval = ?, expires_at = ? WHERE id = ?').run(patch.mode, JSON.stringify(patch.tools), patch.approval, patch.expiresAt, id);
}

/** Mark a share ended. False when it was not live. */
export function endShareRow(db: Database.Database, id: string, at: number): boolean {
  return db.prepare('UPDATE thread_shares SET ended_at = ? WHERE id = ? AND ended_at IS NULL').run(at, id).changes > 0;
}
