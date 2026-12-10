import type Database from 'better-sqlite3';

/**
 * "Recently retrieved" (Memory tab redesign, 2026-12-10): one row for each memory tool call of a thread
 * (memory_search, memory_read, memory_read_log, memory_describe, memory_sql). The routes write it when a
 * thread key's call succeeds (routes/memory.ts); only the person reads it. The table keeps the newest
 * RETRIEVALS_KEPT rows: each insert deletes the older ones.
 */
export const RETRIEVALS_KEPT = 5000;
/** The most refs a row keeps. */
export const MAX_REFS = 10;

/** One log range a call returned. Names are as the log knew them at the time of the call. */
export interface RetrievalRef { project: string; thread: string; threadName: string | null; from: number; to: number }
export interface RetrievalInput {
  at: string; tool: string; query: string | null; resultCount: number;
  terminalId: string | null; threadName: string | null; projectId: string | null; refs: RetrievalRef[];
}
export interface RetrievalRow extends RetrievalInput { id: number }

interface Row { id: number; at: string; tool: string; query: string | null; result_count: number; terminal_id: string | null; thread_name: string | null; project_id: string | null; refs: string }

const toRow = (r: Row): RetrievalRow => {
  let refs: RetrievalRef[] = [];
  try { const v = JSON.parse(r.refs); if (Array.isArray(v)) refs = v; } catch { /* an unreadable row has no refs */ }
  return { id: r.id, at: r.at, tool: r.tool, query: r.query, resultCount: r.result_count, terminalId: r.terminal_id, threadName: r.thread_name, projectId: r.project_id, refs };
};

/** Insert one row and drop the rows past RETRIEVALS_KEPT. Returns the row. */
export function recordRetrievalRow(db: Database.Database, input: RetrievalInput): RetrievalRow {
  const refs = input.refs.slice(0, MAX_REFS);
  const id = db.transaction(() => {
    const r = db.prepare(`INSERT INTO memory_retrievals (at, tool, query, result_count, terminal_id, thread_name, project_id, refs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(input.at, input.tool, input.query, input.resultCount, input.terminalId, input.threadName, input.projectId, JSON.stringify(refs));
    const newId = Number(r.lastInsertRowid);
    db.prepare('DELETE FROM memory_retrievals WHERE id <= ?').run(newId - RETRIEVALS_KEPT);
    return newId;
  })();
  return { ...input, refs, id };
}

/** Add to a row: more results and more refs (the second call of one memory_search). */
export function extendRetrievalRow(db: Database.Database, id: number, addCount: number, addRefs: RetrievalRef[]): RetrievalRow | null {
  const row = db.prepare('SELECT * FROM memory_retrievals WHERE id = ?').get(id) as Row | undefined;
  if (!row) return null;
  const cur = toRow(row);
  const refs = [...cur.refs, ...addRefs].slice(0, MAX_REFS);
  db.prepare('UPDATE memory_retrievals SET result_count = ?, refs = ? WHERE id = ?').run(cur.resultCount + addCount, JSON.stringify(refs), id);
  return { ...cur, resultCount: cur.resultCount + addCount, refs };
}

/** The newest row of a thread (to join the two calls of one memory_search). */
export function newestRetrievalOf(db: Database.Database, terminalId: string): RetrievalRow | null {
  const r = db.prepare('SELECT * FROM memory_retrievals WHERE terminal_id = ? ORDER BY id DESC LIMIT 1').get(terminalId) as Row | undefined;
  return r ? toRow(r) : null;
}

/**
 * Forget: delete the rows of these projects (a call by one of their threads, or a call that got a ref into
 * one of them). `null`: every row. Returns how many went.
 */
export function deleteRetrievalsOf(db: Database.Database, projects: string[] | null): number {
  if (projects === null) return db.prepare('DELETE FROM memory_retrievals').run().changes;
  let n = 0;
  const del = db.prepare(`DELETE FROM memory_retrievals WHERE project_id = @p
    OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(refs) THEN refs ELSE '[]' END) WHERE json_extract(value, '$.project') = @p)`);
  db.transaction(() => { for (const p of projects) n += del.run({ p }).changes; })();
  return n;
}

export function listRetrievals(db: Database.Database, limit: number): RetrievalRow[] {
  return (db.prepare('SELECT * FROM memory_retrievals ORDER BY id DESC LIMIT ?').all(limit) as Row[]).map(toRow);
}

/** Since a time: how many calls, from how many threads, and how many found nothing. */
export function retrievalWeek(db: Database.Database, since: string): { lookups: number; threads: number; empty: number } {
  const r = db.prepare(`SELECT COUNT(*) AS lookups, COUNT(DISTINCT terminal_id) AS threads, COALESCE(SUM(CASE WHEN result_count = 0 THEN 1 ELSE 0 END), 0) AS empty
    FROM memory_retrievals WHERE at >= ?`).get(since) as { lookups: number; threads: number; empty: number };
  return r;
}
