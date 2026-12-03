import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from './schema.js';
import { recordMeasurement, type Measurement } from './telemetry.js';
import { openTurn } from './usage.js';

const STEP = 'usage-tracking-surfaces';
const columns = (db: Database.Database, table: string) =>
  (db.pragma(`table_info(${table})`) as { name: string; dflt_value: string | null; notnull: number }[]);
const names = (db: Database.Database, table: string) => columns(db, table).map((c) => c.name);

/** The ledger tables as they were before the tracking step: no surface, effort, account_id, fast, and no side table for tool names. */
const OLD_LEDGER = `
  CREATE TABLE usage_turns (
    id TEXT PRIMARY KEY, terminal_id TEXT NOT NULL, project_id TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL, ended_at TEXT,
    outcome TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_create_tokens INTEGER NOT NULL DEFAULT 0,
    messages INTEGER NOT NULL DEFAULT 0, tool_calls INTEGER NOT NULL DEFAULT 0, backfilled INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL NOT NULL DEFAULT 0, telemetry_version INTEGER NOT NULL DEFAULT 0,
    coverage TEXT NOT NULL DEFAULT 'missing', transport TEXT NOT NULL DEFAULT 'legacy',
    external_session_id TEXT NOT NULL DEFAULT '', native_turn_id TEXT, duration_ms REAL, reported_cost_usd REAL
  );
  CREATE TABLE usage_facts (
    id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES usage_turns(id) ON DELETE CASCADE,
    terminal_id TEXT NOT NULL, provider TEXT NOT NULL, external_session_id TEXT NOT NULL,
    event_id TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
    source TEXT NOT NULL, parser_version INTEGER NOT NULL DEFAULT 1,
    coverage TEXT NOT NULL, observed_at TEXT NOT NULL,
    input_tokens INTEGER NOT NULL CHECK(input_tokens >= 0), output_tokens INTEGER NOT NULL CHECK(output_tokens >= 0),
    cache_read_tokens INTEGER NOT NULL CHECK(cache_read_tokens >= 0), cache_create_tokens INTEGER NOT NULL CHECK(cache_create_tokens >= 0),
    tool_calls INTEGER NOT NULL DEFAULT 0, reported_cost_usd REAL,
    UNIQUE(terminal_id, provider, external_session_id, event_id, kind)
  );
  INSERT INTO usage_turns (id, terminal_id, project_id, provider, started_at, ended_at, outcome, telemetry_version, transport, coverage, input_tokens, messages)
    VALUES ('old-turn', 'term1', 'proj1', 'claude-code', '2026-11-01T10:00:00Z', '2026-11-01T10:00:05Z', 'idle', 1, 'structured', 'reported', 10, 1);
  INSERT INTO usage_facts VALUES ('old-fact', 'old-turn', 'term1', 'claude-code', 's', 'e1', 'usage', 'claude-sonnet-5',
    'structured', 1, 'reported', '2026-11-01T10:00:05Z', 10, 0, 0, 0, 0, NULL);
`;

const at = '2026-11-28T10:00:00Z';
const ctx = { terminalId: 't', provider: 'claude-code', sessionId: 's', now: at };
const m = (extra: Partial<Measurement> = {}): Measurement =>
  ({ input: 10, output: 2, cacheRead: 0, cacheCreate: 0, model: 'claude-sonnet-5', source: 'structured', eventId: 'r1', ...extra });

describe('usage tracking schema step', () => {
  it('a fresh database has the tracking columns, the surface index and the step record', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(names(db, 'usage_turns')).toEqual(expect.arrayContaining(['surface', 'effort', 'account_id', 'fast']));
    // The name of a tool is in the side table: the step adds no column to usage_facts (usage-fact-tools.test.ts).
    expect(names(db, 'usage_facts')).not.toContain('tool_name');
    expect(names(db, 'usage_fact_tools')).toEqual(['fact_id', 'tool_name']);
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='usage_turns' AND sql LIKE '%(surface, started_at)%'").get();
    expect(index).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(STEP)).toBeTruthy();
    db.close();
  });

  it('the step is idempotent: a second run on a database that has the columns changes nothing', () => {
    const db = new Database(':memory:');
    initSchema(db);
    openTurn(db, { id: 'turn', terminalId: 't', projectId: 'p', provider: 'claude-code', model: '', role: '', startedAt: at, transport: 'structured' });
    recordMeasurement(db, 'turn', ctx, m());
    const before = names(db, 'usage_turns');
    expect(before).toContain('surface');
    // Forget the step record: the step runs again on a database that already has every column.
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(STEP);
    expect(() => initSchema(db)).not.toThrow();
    expect(() => initSchema(db)).not.toThrow();
    expect(names(db, 'usage_turns')).toEqual(before);
    expect(names(db, 'usage_facts')).toHaveLength(18);
    expect(names(db, 'usage_fact_tools')).toEqual(['fact_id', 'tool_name']);
    expect((db.prepare('SELECT COUNT(*) n FROM usage_facts').get() as any).n).toBe(1);
    expect((db.prepare('SELECT COUNT(*) n FROM usage_measurements').get() as any).n).toBe(1);
    db.close();
  });

  it('an old database gets the columns with their defaults, and its rows read surface thread', () => {
    const db = new Database(':memory:');
    db.exec(OLD_LEDGER);
    expect(names(db, 'usage_turns')).not.toContain('surface');
    initSchema(db);
    const byName = Object.fromEntries(columns(db, 'usage_turns').map((c) => [c.name, c]));
    expect(byName.surface).toMatchObject({ dflt_value: "'thread'", notnull: 1 });
    expect(byName.effort).toMatchObject({ dflt_value: "''", notnull: 1 });
    expect(byName.account_id).toMatchObject({ dflt_value: "''", notnull: 1 });
    expect(byName.fast).toMatchObject({ dflt_value: null, notnull: 0 });
    expect(db.prepare("SELECT surface, effort, account_id, fast, input_tokens FROM usage_turns WHERE id='old-turn'").get())
      .toEqual({ surface: 'thread', effort: '', account_id: '', fast: null, input_tokens: 10 });
    // The old fact is as it was: the same 18 columns, and no name in the side table.
    expect(names(db, 'usage_facts')).toHaveLength(18);
    expect(db.prepare("SELECT f.input_tokens, n.tool_name FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.id='old-fact'").get()).toEqual({ input_tokens: 10, tool_name: null });
    // The view still reads the old row, and it names the surface of the turn.
    expect(db.prepare("SELECT surface, input_tokens FROM usage_measurements WHERE turn_id='old-turn'").get()).toEqual({ surface: 'thread', input_tokens: 10 });
    db.close();
  });

  it('a compaction fact is not a message and not tokens, and the measurement view leaves it out', () => {
    const db = new Database(':memory:');
    initSchema(db);
    openTurn(db, { id: 'turn', terminalId: 't', projectId: 'p', provider: 'claude-code', model: '', role: '', startedAt: at, transport: 'structured' });
    recordMeasurement(db, 'turn', ctx, m());
    recordMeasurement(db, 'turn', ctx, m({ eventId: 'tool1', kind: 'tool', input: 0, output: 0, toolCalls: 1 }));
    // A compaction that (wrongly) carried numbers and partial coverage must still leave the turn alone.
    expect(recordMeasurement(db, 'turn', ctx, m({ eventId: 'compact1', kind: 'compaction', input: 500, output: 70, toolCalls: 3, coverage: 'partial' }))).toBe(true);
    expect((db.prepare("SELECT COUNT(*) n FROM usage_facts WHERE kind='compaction'").get() as any).n).toBe(1);
    expect(db.prepare("SELECT input_tokens, output_tokens, messages, tool_calls, coverage FROM usage_turns WHERE id='turn'").get())
      .toEqual({ input_tokens: 10, output_tokens: 2, messages: 1, tool_calls: 1, coverage: 'reported' });
    expect(db.prepare('SELECT COUNT(*) n, SUM(input_tokens) input FROM usage_measurements').get()).toEqual({ n: 1, input: 10 });
    db.close();
  });
});
