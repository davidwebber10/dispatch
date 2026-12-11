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
export interface ThreadSnapshot {
  id: string; label: string; harness: string; createdAt: string | null;
  /** A subagent's turns: the thread that ran it, and the id of the tool call that started it. Absent: a thread of its own. */
  parent?: { thread: string; call: string | null } | null;
}

export interface LogEvent {
  seq: number; thread: string; ord: number; kind: LogKind; tool: string | null; callId: string | null;
  error: boolean; cut: number; text: string; ref: string | null; at: string | null;
  /** A tool call that started a subagent: the log thread that holds the subagent's turns. */
  subagent?: string;
}
export interface LogThread {
  id: string; name: string; harness: string; createdAt: string | null; firstAt: string | null; lastAt: string | null; events: number;
  /** A subagent's thread: the thread that ran it and the tool call that started it. */
  parent?: { thread: string; call: string | null };
}
export interface LogStats { events: number; threads: number; since: string | null; last: string | null }
/** What one project's log holds on disk (the Memory view's size readout). */
export interface LogSize { bytes: number; events: number; toolResultChars: number; textChars: number; oldest: string | null }
/** Search options. `subagents`: also search the turns of subagents (left out by default). */
export interface LogSearchOptions { subagents?: boolean; now?: number }
/** A subagent's thread id in the log: the parent thread, `~`, and the subagent's id (no `/`: it goes in a cite path). */
export const subagentThreadId = (thread: string, agent: string): string => `${thread}~${agent.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64)}`;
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
  '  parent_thread TEXT            -- set for a subagent\'s turns: the thread that ran the subagent (NULL: a thread of its own)',
  '  parent_call   TEXT            -- the id of the parent\'s tool call that started the subagent (events.call_id of that call)',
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
  'Subagents: their turns are kept as threads of their own, with parent_thread and parent_call set. Search leaves them',
  'out unless asked; a tool_call event that started one names its thread in memory_read_log ("subagent").',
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

// ---- search ranking (recall) ----

/** Words that say nothing in a question ("what did we decide about the port"): left out of the wide query. */
const STOP_WORDS = new Set(('a an and are as at be been but by can could did do does for from had has have how i if in into is it its '
  + 'me my of on or our so than that the their them then there these they this those to was we were what when where which who why '
  + 'will with would you your about after before any all just like should also not no yes us one get got use used using make made').split(' '));

/**
 * The FTS5 queries of a question. `all`: every word (as before, each a prefix), the strict query. `any`: the words
 * that carry meaning, joined by OR, so an event that holds most of them is still found when one word is missing.
 * Null when the question has no word.
 */
export function logQueries(q: string): { all: string; any: string | null } | null {
  const all = logFtsQuery(q);
  if (!all) return null;
  const words = q.toLowerCase().split(/[^\p{L}\p{N}_.-]+/u).map((w) => w.replace(/^[.-]+|[.-]+$/g, '')).filter((w) => w.length >= MIN_PREFIX && !STOP_WORDS.has(w));
  const uniq = [...new Set(words)].slice(0, MAX_ANY_TERMS);
  const any = uniq.length > 1 ? uniq.map((w) => `"${w.replace(/"/g, '""')}"*`).join(' OR ') : null;
  return { all, any };
}

/**
 * Security review 2026-12-10 (a search must not hold the daemon for seconds): a word of 3 or more characters
 * is a prefix term, a word of 2 is an exact term, and a word of 1 is left out (it matches nearly every event)
 * unless it is all there is. At most 16 words; the wide query takes at most 8.
 */
const MIN_PREFIX = 3;
const MAX_ANY_TERMS = 8;
function logFtsQuery(q: string): string | null {
  const words = q.split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => [...w].length > 1);
  const terms = (kept.length ? kept : words).slice(0, 16);
  if (!terms.length) return ftsQuery(q);
  return terms.map((t) => `"${t.replace(/"/g, '""')}"${[...t].length >= MIN_PREFIX ? '*' : ''}`).join(' ');
}

/** How much a recent event is lifted, and over how many days the lift fades. */
const RECENCY_LIFT = 0.25;
const RECENCY_DAYS = 30;

/**
 * The rank of one hit (lower is better, as bm25): the bm25 score, lifted a little when the event is recent.
 * bm25 is negative, so a factor over 1 moves a hit up.
 */
export function rankLog(bm25: number, _kind: LogKind, at: string | null, now: number): number {
  const t = at ? Date.parse(at) : NaN;
  const ageDays = Number.isFinite(t) ? Math.max(0, (now - t) / 86_400_000) : Infinity;
  return bm25 * (1 + RECENCY_LIFT * Math.exp(-ageDays / RECENCY_DAYS));
}

/** Cut the middle out of a very long text; returns the text and how many characters went. */
export function cutMiddle(text: string, max = MAX_EVENT_CHARS): { text: string; cut: number } {
  if (text.length <= max) return { text, cut: 0 };
  const half = Math.floor(max / 2);
  const cut = text.length - 2 * half;
  return { text: `${text.slice(0, half)}\n[... ${cut} characters cut ...]\n${text.slice(text.length - half)}`, cut };
}

/** What the log stores in place of the result of a tool that gives a secret's value (the Inbox's `inbox_secret`). */
export const SECRET_RESULT_TEXT = '[the secret value is not kept in memory]';
/**
 * A tool whose result is a secret's value: `inbox_secret`, bare or in any harness's prefixed form
 * (`mcp__plugin-previews__inbox_secret`, `plugin-previews.inbox_secret`, ...).
 */
export function isSecretValueTool(name: string | null | undefined): boolean {
  return !!name && /(?:^|[^A-Za-z0-9])inbox_secret$/i.test(name);
}

/**
 * Where a page of the recent threads ended: the last row's `lastAt ?? createdAt` (null: it has no time), its
 * project and its thread id. The merged order is that time newest first (no time last), then project id, then
 * thread id (plain string order), so rows with the same time are neither skipped nor listed twice.
 */
export interface RecentCursor { at: string | null; project: string; thread: string }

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
  ['threads', 'parent_thread', 'TEXT'],
  ['threads', 'parent_call', 'TEXT'],
];

interface ThreadRow { thread_id: string; label: string; harness: string; created_at: string | null; first_at: string | null; last_at: string | null; events: number; parent_thread?: string | null; parent_call?: string | null }
const toThread = (r: ThreadRow): LogThread => ({
  id: r.thread_id, name: r.label, harness: r.harness, createdAt: r.created_at, firstAt: r.first_at, lastAt: r.last_at, events: r.events,
  ...(r.parent_thread ? { parent: { thread: r.parent_thread, call: r.parent_call ?? null } } : {}),
});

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
   * The result of `inbox_secret` (a revealed secret's value) is never stored: SECRET_RESULT_TEXT goes in its place.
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
    return this.appendBatch(project, [{ thread, events, pos }]);
  }

  /**
   * Append several threads' chunks in ONE transaction (a thread and the subagents it ran, read in one pass):
   * a stop in the middle leaves none of them written, so the next pass does not append any twice.
   */
  appendBatch(project: string, chunks: { thread: ThreadSnapshot; events: LogEventInput[]; pos?: LogPosition }[]): number {
    const hasRows = chunks.some((c) => c.events.some((e) => LOG_KINDS.includes(e.kind) && typeof e.text === 'string'));
    // No event: no file is made (a project with no words has no log); an existing file only keeps the positions.
    const db = this.handle(project, hasRows);
    if (!db) return 0;
    const live = chunks.filter((c) => c.events.length || c.pos);
    return db.transaction(() => live.reduce((n, c) => n + this.appendIn(db, c.thread, c.events, c.pos), 0))();
  }

  /** One thread's chunk, inside the caller's transaction. */
  private appendIn(db: Database.Database, thread: ThreadSnapshot, events: LogEventInput[], pos?: LogPosition): number {
    const rows = events.filter((e) => LOG_KINDS.includes(e.kind) && typeof e.text === 'string');
    {
      if (!rows.length) {
        if (pos) db.prepare('UPDATE threads SET src = ?, src_offset = ? WHERE thread_id = ?').run(pos.src, pos.offset, thread.id);
        return 0;
      }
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
        let tool = e.toolName ?? null;
        if (!tool && e.kind === 'tool_result' && e.callId) tool = (callName.get(thread.id, e.callId) as { tool_name: string | null } | undefined)?.tool_name ?? null;
        const { text, cut } = cutMiddle(e.kind === 'tool_result' && isSecretValueTool(tool) ? SECRET_RESULT_TEXT : redactKeys(e.text));
        ord += 1;
        ins.run(thread.id, ord, e.kind, tool, e.callId ?? null, e.isError ? 1 : 0, text, cut, e.ref ?? null, e.at ?? null);
        if (e.at) { firstAt ??= e.at; lastAt = e.at; }
      }
      db.prepare(`INSERT INTO threads (thread_id, label, harness, created_at, first_at, last_at, events, src, src_offset, parent_thread, parent_call)
        VALUES (@id, @label, @harness, @created, @first, @last, @n, @src, @offset, @parent, @call)
        ON CONFLICT(thread_id) DO UPDATE SET label = @label, harness = @harness, created_at = COALESCE(threads.created_at, @created),
          first_at = COALESCE(threads.first_at, @first), last_at = COALESCE(@last, threads.last_at), events = threads.events + @n,
          src = COALESCE(@src, threads.src), src_offset = CASE WHEN @src IS NULL THEN threads.src_offset ELSE @offset END,
          parent_thread = COALESCE(threads.parent_thread, @parent), parent_call = COALESCE(threads.parent_call, @call)`)
        .run({
          id: thread.id, label: thread.label, harness: thread.harness, created: thread.createdAt, first: firstAt, last: lastAt, n: fresh.length,
          src: pos?.src ?? null, offset: pos?.offset ?? null, parent: thread.parent?.thread ?? null, call: thread.parent?.call ?? null,
        });
      db.prepare('INSERT INTO thread_ords (thread_id, max_ord) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET max_ord = MAX(thread_ords.max_ord, excluded.max_ord)').run(thread.id, ord);
      return fresh.length;
    }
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
    // The threads' own turns: a subagent's thread is not counted (size() counts every event on disk).
    const r = db.prepare('SELECT COALESCE(SUM(events), 0) AS events, COUNT(*) AS threads, MIN(COALESCE(first_at, created_at)) AS since, MAX(last_at) AS last FROM threads WHERE parent_thread IS NULL').get() as LogStats;
    return r;
  }

  /**
   * The threads of a project's log, newest activity first. Subagents' threads are left out unless asked for
   * (`subagents`); `subagentThreads` counts them.
   */
  threads(project: string, limit = 100, opts: { subagents?: boolean } = {}): { threads: LogThread[]; more: number; subagentThreads: number } {
    const db = this.handle(project, false);
    if (!db) return { threads: [], more: 0, subagentThreads: 0 };
    const where = opts.subagents ? '' : 'WHERE parent_thread IS NULL';
    const total = (db.prepare(`SELECT COUNT(*) AS n FROM threads ${where}`).get() as { n: number }).n;
    const subagentThreads = (db.prepare('SELECT COUNT(*) AS n FROM threads WHERE parent_thread IS NOT NULL').get() as { n: number }).n;
    const rows = db.prepare(`SELECT * FROM threads ${where} ORDER BY COALESCE(last_at, created_at) DESC LIMIT ?`).all(limit) as ThreadRow[];
    return { threads: rows.map(toThread), more: Math.max(0, total - rows.length), subagentThreads };
  }

  /**
   * The newest threads of a project's log, by `COALESCE(last_at, created_at)`, strictly older than `before`
   * when given; with `cursor`, strictly after that row (tie-safe paging, see RecentCursor). Subagents' threads only with `subagents`. A thread with neither time comes last.
   */
  recent(project: string, limit: number, opts: { before?: string | null; cursor?: RecentCursor | null; subagents?: boolean } = {}): LogThread[] {
    const db = this.handle(project, false);
    if (!db) return [];
    const where: string[] = [];
    const args: unknown[] = [];
    if (!opts.subagents) where.push('parent_thread IS NULL');
    const c = opts.cursor;
    if (c) {
      // Strictly after the cursor's row in the merged order (time desc, no time last, then project, then thread id).
      const tie = project > c.project ? '1' : project < c.project ? '0' : 'thread_id > ?';
      const tieArgs = project === c.project ? [c.thread] : [];
      if (c.at !== null) {
        where.push(`(COALESCE(last_at, created_at) < ? OR COALESCE(last_at, created_at) IS NULL OR (COALESCE(last_at, created_at) = ? AND ${tie}))`);
        args.push(c.at, c.at, ...tieArgs);
      } else {
        where.push(`(COALESCE(last_at, created_at) IS NULL AND ${tie})`);
        args.push(...tieArgs);
      }
    } else if (opts.before) { where.push('COALESCE(last_at, created_at) < ?'); args.push(opts.before); }
    const rows = db.prepare(`SELECT * FROM threads ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(last_at, created_at) IS NULL, COALESCE(last_at, created_at) DESC, thread_id LIMIT ?`).all(...args, limit) as ThreadRow[];
    return rows.map(toThread);
  }

  /** What the log holds on disk: the file and its side files, the events, and the oldest event's date. */
  size(project: string): LogSize | null {
    const db = this.handle(project, false);
    if (!db) return null;
    const file = this.pathOf(project);
    let bytes = 0;
    let stamp = '';
    for (const f of [file, `${file}-wal`]) {
      try { const st = fs.statSync(f); bytes += st.size; stamp += `${st.size}:${st.mtimeMs};`; } catch { /* not there */ }
    }
    // The sums read every event: kept until the file changes.
    const hit = this.sizes.get(project);
    if (hit && hit.stamp === stamp) return hit.size;
    const r = db.prepare(`SELECT COUNT(*) AS events, MIN(at) AS oldest,
        COALESCE(SUM(CASE WHEN kind = 'tool_result' THEN length(text) END), 0) AS tool, COALESCE(SUM(length(text)), 0) AS chars FROM events`)
      .get() as { events: number; oldest: string | null; tool: number; chars: number };
    const size = { bytes, events: r.events, oldest: r.oldest, toolResultChars: r.tool, textChars: r.chars };
    this.sizes.set(project, { stamp, size });
    return size;
  }
  private readonly sizes = new Map<string, { stamp: string; size: LogSize }>();

  thread(project: string, threadId: string): LogThread | null {
    const db = this.handle(project, false);
    const r = db?.prepare('SELECT * FROM threads WHERE thread_id = ?').get(threadId) as ThreadRow | undefined;
    return r ? toThread(r) : null;
  }

  /** The first and last event number (ord) a thread holds now; null when it holds none. */
  ordRange(project: string, threadId: string): { first: number; last: number } | null {
    const db = this.handle(project, false);
    const r = db?.prepare('SELECT MIN(ord) AS first, MAX(ord) AS last FROM events WHERE thread_id = ?').get(threadId) as { first: number | null; last: number | null } | undefined;
    return r?.first != null && r.last != null ? { first: r.first, last: r.last } : null;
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

  /** Full-text search of one project's log, best match first. Subagents' turns only with `subagents`. */
  search(project: string, q: string, limit = 20, opts: LogSearchOptions = {}): LogHit[] {
    return this.searchMany([project], q, limit, opts);
  }

  /**
   * Search several projects' logs: each file's best hits, merged by score (see rankLog).
   * Subagents' turns are left out unless `opts.subagents`.
   */
  searchMany(projects: string[], q: string, limit = 20, opts: LogSearchOptions = {}): LogHit[] {
    const n = Math.max(1, Math.min(limit, 100));
    const queries = logQueries(q);
    if (!queries) return [];
    const now = opts.now ?? Date.now();
    const scored: (LogHit & { score: number; all: boolean })[] = [];
    for (const p of projects) {
      const db = this.handle(p, false);
      if (!db) continue;
      const seen = new Set<number>();
      for (const [match, all] of [[queries.all, true], [queries.any, false]] as const) {
        if (!match) continue;
        const rows = db.prepare(`SELECT e.seq, e.thread_id, COALESCE(t.label, e.thread_id) AS label, e.ord, e.kind, e.tool_name, e.at,
            snippet(events_fts, 0, ?, ?, '…', 16) AS snippet, bm25(events_fts, 1.0, 2.0) AS score
          FROM events_fts JOIN events e ON e.seq = events_fts.rowid LEFT JOIN threads t ON t.thread_id = e.thread_id
          WHERE events_fts MATCH ? ${opts.subagents ? '' : 'AND t.parent_thread IS NULL'} ORDER BY score LIMIT ?`)
          .all(SNIPPET_OPEN, SNIPPET_CLOSE, match, n) as
          { seq: number; thread_id: string; label: string; ord: number; kind: LogKind; tool_name: string | null; at: string | null; snippet: string; score: number }[];
        for (const r of rows) {
          if (seen.has(r.seq)) continue;
          seen.add(r.seq);
          scored.push({ project: p, seq: r.seq, thread: r.thread_id, threadName: r.label, ord: r.ord, kind: r.kind, tool: r.tool_name, at: r.at, snippet: r.snippet, all, score: rankLog(r.score, r.kind, r.at, now) });
        }
        if (all && rows.length >= n) break; // enough events hold every word: no need to widen
      }
    }
    // Events that hold every word first, then the rest; inside each, by the ranked score.
    return scored.sort((a, b) => (a.all === b.all ? a.score - b.score : a.all ? -1 : 1)).slice(0, n).map(({ score: _s, all: _a, ...hit }) => hit);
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
    // A tool call that started a subagent names the subagent's thread: its turns are reached from here.
    const calls = events.filter((e) => e.kind === 'tool_call' && e.callId).map((e) => e.callId as string);
    if (calls.length) {
      const subs = db.prepare(`SELECT thread_id, parent_call FROM threads WHERE parent_thread = ? AND parent_call IN (${calls.map(() => '?').join(', ')})`)
        .all(threadId, ...calls) as { thread_id: string; parent_call: string }[];
      const byCall = new Map(subs.map((r) => [r.parent_call, r.thread_id]));
      for (const e of events) if (e.kind === 'tool_call' && e.callId && byCall.has(e.callId)) e.subagent = byCall.get(e.callId);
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
      // The thread and the subagents it ran (their threads name it as their parent).
      const ids = [threadId, ...(db.prepare('SELECT thread_id FROM threads WHERE parent_thread = ?').all(threadId) as { thread_id: string }[]).map((r) => r.thread_id)];
      let gone = 0;
      for (const id of ids) {
        gone += db.prepare('DELETE FROM events WHERE thread_id = ?').run(id).changes;
        db.prepare('DELETE FROM threads WHERE thread_id = ?').run(id);
      }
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
