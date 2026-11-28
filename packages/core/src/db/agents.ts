import type Database from 'better-sqlite3';

export type AgentProvider = 'claude-code' | 'codex';
export type ScheduleKind = 'one-shot' | 'recurring';
export type AgentRunStatus =
  | 'queued'
  | 'starting'
  | 'working'
  | 'needs_input'
  | 'idle'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface AgentScheduleRow {
  id: string;
  project_id: string;
  name: string;
  provider: AgentProvider;
  working_dir: string;
  prompt: string;
  schedule_kind: ScheduleKind;
  run_at: string | null;
  recurrence_rule: string | null;
  timezone: string;
  enabled: number;
  next_run_at: string | null;
  default_terminal_label: string | null;
  role_name: string | null;
  consecutive_failures: number;
  /** Who created it (JSON from auth/creator.ts); null for a row from before the record existed. */
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentRunRow {
  id: string;
  schedule_id: string;
  project_id: string;
  terminal_id: string | null;
  provider: AgentProvider;
  prompt_snapshot: string;
  status: AgentRunStatus;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  external_session_id: string | null;
  last_opened_at: string | null;
  unread_since: string | null;
  cost_usd: number | null;
  total_tokens: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  model: string | null;
  num_turns: number | null;
  result_text: string | null;
  transcript_path: string | null;
  exit_code: number | null;
  attempt: number;
  created_at: string;
  updated_at: string;
}

export interface CreateScheduleInput {
  id: string;
  projectId: string;
  name: string;
  provider: AgentProvider;
  workingDir: string;
  prompt: string;
  scheduleKind: ScheduleKind;
  runAt: string | null;
  recurrenceRule: string | null;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  defaultTerminalLabel: string | null;
  /** Role this schedule was materialized from (role.md name); null = an ordinary, ad-hoc schedule. */
  roleName?: string | null;
  /** Encoded creator (auth/creator.ts). Set by the server, never read from a request body. */
  createdBy?: string | null;
}

export interface CreateRunInput {
  id: string;
  scheduleId: string;
  projectId: string;
  terminalId: string | null;
  provider: AgentProvider;
  promptSnapshot: string;
  status: AgentRunStatus;
  error: string | null;
  externalSessionId: string | null;
  /** Attempt number within a fire; defaults to 1. A retry (per the once-per-fire rule) passes 2. */
  attempt?: number;
}

const nowIso = () => new Date().toISOString();

function pick<T, K extends keyof T>(fields: Partial<T>, key: K, fallback: T[K]): T[K] {
  return Object.prototype.hasOwnProperty.call(fields, key) ? fields[key] as T[K] : fallback;
}

export function createSchedule(db: Database.Database, input: CreateScheduleInput): AgentScheduleRow {
  const now = nowIso();
  db.prepare(`
    INSERT INTO agent_schedules (
      id, project_id, name, provider, working_dir, prompt, schedule_kind,
      run_at, recurrence_rule, timezone, enabled, next_run_at,
      default_terminal_label, role_name, created_by, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    input.id,
    input.projectId,
    input.name,
    input.provider,
    input.workingDir,
    input.prompt,
    input.scheduleKind,
    input.runAt,
    input.recurrenceRule,
    input.timezone,
    input.enabled ? 1 : 0,
    input.nextRunAt,
    input.defaultTerminalLabel,
    input.roleName ?? null,
    input.createdBy ?? null,
    now,
    now,
  );
  return getSchedule(db, input.id)!;
}

export function getSchedule(db: Database.Database, id: string): AgentScheduleRow | null {
  return (db.prepare('SELECT * FROM agent_schedules WHERE id = ?').get(id) as AgentScheduleRow | undefined) ?? null;
}

/** Look up the schedule materialized from a given role.md definition (role_name), if one exists. */
export function getScheduleByRoleName(db: Database.Database, roleName: string): AgentScheduleRow | undefined {
  return db.prepare('SELECT * FROM agent_schedules WHERE role_name = ?').get(roleName) as AgentScheduleRow | undefined;
}

/** Record who created (or re-enabled) a schedule. */
export function setCreatedBy(db: Database.Database, scheduleId: string, createdBy: string | null): void {
  db.prepare('UPDATE agent_schedules SET created_by = ? WHERE id = ?').run(createdBy, scheduleId);
}

/** Set the schedule's consecutive-failed-fires counter (used by the 2-consecutive-failures auto-disable rule). */
export function setConsecutiveFailures(db: Database.Database, scheduleId: string, n: number): void {
  db.prepare('UPDATE agent_schedules SET consecutive_failures = ?, updated_at = ? WHERE id = ?').run(n, nowIso(), scheduleId);
}

export function listSchedules(db: Database.Database, filter: { projectId?: string } = {}): AgentScheduleRow[] {
  if (filter.projectId) {
    return db.prepare('SELECT * FROM agent_schedules WHERE project_id = ? ORDER BY name ASC')
      .all(filter.projectId) as AgentScheduleRow[];
  }
  return db.prepare('SELECT * FROM agent_schedules ORDER BY project_id ASC, name ASC').all() as AgentScheduleRow[];
}

export function updateSchedule(
  db: Database.Database,
  id: string,
  fields: Partial<Omit<CreateScheduleInput, 'id'>>,
): AgentScheduleRow | null {
  const current = getSchedule(db, id);
  if (!current) return null;

  db.prepare(`
    UPDATE agent_schedules SET
      project_id = ?, name = ?, provider = ?, working_dir = ?, prompt = ?,
      schedule_kind = ?, run_at = ?, recurrence_rule = ?, timezone = ?,
      enabled = ?, next_run_at = ?, default_terminal_label = ?, updated_at = ?
    WHERE id = ?
  `).run(
    pick(fields, 'projectId', current.project_id),
    pick(fields, 'name', current.name),
    pick(fields, 'provider', current.provider),
    pick(fields, 'workingDir', current.working_dir),
    pick(fields, 'prompt', current.prompt),
    pick(fields, 'scheduleKind', current.schedule_kind),
    pick(fields, 'runAt', current.run_at),
    pick(fields, 'recurrenceRule', current.recurrence_rule),
    pick(fields, 'timezone', current.timezone),
    fields.enabled === undefined ? current.enabled : (fields.enabled ? 1 : 0),
    pick(fields, 'nextRunAt', current.next_run_at),
    pick(fields, 'defaultTerminalLabel', current.default_terminal_label),
    nowIso(),
    id,
  );
  return getSchedule(db, id);
}

export function deleteSchedule(db: Database.Database, id: string): void {
  // agent_runs has a FK to agent_schedules, so clear the run history first.
  db.transaction(() => {
    db.prepare('DELETE FROM agent_runs WHERE schedule_id = ?').run(id);
    db.prepare('DELETE FROM agent_schedules WHERE id = ?').run(id);
  })();
}

export function listDueSchedules(db: Database.Database, now: string): AgentScheduleRow[] {
  return db.prepare(`
    SELECT * FROM agent_schedules
    WHERE enabled = 1
      AND next_run_at IS NOT NULL
      AND next_run_at <= ?
      AND id NOT IN (
        SELECT schedule_id FROM agent_runs WHERE status IN ('queued', 'starting', 'working', 'needs_input')
      )
    ORDER BY next_run_at ASC
  `).all(now) as AgentScheduleRow[];
}

export function createRun(db: Database.Database, input: CreateRunInput): AgentRunRow {
  const now = nowIso();
  db.prepare(`
    INSERT INTO agent_runs (
      id, schedule_id, project_id, terminal_id, provider, prompt_snapshot,
      status, started_at, completed_at, error, external_session_id,
      last_opened_at, unread_since, attempt, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, ?, ?, ?)
  `).run(
    input.id,
    input.scheduleId,
    input.projectId,
    input.terminalId,
    input.provider,
    input.promptSnapshot,
    input.status,
    input.error,
    input.externalSessionId,
    input.attempt ?? 1,
    now,
    now,
  );
  return getRun(db, input.id)!;
}

export function getRun(db: Database.Database, id: string): AgentRunRow | null {
  return (db.prepare('SELECT * FROM agent_runs WHERE id = ?').get(id) as AgentRunRow | undefined) ?? null;
}

export function listRuns(
  db: Database.Database,
  filter: { projectId?: string; scheduleId?: string } = {},
): AgentRunRow[] {
  if (filter.scheduleId) {
    return db.prepare('SELECT * FROM agent_runs WHERE schedule_id = ? ORDER BY created_at DESC')
      .all(filter.scheduleId) as AgentRunRow[];
  }
  if (filter.projectId) {
    return db.prepare('SELECT * FROM agent_runs WHERE project_id = ? ORDER BY created_at DESC')
      .all(filter.projectId) as AgentRunRow[];
  }
  return db.prepare('SELECT * FROM agent_runs ORDER BY created_at DESC').all() as AgentRunRow[];
}

export interface AgentOverviewRow {
  schedule_id: string;
  project_id: string;
  project_name: string | null;
  name: string;
  provider: string;
  enabled: number;
  next_run_at: string | null;
  spend_usd: number;
  run_count: number;
  last_run_at: string | null;
  active_runs: number;
  schedule_kind: ScheduleKind;
  recurrence_rule: string | null;
  consecutive_failures: number;
  created_at: string;
  /** The newest run's status and model (null with no run), for the Automations list's filters. */
  last_run_status: AgentRunStatus | null;
  last_run_model: string | null;
}

/**
 * Per-agent rollup of spend + activity across every run, joined to the agent's
 * project. One row per schedule (even with zero runs). Spend is the all-time sum
 * of cost_usd; active_runs > 0 means the agent is currently running.
 */
export function agentOverview(db: Database.Database): AgentOverviewRow[] {
  return db.prepare(`
    SELECT
      s.id          AS schedule_id,
      s.project_id  AS project_id,
      p.name        AS project_name,
      s.name        AS name,
      s.provider    AS provider,
      s.enabled     AS enabled,
      s.next_run_at AS next_run_at,
      s.schedule_kind AS schedule_kind,
      s.recurrence_rule AS recurrence_rule,
      s.consecutive_failures AS consecutive_failures,
      s.created_at  AS created_at,
      (SELECT lr.status FROM agent_runs lr WHERE lr.schedule_id = s.id ORDER BY lr.created_at DESC, lr.rowid DESC LIMIT 1) AS last_run_status,
      (SELECT lr.model  FROM agent_runs lr WHERE lr.schedule_id = s.id ORDER BY lr.created_at DESC, lr.rowid DESC LIMIT 1) AS last_run_model,
      COALESCE(SUM(r.cost_usd), 0)                              AS spend_usd,
      COUNT(r.id)                                               AS run_count,
      MAX(COALESCE(r.completed_at, r.started_at, r.created_at)) AS last_run_at,
      COALESCE(SUM(CASE WHEN r.status IN ('queued','starting','working','needs_input') THEN 1 ELSE 0 END), 0) AS active_runs
    FROM agent_schedules s
    LEFT JOIN agent_runs r ON r.schedule_id = s.id
    LEFT JOIN sessions   p ON p.id = s.project_id
    GROUP BY s.id
    ORDER BY p.name ASC, s.name ASC
  `).all() as AgentOverviewRow[];
}

/** Look up the run a runner terminal belongs to — the settled listener only has the
 *  terminalId (from StatusService), never the run id, so role-run finalization needs
 *  this lookup to find the row to close out. */
export function getRunByTerminalId(db: Database.Database, terminalId: string): AgentRunRow | null {
  return (db.prepare('SELECT * FROM agent_runs WHERE terminal_id = ? ORDER BY created_at DESC LIMIT 1').get(terminalId) as AgentRunRow | undefined) ?? null;
}

/** Role runs still 'working'/'starting' — feeds the wall-clock cap sweep
 *  (roles/service.ts's sweepWallCap), which checks each one against its own role's
 *  wallClockCapMin. Ordinary (non-role) schedules are excluded: they have no def to
 *  cap against and aren't this sweep's concern. */
export function listActiveRoleRuns(db: Database.Database): AgentRunRow[] {
  return db.prepare(`
    SELECT r.* FROM agent_runs r
    JOIN agent_schedules s ON s.id = r.schedule_id
    WHERE r.status IN ('working', 'starting') AND s.role_name IS NOT NULL
  `).all() as AgentRunRow[];
}

/** Every run that listDueSchedules counts as in flight. The boot check reads it (AgentService.reconcileRunsAtBoot). */
export function listOpenRuns(db: Database.Database): AgentRunRow[] {
  return db.prepare(`
    SELECT * FROM agent_runs WHERE status IN ('queued', 'starting', 'working', 'needs_input') ORDER BY created_at ASC
  `).all() as AgentRunRow[];
}

export function attachTerminal(db: Database.Database, runId: string, terminalId: string): AgentRunRow | null {
  db.prepare('UPDATE agent_runs SET terminal_id = ?, updated_at = ? WHERE id = ?').run(terminalId, nowIso(), runId);
  return getRun(db, runId);
}

/**
 * Null out the terminal reference on every run whose terminal belongs to a
 * session. Callers hard-delete a session's terminals on archive; the
 * agent_runs.terminal_id FK (with foreign_keys ON) would otherwise block that
 * delete. Runs keep their project_id and history — only the dead terminal
 * pointer is cleared.
 */
export function clearTerminalRefsBySession(db: Database.Database, sessionId: string): void {
  db.prepare(
    'UPDATE agent_runs SET terminal_id = NULL, updated_at = ? WHERE terminal_id IN (SELECT id FROM terminals WHERE session_id = ?)',
  ).run(nowIso(), sessionId);
}

export function updateRunStatus(
  db: Database.Database,
  runId: string,
  status: AgentRunStatus,
  opts: { error?: string | null; externalSessionId?: string | null; unread?: boolean } = {},
): AgentRunRow | null {
  const current = getRun(db, runId);
  if (!current) return null;

  const now = nowIso();
  const started = ['starting', 'working', 'needs_input'].includes(status) && !current.started_at ? now : current.started_at;
  const completed = ['succeeded', 'failed', 'cancelled'].includes(status) ? now : current.completed_at;

  db.prepare(`
    UPDATE agent_runs SET
      status = ?, started_at = ?, completed_at = ?, error = ?, external_session_id = ?,
      unread_since = ?, updated_at = ?
    WHERE id = ?
  `).run(
    status,
    started,
    completed,
    opts.error === undefined ? current.error : opts.error,
    opts.externalSessionId === undefined ? current.external_session_id : opts.externalSessionId,
    opts.unread ? now : current.unread_since,
    now,
    runId,
  );
  return getRun(db, runId);
}

export function markRunOpened(db: Database.Database, runId: string): AgentRunRow | null {
  const now = nowIso();
  db.prepare('UPDATE agent_runs SET last_opened_at = ?, unread_since = NULL, updated_at = ? WHERE id = ?')
    .run(now, now, runId);
  return getRun(db, runId);
}

/** Record where a run's streamed JSONL transcript is being persisted (set at launch). */
export function attachTranscript(db: Database.Database, runId: string, transcriptPath: string): AgentRunRow | null {
  db.prepare('UPDATE agent_runs SET transcript_path = ?, updated_at = ? WHERE id = ?')
    .run(transcriptPath, nowIso(), runId);
  return getRun(db, runId);
}

export interface FinalizeRunInput {
  status: AgentRunStatus;
  error?: string | null;
  costUsd?: number | null;
  totalTokens?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  model?: string | null;
  numTurns?: number | null;
  resultText?: string | null;
  exitCode?: number | null;
  unread?: boolean;
}

/**
 * Terminal-state writer that also captures the run's outcome telemetry (cost,
 * tokens, model, turns, result text, exit code). Fields left undefined are kept;
 * passing null explicitly clears them.
 */
export function finalizeRun(db: Database.Database, runId: string, input: FinalizeRunInput): AgentRunRow | null {
  const current = getRun(db, runId);
  if (!current) return null;

  const now = nowIso();
  const started = current.started_at ?? now;
  const completed = ['succeeded', 'failed', 'cancelled'].includes(input.status) ? now : current.completed_at;
  const keep = <T>(v: T | undefined, cur: T): T => (v === undefined ? cur : v);

  db.prepare(`
    UPDATE agent_runs SET
      status = ?, started_at = ?, completed_at = ?, error = ?,
      cost_usd = ?, total_tokens = ?, input_tokens = ?, output_tokens = ?,
      model = ?, num_turns = ?, result_text = ?, exit_code = ?,
      unread_since = ?, updated_at = ?
    WHERE id = ?
  `).run(
    input.status,
    started,
    completed,
    keep(input.error, current.error),
    keep(input.costUsd, current.cost_usd),
    keep(input.totalTokens, current.total_tokens),
    keep(input.inputTokens, current.input_tokens),
    keep(input.outputTokens, current.output_tokens),
    keep(input.model, current.model),
    keep(input.numTurns, current.num_turns),
    keep(input.resultText, current.result_text),
    keep(input.exitCode, current.exit_code),
    input.unread ? now : current.unread_since,
    now,
    runId,
  );
  return getRun(db, runId);
}
