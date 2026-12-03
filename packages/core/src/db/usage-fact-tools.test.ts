// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from './schema.js';
import { recordMeasurement, type Measurement } from './telemetry.js';
import { openTurn, closeTurn } from './usage.js';
import { top } from '../analytics/queries.js';

/*
 * The tracking steps and a move back to an older release.
 *
 * Releases 4.15.0 and 4.16.0 write a fact with a POSITIONAL statement of 18 values. A column
 * added to `usage_facts` makes that statement fail on a database that this code migrated: a
 * Pretty thread then loses all usage, and a terminal Claude thread stays "working" (the failed
 * insert rolls back its turn-end transition). So the name of a tool is kept in a side table,
 * `usage_fact_tools`, and `usage_facts` keeps its 18 columns.
 */
const TRACKING_STEP = 'usage-tracking-surfaces';
const TOOLS_STEP = 'usage-fact-tools';
const columns = (db: Database.Database, table: string) => (db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name);
const hasTable = (db: Database.Database, name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
const count = (db: Database.Database, sql: string, ...params: unknown[]) => (db.prepare(sql).get(...params) as { n: number }).n;
/** The tool facts with the name that the side table holds for each. */
const toolFacts = (db: Database.Database) => db.prepare(`SELECT f.event_id, n.tool_name FROM usage_facts f
  LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.kind='tool' ORDER BY f.event_id`).all() as { event_id: string; tool_name: string | null }[];

const at = '2026-11-28T10:00:00.000Z';
const ctx = { terminalId: 't', provider: 'claude-code', sessionId: 's', now: at };
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5', source: 'structured' as const };
const tool = (eventId: string, toolName?: string): Measurement => ({ ...zero, eventId, kind: 'tool', toolCalls: 1, ...(toolName ? { toolName } : {}) });
const turn = (db: Database.Database, id = 'turn') =>
  openTurn(db, { id, terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'claude-opus-5', role: '', startedAt: at, transport: 'structured' });

// ── The statements of release 4.16.0, copied as they are ─────────────────────────────────────
// git show release/4.16.0:packages/core/src/db/telemetry.ts (recordMeasurement). Release 4.15.0 has the same text.
const OLD_INSERT_FACT = `INSERT INTO usage_facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(terminal_id, provider, external_session_id, event_id, kind) DO UPDATE SET
        input_tokens=MAX(input_tokens,excluded.input_tokens), output_tokens=MAX(output_tokens,excluded.output_tokens),
        cache_read_tokens=MAX(cache_read_tokens,excluded.cache_read_tokens), cache_create_tokens=MAX(cache_create_tokens,excluded.cache_create_tokens),
        tool_calls=MAX(tool_calls,excluded.tool_calls), reported_cost_usd=COALESCE(excluded.reported_cost_usd,reported_cost_usd)
    `;
const OLD_INSERT_CHECKPOINT = `INSERT INTO usage_checkpoints VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(terminal_id, provider, external_session_id, counter_key)
        DO UPDATE SET totals=excluded.totals, revision=excluded.revision`;
const OLD_REFRESH_TURN = `UPDATE usage_turns SET
    input_tokens=(SELECT COALESCE(SUM(input_tokens),0) FROM usage_facts WHERE turn_id=?),
    output_tokens=(SELECT COALESCE(SUM(output_tokens),0) FROM usage_facts WHERE turn_id=?),
    cache_read_tokens=(SELECT COALESCE(SUM(cache_read_tokens),0) FROM usage_facts WHERE turn_id=?),
    cache_create_tokens=(SELECT COALESCE(SUM(cache_create_tokens),0) FROM usage_facts WHERE turn_id=?),
    tool_calls=(SELECT COALESCE(SUM(tool_calls),0) FROM usage_facts WHERE turn_id=?),
    messages=(SELECT COUNT(*) FROM usage_facts WHERE turn_id=? AND kind='usage'),
    reported_cost_usd=(SELECT SUM(reported_cost_usd) FROM usage_facts WHERE turn_id=?),
    cost_usd=COALESCE((SELECT SUM(reported_cost_usd) FROM usage_facts WHERE turn_id=?),0),
    coverage=CASE WHEN coverage='partial' OR EXISTS(SELECT 1 FROM usage_facts WHERE turn_id=? AND coverage='partial') THEN 'partial'
      WHEN EXISTS(SELECT 1 FROM usage_facts WHERE turn_id=? AND kind='usage') THEN 'reported' ELSE coverage END
    WHERE id=?`;
// git show release/4.16.0:packages/core/src/db/usage.ts (openTurn, closeTurn, insertClosed). Release 4.15.0 has the same text.
const OLD_OPEN_TURN = `
    INSERT INTO usage_turns (id, terminal_id, project_id, provider, model, role, started_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `;
const OLD_OPEN_TURN_V1 = `UPDATE usage_turns SET telemetry_version=1, transport=?, external_session_id=?, coverage=? WHERE id=?`;
const OLD_CLOSE_TURN = `UPDATE usage_turns SET ended_at = ?, outcome = ?, duration_ms = CASE WHEN telemetry_version=1 THEN MAX(0,(julianday(?) - julianday(started_at))*86400000) ELSE duration_ms END WHERE id = ? AND ended_at IS NULL`;
const OLD_INSERT_CLOSED = `
    INSERT INTO usage_turns (
      id, terminal_id, project_id, provider, model, role, started_at, ended_at, outcome,
      input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, messages, tool_calls, backfilled, cost_usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `;
// git show release/4.16.0:packages/core/src/db/usage-pty.ts (putState).
const OLD_PUT_STATE = `
    INSERT INTO usage_pty_state
      (terminal_id, transcript_path, byte_offset, last_total_input, last_total_output, last_total_cached, updated_at, aux_offsets)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(terminal_id) DO UPDATE SET
      transcript_path   = excluded.transcript_path,
      byte_offset       = excluded.byte_offset,
      last_total_input  = excluded.last_total_input,
      last_total_output = excluded.last_total_output,
      last_total_cached = excluded.last_total_cached,
      updated_at        = excluded.updated_at,
      aux_offsets       = COALESCE(?, usage_pty_state.aux_offsets)
  `;
// git show main:packages/core/src/db/usage-pty.ts (putState of release 4.15.0: no aux_offsets).
const OLD_PUT_STATE_4_15 = `
    INSERT INTO usage_pty_state
      (terminal_id, transcript_path, byte_offset, last_total_input, last_total_output, last_total_cached, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(terminal_id) DO UPDATE SET
      transcript_path   = excluded.transcript_path,
      byte_offset       = excluded.byte_offset,
      last_total_input  = excluded.last_total_input,
      last_total_output = excluded.last_total_output,
      last_total_cached = excluded.last_total_cached,
      updated_at        = excluded.updated_at
  `;
// git show release/4.16.0:packages/core/src/usage/recorder.ts (byModel) and routes/state.ts: the old readers of the view.
const OLD_VIEW_BY_MODEL = `SELECT model,
      SUM(input_tokens + cache_read_tokens + cache_create_tokens) AS inputTokens,
      SUM(output_tokens) AS outputTokens, COUNT(DISTINCT turn_id) AS turns
      FROM usage_measurements WHERE ended_at IS NOT NULL AND started_at >= ?
      GROUP BY model ORDER BY outputTokens DESC`;
const OLD_VIEW_MODELS = `SELECT DISTINCT model FROM usage_measurements WHERE terminal_id=? AND ended_at IS NOT NULL AND model != ''`;

describe('a move back to an older release', () => {
  it('the statements of release 4.16.0 still work on a database that the tracking steps migrated', () => {
    const db = new Database(':memory:');
    initSchema(db);
    // This code ran first: it wrote a turn with a named tool fact.
    turn(db, 'new-turn');
    recordMeasurement(db, 'new-turn', ctx, tool('toolu_new', 'Read'));
    closeTurn(db, 'new-turn', '2026-11-28T10:00:05.000Z', 'idle');

    // Then the older release runs. A thread turn of it, statement by statement.
    const started = '2026-11-28T11:00:00.000Z';
    const ended = '2026-11-28T11:00:30.000Z';
    expect(() => db.prepare(OLD_OPEN_TURN).run('old-turn', 't', 'p', 'claude-code', 'claude-opus-5', '', started)).not.toThrow();
    db.prepare(OLD_OPEN_TURN_V1).run('structured', 's', 'missing', 'old-turn');
    const fact = db.prepare(OLD_INSERT_FACT);
    expect(() => fact.run('fact-1', 'old-turn', 't', 'claude-code', 's', 'msg_1', 'usage', 'claude-opus-5', 'structured', 'reported', ended, 10, 20, 0, 0, 0, null)).not.toThrow();
    expect(() => fact.run('fact-2', 'old-turn', 't', 'claude-code', 's', 'toolu_old', 'tool', 'claude-opus-5', 'structured', 'reported', ended, 0, 0, 0, 0, 1, null)).not.toThrow();
    // The same message again with a larger figure: the conflict clause of the old statement.
    expect(() => fact.run('fact-1', 'old-turn', 't', 'claude-code', 's', 'msg_1', 'usage', 'claude-opus-5', 'structured', 'reported', ended, 10, 45, 0, 0, 0, null)).not.toThrow();
    expect(() => db.prepare(OLD_INSERT_CHECKPOINT).run('t', 'claude-code', 's', 'claude:scope:claude-opus-5', '{"input":10,"output":45,"cacheRead":0,"cacheCreate":0}', 1)).not.toThrow();
    expect(() => db.prepare(OLD_REFRESH_TURN).run(...Array(11).fill('old-turn'))).not.toThrow();
    expect(db.prepare(OLD_CLOSE_TURN).run(ended, 'idle', ended, 'old-turn').changes).toBe(1);
    // The turn of the older release is a thread turn, with the defaults of the new columns.
    expect(db.prepare("SELECT surface, effort, account_id, fast, input_tokens, output_tokens, messages, tool_calls, coverage, outcome FROM usage_turns WHERE id='old-turn'").get())
      .toEqual({ surface: 'thread', effort: '', account_id: '', fast: null, input_tokens: 10, output_tokens: 45, messages: 1, tool_calls: 1, coverage: 'reported', outcome: 'idle' });

    // A terminal thread of the older release: a closed turn row and the capture state, both forms.
    expect(() => db.prepare(OLD_INSERT_CLOSED).run('old-closed', 't2', 'p', 'claude-code', 'claude-opus-5', 'agent', started, ended, 'idle', 5, 6, 0, 0, 1, 2, 0, 0)).not.toThrow();
    expect(db.prepare("SELECT surface, effort, account_id, fast FROM usage_turns WHERE id='old-closed'").get()).toEqual({ surface: 'thread', effort: '', account_id: '', fast: null });
    expect(() => db.prepare(OLD_PUT_STATE).run('t2', '/tmp/a.jsonl', 100, 0, 0, 0, ended, '{}', '{}')).not.toThrow();
    expect(() => db.prepare(OLD_PUT_STATE).run('t2', '/tmp/a.jsonl', 200, 0, 0, 0, ended, null, null)).not.toThrow();
    expect(() => db.prepare(OLD_PUT_STATE_4_15).run('t2', '/tmp/a.jsonl', 300, 0, 0, 0, ended)).not.toThrow();
    expect(db.prepare("SELECT byte_offset, aux_offsets FROM usage_pty_state WHERE terminal_id='t2'").get()).toEqual({ byte_offset: 300, aux_offsets: '{}' });

    // The old readers of the measurement view select columns by name: the view still has them.
    expect(db.prepare(OLD_VIEW_BY_MODEL).all('2026-11-28T00:00:00.000Z')).toEqual([{ model: 'claude-opus-5', inputTokens: 15, outputTokens: 51, turns: 2 }]);
    expect(db.prepare(OLD_VIEW_MODELS).all('t')).toEqual([{ model: 'claude-opus-5' }]);

    // The names that this code wrote stay, and a fact of the older release has none.
    expect(toolFacts(db)).toEqual([{ event_id: 'toolu_new', tool_name: 'Read' }, { event_id: 'toolu_old', tool_name: null }]);
    expect(db.pragma('foreign_key_check')).toEqual([]);
    db.close();
  });

  it('usage_facts keeps the 18 columns of release 4.16.0, in the same order', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(columns(db, 'usage_facts')).toEqual(['id', 'turn_id', 'terminal_id', 'provider', 'external_session_id', 'event_id', 'kind', 'model',
      'source', 'parser_version', 'coverage', 'observed_at', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_create_tokens',
      'tool_calls', 'reported_cost_usd']);
    db.close();
  });
});

describe('usage_fact_tools: the side table for the name of a tool', () => {
  it('a fresh database has the table, the index on the name, and both step records', () => {
    const db = new Database(':memory:');
    initSchema(db);
    expect(columns(db, 'usage_fact_tools')).toEqual(['fact_id', 'tool_name']);
    const table = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='usage_fact_tools'").get() as { sql: string }).sql;
    expect(table).toMatch(/fact_id TEXT PRIMARY KEY REFERENCES usage_facts\(id\) ON DELETE CASCADE/);
    expect(table).toMatch(/tool_name TEXT NOT NULL/);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='usage_fact_tools' AND sql LIKE '%(tool_name)%'").get()).toBeTruthy();
    for (const step of [TRACKING_STEP, TOOLS_STEP]) expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(step), step).toBeTruthy();
    db.close();
  });

  it('a named tool fact has one row, and no other fact has one', () => {
    const db = new Database(':memory:');
    initSchema(db);
    turn(db);
    recordMeasurement(db, 'turn', ctx, { ...zero, input: 10, output: 2, eventId: 'msg_1' });
    recordMeasurement(db, 'turn', ctx, tool('toolu_1', 'Read'));
    recordMeasurement(db, 'turn', ctx, tool('toolu_2', 'mcp__dispatch__report_status'));
    recordMeasurement(db, 'turn', ctx, tool('toolu_3'));                                          // a tool call with no name
    recordMeasurement(db, 'turn', ctx, { ...zero, input: 5, eventId: 'msg_2', toolName: 'Bash' }); // a usage fact never has a name
    recordMeasurement(db, 'turn', ctx, { ...zero, model: '', eventId: 'c1', kind: 'compaction', toolName: 'Bash' });
    expect(toolFacts(db)).toEqual([
      { event_id: 'toolu_1', tool_name: 'Read' }, { event_id: 'toolu_2', tool_name: 'mcp__dispatch__report_status' }, { event_id: 'toolu_3', tool_name: null },
    ]);
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(2);
    // The unnamed call is still a fact and still counted.
    expect(db.prepare("SELECT tool_calls FROM usage_turns WHERE id='turn'").get()).toEqual({ tool_calls: 3 });
    db.close();
  });

  it('a replayed fact adds nothing; a name that arrives later is added, and a name is never changed', () => {
    const db = new Database(':memory:');
    initSchema(db);
    turn(db);
    expect(recordMeasurement(db, 'turn', ctx, tool('toolu_1', 'Read'))).toBe(true);
    recordMeasurement(db, 'turn', ctx, tool('toolu_1', 'Read'));
    recordMeasurement(db, 'turn', ctx, tool('toolu_1'));        // the same call again, now with no name
    expect(count(db, "SELECT COUNT(*) AS n FROM usage_facts WHERE kind='tool'")).toBe(1);
    expect(toolFacts(db)).toEqual([{ event_id: 'toolu_1', tool_name: 'Read' }]);
    recordMeasurement(db, 'turn', ctx, tool('toolu_1', 'Bash')); // the same call with another name
    expect(toolFacts(db)).toEqual([{ event_id: 'toolu_1', tool_name: 'Read' }]);
    // A call that was first seen with no name gets the name that arrives later.
    recordMeasurement(db, 'turn', ctx, tool('toolu_2'));
    expect(toolFacts(db)[1]).toEqual({ event_id: 'toolu_2', tool_name: null });
    recordMeasurement(db, 'turn', ctx, tool('toolu_2', 'Edit'));
    expect(toolFacts(db)[1]).toEqual({ event_id: 'toolu_2', tool_name: 'Edit' });
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(2);
    expect(db.prepare("SELECT tool_calls FROM usage_turns WHERE id='turn'").get()).toEqual({ tool_calls: 2 });
    db.close();
  });

  it('the row of a fact goes when the fact goes, and when its turn goes', () => {
    const db = new Database(':memory:');
    initSchema(db);
    turn(db, 'turn-a');
    recordMeasurement(db, 'turn-a', ctx, tool('toolu_1', 'Read'));
    recordMeasurement(db, 'turn-a', ctx, tool('toolu_2', 'Bash'));
    closeTurn(db, 'turn-a', '2026-11-28T10:00:05.000Z', 'idle');
    turn(db, 'turn-b');
    recordMeasurement(db, 'turn-b', ctx, tool('toolu_3', 'Edit'));
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(3);
    db.prepare("DELETE FROM usage_facts WHERE event_id='toolu_1'").run();
    expect(db.prepare('SELECT tool_name FROM usage_fact_tools ORDER BY tool_name').all()).toEqual([{ tool_name: 'Bash' }, { tool_name: 'Edit' }]);
    db.prepare("DELETE FROM usage_turns WHERE id='turn-a'").run();
    expect(db.prepare('SELECT tool_name FROM usage_fact_tools').all()).toEqual([{ tool_name: 'Edit' }]);
    db.close();
  });

  it('top by tool reads the names from the side table', () => {
    const db = new Database(':memory:');
    initSchema(db);
    turn(db);
    ['Read', 'Read', 'Bash', 'Read', 'mcp__dispatch__report_status', undefined].forEach((name, i) => recordMeasurement(db, 'turn', ctx, tool(`toolu_${i}`, name)));
    closeTurn(db, 'turn', '2026-11-28T10:00:05.000Z', 'idle');
    expect(top(db, { dimension: 'tool' })).toEqual([
      { key: 'Read', label: 'Read', value: 3 },
      { key: 'Bash', label: 'Bash', value: 1 },
      { key: 'mcp__dispatch__report_status', label: 'mcp__dispatch__report_status', value: 1 },
    ]);
    expect(top(db, { dimension: 'tool', limit: 1 })).toEqual([{ key: 'Read', label: 'Read', value: 3 }]);
    expect(top(db, { dimension: 'tool', from: '2026-11-29T00:00:00.000Z' })).toEqual([]);
    db.close();
  });
});

describe('a development database where an earlier form of the tracking step added usage_facts.tool_name', () => {
  /**
   * The earlier form: the step `usage-tracking-surfaces` is recorded, `usage_facts` has a 19th
   * column `tool_name` with names in it, and there is no side table.
   */
  function developmentDatabase(extra: [id: string, eventId: string, name: string][] = []): Database.Database {
    const db = new Database(':memory:');
    initSchema(db);
    db.exec('DROP TABLE usage_fact_tools');
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(TOOLS_STEP);
    db.exec('ALTER TABLE usage_facts ADD COLUMN tool_name TEXT');
    turn(db);
    const insert = db.prepare(`INSERT INTO usage_facts (id, turn_id, terminal_id, provider, external_session_id, event_id, kind, model,
        source, parser_version, coverage, observed_at, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, tool_calls, reported_cost_usd, tool_name)
      VALUES (?, 'turn', 't', 'claude-code', 's', ?, ?, 'claude-opus-5', 'structured', 1, 'reported', ?, 0, 0, 0, 0, ?, NULL, ?)`);
    insert.run('dev-1', 'toolu_1', 'tool', at, 1, 'Read');
    insert.run('dev-2', 'toolu_2', 'tool', at, 1, 'Bash');
    insert.run('dev-3', 'toolu_3', 'tool', at, 1, null);
    insert.run('dev-4', 'msg_1', 'usage', at, 0, null);
    for (const [id, eventId, name] of extra) insert.run(id, eventId, 'tool', at, 1, name);
    return db;
  }

  it('the next start makes the side table and copies the names one time; the column stays and is not written', () => {
    const db = developmentDatabase();
    expect(hasTable(db, 'usage_fact_tools')).toBe(false);
    expect(db.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get(TRACKING_STEP)).toBeTruthy();
    initSchema(db);
    expect(toolFacts(db)).toEqual([{ event_id: 'toolu_1', tool_name: 'Read' }, { event_id: 'toolu_2', tool_name: 'Bash' }, { event_id: 'toolu_3', tool_name: null }]);
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(2);
    // The column is not dropped, and its old values are not changed.
    expect(columns(db, 'usage_facts')).toContain('tool_name');
    expect(db.prepare('SELECT id, tool_name FROM usage_facts ORDER BY id').all()).toEqual([
      { id: 'dev-1', tool_name: 'Read' }, { id: 'dev-2', tool_name: 'Bash' }, { id: 'dev-3', tool_name: null }, { id: 'dev-4', tool_name: null },
    ]);
    // A new fact writes its name to the side table only.
    expect(recordMeasurement(db, 'turn', ctx, tool('toolu_9', 'Edit'))).toBe(true);
    expect(db.prepare("SELECT tool_name FROM usage_facts WHERE event_id='toolu_9'").get()).toEqual({ tool_name: null });
    expect(toolFacts(db).find((f) => f.event_id === 'toolu_9')).toEqual({ event_id: 'toolu_9', tool_name: 'Edit' });
    // A second start copies nothing and changes nothing.
    const before = db.prepare('SELECT * FROM usage_fact_tools ORDER BY fact_id').all();
    expect(() => initSchema(db)).not.toThrow();
    expect(db.prepare('SELECT * FROM usage_fact_tools ORDER BY fact_id').all()).toEqual(before);
    closeTurn(db, 'turn', '2026-11-28T10:00:05.000Z', 'idle');
    expect(top(db, { dimension: 'tool' })).toEqual([
      { key: 'Bash', label: 'Bash', value: 1 }, { key: 'Edit', label: 'Edit', value: 1 }, { key: 'Read', label: 'Read', value: 1 },
    ]);
    db.close();
  });

  it('a value of the old column that is free text, and not a name, is not copied', () => {
    // The earlier form stored the ACP title of a Grok or OpenCode call: a command line, or a sentence with a path.
    const db = developmentDatabase([['dev-5', 'toolu_5', 'cat /Users/me/secret/.env'], ['dev-6', 'toolu_6', 'Read /Users/me/private/notes.md'], ['dev-7', 'toolu_7', 'run_terminal_command']]);
    initSchema(db);
    expect(db.prepare('SELECT fact_id, tool_name FROM usage_fact_tools ORDER BY fact_id').all())
      .toEqual([{ fact_id: 'dev-1', tool_name: 'Read' }, { fact_id: 'dev-2', tool_name: 'Bash' }, { fact_id: 'dev-7', tool_name: 'run_terminal_command' }]);
    closeTurn(db, 'turn', '2026-11-28T10:00:05.000Z', 'idle');
    expect(JSON.stringify(top(db, { dimension: 'tool' }))).not.toMatch(/Users|secret|private/);
    db.close();
  });

  it('the tracking step itself is safe on that database: it runs again, copies the names, and drops nothing', () => {
    const db = developmentDatabase();
    // Forget both step records: each step runs again on a database that has the column.
    db.prepare('DELETE FROM schema_migrations WHERE id = ?').run(TRACKING_STEP);
    expect(() => initSchema(db)).not.toThrow();
    expect(columns(db, 'usage_facts')).toContain('tool_name');
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(2);
    // A name that the side table already holds is not replaced by the value of the old column.
    db.prepare("UPDATE usage_facts SET tool_name='Other' WHERE id='dev-1'").run();
    db.prepare('DELETE FROM schema_migrations WHERE id IN (?, ?)').run(TRACKING_STEP, TOOLS_STEP);
    expect(() => initSchema(db)).not.toThrow();
    expect(toolFacts(db)[0]).toEqual({ event_id: 'toolu_1', tool_name: 'Read' });
    expect(count(db, 'SELECT COUNT(*) AS n FROM usage_fact_tools')).toBe(2);
    db.close();
  });
});

describe('the name of a tool is optional: a fault of the side table never loses the fact', () => {
  it('writes the tool fact and closes the turn when the name row cannot be written', () => {
    const db = new Database(':memory:');
    initSchema(db);
    openTurn(db, { id: 'turn-1', terminalId: 't', projectId: 'p', provider: 'claude-code', model: 'opus', role: '', startedAt: at, transport: 'structured', sessionId: 's' });
    db.exec('DROP TABLE usage_fact_tools'); // a state that no schema step leaves: the name must still be optional
    const fact: Measurement = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5-5', source: 'structured', eventId: 'toolu_1', kind: 'tool', toolCalls: 1, toolName: 'Bash' };
    expect(() => recordMeasurement(db, 'turn-1', ctx, fact)).not.toThrow();
    expect(count(db, "SELECT COUNT(*) AS n FROM usage_facts WHERE kind='tool'")).toBe(1);
    closeTurn(db, 'turn-1', '2026-11-28T10:00:30.000Z', 'idle');
    expect(db.prepare("SELECT tool_calls, outcome FROM usage_turns WHERE id='turn-1'").get()).toEqual({ tool_calls: 1, outcome: 'idle' });
  });
});

describe('top by thread and by project read the turns in the plan they had before the surface column', () => {
  it('does not move to the surface index (a tie keeps the order it had)', () => {
    const db = new Database(':memory:');
    initSchema(db);
    const plans: string[] = [];
    const prepare = db.prepare.bind(db);
    // Record the plan of each statement that `top` prepares.
    (db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      if (/FROM usage_turns u/.test(sql)) plans.push((prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split('?').length - 1).fill('x')) as { detail: string }[]).map((r) => r.detail).join(' | '));
      return prepare(sql);
    };
    top(db, { dimension: 'thread' });
    top(db, { dimension: 'project' });
    expect(plans).toHaveLength(2);
    for (const plan of plans) expect(plan).not.toContain('idx_usage_turns_surface');
  });
});
