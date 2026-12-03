import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { ftsQuery, SNIPPET_OPEN, SNIPPET_CLOSE } from '../db/memory.js';
import { redactKeys } from '../auth/redact-keys.js';

/**
 * The event log, layer L2 of memory (spec 2026-11-17-memory-design.md, decision 9 and section 4.2).
 *
 * One SQLite file for each Dispatch project: `<data dir>/memory/log/<project id>.db`. Every turn of
 * every thread of the project goes in word for word: what the person said, what the agent said, each
 * tool call (its name and its input as JSON) and each tool result. Thinking and the harness's own
 * context items are not kept. The file is its own database so that `memory_sql` can open exactly one
 * project's log read-only, with nothing else of the daemon in reach (no secrets, no settings).
 *
 * The log is append-only. No code path edits an event (a trigger refuses an UPDATE). Only the person
 * erases: a whole project's file ("Forget this project's log"), or one thread when it goes off the
 * record. Deleting a thread in Dispatch does not erase its events, and its name stays in `threads`.
 */

/** A single event longer than this many characters keeps its start and its end, with a marker in the middle. */
export const MAX_EVENT_CHARS = 32_000;
/** `memory_read_log`: at most this many events, and this many characters of text, in one answer. */
export const READ_MAX_EVENTS = 50;
export const READ_MAX_CHARS = 64_000;

export type LogKind = 'user' | 'assistant' | 'tool_call' | 'tool_result';
export const LOG_KINDS: readonly LogKind[] = ['user', 'assistant', 'tool_call', 'tool_result'];

/** One event as a source reader gives it. */
export interface LogEventInput {
  kind: LogKind;
  text: string;
  /** tool_call: the tool's name. tool_result: the name of its call, when known. */
  toolName?: string | null;
  /** The harness's id of the tool call (a tool_call and its tool_result share it). */
  callId?: string | null;
  isError?: boolean;
  /** Where the event came from in its source: a Claude line uuid, `@<byte offset>` in a file, `#<seq>` in the journal. */
  ref?: string | null;
  at?: string | null;
}

/** The thread an event belongs to, as Dispatch knows it when the event is read. */
export interface ThreadSnapshot { id: string; label: string; harness: string; createdAt: string | null }

export interface LogEvent {
  seq: number; thread: string; ord: number; kind: LogKind; tool: string | null; callId: string | null;
  error: boolean; cut: number; text: string; ref: string | null; at: string | null;
}
export interface LogThread { id: string; name: string; harness: string; createdAt: string | null; firstAt: string | null; lastAt: string | null; events: number }
export interface LogStats { events: number; threads: number; since: string | null; last: string | null }
export interface LogHit { project: string; seq: number; thread: string; threadName: string; ord: number; kind: LogKind; tool: string | null; at: string | null; snippet: string }

/**
 * The schema text that `memory_describe` gives the agent. Keep it in step with SCHEMA below: the agent
 * writes SQL against these names.
 */
export const LOG_SCHEMA_DESCRIPTION = [
  'One SQLite database: the log of this project. Read-only for you. Every turn of every thread, word for word.',
  '',
  'TABLE threads -- one row for each thread that has events (kept when the thread is deleted)',
  '  thread_id  TEXT PRIMARY KEY  -- the Dispatch thread id; pass it to memory_read_log',
  '  label      TEXT              -- the thread\'s name when its newest event was read',
  '  harness    TEXT              -- claude-code, codex, grok, opencode, ...',
  '  created_at TEXT              -- when the thread was made (ISO 8601)',
  '  first_at   TEXT, last_at TEXT -- the time of its first and newest event',
  '  events     INTEGER           -- how many events it has',
  '  src TEXT, src_offset INTEGER -- where the reader stopped in the harness file (or "journal" and its seq)',
  '',
  'TABLE events -- append-only; never changed',
  '  seq        INTEGER PRIMARY KEY -- order of arrival across the whole project',
  '  thread_id  TEXT                -- threads.thread_id',
  '  ord        INTEGER             -- 1, 2, 3, ... within the thread (memory_read_log ranges use it)',
  '  kind       TEXT                -- user: the person (or a sender) wrote it; assistant: the agent\'s words;',
  '                                 -- tool_call: the agent called a tool (text = the input, as JSON);',
  '                                 -- tool_result: what the tool gave back',
  '  tool_name  TEXT                -- the tool, for tool_call and tool_result',
  '  call_id    TEXT                -- the id that joins a tool_call to its tool_result',
  '  is_error   INTEGER             -- 1: the tool result is an error',
  `  text       TEXT                -- verbatim; an event over ${MAX_EVENT_CHARS.toLocaleString('en-US')} characters keeps its start and end`,
  '                                 -- with "[... N characters cut ...]" in the middle',
  '  cut        INTEGER             -- how many characters were cut (0: none)',
  '  ref        TEXT                -- where it came from in the harness\'s own file or the journal',
  '  at         TEXT                -- when (ISO 8601), when the source says',
  '',
  'TABLE thread_ords -- the highest ord each thread ever used; kept when a thread is erased, so its numbers are never reused',
  '  thread_id  TEXT PRIMARY KEY, max_ord INTEGER',
  '',
  'VIRTUAL TABLE events_fts USING fts5(text, tool_name) -- rowid = events.seq',
  '  Example: SELECT e.thread_id, e.ord, e.kind, snippet(events_fts, 0, \'[\', \']\', \'...\', 12)',
  '           FROM events_fts JOIN events e ON e.seq = events_fts.rowid',
  '           WHERE events_fts MATCH \'deploy AND staging\' ORDER BY rank LIMIT 20;',
  '',
  'Not kept: thinking, the harness\'s own context items, images, and threads that are off the record.',
].join('\n');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS threads (
    thread_id  TEXT PRIMARY KEY,
    label      TEXT NOT NULL,
    harness    TEXT NOT NULL,
    created_at TEXT,
    first_at   TEXT,
    last_at    TEXT,
    events     INTEGER NOT NULL DEFAULT 0,
    src        TEXT,
    src_offset INTEGER
  );
  CREATE TABLE IF NOT EXISTS events (
    seq        INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id  TEXT NOT NULL,
    ord        INTEGER NOT NULL,
    kind       TEXT NOT NULL CHECK (kind IN ('user', 'assistant', 'tool_call', 'tool_result')),
    tool_name  TEXT,
    call_id    TEXT,
    is_error   INTEGER NOT NULL DEFAULT 0,
    text       TEXT NOT NULL,
    cut        INTEGER NOT NULL DEFAULT 0,
    ref        TEXT,
    at         TEXT,
    UNIQUE (thread_id, ord)
  );
  CREATE TABLE IF NOT EXISTS thread_ords (
    thread_id  TEXT PRIMARY KEY,
    max_ord    INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_call ON events(thread_id, call_id) WHERE call_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_events_at ON events(at);
  CREATE INDEX IF NOT EXISTS idx_events_ref ON events(ref);
  CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(text, tool_name, content='events', content_rowid='seq');
  CREATE TRIGGER IF NOT EXISTS events_fts_insert AFTER INSERT ON events
    BEGIN INSERT INTO events_fts(rowid, text, tool_name) VALUES (new.seq, new.text, new.tool_name); END;
  CREATE TRIGGER IF NOT EXISTS events_fts_delete AFTER DELETE ON events
    BEGIN INSERT INTO events_fts(events_fts, rowid, text, tool_name) VALUES ('delete', old.seq, old.text, old.tool_name); END;
  CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'the event log is append-only'); END;
`;

const PROJECT_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const isLogProject = (v: unknown): v is string => typeof v === 'string' && PROJECT_RE.test(v);

/** A harness's own line id (a Claude uuid): not a byte offset (`@n`) or a journal seq (`#n`), which repeat across sources. */
const isLineId = (ref: string | null | undefined): ref is string => typeof ref === 'string' && ref.length > 0 && ref[0] !== '@' && ref[0] !== '#';

/** Cut the middle out of a very long text; returns the text and how many characters went. */
export function cutMiddle(text: string, max = MAX_EVENT_CHARS): { text: string; cut: number } {
  if (text.length <= max) return { text, cut: 0 };
  const half = Math.floor(max / 2);
  const cut = text.length - 2 * half;
  return { text: `${text.slice(0, half)}\n[... ${cut} characters cut ...]\n${text.slice(text.length - half)}`, cut };
}

interface EventRow { seq: number; thread_id: string; ord: number; kind: LogKind; tool_name: string | null; call_id: string | null; is_error: number; text: string; cut: number; ref: string | null; at: string | null }
const toEvent = (r: EventRow): LogEvent => ({
  seq: r.seq, thread: r.thread_id, ord: r.ord, kind: r.kind, tool: r.tool_name, callId: r.call_id, error: r.is_error === 1, cut: r.cut, text: r.text, ref: r.ref, at: r.at,
});
/** Where a thread's newest appended chunk ended in its source: a harness file and a byte offset, or 'journal' and a seq. */
export interface LogPosition { src: string; offset: number }

/** Columns added after the first files were made; each is added to an older file when it opens. */
const ADDED_COLUMNS: Array<[table: string, column: string, type: string]> = [
  ['threads', 'src', 'TEXT'],
  ['threads', 'src_offset', 'INTEGER'],
];

interface ThreadRow { thread_id: string; label: string; harness: string; created_at: string | null; first_at: string | null; last_at: string | null; events: number }
const toThread = (r: ThreadRow): LogThread => ({ id: r.thread_id, name: r.label, harness: r.harness, createdAt: r.created_at, firstAt: r.first_at, lastAt: r.last_at, events: r.events });

export class EventLog {
  private readonly handles = new Map<string, Database.Database>();

  constructor(readonly dir: string) {}

  /** The file of one project's log. Throws on an id that is not a project id (no path tricks). */
  pathOf(project: string): string {
    if (!isLogProject(project)) throw new Error('bad project id');
    return path.join(this.dir, `${project}.db`);
  }

  exists(project: string): boolean {
    return isLogProject(project) && fs.existsSync(this.pathOf(project));
  }

  /** The projects that have a log file. */
  projects(): string[] {
    let names: string[];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    return names.filter((n) => n.endsWith('.db')).map((n) => n.slice(0, -3)).filter(isLogProject);
  }

  /** The writable handle of a project's log. `create` false: null when the file does not exist. */
  private handle(project: string, create: boolean): Database.Database | null {
    const open = this.handles.get(project);
    if (open?.open) return open;
    const file = this.pathOf(project);
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const db = new Database(file);
    try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    // An erase (off the record) overwrites what it deletes: freed pages are zeroed, and the full-text index
    // drops the terms of a deleted event at once instead of keeping them until a merge.
    db.pragma('secure_delete = ON');
    db.exec(SCHEMA);
    db.prepare("INSERT INTO events_fts(events_fts, rank) VALUES ('secure-delete', 1)").run();
    for (const [table, column, type] of ADDED_COLUMNS) {
      const has = (db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}') WHERE name = ?`).get(column) as { n: number }).n > 0;
      if (!has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
    this.handles.set(project, db);
    return db;
  }

  /**
   * Make sure the file and its WAL side files exist, so a read-only connection (memory_sql) can open it.
   * False when the project has no log.
   */
  ready(project: string): boolean { return this.handle(project, false) !== null; }

  /**
   * Append events of one thread, in order, and refresh the thread's row. Returns how many were added.
   * Never changes an event that is there. A tool result with no tool name takes its call's name.
   * Dispatch keys (a thread that ran `env` prints its DISPATCH_AUTH) are redacted before anything is stored.
   *
   * An event whose `ref` is a harness line id (not `@offset` or `#seq`) that the project's log already
   * holds is left out: a resumed Claude Code session copies its history, with the same line ids, into a
   * new file, which is read from its start.
   *
   * `pos`: where this chunk ends in the thread's source. It is written in the SAME transaction as the
   * events, so after a stop between this write and the reader's cursor move, the reader sees that the log
   * already holds the chunk (position()) and only moves its cursor: no event goes in twice.
   */
  append(project: string, thread: ThreadSnapshot, events: LogEventInput[], pos?: LogPosition): number {
    const rows = events.filter((e) => LOG_KINDS.includes(e.kind) && typeof e.text === 'string');
    if (!rows.length) return 0;
    const db = this.handle(project, true)!;
    return db.transaction(() => {
      // Line ids the log held before this chunk (one line can give several events with the same id).
      const has = db.prepare('SELECT 1 FROM events WHERE ref = ? LIMIT 1');
      const held = new Set<string>();
      for (const e of rows) if (isLineId(e.ref) && !held.has(e.ref) && has.get(e.ref)) held.add(e.ref);
      const fresh = rows.filter((e) => !(isLineId(e.ref) && held.has(e.ref)));
      if (!fresh.length) {
        if (pos) db.prepare('UPDATE threads SET src = ?, src_offset = ? WHERE thread_id = ?').run(pos.src, pos.offset, thread.id);
        return 0;
      }
      // After an erase the thread goes on from the highest number it ever used: a note's cite never points at a new event.
      let ord = (db.prepare(`SELECT MAX(COALESCE((SELECT MAX(ord) FROM events WHERE thread_id = @id), 0),
        COALESCE((SELECT max_ord FROM thread_ords WHERE thread_id = @id), 0)) AS n`).get({ id: thread.id }) as { n: number }).n;
      const ins = db.prepare(`INSERT INTO events (thread_id, ord, kind, tool_name, call_id, is_error, text, cut, ref, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const callName = db.prepare("SELECT tool_name FROM events WHERE thread_id = ? AND call_id = ? AND kind = 'tool_call' ORDER BY seq DESC LIMIT 1");
      let firstAt: string | null = null;
      let lastAt: string | null = null;
      for (const e of fresh) {
        const { text, cut } = cutMiddle(redactKeys(e.text));
        let tool = e.toolName ?? null;
        if (!tool && e.kind === 'tool_result' && e.callId) tool = (callName.get(thread.id, e.callId) as { tool_name: string | null } | undefined)?.tool_name ?? null;
        ord += 1;
        ins.run(thread.id, ord, e.kind, tool, e.callId ?? null, e.isError ? 1 : 0, text, cut, e.ref ?? null, e.at ?? null);
        if (e.at) { firstAt ??= e.at; lastAt = e.at; }
      }
      db.prepare(`INSERT INTO threads (thread_id, label, harness, created_at, first_at, last_at, events, src, src_offset) VALUES (@id, @label, @harness, @created, @first, @last, @n, @src, @offset)
        ON CONFLICT(thread_id) DO UPDATE SET label = @label, harness = @harness, created_at = COALESCE(threads.created_at, @created),
          first_at = COALESCE(threads.first_at, @first), last_at = COALESCE(@last, threads.last_at), events = threads.events + @n,
          src = COALESCE(@src, threads.src), src_offset = CASE WHEN @src IS NULL THEN threads.src_offset ELSE @offset END`)
        .run({ id: thread.id, label: thread.label, harness: thread.harness, created: thread.createdAt, first: firstAt, last: lastAt, n: fresh.length, src: pos?.src ?? null, offset: pos?.offset ?? null });
      db.prepare('INSERT INTO thread_ords (thread_id, max_ord) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET max_ord = MAX(thread_ords.max_ord, excluded.max_ord)').run(thread.id, ord);
      return fresh.length;
    })();
  }

  /** Where the newest chunk appended for this thread ended (null: no row, or no position kept). */
  position(project: string, threadId: string): LogPosition | null {
    if (!isLogProject(project)) return null;
    const db = this.handle(project, false);
    const r = db?.prepare('SELECT src, src_offset FROM threads WHERE thread_id = ?').get(threadId) as { src: string | null; src_offset: number | null } | undefined;
    return r?.src != null && r.src_offset != null ? { src: r.src, offset: r.src_offset } : null;
  }

  /** Counts for the information scent; null when the project has no log. */
  stats(project: string): LogStats | null {
    const db = this.handle(project, false);
    if (!db) return null;
    const r = db.prepare('SELECT COALESCE(SUM(events), 0) AS events, COUNT(*) AS threads, MIN(COALESCE(first_at, created_at)) AS since, MAX(last_at) AS last FROM threads').get() as LogStats;
    return r;
  }

  /** The threads of a project's log, newest activity first. */
  threads(project: string, limit = 100): { threads: LogThread[]; more: number } {
    const db = this.handle(project, false);
    if (!db) return { threads: [], more: 0 };
    const total = (db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n;
    const rows = db.prepare('SELECT * FROM threads ORDER BY COALESCE(last_at, created_at) DESC LIMIT ?').all(limit) as ThreadRow[];
    return { threads: rows.map(toThread), more: Math.max(0, total - rows.length) };
  }

  thread(project: string, threadId: string): LogThread | null {
    const db = this.handle(project, false);
    const r = db?.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as ThreadRow | undefined;
    return r ? toThread(r) : null;
  }

  /** A few rows to show the shape: the newest event of each kind (text cut to `chars`). */
  samples(project: string, chars = 300): LogEvent[] {
    const db = this.handle(project, false);
    if (!db) return [];
    const out: LogEvent[] = [];
    for (const kind of ['user', 'tool_call', 'tool_result'] as const) {
      const r = db.prepare('SELECT * FROM events WHERE kind = ? ORDER BY seq DESC LIMIT 1').get(kind) as EventRow | undefined;
      if (r) out.push({ ...toEvent(r), text: r.text.length > chars ? `${r.text.slice(0, chars)}…` : r.text });
    }
    return out;
  }

  /** Full-text search of one project's log, best match first. */
  search(project: string, q: string, limit = 20): LogHit[] {
    const match = ftsQuery(q);
    const db = match ? this.handle(project, false) : null;
    if (!db || !match) return [];
    const rows = db.prepare(`SELECT e.seq, e.thread_id, COALESCE(t.label, e.thread_id) AS label, e.ord, e.kind, e.tool_name, e.at,
        snippet(events_fts, 0, ?, ?, '…', 16) AS snippet, bm25(events_fts, 1.0, 2.0) AS score
      FROM events_fts JOIN events e ON e.seq = events_fts.rowid LEFT JOIN threads t ON t.thread_id = e.thread_id
      WHERE events_fts MATCH ? ORDER BY score LIMIT ?`)
      .all(SNIPPET_OPEN, SNIPPET_CLOSE, match, Math.max(1, Math.min(limit, 100))) as
      { seq: number; thread_id: string; label: string; ord: number; kind: LogKind; tool_name: string | null; at: string | null; snippet: string; score: number }[];
    return rows.map((r) => ({ project, seq: r.seq, thread: r.thread_id, threadName: r.label, ord: r.ord, kind: r.kind, tool: r.tool_name, at: r.at, snippet: r.snippet, score: r.score }))
      .map(({ score: _s, ...hit }) => hit);
  }

  /** Search several projects' logs (the person): each file's best hits, merged by score. */
  searchMany(projects: string[], q: string, limit = 20): LogHit[] {
    const match = ftsQuery(q);
    if (!match) return [];
    const scored: (LogHit & { score: number })[] = [];
    for (const p of projects) {
      const db = this.handle(p, false);
      if (!db) continue;
      const rows = db.prepare(`SELECT e.seq, e.thread_id, COALESCE(t.label, e.thread_id) AS label, e.ord, e.kind, e.tool_name, e.at,
          snippet(events_fts, 0, ?, ?, '…', 16) AS snippet, bm25(events_fts, 1.0, 2.0) AS score
        FROM events_fts JOIN events e ON e.seq = events_fts.rowid LEFT JOIN threads t ON t.thread_id = e.thread_id
        WHERE events_fts MATCH ? ORDER BY score LIMIT ?`)
        .all(SNIPPET_OPEN, SNIPPET_CLOSE, match, Math.max(1, Math.min(limit, 100))) as
        { seq: number; thread_id: string; label: string; ord: number; kind: LogKind; tool_name: string | null; at: string | null; snippet: string; score: number }[];
      for (const r of rows) scored.push({ project: p, seq: r.seq, thread: r.thread_id, threadName: r.label, ord: r.ord, kind: r.kind, tool: r.tool_name, at: r.at, snippet: r.snippet, score: r.score });
    }
    return scored.sort((a, b) => a.score - b.score).slice(0, Math.max(1, Math.min(limit, 100))).map(({ score: _s, ...hit }) => hit);
  }

  /**
   * Events `from`..`to` (ord, both included) of one thread, verbatim, at most READ_MAX_EVENTS events and
   * READ_MAX_CHARS characters of text. `next` is the ord to ask for next when the answer stopped early.
   */
  read(project: string, threadId: string, from: number, to: number): { events: LogEvent[]; truncated: boolean; next: number | null; last: number } {
    const db = this.handle(project, false);
    const last = db ? (db.prepare('SELECT COALESCE(MAX(ord), 0) AS n FROM events WHERE thread_id = ?').get(threadId) as { n: number }).n : 0;
    if (!db || to < from) return { events: [], truncated: false, next: null, last };
    const rows = db.prepare('SELECT * FROM events WHERE thread_id = ? AND ord BETWEEN ? AND ? ORDER BY ord LIMIT ?')
      .all(threadId, from, to, READ_MAX_EVENTS + 1) as EventRow[];
    const events: LogEvent[] = [];
    let chars = 0;
    let truncated = false;
    for (const r of rows) {
      if (events.length >= READ_MAX_EVENTS || (events.length > 0 && chars + r.text.length > READ_MAX_CHARS)) { truncated = true; break; }
      events.push(toEvent(r));
      chars += r.text.length;
    }
    const next = truncated && events.length ? events[events.length - 1].ord + 1 : null;
    return { events, truncated, next, last };
  }

  /** Does this thread hold events `from`..`to` in the project's log (a citation check)? */
  holds(project: string, threadId: string, from: number, to: number): boolean {
    const db = this.handle(project, false);
    if (!db) return false;
    const r = db.prepare('SELECT COUNT(*) AS n FROM events WHERE thread_id = ? AND ord IN (?, ?)').get(threadId, from, to) as { n: number };
    return r.n === (from === to ? 1 : 2);
  }

  /** The person erases one thread from the log (it went off the record). */
  eraseThread(project: string, threadId: string): number {
    const db = this.handle(project, false);
    if (!db) return 0;
    const n = db.transaction(() => {
      const gone = db.prepare('DELETE FROM events WHERE thread_id = ?').run(threadId).changes;
      db.prepare('DELETE FROM threads WHERE thread_id = ?').run(threadId);
      return gone;
    })();
    // The WAL still holds the pages as they were before the erase: copy back and empty it.
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (err) { console.warn('[memory] could not checkpoint the log after an erase:', err); }
    return n;
  }

  /** How many events of this thread the log holds, across the projects' files. */
  threadEvents(threadId: string, projects: string[] = this.projects()): number {
    let n = 0;
    for (const p of projects) n += this.thread(p, threadId)?.events ?? 0;
    return n;
  }

  /** The person forgets a project's log: the file and its side files are deleted. */
  erase(project: string): boolean {
    const file = this.pathOf(project);
    const db = this.handles.get(project);
    if (db?.open) db.close();
    this.handles.delete(project);
    let had = false;
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try { fs.unlinkSync(f); if (f === file) had = true; } catch { /* not there */ }
    }
    return had;
  }

  close(): void {
    for (const db of this.handles.values()) if (db.open) db.close();
    this.handles.clear();
  }
}
