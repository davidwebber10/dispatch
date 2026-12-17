import type Database from 'better-sqlite3';

import { THREAD_TYPES, type TerminalType as HarnessTerminalType } from '../providers/agent-types.js';
import type { TerminalConfig } from '../sessions/thread-config.js';
import { HANDOFF_REPLAY_KEY } from '../handoff/builder.js';
import { originOfColumn, type ThreadOrigin } from '../sessions/thread-origin.js';

/** A parsed config: the known keys typed (TerminalConfig), every other key of the row kept. */
export type ParsedConfig = TerminalConfig & Record<string, any>;

// Terminal types that have PTY processes — every harness plus the plain shell.
export type TerminalType = HarnessTerminalType;
// All tab types (terminals + non-PTY tabs)
export type TabType = TerminalType | 'browser' | 'notes';

export const PTY_TYPES: readonly string[] = THREAD_TYPES;

export function isPtyType(type: string): type is TerminalType {
  return PTY_TYPES.includes(type);
}

export interface TerminalRow {
  id: string;
  session_id: string;
  type: string;
  label: string;
  pid: number | null;
  external_id: string | null;
  skip_permissions: number;
  working_dir: string | null;
  status: string;
  created_at: string;
  last_activity_at: string | null;
  config: string | null;
  archived_at: string | null;
  sort_order: number;
  label_source: string;
  /** JSON of a ThreadOrigin (sessions/thread-origin.ts), or NULL: a thread started on the box. */
  origin?: string | null;
}

export interface Terminal {
  id: string;
  sessionId: string;
  type: string;
  label: string;
  pid: number | null;
  externalId: string | null;
  skipPermissions: boolean;
  workingDir: string | null;
  status: string;
  createdAt: string;
  lastActivityAt: string;
  config: ParsedConfig;
  archivedAt: string | null;
  sortOrder: number;
  labelSource: 'user' | 'default' | 'auto';
  /** Who started the thread from outside the box (sessions/thread-origin.ts), or null. */
  origin: ThreadOrigin | null;
}

export function rowToTerminal(row: TerminalRow): Terminal {
  // A copy for reading. A write goes through ThreadConfigStore.patch, never from this object.
  let config: ParsedConfig = {};
  try {
    const parsed: unknown = JSON.parse(row.config || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) config = parsed as ParsedConfig;
  } catch { /* bad JSON reads as an empty config */ }
  return {
    id: row.id,
    sessionId: row.session_id,
    type: row.type,
    label: row.label,
    pid: row.pid,
    externalId: row.external_id,
    skipPermissions: !!row.skip_permissions,
    workingDir: row.working_dir,
    status: row.status || 'waiting',
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at ?? row.created_at,
    // A handoff's replay (up to about 64 KB) is the daemon's, for the system prompt: never sent to a client.
    config: HANDOFF_REPLAY_KEY in config ? (({ [HANDOFF_REPLAY_KEY]: _r, ...rest }) => rest)(config) : config,
    archivedAt: row.archived_at,
    sortOrder: row.sort_order ?? 0,
    labelSource: (row.label_source ?? 'user') as 'user' | 'default' | 'auto',
    origin: originOfColumn(row.origin),
  };
}

interface CreateInput {
  id: string;
  sessionId: string;
  type: string;
  label: string;
  externalId?: string;
  skipPermissions?: boolean;
  workingDir?: string;
  config?: Record<string, any>;
  labelSource?: 'user' | 'default';
  origin?: ThreadOrigin | null;
}

export function create(db: Database.Database, input: CreateInput): string {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO terminals (id, session_id, type, label, external_id, skip_permissions, working_dir, config, created_at, label_source, origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id, input.sessionId, input.type, input.label,
    input.externalId ?? null, input.skipPermissions ? 1 : 0,
    input.workingDir ?? null, JSON.stringify(input.config ?? {}), now,
    input.labelSource ?? 'user', input.origin ? JSON.stringify(input.origin) : null
  );
  return input.id;
}

export function getById(db: Database.Database, id: string): TerminalRow | null {
  return (db.prepare('SELECT * FROM terminals WHERE id = ?').get(id) as TerminalRow | undefined) ?? null;
}

export function listBySession(db: Database.Database, sessionId: string): TerminalRow[] {
  return db.prepare('SELECT * FROM terminals WHERE session_id = ? AND archived_at IS NULL ORDER BY sort_order ASC, created_at ASC')
    .all(sessionId) as TerminalRow[];
}

export function listArchivedBySession(db: Database.Database, sessionId: string): TerminalRow[] {
  return db.prepare('SELECT * FROM terminals WHERE session_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC')
    .all(sessionId) as TerminalRow[];
}

/**
 * Queued terminals (across all sessions) whose `config.dependsOn` points at
 * `agentId` — the agents waiting on it to finish (queue_agent's `dependsOn`).
 * `config` is opaque JSON, so this filters in JS rather than in SQL.
 */
export function listQueuedDependents(db: Database.Database, agentId: string): TerminalRow[] {
  const rows = db.prepare("SELECT * FROM terminals WHERE status = 'queued' AND archived_at IS NULL").all() as TerminalRow[];
  return rows.filter((r) => {
    try { return JSON.parse(r.config || '{}').dependsOn === agentId; } catch { return false; }
  });
}

/**
 * Cross-session lookup for the boot kickstart: every non-archived claude-code
 * terminal left in `status='working'`. At boot that status is the interrupted
 * signal — a thread that died mid-turn (a crash never settles it; a graceful
 * shutdown's manager kills DO settle it, so SessionService.shutdownPreservingInterruptedTurns
 * writes `working` back; clearStalePids only touches sessions). The caller filters to
 * structured overseer threads and applies idempotency.
 *
 * Scoped to the harnesses whose idempotency check has a local record of the turn to read:
 * claude-code (its JSONL transcript — transcriptTailStatus) and codex (its rollout file —
 * codexRolloutTailStatus). Grok/OpenCode have no such local record, so there is no safe way to
 * tell "already kicked, nothing new happened" from "still genuinely stuck" for them; they are
 * left out of the proactive boot nudge and rely on `SessionService.ensureStructuredAlive`
 * (revive-on-open). See coordinator-restart.test.ts.
 */
export function listWorkingStructured(db: Database.Database): TerminalRow[] {
  return db.prepare(
    "SELECT * FROM terminals WHERE status = 'working' AND archived_at IS NULL AND type IN ('claude-code', 'codex')",
  ).all() as TerminalRow[];
}

export function updatePid(db: Database.Database, id: string, pid: number | null): void {
  db.prepare('UPDATE terminals SET pid = ? WHERE id = ?').run(pid, id);
}

export function updateExternalId(db: Database.Database, id: string, externalId: string | null): void {
  db.prepare('UPDATE terminals SET external_id = ? WHERE id = ?').run(externalId, id);
}

export function updateStatus(db: Database.Database, id: string, status: string): void {
  db.prepare('UPDATE terminals SET status = ? WHERE id = ?').run(status, id);
}

export function updateLabel(db: Database.Database, id: string, label: string): void {
  db.prepare("UPDATE terminals SET label = ?, label_source = 'user' WHERE id = ?").run(label, id);
}

/** One-shot auto-name. The label_source guard makes any concurrent user rename win. */
export function setAutoLabel(db: Database.Database, id: string, label: string): boolean {
  const r = db.prepare("UPDATE terminals SET label = ?, label_source = 'auto' WHERE id = ? AND label_source = 'default'").run(label, id);
  return r.changes > 0;
}

/**
 * Replace an auto label with a better auto label, but only while it still reads `from`:
 * a user rename (label_source 'user') or any other relabel since then wins.
 */
export function upgradeAutoLabel(db: Database.Database, id: string, from: string, to: string): boolean {
  const r = db.prepare("UPDATE terminals SET label = ? WHERE id = ? AND label_source = 'auto' AND label = ?").run(to, id, from);
  return r.changes > 0;
}

/**
 * The raw write of the whole config column. For `ThreadConfigStore` (sessions/thread-config.ts) only:
 * every other writer names the keys it changes with `store.patch`, so it cannot drop another writer's
 * key (engineering program W2-A). tests/sessions/no-raw-config-write.test.ts guards this.
 */
export function writeConfigRaw(db: Database.Database, id: string, config: Record<string, unknown>): void {
  db.prepare('UPDATE terminals SET config = ? WHERE id = ?').run(JSON.stringify(config), id);
}

export function updateSortOrder(db: Database.Database, id: string, sortOrder: number): void {
  db.prepare('UPDATE terminals SET sort_order = ? WHERE id = ?').run(sortOrder, id);
}

export function updateSessionId(db: Database.Database, id: string, sessionId: string): void {
  db.prepare('UPDATE terminals SET session_id = ? WHERE id = ?').run(sessionId, id);
}

export function updateWorkingDir(db: Database.Database, id: string, workingDir: string): void {
  db.prepare('UPDATE terminals SET working_dir = ? WHERE id = ?').run(workingDir, id);
}

export function touchActivity(db: Database.Database, id: string): void {
  db.prepare('UPDATE terminals SET last_activity_at = ? WHERE id = ?')
    .run(new Date().toISOString(), id);
}

export function archive(db: Database.Database, id: string): void {
  db.prepare('UPDATE terminals SET archived_at = ?, pid = NULL WHERE id = ?').run(new Date().toISOString(), id);
}

export function unarchive(db: Database.Database, id: string): void {
  db.prepare('UPDATE terminals SET archived_at = NULL WHERE id = ?').run(id);
}

export function remove(db: Database.Database, id: string): void {
  db.prepare('DELETE FROM terminals WHERE id = ?').run(id);
}

export function removeBySession(db: Database.Database, sessionId: string): void {
  db.prepare('DELETE FROM terminals WHERE session_id = ?').run(sessionId);
}

/**
 * The live threads of a type pinned to one account (`config.accountId`), for the account's delete notice.
 * `archived`: the archived ones too.
 */
export function listPinnedToAccount(db: Database.Database, type: string, accountId: string, o: { archived?: boolean } = {}): TerminalRow[] {
  return db.prepare(`SELECT * FROM terminals WHERE type = ? ${o.archived ? '' : 'AND archived_at IS NULL '}AND json_extract(config, '$.accountId') = ?`).all(type, accountId) as TerminalRow[];
}
