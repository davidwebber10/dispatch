import { Worker } from 'node:worker_threads';
import { createRequire } from 'node:module';

/**
 * `memory_sql`: one read-only SQL statement against ONE project's log file (memory/event-log.ts).
 *
 * The rules, all enforced here:
 *   - the file is opened with `readonly: true` and `fileMustExist`, and `query_only` is on; nothing is attached;
 *   - one statement only (better-sqlite3 refuses a second one in `prepare`);
 *   - the statement must start with SELECT, WITH, VALUES or EXPLAIN, and SQLite must call it read-only
 *     (`stmt.readonly`), so ATTACH, PRAGMA and every write are refused;
 *   - at most SQL_MAX_ROWS rows and SQL_MAX_CHARS characters of output, with `truncated` when cut;
 *   - a time limit: better-sqlite3 cannot interrupt a query, so the query runs in a worker thread that is
 *     terminated when the limit passes.
 */

export const SQL_MAX_ROWS = 200;
export const SQL_MAX_CHARS = 64_000;
export const SQL_MAX_CELL_CHARS = 8_000;
export const SQL_TIMEOUT_MS = 5_000;
export const SQL_MAX_QUERY_CHARS = 10_000;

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

// The worker: plain CommonJS run with `eval`, so it needs no build step and works from the sources in tests.
const WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.driver);
const { file, sql, maxRows, maxChars, maxCell } = workerData;
const cell = (v) => {
  if (v === null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v)) return '<blob ' + v.length + ' bytes>';
  const s = String(v);
  return s.length > maxCell ? s.slice(0, maxCell) + '… [' + (s.length - maxCell) + ' more characters]' : s;
};
let db;
try {
  db = new Database(file, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  const stmt = db.prepare(sql);
  if (!stmt.readonly) throw Object.assign(new Error('Only a read-only statement may run.'), { refused: true });
  if (!stmt.reader) throw Object.assign(new Error('The statement returns no rows.'), { refused: true });
  stmt.raw(true);
  const columns = stmt.columns().map((c) => c.name);
  const rows = [];
  let chars = 0;
  let truncated = false;
  let rowCount = 0;
  for (const r of stmt.iterate()) {
    rowCount++;
    if (rows.length >= maxRows) { truncated = true; break; }
    const out = r.map(cell);
    const size = JSON.stringify(out).length;
    if (rows.length > 0 && chars + size > maxChars) { truncated = true; break; }
    rows.push(out);
    chars += size;
  }
  parentPort.postMessage({ ok: true, columns, rows, truncated, rowCount: rows.length });
} catch (err) {
  parentPort.postMessage({ ok: false, refused: !!(err && err.refused) || /more than one statement|readonly|read-only/i.test(String(err && err.message)), error: String(err && err.message || err) });
} finally {
  try { if (db) db.close(); } catch {}
}
`;

const driverPath = (() => {
  const req = createRequire(import.meta.url);
  return req.resolve('better-sqlite3');
})();

/**
 * Run one checked statement against `file` in a worker thread. Resolves with the rows; rejects with
 * SqlRefused for a statement that is not allowed or fails, or when the time limit passes.
 */
export function runLogSql(file: string, sql: unknown, opts: { timeoutMs?: number } = {}): Promise<SqlAnswer> {
  let text: string;
  try { text = checkQueryText(sql); } catch (err) { return Promise.reject(err); }
  return new Promise<SqlAnswer>((resolve, reject) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { driver: driverPath, file, sql: text, maxRows: SQL_MAX_ROWS, maxChars: SQL_MAX_CHARS, maxCell: SQL_MAX_CELL_CHARS },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); void worker.terminate(); };
    const limit = opts.timeoutMs ?? SQL_TIMEOUT_MS;
    const timer = setTimeout(() => finish(() => reject(new SqlRefused(`The query ran longer than ${Math.round(limit / 1000)} seconds and was stopped. Add a LIMIT or a narrower WHERE.`))), limit);
    worker.on('message', (m: { ok: boolean; columns?: string[]; rows?: unknown[][]; truncated?: boolean; rowCount?: number; error?: string }) => finish(() => {
      if (m.ok) resolve({ columns: m.columns ?? [], rows: m.rows ?? [], truncated: !!m.truncated, rowCount: m.rowCount ?? 0 });
      else reject(new SqlRefused(m.error ?? 'the query failed'));
    }));
    worker.on('error', (err) => finish(() => reject(new SqlRefused(`the query failed: ${err.message}`))));
    worker.on('exit', () => finish(() => reject(new SqlRefused('the query stopped'))));
  });
}
