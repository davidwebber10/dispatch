import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from './schema.js';
import { recordMeasurement } from './telemetry.js';
import { openTurn, closeTurn } from './usage.js';
import { top } from '../analytics/queries.js';

/*
 * The schema step `usage-facts-tool-turn-index`: the index that the count of tool calls by name
 * walks (analytics/queries.ts top(), dimension `tool`; analytics/overview.ts asks for it on each
 * refresh). It holds the turn and the id of each tool fact, so the count goes from the turns of
 * the range to their tool facts with no read of a fact row, and then to the name of each fact in
 * the side table `usage_fact_tools`.
 *
 * It is an index only. It adds no column to `usage_facts`: a move back to an older release keeps
 * working (usage-fact-tools.test.ts runs the statements of release 4.16.0 on a database that has it).
 */
const STEP = 'usage-facts-tool-turn-index';
const INDEX = 'usage_facts_tool_turn';
const indexSql = (db: Database.Database) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(INDEX) as { sql: string } | undefined)?.sql;
const columns = (db: Database.Database) => (db.pragma('table_info(usage_facts)') as { name: string }[]).map((c) => c.name);
/** The plan of the statement of top(), dimension `tool`, for a range of all time and for a range with a start. */
const toolPlan = (db: Database.Database, range: { from?: string } = {}) => {
  const seen: string[] = [];
  const spy = new Proxy(db, { get: (target, key) => (key === 'prepare'
    ? (sql: string) => { seen.push(sql); return target.prepare(sql); }
    : Reflect.get(target, key)) });
  top(spy as Database.Database, { ...range, dimension: 'tool' });
  const params = range.from ? [range.from, 10] : [10];
  return (db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(...params) as { detail: string }[]).map((row) => row.detail);
};

/** The ledger of a database from before this step, with rows. */
function oldDatabase(): Database.Database {
  const db = new Database(':memory:');
  initSchema(db);
  db.exec(`DROP INDEX IF EXISTS ${INDEX}`);
  db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(STEP);
  const at = '2026-11-01T10:00:00.000Z';
  const ctx = { terminalId: 't', provider: 'claude-code', sessionId: 's', now: at };
  const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5', source: 'structured' as const };
  openTurn(db, { id: 'turn', terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'claude-opus-5', role: '', startedAt: at, transport: 'structured' });
  recordMeasurement(db, 'turn', ctx, { ...zero, input: 1_000_000, eventId: 'u1' });
  recordMeasurement(db, 'turn', ctx, { ...zero, eventId: 'tool1', kind: 'tool', toolCalls: 1, toolName: 'Read' });
  recordMeasurement(db, 'turn', ctx, { ...zero, eventId: 'tool2', kind: 'tool', toolCalls: 1, toolName: 'Read' });
  recordMeasurement(db, 'turn', ctx, { ...zero, eventId: 'tool3', kind: 'tool', toolCalls: 1, toolName: 'Bash' });
  recordMeasurement(db, 'turn', ctx, { ...zero, eventId: 'tool4', kind: 'tool', toolCalls: 1 });
  closeTurn(db, 'turn', '2026-11-01T10:00:09.000Z', 'idle');
  return db;
}

describe('the schema step for the index of the tool facts of a turn', () => {
  it('a fresh database has the index and the step record', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(indexSql(db)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(STEP)).toBeTruthy();
    db.close();
  });

  it('the index holds the turn and the id of the tool facts, and nothing of any other fact', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect((db.pragma(`index_info(${INDEX})`) as { name: string }[]).map((c) => c.name)).toEqual(['turn_id', 'id']);
    expect(indexSql(db)).toMatch(/WHERE kind = 'tool'$/);
    db.close();
  });

  it('it adds no column to usage_facts, and an existing database keeps its rows and its tool counts', () => {
    const db = oldDatabase();
    expect(indexSql(db)).toBeUndefined();
    const before = {
      columns: columns(db), facts: db.prepare('SELECT * FROM usage_facts ORDER BY id').all(),
      names: db.prepare('SELECT * FROM usage_fact_tools ORDER BY fact_id').all(), tools: top(db, { dimension: 'tool' }),
    };
    expect(before.columns).toHaveLength(18);
    expect(before.tools).toEqual([{ key: 'Read', label: 'Read', value: 2 }, { key: 'Bash', label: 'Bash', value: 1 }]);
    initSchema(db);
    expect(indexSql(db)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(STEP)).toBeTruthy();
    expect({
      columns: columns(db), facts: db.prepare('SELECT * FROM usage_facts ORDER BY id').all(),
      names: db.prepare('SELECT * FROM usage_fact_tools ORDER BY fact_id').all(), tools: top(db, { dimension: 'tool' }),
    }).toEqual(before);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    db.close();
  });

  it('the step is idempotent: a second run on a database that has the index changes nothing', () => {
    const db = oldDatabase();
    initSchema(db);
    const sql = indexSql(db);
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(STEP);
    expect(() => initSchema(db)).not.toThrow();
    expect(() => initSchema(db)).not.toThrow();
    expect(indexSql(db)).toBe(sql);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name=?").get(INDEX) as { n: number }).n).toBe(1);
    db.close();
  });

  // The reason for the index. The count starts at the turns of the range, takes the tool facts of
  // each turn from the index alone, and reads one name for each fact.
  it('the count of tool calls by name goes from the turns to their tool facts through the index', () => {
    const db = oldDatabase();
    expect(toolPlan(db).join('\n')).not.toContain(INDEX);
    initSchema(db);
    for (const range of [{}, { from: '2026-11-01T00:00:00.000Z' }]) {
      const plan = toolPlan(db, range);
      const text = plan.join('\n');
      const step = (pattern: RegExp) => plan.findIndex((line) => pattern.test(line));
      expect(text).toMatch(new RegExp(`SEARCH f USING COVERING INDEX ${INDEX} \\(turn_id=\\?\\)`));
      expect(step(/^(SCAN|SEARCH) t\b/), text).toBeLessThan(step(/^SEARCH f\b/));
      expect(step(/^SEARCH f\b/), text).toBeLessThan(step(/^SEARCH n\b/));
    }
    db.close();
  });

  it('a new tool fact is written with the index in place, and it is counted', () => {
    const db = oldDatabase();
    initSchema(db);
    const at = '2026-11-02T10:00:00.000Z';
    const ctx = { terminalId: 't', provider: 'claude-code', sessionId: 's', now: at };
    const base = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5', source: 'structured' as const, kind: 'tool' as const, toolCalls: 1 };
    openTurn(db, { id: 'turn2', terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'claude-opus-5', role: '', startedAt: at, transport: 'structured' });
    recordMeasurement(db, 'turn2', ctx, { ...base, eventId: 'a', toolName: 'Edit' });
    recordMeasurement(db, 'turn2', ctx, { ...base, eventId: 'b' });
    recordMeasurement(db, 'turn2', ctx, { ...base, eventId: 'b', toolName: 'Edit' });
    closeTurn(db, 'turn2', '2026-11-02T10:00:09.000Z', 'idle');
    expect(top(db, { dimension: 'tool' })).toEqual([
      { key: 'Edit', label: 'Edit', value: 2 }, { key: 'Read', label: 'Read', value: 2 }, { key: 'Bash', label: 'Bash', value: 1 },
    ]);
    // A range of one turn, and an open turn that is not counted.
    openTurn(db, { id: 'turn3', terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'claude-opus-5', role: '', startedAt: '2026-11-03T10:00:00.000Z', transport: 'structured' });
    recordMeasurement(db, 'turn3', { ...ctx, now: '2026-11-03T10:00:00.000Z' }, { ...base, eventId: 'c', toolName: 'Grep' });
    expect(top(db, { dimension: 'tool', from: '2026-11-02T00:00:00.000Z' })).toEqual([{ key: 'Edit', label: 'Edit', value: 2 }]);
    db.close();
  });
});
