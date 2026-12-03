import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventLog } from './event-log.js';
import { runLogSql, firstKeyword, SQL_MAX_ROWS } from './log-sql.js';

/** memory_sql (spec 2026-11-17-memory-design.md, decision 9): one read-only statement against one project's log. */
describe('memory_sql', () => {
  let tmp: string;
  let log: EventLog;
  let file: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-sql-'));
    log = new EventLog(path.join(tmp, 'log'));
    const events = Array.from({ length: 250 }, (_, i) => ({ kind: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', text: `event number ${i}`, at: '2026-12-01T10:00:00Z' }));
    log.append('A', { id: 't1', label: 'First thread', harness: 'claude-code', createdAt: '2026-12-01T09:00:00Z' }, events);
    log.append('B', { id: 't2', label: 'Other project', harness: 'codex', createdAt: null }, [{ kind: 'user', text: 'B only' }]);
    file = log.pathOf('A');
  });
  afterAll(() => { log.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('runs a SELECT and returns columns, rows and a truncated flag', async () => {
    const r = await runLogSql(file, "SELECT thread_id, label, events FROM threads");
    expect(r).toEqual({ columns: ['thread_id', 'label', 'events'], rows: [['t1', 'First thread', 250]], truncated: false, rowCount: 1 });
    const fts = await runLogSql(file, "SELECT e.ord FROM events_fts JOIN events e ON e.seq = events_fts.rowid WHERE events_fts MATCH '\"number 7\"' ORDER BY e.ord");
    expect(fts.rows).toEqual([[8]]);
    const cte = await runLogSql(file, '-- a comment first\nWITH k AS (SELECT kind, COUNT(*) AS n FROM events GROUP BY kind) SELECT * FROM k ORDER BY kind');
    expect(cte.rows).toEqual([['assistant', 125], ['user', 125]]);
  });

  it('caps the rows', async () => {
    const r = await runLogSql(file, 'SELECT seq FROM events');
    expect(r.rows).toHaveLength(SQL_MAX_ROWS);
    expect(r.truncated).toBe(true);
  });

  it('refuses writes, ATTACH, PRAGMA and a second statement, and the file stays the same', async () => {
    const before = fs.readFileSync(file);
    for (const q of [
      "UPDATE events SET text = 'x'",
      'DELETE FROM events',
      "INSERT INTO threads (thread_id, label, harness) VALUES ('x', 'x', 'x')",
      'DROP TABLE events',
      'WITH x AS (SELECT 1) DELETE FROM events',
      `ATTACH DATABASE '${log.pathOf('B')}' AS b`,
      "/* hide */ ATTACH ':memory:' AS m",
      'PRAGMA user_version = 7',
      'PRAGMA journal_mode = DELETE',
      'PRAGMA table_info(events)',
      'SELECT 1; DELETE FROM events',
      'VACUUM',
      "CREATE TABLE t (x)",
      '',
    ]) {
      await expect(runLogSql(file, q), q).rejects.toThrow();
    }
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect((await runLogSql(file, 'SELECT COUNT(*) FROM events')).rows).toEqual([[250]]);
  });

  it('cannot reach another file', async () => {
    await expect(runLogSql(file, `SELECT * FROM b.events`)).rejects.toThrow(/no such table/);
  });

  it('stops a query that runs too long', async () => {
    const t0 = Date.now();
    await expect(runLogSql(file, 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c', { timeoutMs: 300 }))
      .rejects.toThrow(/longer than/);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('a missing file is an error, never a new file', async () => {
    const missing = path.join(tmp, 'log', 'nope.db');
    await expect(runLogSql(missing, 'SELECT 1')).rejects.toThrow();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('reads the first keyword past comments', () => {
    expect(firstKeyword('  -- x\n /* y */ select 1')).toBe('SELECT');
    expect(firstKeyword('/* only')).toBeNull();
  });
});
