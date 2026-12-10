import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { privsep } from '../privsep/config.js';

/**
 * `memory_sql`: one read-only SQL statement against ONE project's log file (memory/event-log.ts).
 *
 * The rules, all enforced here:
 *   - the file is opened with `readonly: true` and `fileMustExist`, and `query_only` is on; nothing is attached;
 *   - one statement only (better-sqlite3 refuses a second one in `prepare`);
 *   - the statement must start with SELECT, WITH, VALUES or EXPLAIN, and SQLite must call it read-only
 *     (`stmt.readonly`), so ATTACH, PRAGMA and every write are refused;
 *   - at most SQL_MAX_ROWS rows and SQL_MAX_CHARS characters of output, with `truncated` when cut;
 *   - a time limit. better-sqlite3 cannot interrupt a query, and a worker thread cannot be stopped inside
 *     one native sqlite3_step (it kept a core busy and filled the temp folder after `terminate()`). So the
 *     query runs in a CHILD PROCESS that the daemon kills with SIGKILL when the limit passes. The child
 *     also limits itself through the operating system, so it dies even when the daemon is gone: a CPU-time
 *     rlimit (SIGXCPU at the soft limit; on Linux also SIGKILL at the hard limit, one second later; see
 *     sqlLimits) and a file-size rlimit (`ulimit -f`) that caps each temp file SQLite writes for a sort (the
 *     write fails, and the query ends with an error). Its temp files go to a private folder, its heap is
 *     256 MB, and its answer is read up to 1 MB;
 *   - at most SQL_MAX_RUNNING queries at once in the daemon; more are refused;
 *   - none on a box with privilege separation: the spawn guard would run the child as the agent user,
 *     who must not read the log files.
 */

export const SQL_MAX_ROWS = 200;
export const SQL_MAX_CHARS = 64_000;
export const SQL_MAX_CELL_CHARS = 8_000;
export const SQL_TIMEOUT_MS = 5_000;
export const SQL_MAX_QUERY_CHARS = 10_000;
/** CPU seconds the child may use before the operating system ends it (a backstop for an orphan). */
export const SQL_CPU_SECONDS = 10;
/** `ulimit -f` for the child: the largest file it may write (temp files of a sort), in the shell's blocks (512 or 1024 bytes). */
export const SQL_FILE_BLOCKS = 65_536;
/** The most bytes of answer read from the child. */
export const SQL_MAX_OUTPUT_BYTES = 1_000_000;
/** Queries running at once in the daemon. */
export const SQL_MAX_RUNNING = 2;

export interface SqlAnswer { columns: string[]; rows: unknown[][]; truncated: boolean; rowCount: number }
export class SqlRefused extends Error {}

/** The first keyword after comments and white space; null when there is none. */
export function firstKeyword(sql: string): string | null {
  let s = sql;
  for (;;) {
    s = s.replace(/^\s+/, '');
    if (s.startsWith('--')) { const nl = s.indexOf('\n'); s = nl < 0 ? '' : s.slice(nl + 1); continue; }
    if (s.startsWith('/*')) { const end = s.indexOf('*/'); s = end < 0 ? '' : s.slice(end + 2); continue; }
    break;
  }
  const m = /^[A-Za-z]+/.exec(s);
  return m ? m[0].toUpperCase() : null;
}

const ALLOWED = new Set(['SELECT', 'WITH', 'VALUES', 'EXPLAIN']);

/** The checks that need no database; throws SqlRefused. */
export function checkQueryText(sql: unknown): string {
  if (typeof sql !== 'string' || !sql.trim()) throw new SqlRefused('query is required');
  if (sql.length > SQL_MAX_QUERY_CHARS) throw new SqlRefused(`a query is at most ${SQL_MAX_QUERY_CHARS} characters`);
  const kw = firstKeyword(sql);
  if (!kw || !ALLOWED.has(kw)) throw new SqlRefused('Only one read-only statement: SELECT, WITH, VALUES or EXPLAIN. ATTACH, PRAGMA and writes are refused.');
  return sql;
}

// The child: plain CommonJS run with `node -e`, so it needs no build step and works from the sources in
// tests and from dist. It reads its job (driver, file, statement, limits) as JSON on stdin and writes one
// JSON answer on stdout.
const CHILD_SOURCE = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  let out;
  let db;
  try {
    const job = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const { driver, file, sql, maxRows, maxChars, maxCell } = job;
    const Database = require(driver);
    const cell = (v) => {
      if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
      if (typeof v === 'bigint') return v.toString();
      if (Buffer.isBuffer(v)) return '<blob ' + v.length + ' bytes>';
      const s = String(v);
      return s.length > maxCell ? s.slice(0, maxCell) + '… [' + (s.length - maxCell) + ' more characters]' : s;
    };
    db = new Database(file, { readonly: true, fileMustExist: true });
    db.pragma('temp_store = FILE');
    db.pragma('cache_size = -16000');
    db.pragma('query_only = ON');
    const stmt = db.prepare(sql);
    if (!stmt.readonly) throw Object.assign(new Error('Only a read-only statement may run.'), { refused: true });
    if (!stmt.reader) throw Object.assign(new Error('The statement returns no rows.'), { refused: true });
    stmt.raw(true);
    const columns = stmt.columns().map((c) => c.name);
    const rows = [];
    let chars = 0;
    let truncated = false;
    for (const r of stmt.iterate()) {
      if (rows.length >= maxRows) { truncated = true; break; }
      const o = r.map(cell);
      const size = JSON.stringify(o).length;
      if (rows.length > 0 && chars + size > maxChars) { truncated = true; break; }
      rows.push(o);
      chars += size;
    }
    out = { ok: true, columns, rows, truncated, rowCount: rows.length };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  } finally {
    try { if (db) db.close(); } catch {}
  }
  process.stdout.write(JSON.stringify(out));
});
`;

const driverPath = (() => {
  const req = createRequire(import.meta.url);
  return req.resolve('better-sqlite3');
})();

/**
 * The shell commands that set the child's OS limits. `ulimit -t N` alone sets the soft AND the hard CPU limit to N;
 * Linux checks the hard one first and sends SIGKILL, so the SIGXCPU that says "CPU time" never comes (macOS sends it).
 * So the hard limit is one second above the soft one. The soft limit goes first: a hard limit below the current soft
 * one (unlimited) is refused, and the child would then have no hard limit at all. No core file: SIGXCPU writes one
 * where the system allows it, and it would hold text of the log.
 */
export function sqlLimits(cpuSeconds: number, fileBlocks: number): string {
  return `ulimit -St ${cpuSeconds}; ulimit -Ht ${cpuSeconds + 1}; ulimit -f ${fileBlocks}; ulimit -c 0;`;
}

interface Running { child: ChildProcess; file: string }
const running = new Set<Running>();
let exitHookSet = false;

/** How many queries run now (tests). */
export function runningLogSql(): number { return running.size; }

/** The pids of the children that run now (tests). */
export function runningLogSqlPids(): number[] { return [...running].map((r) => r.child.pid).filter((p): p is number => typeof p === 'number'); }

/**
 * Kill the running queries: those against `file` (a project's log is about to be erased), or all of them.
 * Returns how many were killed.
 */
export function killLogSql(file?: string): number {
  let n = 0;
  for (const r of running) {
    if (file && r.file !== file) continue;
    try { r.child.kill('SIGKILL'); n++; } catch { /* gone */ }
  }
  return n;
}

export interface LogSqlOptions {
  timeoutMs?: number;
  /** Tests: smaller OS limits. */
  cpuSeconds?: number;
  fileBlocks?: number;
  /** Tests: the folder for SQLite's temp files (default: a new private folder in the OS temp folder). */
  tmpDir?: string;
}

/**
 * Run one checked statement against `file` in a child process. Resolves with the rows; rejects with
 * SqlRefused for a statement that is not allowed or fails, when the time limit passes, when two queries
 * already run, or on a box with privilege separation.
 */
export function runLogSql(file: string, sql: unknown, opts: LogSqlOptions = {}): Promise<SqlAnswer> {
  let text: string;
  try { text = checkQueryText(sql); } catch (err) { return Promise.reject(err); }
  if (privsep()) return Promise.reject(new SqlRefused('memory_sql is not available on a box with privilege separation. Use memory_search and memory_read_log.'));
  if (running.size >= SQL_MAX_RUNNING) return Promise.reject(new SqlRefused(`${SQL_MAX_RUNNING} queries already run. Wait for one to end, then try again.`));
  if (!exitHookSet) {
    exitHookSet = true;
    process.on('exit', () => { killLogSql(); });
  }
  const cpu = Math.max(1, Math.floor(opts.cpuSeconds ?? SQL_CPU_SECONDS));
  const blocks = Math.max(1, Math.floor(opts.fileBlocks ?? SQL_FILE_BLOCKS));
  const ownTmp = !opts.tmpDir;
  let tmpDir: string;
  try { tmpDir = opts.tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-sql-')); } catch (err) { return Promise.reject(new SqlRefused(`the query could not start: ${(err as Error).message}`)); }
  return new Promise<SqlAnswer>((resolve, reject) => {
    // `exec "$0" "$@"`: the shell sets the limits, then becomes node (the same pid), so a kill reaches node.
    const child = spawn('/bin/sh', ['-c', `${sqlLimits(cpu, blocks)} exec "$0" "$@"`, process.execPath, '--max-old-space-size=256', '-e', CHILD_SOURCE], {
      // Nothing of the daemon's environment (no keys) reaches the child.
      env: { SQLITE_TMPDIR: tmpDir, TMPDIR: tmpDir },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const entry: Running = { child, file };
    running.add(entry);
    const out: Buffer[] = [];
    let bytes = 0;
    let why: string | null = null;
    let done = false;
    const limit = opts.timeoutMs ?? SQL_TIMEOUT_MS;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      running.delete(entry);
      if (ownTmp) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ } }
      fn();
    };
    const timer = setTimeout(() => {
      why = `The query ran longer than ${Math.max(1, Math.round(limit / 1000))} seconds and was stopped. Add a LIMIT or a narrower WHERE.`;
      child.kill('SIGKILL');
    }, limit);
    child.stdout!.on('data', (c: Buffer) => {
      bytes += c.length;
      if (bytes > SQL_MAX_OUTPUT_BYTES) { why ??= 'The answer was too large and was stopped.'; child.kill('SIGKILL'); return; }
      out.push(c);
    });
    child.stdin!.on('error', () => { /* the child died first; 'close' reports it */ });
    child.on('error', (err) => finish(() => reject(new SqlRefused(`the query could not start: ${err.message}`))));
    child.on('close', (code, signal) => finish(() => {
      if (why) return reject(new SqlRefused(why));
      if (signal === 'SIGXCPU') return reject(new SqlRefused('The query used too much CPU time and was stopped. Add a LIMIT or a narrower WHERE.'));
      if (signal) return reject(new SqlRefused(`the query was stopped (${signal})`));
      let m: { ok: boolean; columns?: string[]; rows?: unknown[][]; truncated?: boolean; rowCount?: number; error?: string };
      try { m = JSON.parse(Buffer.concat(out).toString('utf8')); } catch { return reject(new SqlRefused(`the query failed (exit ${code})`)); }
      if (m.ok) resolve({ columns: m.columns ?? [], rows: m.rows ?? [], truncated: !!m.truncated, rowCount: m.rowCount ?? 0 });
      else reject(new SqlRefused(/disk I\/O error|database or disk is full/i.test(m.error ?? '') ? `The query needed too much temporary space and was stopped (${m.error}). Add a LIMIT or a narrower WHERE.` : (m.error ?? 'the query failed')));
    }));
    child.stdin!.end(JSON.stringify({ driver: driverPath, file, sql: text, maxRows: SQL_MAX_ROWS, maxChars: SQL_MAX_CHARS, maxCell: SQL_MAX_CELL_CHARS }));
  });
}
