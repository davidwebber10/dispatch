import type Database from 'better-sqlite3';

export interface TurnRow {
  id: string;
  terminal_id: string;
  project_id: string;
  provider: string;
  model: string;
  role: string;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_create_tokens: number;
  messages: number;
  tool_calls: number;
  backfilled: number;
  /** Provider-reported per-turn dollars (OpenCode's ACP cost delta). 0 = none reported. */
  cost_usd: number;
  native_turn_id?: string | null;
  external_session_id?: string;
  telemetry_version?: number;
}

/**
 * What made a turn. `thread`: a turn of a thread. `scheduled`: a run of a schedule (the runner).
 * `chat`: Chat's own turn or memory summary. `memory`: a Chat turn that a memory question started (the
 * Memory view's "Ask your memory"). `voice`: a voice session. `assist`: a plugin model call.
 * Only `thread` and `scheduled` rows have a real thread behind `terminal_id`.
 */
export const SURFACES = ['thread', 'scheduled', 'chat', 'memory', 'voice', 'assist'] as const;
export type Surface = typeof SURFACES[number];
/** The surfaces whose `terminal_id` is a real thread. A reader that means "threads" uses this. */
export const THREAD_SURFACES: readonly Surface[] = ['thread', 'scheduled'];
/** THREAD_SURFACES as an SQL list: `('thread','scheduled')`. Fixed text, never a value from a request. */
export const THREAD_SURFACES_SQL = `(${THREAD_SURFACES.map((surface) => `'${surface}'`).join(',')})`;

export interface OpenTurnInput {
  id: string;
  terminalId: string;
  projectId: string;
  provider: string;
  model: string;
  role: string;
  startedAt: string;
  transport?: 'structured' | 'pty' | 'runner';
  sessionId?: string;
  coverage?: import('./telemetry.js').Coverage;
  /** Default `thread`. */
  surface?: Surface;
  /** The reasoning effort the thread was set to; '' when none was picked. */
  effort?: string;
  /** The account the thread is pinned to (`config.accountId`); '' when it runs on the default account. */
  accountId?: string;
}

/** The effort and the pinned account of a thread config, as the ledger stores them ('' = not set). */
export function turnSettings(config: Record<string, unknown>): { effort: string; accountId: string } {
  const text = (v: unknown) => (typeof v === 'string' ? v : '');
  return { effort: text(config.effort), accountId: text(config.accountId) };
}

export interface UsageDelta {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreate: number;
  messages: number;
  toolCalls: number;
}

export interface ClosedTurnInput extends OpenTurnInput, UsageDelta {
  endedAt: string;
  outcome: string;
  backfilled: boolean;
  costUsd?: number;
}

export function openTurn(db: Database.Database, input: OpenTurnInput): void {
  db.prepare(`
    INSERT INTO usage_turns (id, terminal_id, project_id, provider, model, role, started_at, surface, effort, account_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(input.id, input.terminalId, input.projectId, input.provider, input.model, input.role, input.startedAt,
    input.surface ?? 'thread', input.effort ?? '', input.accountId ?? '');
  if (input.transport) db.prepare(`UPDATE usage_turns SET telemetry_version=1, transport=?, external_session_id=?, coverage=? WHERE id=?`)
    .run(input.transport, input.sessionId ?? '', input.coverage ?? 'missing', input.id);
}

/** The newest still-open turn for a terminal, or null. */
export function findOpenTurn(db: Database.Database, terminalId: string): TurnRow | null {
  const result = db.prepare(`
    SELECT * FROM usage_turns
    WHERE terminal_id = ? AND ended_at IS NULL
    ORDER BY started_at DESC LIMIT 1
  `).get(terminalId) as TurnRow | undefined;
  return result ?? null;
}

/**
 * Add a frame's usage to an open turn. Deliberately additive SQL rather than a
 * read-modify-write in JS: the recorder writes through on every frame, so a
 * daemon restart mid-turn loses nothing, and there is no in-memory counter that
 * could drift from the row.
 */
export function addUsage(db: Database.Database, turnId: string, d: UsageDelta): void {
  db.prepare(`
    UPDATE usage_turns SET
      input_tokens        = input_tokens        + ?,
      output_tokens       = output_tokens       + ?,
      cache_read_tokens   = cache_read_tokens   + ?,
      cache_create_tokens = cache_create_tokens + ?,
      messages            = messages            + ?,
      tool_calls          = tool_calls          + ?
    WHERE id = ?
  `).run(d.input, d.output, d.cacheRead, d.cacheCreate, d.messages, d.toolCalls, turnId);
}

/**
 * Set the model a frame reported on its turn. Unconditional, and deliberately so.
 *
 * The turn OPENS with `terminal.config.model`, which for a Claude thread is a
 * bare CLI tier alias — 'sonnet', 'opus', 'haiku', 'fable' (overseer/prompts.ts
 * MODEL_FOR_TYPE) — not a model id. The frame carries the authoritative full id
 * ('claude-sonnet-5'), so the frame wins. A fill-only variant would pin the alias
 * forever: the same model would split every by-model chart across two keys, and
 * pricing.ts (still consulted by the state route's cost chip) could not price it.
 *
 * Callers must only call this when the frame actually named a model.
 */
export function setModel(db: Database.Database, turnId: string, model: string): void {
  db.prepare(`UPDATE usage_turns SET model = ? WHERE id = ?`).run(model, turnId);
}

/**
 * Add a provider-reported per-turn cost to an open turn. Additive for the same
 * reason addUsage is: write-through, no in-memory counter to drift. Callers must
 * only pass translator-owned PER-TURN deltas — a session-cumulative figure
 * (Claude's result footer) summed per turn would multiply the real number.
 */
export function addCost(db: Database.Database, turnId: string, usd: number): void {
  db.prepare(`UPDATE usage_turns SET cost_usd = cost_usd + ? WHERE id = ?`).run(usd, turnId);
}

export function closeTurn(db: Database.Database, turnId: string, at: string, outcome: string): void {
  db.prepare(`UPDATE usage_turns SET ended_at = ?, outcome = ?, duration_ms = CASE WHEN telemetry_version=1 THEN MAX(0,(julianday(?) - julianday(started_at))*86400000) ELSE duration_ms END WHERE id = ? AND ended_at IS NULL`)
    .run(at, outcome, at, turnId);
}

export function insertClosed(db: Database.Database, r: ClosedTurnInput): void {
  db.prepare(`
    INSERT INTO usage_turns (
      id, terminal_id, project_id, provider, model, role, started_at, ended_at, outcome,
      input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, messages, tool_calls, backfilled, cost_usd
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    r.id, r.terminalId, r.projectId, r.provider, r.model, r.role, r.startedAt, r.endedAt, r.outcome,
    r.input, r.output, r.cacheRead, r.cacheCreate, r.messages, r.toolCalls, r.backfilled ? 1 : 0, r.costUsd ?? 0,
  );
}

/**
 * Remove rows the removed history importer once wrote. Called from the boot
 * path (server.ts bootAnalytics): the import feature is gone by decision —
 * analytics is live recording only — and an install that used the old Import
 * button would otherwise mix message-grain rows into its turn counts forever.
 */
export function deleteBackfilled(db: Database.Database): number {
  return db.prepare(`DELETE FROM usage_turns WHERE backfilled = 1`).run().changes;
}
