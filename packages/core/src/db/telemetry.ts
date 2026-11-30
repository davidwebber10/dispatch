import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

export type Coverage = 'reported' | 'partial' | 'missing' | 'unsupported';
export interface Tokens { input: number; output: number; cacheRead: number; cacheCreate: number }
export interface Measurement extends Tokens {
  eventId?: string;
  model: string;
  sessionId?: string;
  source: 'structured' | 'pty' | 'runner';
  coverage?: Coverage;
  /**
   * `compaction`: the harness summarized the context of the thread. It is an event, not usage:
   * it is not a message, it holds no tokens for a turn, and `usage_measurements` leaves it out.
   */
  kind?: 'usage' | 'tool' | 'cost' | 'compaction';
  toolCalls?: number;
  /**
   * The NAME of the tool of a `tool` measurement (an MCP tool as `mcp__server__tool`). Never its
   * input or output. A writer passes it through `toolNameOf`; `recordMeasurement` does it again.
   */
  toolName?: string;
  reportedCostUsd?: number | null;
  /** Cumulative counters are checkpointed atomically with their derived facts. */
  counter?: { key: string; totals: Tokens; baselineOnly?: boolean; initialIsDelta?: boolean; final?: boolean; unit?: 'tokens' | 'usd' };
}

/**
 * What analytics keeps as the NAME of a tool, or null: the value is stored as no name.
 *
 * A name starts with a letter and holds letters, digits and `_ . : -` only, 128 characters at
 * most: `Bash`, `apply_patch`, `mcp__server__tool`. It has no space, no slash and no quote, so
 * it cannot be a command line, a path or a sentence. Grok and OpenCode (ACP) send some tool
 * frames with no tool name; the chat then shows the ACP `title` (structured/grok-translate.ts),
 * and a real title is `echo dispatch-probe-ok` or `Read /Users/me/private/notes.md`. A plugin key
 * with `read:analytics` reads the stored names (`top?dimension=tool`), so free text must never be
 * stored as one. The fact of the call and its count stay.
 *
 * EVERY writer of a tool name uses this: analytics/normalize.ts, analytics/pty-claude.ts, the
 * copy in initFactTools, and recordMeasurement itself as the last line of defence.
 */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
/** Codex names a tool-server (MCP) call `mcp:<server>/<tool>` (structured/codex-translate.ts). */
const CODEX_MCP = /^mcp:([A-Za-z0-9][A-Za-z0-9_.-]{0,59})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,59})$/;
export function toolNameOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // One tool is one name in every harness: the Codex form becomes the form that Claude uses.
  const codex = CODEX_MCP.exec(value);
  const name = codex ? `mcp__${codex[1]}__${codex[2]}` : value;
  return TOOL_NAME.test(name) ? name : null;
}

export function initTelemetrySchema(db: Database.Database): void {
  db.transaction(() => {
    const cols = new Set((db.pragma('table_info(usage_turns)') as { name: string }[]).map((c) => c.name));
    for (const [name, definition] of Object.entries({
      telemetry_version: 'INTEGER NOT NULL DEFAULT 0',
      coverage: "TEXT NOT NULL DEFAULT 'missing'",
      transport: "TEXT NOT NULL DEFAULT 'legacy'",
      external_session_id: "TEXT NOT NULL DEFAULT ''",
      native_turn_id: 'TEXT',
      duration_ms: 'REAL',
      reported_cost_usd: 'REAL',
    })) if (!cols.has(name)) db.exec(`ALTER TABLE usage_turns ADD COLUMN ${name} ${definition}`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS usage_facts (
        id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES usage_turns(id) ON DELETE CASCADE,
        terminal_id TEXT NOT NULL, provider TEXT NOT NULL, external_session_id TEXT NOT NULL,
        event_id TEXT NOT NULL, kind TEXT NOT NULL, model TEXT NOT NULL,
        source TEXT NOT NULL, parser_version INTEGER NOT NULL DEFAULT 1,
        coverage TEXT NOT NULL, observed_at TEXT NOT NULL,
        input_tokens INTEGER NOT NULL CHECK(input_tokens >= 0),
        output_tokens INTEGER NOT NULL CHECK(output_tokens >= 0),
        cache_read_tokens INTEGER NOT NULL CHECK(cache_read_tokens >= 0),
        cache_create_tokens INTEGER NOT NULL CHECK(cache_create_tokens >= 0),
        tool_calls INTEGER NOT NULL DEFAULT 0, reported_cost_usd REAL,
        UNIQUE(terminal_id, provider, external_session_id, event_id, kind)
      );
      CREATE INDEX IF NOT EXISTS usage_facts_turn ON usage_facts(turn_id);
      CREATE TABLE IF NOT EXISTS usage_checkpoints (
        terminal_id TEXT NOT NULL, provider TEXT NOT NULL, external_session_id TEXT NOT NULL,
        counter_key TEXT NOT NULL, totals TEXT NOT NULL, revision INTEGER NOT NULL,
        PRIMARY KEY(terminal_id, provider, external_session_id, counter_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS usage_one_open_turn ON usage_turns(terminal_id)
        WHERE ended_at IS NULL AND telemetry_version = 1;
      CREATE TABLE IF NOT EXISTS thread_lifecycle (
        terminal_id TEXT PRIMARY KEY, external_session_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL, source TEXT NOT NULL, observed_at TEXT NOT NULL,
        native_turn_id TEXT
      );
      CREATE VIEW IF NOT EXISTS usage_measurements AS
        SELECT t.id AS turn_id, t.terminal_id, t.project_id, t.provider, f.model,
          t.started_at, t.ended_at, t.outcome, f.input_tokens, f.output_tokens,
          f.cache_read_tokens, f.cache_create_tokens, f.reported_cost_usd,
          f.coverage, f.source
        FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
        WHERE f.kind = 'usage' OR f.kind = 'cost'
        UNION ALL
        SELECT id, terminal_id, project_id, provider, model, started_at, ended_at, outcome,
          input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
          CASE WHEN cost_usd > 0 THEN cost_usd ELSE NULL END,
          CASE WHEN messages > 0 THEN 'partial' ELSE 'missing' END, 'legacy'
        FROM usage_turns WHERE telemetry_version = 0;
    `);
  })();
}

/**
 * The tracking columns (2026-11-28). Guarded: safe on a fresh database, on an old one, and on
 * one that already has them.
 *  - `usage_turns.surface`: what made the turn. `thread` (the default, and every row from
 *    before this step), `scheduled`, `chat`, `voice`, `assist`.
 *  - `usage_turns.effort`, `account_id`: '' when not known or not pinned.
 *  - `usage_turns.fast`: NULL = not known, 0 = standard speed, 1 = fast mode.
 *  - `usage_fact_tools` (initFactTools): the NAME of the tool of a `tool` fact, in a side table.
 * The step adds NO column to `usage_facts`: see initFactTools.
 * The measurement view is made again so that it names the surface of the turn. It still
 * selects only `usage` and `cost` facts, and it keeps each column that it had, by name.
 */
export function initTrackingSchema(db: Database.Database): void {
  const add = (table: string, definitions: Record<string, string>) => {
    const cols = new Set((db.pragma(`table_info(${table})`) as { name: string }[]).map((c) => c.name));
    for (const [name, definition] of Object.entries(definitions)) if (!cols.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  };
  add('usage_turns', {
    surface: "TEXT NOT NULL DEFAULT 'thread'",
    effort: "TEXT NOT NULL DEFAULT ''",
    account_id: "TEXT NOT NULL DEFAULT ''",
    fast: 'INTEGER',
  });
  initFactTools(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_usage_turns_surface ON usage_turns(surface, started_at);
    DROP VIEW IF EXISTS usage_measurements;
    CREATE VIEW usage_measurements AS
      SELECT t.id AS turn_id, t.terminal_id, t.project_id, t.provider, f.model,
        t.started_at, t.ended_at, t.outcome, f.input_tokens, f.output_tokens,
        f.cache_read_tokens, f.cache_create_tokens, f.reported_cost_usd,
        f.coverage, f.source, t.surface AS surface
      FROM usage_facts f JOIN usage_turns t ON t.id = f.turn_id
      WHERE f.kind = 'usage' OR f.kind = 'cost'
      UNION ALL
      SELECT id, terminal_id, project_id, provider, model, started_at, ended_at, outcome,
        input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
        CASE WHEN cost_usd > 0 THEN cost_usd ELSE NULL END,
        CASE WHEN messages > 0 THEN 'partial' ELSE 'missing' END, 'legacy', surface
      FROM usage_turns WHERE telemetry_version = 0;
  `);
}

/**
 * The NAME of the tool of a `tool` fact: one row for each tool fact that has a name.
 *
 * It is a side table, and NOT a column of `usage_facts`, for a move back to an older release.
 * Releases 4.15.0 and 4.16.0 write a fact with a positional statement of 18 values
 * (`INSERT INTO usage_facts VALUES (?, ...)`). With a 19th column that statement fails on a
 * database that this code migrated: a Pretty thread then loses all its usage, and a terminal
 * Claude thread stays "working", because the failed insert rolls back its turn end. An older
 * release does not know this table, and its statements work as before. The row of a fact goes
 * with the fact (ON DELETE CASCADE), also when an older release deletes the fact.
 *
 * Guarded: safe on a fresh database, on an old one, and on one that already has the table.
 * It runs in the step `usage-tracking-surfaces`, and again in the step `usage-fact-tools` for
 * a development database that ran an earlier form of the first step. That form added the column
 * `usage_facts.tool_name`. The column stays (nothing here drops it), no code writes it or reads
 * it, and the names that it holds are copied to the side table. A name that the side table
 * already has is kept. A value of the column that is not a name (`toolNameOf`) is not copied.
 */
export function initFactTools(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS usage_fact_tools (
      fact_id TEXT PRIMARY KEY REFERENCES usage_facts(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS usage_fact_tools_name ON usage_fact_tools(tool_name);
  `);
  const legacyColumn = (db.pragma('table_info(usage_facts)') as { name: string }[]).some((c) => c.name === 'tool_name');
  if (!legacyColumn) return;
  const keep = db.prepare('INSERT INTO usage_fact_tools (fact_id, tool_name) VALUES (?, ?) ON CONFLICT(fact_id) DO NOTHING');
  const rows = db.prepare("SELECT id, tool_name AS name FROM usage_facts WHERE kind='tool' AND tool_name IS NOT NULL").all() as { id: string; name: unknown }[];
  for (const row of rows) {
    const name = toolNameOf(row.name);
    if (name) keep.run(row.id, name);
  }
}

/**
 * The index that analytics/queries.ts summary() reads the facts through (2026-11-28).
 *
 * It starts with the turn, the kind and the model: the facts of one turn come out in the order
 * of the groups of the summary, so SQLite adds them up with no sort. It also holds each figure
 * that the summary reads, so the summary reads no row of the table. It holds no tool fact: the
 * summary reads none, and the tool facts are a large part of the ledger.
 * SQLite uses a partial index only for a query that says `kind != 'tool'` in these words.
 *
 * Guarded: safe on a fresh database, on one with rows, and on one that already has the index.
 */
export const SUMMARY_INDEX = 'usage_facts_summary';
export function initSummaryIndex(db: Database.Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS ${SUMMARY_INDEX} ON usage_facts(turn_id, kind, model,
    input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, reported_cost_usd) WHERE kind != 'tool'`);
}

/**
 * The index that the count of tool calls by name walks (analytics/queries.ts top(), dimension
 * `tool`; the Overview view asks for it on each refresh).
 *
 * It holds the turn and the id of each tool fact, and nothing of any other fact. The count goes
 * from the turns of its range to the tool facts of each turn with no read of a fact row, and then
 * to the name of each fact in `usage_fact_tools`. Without it the count reads each row of the facts
 * table: 19 ms for all time on a ledger of 63,000 facts, and 11 ms with it.
 * SQLite uses a partial index only for a query that says `kind = 'tool'` in these words.
 *
 * It is an index: it adds no column to `usage_facts` (see initFactTools for the reason).
 * Guarded: safe on a fresh database, on one with rows, and on one that already has the index.
 */
export const TOOL_TURN_INDEX = 'usage_facts_tool_turn';
export function initToolTurnIndex(db: Database.Database): void {
  db.exec(`CREATE INDEX IF NOT EXISTS ${TOOL_TURN_INDEX} ON usage_facts(turn_id, id) WHERE kind = 'tool'`);
}

const valid = (v: number) => Number.isFinite(v) && v >= 0;
const keys = ['input', 'output', 'cacheRead', 'cacheCreate'] as const;

/** Facts are authoritative. Turn totals are a transactionally maintained compatibility projection. */
export function recordMeasurement(db: Database.Database, turnId: string | null, context: {
  terminalId: string; provider: string; sessionId: string; now: string;
  /**
   * Allow a fact on a CLOSED turn. Only for a measurement that the provider wrote after the
   * turn end and that belongs to that turn (the PTY late sweep, analytics/pty-capture.ts; a
   * compaction between turns, analytics/recorder.ts).
   * The dedupe is the same, and the turn projection is refreshed.
   */
  late?: boolean;
}, measurement: Measurement): boolean {
  return db.transaction(() => {
    if (keys.some((key) => !valid(measurement[key]))) throw new Error('Invalid token measurement');
    if (measurement.reportedCostUsd != null && !valid(measurement.reportedCostUsd)) throw new Error('Invalid reported cost');
    if (turnId) {
      const turn = db.prepare('SELECT ended_at FROM usage_turns WHERE id=?').get(turnId) as { ended_at: string | null } | undefined;
      if (!turn || (turn.ended_at !== null && !context.late)) return false;
    }
    let m = { ...measurement };
    const session = m.sessionId || context.sessionId;
    if (m.counter) {
      if (keys.some((key) => !valid(m.counter!.totals[key]))) throw new Error('Invalid cumulative counter');
      const args = [context.terminalId, context.provider, session, m.counter.key];
      const prior = db.prepare('SELECT totals, revision FROM usage_checkpoints WHERE terminal_id=? AND provider=? AND external_session_id=? AND counter_key=?')
        .get(...args) as { totals: string; revision: number } | undefined;
      const totals = m.counter.totals;
      const previous = prior ? JSON.parse(prior.totals) as Tokens : null;
      const reset = previous && keys.some((key) => totals[key] < previous[key]);
      const unchanged = previous && keys.every((key) => totals[key] === previous[key]);
      if (unchanged && (!m.counter.final || !turnId)) return false;
      const revision = unchanged ? prior!.revision : (prior?.revision ?? 0) + 1;
      db.prepare(`INSERT INTO usage_checkpoints VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(terminal_id, provider, external_session_id, counter_key)
        DO UPDATE SET totals=excluded.totals, revision=excluded.revision`).run(...args, JSON.stringify(totals), revision);
      if (m.counter.baselineOnly || !turnId) return false;
      if (reset) {
        db.prepare("UPDATE usage_turns SET coverage='partial' WHERE id=?").run(turnId);
        return false;
      }
      if (previous) for (const key of keys) m[key] = totals[key] - previous[key];
      else if (!m.counter.initialIsDelta) m.coverage = 'partial'; // only the adapter's observed last call is attributable
      if (m.counter.unit === 'usd') {
        m.reportedCostUsd = previous ? m.input : measurement.reportedCostUsd;
        m.input = 0; m.output = 0; m.cacheRead = 0; m.cacheCreate = 0;
      }
      m.eventId = unchanged ? `${m.counter.key}:zero:${turnId}` : `${m.counter.key}:${revision}`;
    }
    if (!turnId) return false;
    const turn = db.prepare('SELECT ended_at FROM usage_turns WHERE id=?').get(turnId) as { ended_at: string | null } | undefined;
    if (!turn || (turn.ended_at !== null && !context.late)) return false;
    const eventId = m.eventId || randomUUID();
    const kind = m.kind ?? 'usage';
    const prior = db.prepare(`SELECT id, turn_id FROM usage_facts WHERE terminal_id=? AND provider=? AND external_session_id=? AND event_id=? AND kind=?`)
      .get(context.terminalId, context.provider, session, eventId, kind) as { id: string; turn_id: string } | undefined;
    // A replay from a previous turn belongs to that turn, never to the current one.
    if (prior && prior.turn_id !== turnId) return false;
    // The columns are named: the statement writes the 18 columns of the fact and no other one.
    const factId = prior?.id ?? randomUUID();
    db.prepare(`INSERT INTO usage_facts (id, turn_id, terminal_id, provider, external_session_id, event_id, kind, model,
        source, parser_version, coverage, observed_at, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens,
        tool_calls, reported_cost_usd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(terminal_id, provider, external_session_id, event_id, kind) DO UPDATE SET
        input_tokens=MAX(input_tokens,excluded.input_tokens), output_tokens=MAX(output_tokens,excluded.output_tokens),
        cache_read_tokens=MAX(cache_read_tokens,excluded.cache_read_tokens), cache_create_tokens=MAX(cache_create_tokens,excluded.cache_create_tokens),
        tool_calls=MAX(tool_calls,excluded.tool_calls), reported_cost_usd=COALESCE(excluded.reported_cost_usd,reported_cost_usd)
    `).run(factId, turnId, context.terminalId, context.provider, session, eventId, kind, m.model,
      m.source, m.coverage ?? (m.eventId ? 'reported' : 'partial'), context.now,
      m.input, m.output, m.cacheRead, m.cacheCreate, m.toolCalls ?? 0, m.reportedCostUsd ?? null);
    // The name of the tool, in the same transaction as its fact. A fact that was first seen with
    // no name gets the name that arrives later; a name that is there is never changed.
    // `toolNameOf` again, for a writer that did not use it: free text is never stored as a name.
    const toolName = kind === 'tool' ? toolNameOf(m.toolName) : null;
    // The name is optional. A fault of the side table must never roll back the fact: for a
    // terminal thread that would also roll back the end of its turn.
    if (toolName) {
      try { db.prepare('INSERT INTO usage_fact_tools (fact_id, tool_name) VALUES (?, ?) ON CONFLICT(fact_id) DO NOTHING').run(factId, toolName); }
      catch (err) { console.warn('Tool name not stored:', err instanceof Error ? err.message : String(err)); }
    }
    refreshTurn(db, turnId);
    return true;
  })();
}

/** A compaction fact is an event: it never adds tokens, tool calls, a message or partial coverage to its turn. */
export function refreshTurn(db: Database.Database, turnId: string): void {
  db.prepare(`UPDATE usage_turns SET
    input_tokens=(SELECT COALESCE(SUM(input_tokens),0) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    output_tokens=(SELECT COALESCE(SUM(output_tokens),0) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    cache_read_tokens=(SELECT COALESCE(SUM(cache_read_tokens),0) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    cache_create_tokens=(SELECT COALESCE(SUM(cache_create_tokens),0) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    tool_calls=(SELECT COALESCE(SUM(tool_calls),0) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    messages=(SELECT COUNT(*) FROM usage_facts WHERE turn_id=? AND kind='usage'),
    reported_cost_usd=(SELECT SUM(reported_cost_usd) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),
    cost_usd=COALESCE((SELECT SUM(reported_cost_usd) FROM usage_facts WHERE turn_id=? AND kind!='compaction'),0),
    coverage=CASE WHEN coverage='partial' OR EXISTS(SELECT 1 FROM usage_facts WHERE turn_id=? AND coverage='partial' AND kind!='compaction') THEN 'partial'
      WHEN EXISTS(SELECT 1 FROM usage_facts WHERE turn_id=? AND kind='usage') THEN 'reported' ELSE coverage END
    WHERE id=?`).run(...Array(11).fill(turnId));
}
