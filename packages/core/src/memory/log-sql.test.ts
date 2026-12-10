import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventLog } from './event-log.js';
import { runLogSql, firstKeyword, SQL_MAX_ROWS, SQL_MAX_RUNNING, runningLogSqlPids, killLogSql, sqlLimits } from './log-sql.js';
import { setPrivsepForTest } from '../privsep/config.js';

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const ENDLESS = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c';
/** Waits until `ok` holds or `ms` pass. */
async function until(ok: () => boolean, ms = 3000): Promise<boolean> { const t = Date.now(); while (Date.now() - t < ms) { if (ok()) return true; await new Promise((r) => setTimeout(r, 25)); } return ok(); }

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
      "SELECT load_extension('/usr/lib/libz.dylib')",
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

  it('stops a query that runs too long: the child process is dead after the time limit', async () => {
    const t0 = Date.now();
    const p = runLogSql(file, ENDLESS, { timeoutMs: 300 });
    const pids = runningLogSqlPids();
    expect(pids).toHaveLength(1);
    expect(alive(pids[0])).toBe(true);
    await expect(p).rejects.toThrow(/longer than/);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(alive(pids[0])).toBe(false);
    expect(runningLogSqlPids()).toEqual([]);
  });

  it('the child ends itself through its CPU limit when nobody kills it (an orphan dies)', async () => {
    const t0 = Date.now();
    const p = runLogSql(file, ENDLESS, { timeoutMs: 60_000, cpuSeconds: 1 });
    const [pid] = runningLogSqlPids();
    await expect(p).rejects.toThrow(/CPU time/);
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  it('the CPU limit has a soft part and, one second later, a hard part; no core file is written', () => {
    const r = spawnSync('/bin/sh', ['-c', `${sqlLimits(1, 4096)} ulimit -St; ulimit -Ht; ulimit -c`], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
    expect(r.stdout.trim().split('\n')).toEqual(['1', '2', '0']);
  });

  // Only Linux sends SIGKILL at the hard limit; macOS sends SIGXCPU at the soft one and no more.
  it.runIf(process.platform === 'linux')('Linux kills a process that ignores SIGXCPU at the hard limit', () => {
    const r = spawnSync('/bin/sh', ['-c', `${sqlLimits(1, 4096)} trap '' XCPU; while :; do :; done`], { timeout: 15_000, killSignal: 'SIGTERM' });
    expect(r.signal).toBe('SIGKILL'); // SIGTERM here means that the test's own time limit ended it
  });

  it('a sort that spills to disk is bounded by the file-size limit, and its temp files are gone', async () => {
    const tmpDir = fs.mkdtempSync(path.join(tmp, 'sqltmp-'));
    const t0 = Date.now();
    // An endless sort: SQLite writes its runs to a temp file until the write fails at 4 MB (or 2 MB).
    const q = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x, randomblob(1000) AS y FROM c ORDER BY y';
    await expect(runLogSql(file, q, { timeoutMs: 20_000, fileBlocks: 4096, tmpDir })).rejects.toThrow(/temporary space/);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it(`runs at most ${SQL_MAX_RUNNING} queries at once and refuses more`, async () => {
    const a = runLogSql(file, ENDLESS, { timeoutMs: 1500 });
    const b = runLogSql(file, ENDLESS, { timeoutMs: 1500 });
    const ends = Promise.all([expect(a).rejects.toThrow(/longer than/), expect(b).rejects.toThrow(/longer than/)]);
    await expect(runLogSql(file, 'SELECT 1')).rejects.toThrow(/already run/);
    await ends;
    expect((await runLogSql(file, 'SELECT 1')).rows).toEqual([[1]]);
  });

  it('killLogSql ends the queries on one file only', async () => {
    const other = log.pathOf('B');
    const a = runLogSql(file, ENDLESS, { timeoutMs: 10_000 });
    const b = runLogSql(other, ENDLESS, { timeoutMs: 1000 });
    const ends = Promise.all([expect(a).rejects.toThrow(/stopped/), expect(b).rejects.toThrow(/longer than/)]);
    expect(killLogSql(file)).toBe(1);
    await ends;
  });

  it('is refused before any process starts on a box with privilege separation', async () => {
    setPrivsepForTest({ agentUid: 501, agentGid: 20, stateDir: '/x', agentRunDir: '/x', agentDataDir: '/x', agentHome: '/x' } as never);
    try {
      await expect(runLogSql(file, 'SELECT 1')).rejects.toThrow(/privilege separation/);
      expect(runningLogSqlPids()).toEqual([]);
    } finally { setPrivsepForTest(undefined); }
  });

  it('a process that ran an endless query can exit at once', async () => {
    const src = fileURLToPath(new URL('./log-sql.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));
    const script = `const { runLogSql } = await import(${JSON.stringify(src)});
      await runLogSql(${JSON.stringify(file)}, ${JSON.stringify(ENDLESS)}, { timeoutMs: 300 }).catch((e) => console.log('rejected', e.message));
      console.log('done');`;
    const t0 = Date.now();
    const r = spawnSync(tsx, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 8000, env: { ...process.env, DISPATCH_API: '', DISPATCH_AUTH: '' } });
    expect(r.stdout).toMatch(/rejected The query ran longer[\s\S]*done/);
    expect(r.status).toBe(0);
    expect(Date.now() - t0).toBeLessThan(8000);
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
