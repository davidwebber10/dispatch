/**
 * Endless Chat storage (spec 2026-10-13, section 3). The only module that touches the
 * endless_* tables. Messages and nodes are only appended (triggers refuse updates and
 * deletes); the views and a few flags live in endless_state. One writer: the daemon.
 */
import type Database from 'better-sqlite3';
import { byteLength } from './text.js';
import type { Line, NodeRef } from './tree.js';
import type { ChatView } from './view.js';

export type EndlessKind = 'user' | 'unii' | 'tool' | 'echo' | 'work' | 'note';
/**
 * `isError`: a tool result (`echo`) that failed (the tool_result's is_error). Absent: it worked, or it is no result.
 * `clientId`: the id that the client gave its send (4.22.0), on the first user row of that message. Absent: none.
 */
export interface EndlessMessage { i: number; kind: EndlessKind; text: string; size: number; project: string | null; ref: string | null; media: string[]; createdAt: number; isError?: true; clientId?: string }
export interface AppendInput { kind: EndlessKind; text: string; project?: string | null; ref?: string | null; media?: string[]; createdAt?: number; isError?: boolean; clientId?: string }
export interface SearchHit { i: number; kind: EndlessKind; project: string | null; createdAt: number; snippet: string }
export interface Page { messages: EndlessMessage[]; hasMore: boolean; hasMoreAfter: boolean }

/** Snippet highlight markers: control characters that never occur in typed text. */
export const SNIPPET_OPEN = '\u0002';
export const SNIPPET_CLOSE = '\u0003';

interface Row { i: number; kind: EndlessKind; text: string; size: number; project: string | null; ref: string | null; media: string | null; created_at: number; is_error?: number | null; client_id?: string | null }
const toMessage = (r: Row): EndlessMessage => ({
  i: r.i, kind: r.kind, text: r.text, size: r.size, project: r.project, ref: r.ref,
  media: r.media ? (JSON.parse(r.media) as string[]) : [], createdAt: r.created_at,
  ...(r.is_error ? { isError: true as const } : {}),
  ...(r.client_id ? { clientId: r.client_id } : {}),
});

/** Each typed word becomes a quoted prefix term, so FTS5 syntax in the query is plain text. */
export function ftsQuery(q: string): string | null {
  const terms = q.split(/\s+/).filter(Boolean);
  if (!terms.length) return null;
  return terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' ');
}

export class EndlessStore {
  private total: number;
  private readonly nodes = new Map<string, string>();
  private readonly nodeStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    this.total = this.recount();
    this.nodeStmt = db.prepare('SELECT text FROM endless_nodes WHERE l = ? AND i = ?');
  }

  private recount(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(i) + 1, 0) AS n FROM endless_messages').get() as { n: number }).n;
  }

  count(): number { return this.total; }

  /** Run `fn` in one SQLite transaction; on failure the in-memory count and cache are reloaded. */
  transaction<T>(fn: () => T): T {
    try {
      return this.db.transaction(fn)();
    } catch (err) {
      this.total = this.recount();
      this.nodes.clear();
      throw err;
    }
  }

  append(input: AppendInput): EndlessMessage {
    const i = this.total;
    const createdAt = input.createdAt ?? Date.now();
    const media = input.media ?? [];
    const size = byteLength(input.text);
    const clientId = input.clientId ? input.clientId : null;
    this.db.prepare('INSERT INTO endless_messages (i, kind, text, size, project, ref, media, created_at, is_error, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(i, input.kind, input.text, size, input.project ?? null, input.ref ?? null, media.length ? JSON.stringify(media) : null, createdAt, input.isError ? 1 : null, clientId);
    this.total = i + 1;
    return {
      i, kind: input.kind, text: input.text, size, project: input.project ?? null, ref: input.ref ?? null, media, createdAt,
      ...(input.isError ? { isError: true as const } : {}), ...(clientId ? { clientId } : {}),
    };
  }

  /** A row with this clientId made at or after `sinceMs` (a Chat send's duplicate check across a restart). */
  hasClientId(clientId: string, sinceMs: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM endless_messages WHERE client_id = ? AND created_at >= ? LIMIT 1').get(clientId, sinceMs);
  }

  get(i: number): EndlessMessage | null {
    const r = this.db.prepare('SELECT * FROM endless_messages WHERE i = ?').get(i) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  page(opts: { before?: number; limit: number; project?: string | null }): Page {
    const before = opts.before ?? this.total;
    const project = opts.project ?? null;
    const rows = this.db.prepare('SELECT * FROM endless_messages WHERE i < ? AND (? IS NULL OR project = ?) ORDER BY i DESC LIMIT ?')
      .all(before, project, project, opts.limit + 1) as Row[];
    const hasMore = rows.length > opts.limit;
    return { messages: rows.slice(0, opts.limit).reverse().map(toMessage), hasMore, hasMoreAfter: false };
  }

  /** The rows after row `after`, oldest first: the newer page of a window (`around`). `hasMore` says that older rows exist. */
  after(opts: { after: number; limit: number; project?: string | null }): Page {
    const project = opts.project ?? null;
    const rows = this.db.prepare('SELECT * FROM endless_messages WHERE i > ? AND (? IS NULL OR project = ?) ORDER BY i ASC LIMIT ?')
      .all(opts.after, project, project, opts.limit + 1) as Row[];
    const older = this.db.prepare('SELECT 1 FROM endless_messages WHERE i <= ? AND (? IS NULL OR project = ?) LIMIT 1').get(opts.after, project, project);
    return { messages: rows.slice(0, opts.limit).map(toMessage), hasMore: older !== undefined, hasMoreAfter: rows.length > opts.limit };
  }

  around(i: number, limit: number, project: string | null = null): Page {
    const half = Math.max(1, Math.floor(limit / 2));
    const older = this.db.prepare('SELECT * FROM endless_messages WHERE i <= ? AND (? IS NULL OR project = ?) ORDER BY i DESC LIMIT ?')
      .all(i, project, project, half + 1) as Row[];
    const newer = this.db.prepare('SELECT * FROM endless_messages WHERE i > ? AND (? IS NULL OR project = ?) ORDER BY i ASC LIMIT ?')
      .all(i, project, project, half + 1) as Row[];
    return {
      messages: [...older.slice(0, half).reverse(), ...newer.slice(0, half)].map(toMessage),
      hasMore: older.length > half,
      hasMoreAfter: newer.length > half,
    };
  }

  /** The last run of consecutive user messages (a long message is several rows). */
  lastUserRun(): EndlessMessage[] {
    const rows = this.db.prepare("SELECT * FROM endless_messages WHERE i <= (SELECT MAX(i) FROM endless_messages WHERE kind = 'user') ORDER BY i DESC LIMIT 64")
      .all() as Row[];
    const run: Row[] = [];
    for (const r of rows) { if (r.kind !== 'user') break; run.push(r); }
    return run.reverse().map(toMessage);
  }

  lastOfKind(kind: EndlessKind, project: string): EndlessMessage | null {
    const r = this.db.prepare('SELECT * FROM endless_messages WHERE kind = ? AND project = ? ORDER BY i DESC LIMIT 1').get(kind, project) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** The newest row of a kind in any project, or null. */
  lastOfKindAny(kind: EndlessKind): EndlessMessage | null {
    const r = this.db.prepare('SELECT * FROM endless_messages WHERE kind = ? ORDER BY i DESC LIMIT 1').get(kind) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  /** The newest `limit` rows of a kind in any project, newest first. */
  newestOfKind(kind: EndlessKind, limit: number): EndlessMessage[] {
    const rows = this.db.prepare('SELECT * FROM endless_messages WHERE kind = ? ORDER BY i DESC LIMIT ?').all(kind, limit) as Row[];
    return rows.map(toMessage);
  }

  /** The newest work report of a project whose text has `needle` (a doc path), for the doc writer. */
  lastWorkMentioning(project: string, needle: string): EndlessMessage | null {
    const r = this.db.prepare("SELECT * FROM endless_messages WHERE kind = 'work' AND project = ? AND instr(text, ?) > 0 ORDER BY i DESC LIMIT 1").get(project, needle) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  projectCounts(): Record<string, number> {
    const rows = this.db.prepare('SELECT project, COUNT(*) AS n FROM endless_messages WHERE project IS NOT NULL GROUP BY project').all() as { project: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.project, r.n]));
  }

  appendNode(l: number, i: number, text: string): void {
    this.db.prepare('INSERT INTO endless_nodes (l, i, text, size) VALUES (?, ?, ?, ?)').run(l, i, text, byteLength(text));
    this.nodes.set(`${l}:${i}`, text);
  }

  nodeText(l: number, i: number): string | undefined {
    const key = `${l}:${i}`;
    const hit = this.nodes.get(key);
    if (hit !== undefined) return hit;
    const r = this.nodeStmt.get(l, i) as { text: string } | undefined;
    if (r) this.nodes.set(key, r.text);
    return r?.text;
  }

  readonly isBuilt = (l: number, i: number): boolean => this.nodeText(l, i) !== undefined;

  getState(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM endless_state WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db.prepare('INSERT INTO endless_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /**
   * A thread Chat sent work to owes Chat one report (stage 2). Every arm owes one more: a job sent
   * while an earlier one runs must still report after the earlier job's report is claimed. An arm
   * clears the waiting flag: Chat sent new work, so the next question reports again.
   */
  armReport(terminalId: string, at: number = Date.now()): void {
    this.db.prepare('INSERT INTO endless_pending_reports (terminal_id, armed_at, owed) VALUES (?, ?, 1) ON CONFLICT(terminal_id) DO UPDATE SET owed = owed + 1, waiting_reported = 0')
      .run(terminalId, at);
  }

  /**
   * Mark that the thread's interim (waiting for an answer) report is logged: true once while a
   * report is owed and the flag is clear, then false. The owed count does not change. Call it
   * inside the transaction that logs the interim report.
   */
  markWaitingReported(terminalId: string): boolean {
    return this.db.prepare('UPDATE endless_pending_reports SET waiting_reported = 1 WHERE terminal_id = ? AND owed > 0 AND waiting_reported = 0')
      .run(terminalId).changes === 1;
  }

  /** True while the thread's interim report is logged and its real ending has not reported. */
  waitingReported(terminalId: string): boolean {
    const r = this.db.prepare('SELECT waiting_reported FROM endless_pending_reports WHERE terminal_id = ?').get(terminalId) as { waiting_reported: number } | undefined;
    return r?.waiting_reported === 1;
  }

  /** The thread's latest logged report (whole text, even when the log split it) and when, or null. */
  lastReport(terminalId: string): { text: string; at: number } | null {
    try {
      const v = JSON.parse(this.getState(`report:${terminalId}`) ?? 'null');
      return v && typeof v.text === 'string' && typeof v.at === 'number' ? v : null;
    } catch { return null; }
  }

  /** A new turn started: the next report of the thread is never a repeat. */
  clearReportNote(terminalId: string): void {
    if (this.getState(`report:${terminalId}`)) this.setState(`report:${terminalId}`, '');
  }

  /** Remember the report just logged (call inside its transaction). */
  noteReport(terminalId: string, text: string, at: number): void {
    this.setState(`report:${terminalId}`, JSON.stringify({ text, at }));
  }

  hasPendingReport(terminalId: string): boolean {
    return this.owedReports(terminalId) > 0;
  }

  /** How many reports the thread still owes (0 when none). */
  owedReports(terminalId: string): number {
    const r = this.db.prepare('SELECT owed FROM endless_pending_reports WHERE terminal_id = ?').get(terminalId) as { owed: number } | undefined;
    return r?.owed ?? 0;
  }

  /**
   * Take ONE owed report: true while one is owed, then false. The last claim deletes the row.
   * Call it inside the transaction that logs the report.
   */
  claimReport(terminalId: string): boolean {
    if (this.db.prepare('UPDATE endless_pending_reports SET owed = owed - 1 WHERE terminal_id = ? AND owed > 1').run(terminalId).changes === 1) return true;
    return this.db.prepare('DELETE FROM endless_pending_reports WHERE terminal_id = ?').run(terminalId).changes === 1;
  }

  /** Take every owed report of a thread at once: each ending writes one report for all its jobs. */
  claimAllReports(terminalId: string): boolean {
    return this.db.prepare('DELETE FROM endless_pending_reports WHERE terminal_id = ?').run(terminalId).changes === 1;
  }

  pendingReports(): string[] {
    return (this.db.prepare('SELECT terminal_id FROM endless_pending_reports ORDER BY armed_at, terminal_id').all() as { terminal_id: string }[])
      .map((r) => r.terminal_id);
  }

  loadChatView(): ChatView | null {
    const raw = this.getState('view');
    if (raw === null) return null;
    return { lines: JSON.parse(raw) as Line[], batching: this.getState('view_batching') === '1' };
  }

  saveChatView(v: ChatView): void {
    this.setState('view', JSON.stringify(v.lines));
    this.setState('view_batching', v.batching ? '1' : '0');
  }

  loadCompactionView(): Line[] | null {
    const raw = this.getState('compaction_view');
    return raw === null ? null : (JSON.parse(raw) as Line[]);
  }

  saveCompactionView(lines: readonly Line[]): void {
    this.setState('compaction_view', JSON.stringify(lines));
  }

  search(q: string, opts: { project?: string | null; limit?: number } = {}): SearchHit[] {
    const match = ftsQuery(q);
    if (!match) return [];
    const project = opts.project ?? null;
    const rows = this.db.prepare(`
      SELECT m.i AS i, m.kind AS kind, m.project AS project, m.created_at AS created_at,
             snippet(endless_messages_fts, 0, ?, ?, '…', 14) AS snippet
      FROM endless_messages_fts JOIN endless_messages m ON m.i = endless_messages_fts.rowid
      WHERE endless_messages_fts MATCH ? AND (? IS NULL OR m.project = ?)
      ORDER BY m.i DESC LIMIT ?`)
      .all(SNIPPET_OPEN, SNIPPET_CLOSE, match, project, project, opts.limit ?? 50) as { i: number; kind: EndlessKind; project: string | null; created_at: number; snippet: string }[];
    return rows.map((r) => ({ i: r.i, kind: r.kind, project: r.project, createdAt: r.created_at, snippet: r.snippet }));
  }

  // ---- memory's read of Chat (memory/chat-log.ts; spec 2026-11-17-memory-design.md, the Chat scope) ----
  // Read-only. Chat's summary tree and views are not touched. A tool call whose name holds "secret" (a secret
  // tool) and its result are never given to memory, nor is a result with no tool id (its tool is not known:
  // security review 2026-12-10). The filter is by tool name only: a secret a shell command printed is not caught.

  /** SQL: the rows memory may see. */
  private static readonly MEMORY_ROWS = `NOT (m.kind IN ('tool', 'echo') AND m.ref IS NOT NULL AND m.ref IN (
      SELECT s.ref FROM endless_messages s WHERE s.kind = 'tool' AND s.ref IS NOT NULL
        AND lower(substr(s.text, 1, CASE WHEN instr(s.text, ' ') > 0 THEN instr(s.text, ' ') - 1 ELSE length(s.text) END)) LIKE '%secret%'))
    AND NOT (m.kind = 'tool' AND lower(substr(m.text, 1, CASE WHEN instr(m.text, ' ') > 0 THEN instr(m.text, ' ') - 1 ELSE length(m.text) END)) LIKE '%secret%')
    AND NOT (m.kind = 'echo' AND m.ref IS NULL)`;

  /** Messages `from`..`to` (by `i`, both included) that memory may see, oldest first, at most `limit`. */
  memoryRange(from: number, to: number, limit: number): EndlessMessage[] {
    return (this.db.prepare(`SELECT * FROM endless_messages m WHERE m.i BETWEEN ? AND ? AND ${EndlessStore.MEMORY_ROWS} ORDER BY m.i LIMIT ?`)
      .all(from, to, limit) as Row[]).map(toMessage);
  }

  /** Full-text hits for memory (an FTS5 query), best bm25 first, with the score. */
  memorySearch(match: string, limit: number): { i: number; kind: EndlessKind; text: string; project: string | null; createdAt: number; snippet: string; score: number }[] {
    return (this.db.prepare(`
      SELECT m.i AS i, m.kind AS kind, m.text AS text, m.project AS project, m.created_at AS created_at,
             snippet(endless_messages_fts, 0, ?, ?, '…', 16) AS snippet, bm25(endless_messages_fts) AS score
      FROM endless_messages_fts JOIN endless_messages m ON m.i = endless_messages_fts.rowid
      WHERE endless_messages_fts MATCH ? AND ${EndlessStore.MEMORY_ROWS}
      ORDER BY score LIMIT ?`)
      .all(SNIPPET_OPEN, SNIPPET_CLOSE, match, limit) as { i: number; kind: EndlessKind; text: string; project: string | null; created_at: number; snippet: string; score: number }[])
      .map((r) => ({ i: r.i, kind: r.kind, text: r.text, project: r.project, createdAt: r.created_at, snippet: r.snippet, score: r.score }));
  }

  /** Counts for memory: messages, the first and the newest time (ms), and the characters of text and of tool results. */
  memoryStats(): { messages: number; first: number | null; last: number | null; chars: number; echoChars: number; maxI: number } {
    const r = this.db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last, COALESCE(SUM(size), 0) AS chars,
        COALESCE(SUM(CASE WHEN kind = 'echo' THEN size END), 0) AS echo, COALESCE(MAX(i), -1) AS maxi FROM endless_messages`)
      .get() as { n: number; first: number | null; last: number | null; chars: number; echo: number; maxi: number };
    return { messages: r.n, first: r.first, last: r.last, chars: r.chars, echoChars: r.echo, maxI: r.maxi };
  }

  /** Boot recovery only (one pass): messages whose level-0 node is not built. */
  unbuiltMessages(): number[] {
    return (this.db.prepare('SELECT m.i AS i FROM endless_messages m WHERE NOT EXISTS (SELECT 1 FROM endless_nodes n WHERE n.l = 0 AND n.i = m.i) ORDER BY m.i')
      .all() as { i: number }[]).map((r) => r.i);
  }

  /** Boot recovery only (one pass): merges whose two halves are built and whose node is not. */
  readyMerges(): NodeRef[] {
    return this.db.prepare(`
      SELECT a.l + 1 AS l, a.i / 2 AS i FROM endless_nodes a
      JOIN endless_nodes b ON b.l = a.l AND b.i = a.i + 1
      WHERE a.i % 2 = 0 AND NOT EXISTS (SELECT 1 FROM endless_nodes p WHERE p.l = a.l + 1 AND p.i = a.i / 2)
      ORDER BY a.l, a.i`).all() as NodeRef[];
  }
}
