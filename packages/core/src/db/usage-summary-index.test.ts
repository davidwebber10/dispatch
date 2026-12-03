import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from './schema.js';
import { recordMeasurement } from './telemetry.js';
import { openTurn, closeTurn } from './usage.js';
import { summary, summaryFactPlan } from '../analytics/queries.js';

/*
 * The schema step `usage-facts-summary-index`: the index that analytics/queries.ts summary()
 * reads the facts through. It holds no tool fact, and it holds each column that the summary reads.
 */
const STEP = 'usage-facts-summary-index';
const INDEX = 'usage_facts_summary';
const indexSql = (db: Database.Database) =>
  (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(INDEX) as { sql: string } | undefined)?.sql;
const indexColumns = (db: Database.Database) => (db.pragma(`index_info(${INDEX})`) as { name: string }[]).map((c) => c.name);

/** The ledger of a database from before this step (after the tracking step), with rows. */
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
  recordMeasurement(db, 'turn', ctx, { ...zero, model: '', eventId: 'c1', kind: 'compaction' });
  closeTurn(db, 'turn', '2026-11-01T10:00:09.000Z', 'idle');
  return db;
}

describe('the schema step for the summary index', () => {
  it('a fresh database has the index and the step record', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(indexSql(db)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(STEP)).toBeTruthy();
    db.close();
  });

  it('the index starts with the turn, the kind and the model, holds the figures of the summary, and holds no tool fact', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(indexColumns(db)).toEqual(['turn_id', 'kind', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_create_tokens', 'reported_cost_usd']);
    expect(indexSql(db)).toMatch(/WHERE kind != 'tool'/);
    db.close();
  });

  it('an existing database with rows gets the index, and its rows and its summary do not change', () => {
    const db = oldDatabase();
    expect(indexSql(db)).toBeUndefined();
    const before = { facts: db.prepare('SELECT * FROM usage_facts ORDER BY id').all(), turns: db.prepare('SELECT * FROM usage_turns').all(), summary: summary(db, {}) };
    expect(before.summary).toMatchObject({ turns: 1, inputTokens: 1_000_000, compactions: 1 });
    initSchema(db);
    expect(indexSql(db)).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(STEP)).toBeTruthy();
    expect({ facts: db.prepare('SELECT * FROM usage_facts ORDER BY id').all(), turns: db.prepare('SELECT * FROM usage_turns').all(), summary: summary(db, {}) }).toEqual(before);
    expect(db.pragma('integrity_check')).toEqual([{ integrity_check: 'ok' }]);
    db.close();
  });

  it('the step is idempotent: a second run on a database that has the index changes nothing', () => {
    const db = oldDatabase();
    initSchema(db);
    const sql = indexSql(db);
    // Forget the step record: the step runs again on a database that already has the index.
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(STEP);
    expect(() => initSchema(db)).not.toThrow();
    expect(() => initSchema(db)).not.toThrow();
    expect(indexSql(db)).toBe(sql);
    expect((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name=?").get(INDEX) as { n: number }).n).toBe(1);
    expect((db.prepare('SELECT COUNT(*) AS n FROM usage_facts').get() as { n: number }).n).toBe(3);
    db.close();
  });

  // The reason for the index. If a change to the statement of the summary loses it (a partial index
  // needs the words `kind != 'tool'`), the summary is still correct and it is slow again.
  it('the summary reads the facts through the index, in the order of its groups: it sorts no fact', () => {
    const db = oldDatabase();
    const sorts = (plan: string[]) => plan.filter((step) => step.includes('USE TEMP B-TREE'));
    // Before the step: the facts of a turn come through the turn index, and SQLite sorts them.
    expect(summaryFactPlan(db, {}).join('\n')).not.toContain(INDEX);
    expect(sorts(summaryFactPlan(db, {}))).toHaveLength(2);
    initSchema(db);
    for (const range of [{}, { from: '2026-11-01T00:00:00.000Z' }, { terminalId: 't' }, { projectId: 'p' }, { surface: 'thread' }]) {
      const plan = summaryFactPlan(db, range);
      const text = plan.join('\n');
      // The turns of the range first, then the facts of each turn, from the index alone.
      expect(plan.findIndex((step) => /^(SCAN|SEARCH) t\b/.test(step)), text).toBeLessThan(plan.findIndex((step) => /^SEARCH f\b/.test(step)));
      expect(text).toMatch(new RegExp(`SEARCH f USING COVERING INDEX ${INDEX} \\(turn_id=\\?\\)`));
      expect(text).toMatch(new RegExp(`SEARCH c USING COVERING INDEX ${INDEX} \\(turn_id=\\? AND kind=\\?\\)`));
    }
    // One sort is left for every turn of the ledger: the few groups of the result, not the facts.
    expect(sorts(summaryFactPlan(db, {}))).toEqual(['USE TEMP B-TREE FOR GROUP BY']);
    // A range of one thread reads the turns of that thread only.
    expect(summaryFactPlan(db, { terminalId: 't' }).join('\n')).toContain('SEARCH t USING INDEX idx_usage_turns_terminal (terminal_id=?)');
    db.close();
  });

  it('a new fact of each kind is written with the index in place, and a replay of a fact still updates it', () => {
    const db = oldDatabase();
    initSchema(db);
    const at = '2026-11-02T10:00:00.000Z';
    const ctx = { terminalId: 't', provider: 'claude-code', sessionId: 's', now: at };
    const base = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5', source: 'structured' as const };
    openTurn(db, { id: 'turn2', terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'claude-opus-5', role: '', startedAt: at, transport: 'structured' });
    recordMeasurement(db, 'turn2', ctx, { ...base, input: 10, eventId: 'u2' });
    recordMeasurement(db, 'turn2', ctx, { ...base, input: 25, eventId: 'u2' }); // the same message, with a larger figure
    recordMeasurement(db, 'turn2', ctx, { ...base, eventId: 'tool2', kind: 'tool', toolCalls: 1, toolName: 'Bash' });
    recordMeasurement(db, 'turn2', ctx, { ...base, model: '', eventId: 'cost2', kind: 'cost', reportedCostUsd: 0.5 });
    closeTurn(db, 'turn2', '2026-11-02T10:00:03.000Z', 'idle');
    // The index and the table give the same figures (a read through the index, and a read with no index).
    const sums = 'SELECT COUNT(*) AS n, SUM(input_tokens) AS input, SUM(reported_cost_usd) AS dollars FROM usage_facts';
    const throughIndex = db.prepare(`${sums} INDEXED BY ${INDEX} WHERE kind != 'tool'`).get();
    expect(throughIndex).toEqual({ n: 4, input: 1_000_025, dollars: 0.5 });
    expect(db.prepare(`${sums} NOT INDEXED WHERE kind != 'tool'`).get()).toEqual(throughIndex);
    expect(summary(db, {})).toMatchObject({ turns: 2, inputTokens: 1_000_025, reportedCostUsd: 0.5, compactions: 1 });
    db.close();
  });
});
