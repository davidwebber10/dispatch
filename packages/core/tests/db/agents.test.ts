import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as agentsDb from '../../src/db/agents.js';
import * as sessionsDb from '../../src/db/sessions.js';

let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, {
    id: 'proj-1',
    provider: 'codex',
    name: 'tenex',
    workingDir: '/srv/tenex',
  });
});

describe('agents db', () => {
  it('creates and lists schedules by project', () => {
    const schedule = agentsDb.createSchedule(db, {
      id: 'sch-1',
      projectId: 'proj-1',
      name: 'Daily CI Fix',
      provider: 'codex',
      workingDir: '/srv/tenex',
      prompt: 'Fix failing CI tests',
      scheduleKind: 'recurring',
      runAt: null,
      recurrenceRule: JSON.stringify({ type: 'daily', time: '08:00' }),
      timezone: 'America/Indiana/Indianapolis',
      enabled: true,
      nextRunAt: '2026-05-09T12:00:00.000Z',
      defaultTerminalLabel: 'Daily CI Fix',
    });

    expect(schedule.id).toBe('sch-1');
    expect(agentsDb.listSchedules(db, { projectId: 'proj-1' })).toHaveLength(1);
    expect(agentsDb.listSchedules(db, { projectId: 'other' })).toHaveLength(0);
  });

  it('creates runs and marks unread until opened', () => {
    agentsDb.createSchedule(db, {
      id: 'sch-1',
      projectId: 'proj-1',
      name: 'Daily CI Fix',
      provider: 'codex',
      workingDir: '/srv/tenex',
      prompt: 'Fix failing CI tests',
      scheduleKind: 'recurring',
      runAt: null,
      recurrenceRule: JSON.stringify({ type: 'daily', time: '08:00' }),
      timezone: 'America/Indiana/Indianapolis',
      enabled: true,
      nextRunAt: '2026-05-09T12:00:00.000Z',
      defaultTerminalLabel: 'Daily CI Fix',
    });

    const run = agentsDb.createRun(db, {
      id: 'run-1',
      scheduleId: 'sch-1',
      projectId: 'proj-1',
      terminalId: null,
      provider: 'codex',
      promptSnapshot: 'Fix failing CI tests',
      status: 'queued',
      error: null,
      externalSessionId: null,
    });

    expect(run.status).toBe('queued');
    agentsDb.updateRunStatus(db, 'run-1', 'succeeded', { unread: true });
    expect(agentsDb.getRun(db, 'run-1')!.unread_since).toBeTruthy();

    agentsDb.markRunOpened(db, 'run-1');
    const opened = agentsDb.getRun(db, 'run-1')!;
    expect(opened.last_opened_at).toBeTruthy();
    expect(opened.unread_since).toBeNull();
  });

  it('claims due schedules without returning disabled schedules', () => {
    agentsDb.createSchedule(db, {
      id: 'due-1',
      projectId: 'proj-1',
      name: 'Due',
      provider: 'claude-code',
      workingDir: '/srv/tenex',
      prompt: 'Run now',
      scheduleKind: 'one-shot',
      runAt: '2026-05-08T12:00:00.000Z',
      recurrenceRule: null,
      timezone: 'UTC',
      enabled: true,
      nextRunAt: '2026-05-08T12:00:00.000Z',
      defaultTerminalLabel: 'Due',
    });
    agentsDb.createSchedule(db, {
      id: 'disabled-1',
      projectId: 'proj-1',
      name: 'Disabled',
      provider: 'codex',
      workingDir: '/srv/tenex',
      prompt: 'Do not run',
      scheduleKind: 'one-shot',
      runAt: '2026-05-08T12:00:00.000Z',
      recurrenceRule: null,
      timezone: 'UTC',
      enabled: false,
      nextRunAt: '2026-05-08T12:00:00.000Z',
      defaultTerminalLabel: 'Disabled',
    });

    const due = agentsDb.listDueSchedules(db, '2026-05-08T12:01:00.000Z');
    expect(due.map(s => s.id)).toEqual(['due-1']);
  });

  it('finalizeRun captures outcome telemetry and marks terminal', () => {
    agentsDb.createSchedule(db, {
      id: 'sch-1', projectId: 'proj-1', name: 'A', provider: 'claude-code', workingDir: '/srv/tenex',
      prompt: 'go', scheduleKind: 'one-shot', runAt: null, recurrenceRule: null, timezone: 'UTC',
      enabled: true, nextRunAt: null, defaultTerminalLabel: null,
    });
    agentsDb.createRun(db, {
      id: 'run-1', scheduleId: 'sch-1', projectId: 'proj-1', terminalId: null, provider: 'claude-code',
      promptSnapshot: 'go', status: 'working', error: null, externalSessionId: null,
    });
    agentsDb.attachTranscript(db, 'run-1', '/data/runs/run-1.jsonl');

    const run = agentsDb.finalizeRun(db, 'run-1', {
      status: 'succeeded', costUsd: 0.2555, totalTokens: 13742, inputTokens: 12865, outputTokens: 877,
      model: 'claude-opus-4-8[1m]', numTurns: 3, resultText: 'done', exitCode: 0, unread: true,
    })!;

    expect(run.status).toBe('succeeded');
    expect(run.completed_at).toBeTruthy();
    expect(run.cost_usd).toBeCloseTo(0.2555, 4);
    expect(run.total_tokens).toBe(13742);
    expect(run.input_tokens).toBe(12865);
    expect(run.output_tokens).toBe(877);
    expect(run.model).toBe('claude-opus-4-8[1m]');
    expect(run.num_turns).toBe(3);
    expect(run.result_text).toBe('done');
    expect(run.exit_code).toBe(0);
    expect(run.transcript_path).toBe('/data/runs/run-1.jsonl');
    expect(run.unread_since).toBeTruthy();
  });

  it('migration adds agent_runs telemetry columns to a legacy table', () => {
    const legacy = new Database(':memory:');
    // Simulate an older DB whose agent_runs predates the telemetry columns.
    legacy.exec(`CREATE TABLE agent_runs (
      id TEXT PRIMARY KEY, schedule_id TEXT, project_id TEXT, terminal_id TEXT, provider TEXT,
      prompt_snapshot TEXT, status TEXT, started_at TEXT, completed_at TEXT, error TEXT,
      external_session_id TEXT, last_opened_at TEXT, unread_since TEXT, created_at TEXT, updated_at TEXT
    );`);
    initSchema(legacy);
    const cols = (legacy.pragma('table_info(agent_runs)') as { name: string }[]).map(c => c.name);
    for (const c of ['cost_usd', 'total_tokens', 'input_tokens', 'output_tokens', 'model', 'num_turns', 'result_text', 'transcript_path', 'exit_code']) {
      expect(cols).toContain(c);
    }
    legacy.close();
  });

  it('agentOverview aggregates spend, run count and live activity per agent', () => {
    sessionsDb.create(db, { id: 'proj-2', provider: 'claude-code', name: 'other', workingDir: '/srv/other' });
    const mkSchedule = (id: string, projectId: string, name: string) => agentsDb.createSchedule(db, {
      id, projectId, name, provider: 'codex', workingDir: '/x', prompt: 'go',
      scheduleKind: 'recurring', runAt: null, recurrenceRule: JSON.stringify({ type: 'daily', time: '08:00' }),
      timezone: 'UTC', enabled: true, nextRunAt: null, defaultTerminalLabel: name,
    });
    const mkRun = (id: string, scheduleId: string, projectId: string, status: any) => agentsDb.createRun(db, {
      id, scheduleId, projectId, terminalId: null, provider: 'codex',
      promptSnapshot: 'go', status, error: null, externalSessionId: null,
    });
    const finalize = (id: string, costUsd: number) => agentsDb.finalizeRun(db, id, {
      status: 'succeeded', costUsd, totalTokens: 100, inputTokens: 80, outputTokens: 20,
      model: 'm', numTurns: 1, resultText: '', exitCode: 0,
    });

    mkSchedule('a1', 'proj-1', 'Alpha');
    mkSchedule('a2', 'proj-1', 'Beta');
    mkSchedule('a3', 'proj-2', 'Gamma');           // no runs

    mkRun('r1', 'a1', 'proj-1', 'queued'); finalize('r1', 0.20);
    mkRun('r2', 'a1', 'proj-1', 'queued'); finalize('r2', 0.05);
    mkRun('r3', 'a2', 'proj-1', 'working');         // currently running, no cost

    const byId = Object.fromEntries(agentsDb.agentOverview(db).map((r) => [r.schedule_id, r]));
    expect(Object.keys(byId)).toHaveLength(3);
    expect(byId.a1.spend_usd).toBeCloseTo(0.25, 4);
    expect(byId.a1.run_count).toBe(2);
    expect(byId.a1.active_runs).toBe(0);
    expect(byId.a1.project_name).toBe('tenex');
    expect(byId.a2.active_runs).toBe(1);            // the 'working' run
    expect(byId.a2.run_count).toBe(1);
    expect(byId.a2.spend_usd).toBe(0);
    expect(byId.a3.run_count).toBe(0);
    expect(byId.a3.active_runs).toBe(0);
    expect(byId.a3.project_name).toBe('other');
    // The newest run's status and model, and the schedule's own fields, for the Automations list.
    expect(byId.a1.last_run_status).toBe('succeeded');
    expect(byId.a1.last_run_model).toBe('m');
    expect(byId.a2.last_run_status).toBe('working');
    expect(byId.a2.last_run_model).toBeNull();
    expect(byId.a3.last_run_status).toBeNull();
    expect(byId.a3.schedule_kind).toBe('recurring');
    expect(JSON.parse(byId.a3.recurrence_rule!)).toEqual({ type: 'daily', time: '08:00' });
    expect(byId.a3.consecutive_failures).toBe(0);
    expect(typeof byId.a3.created_at).toBe('string');
  });

  it('finds a role-backed schedule by role_name and round-trips consecutive_failures', () => {
    const schedule = agentsDb.createSchedule(db, {
      id: 'sch-role-1',
      projectId: 'proj-1',
      name: 'Nightly Reviewer',
      provider: 'claude-code',
      workingDir: '/srv/tenex',
      prompt: 'Review the queue',
      scheduleKind: 'recurring',
      runAt: null,
      recurrenceRule: JSON.stringify({ type: 'daily', time: '05:30' }),
      timezone: 'UTC',
      enabled: true,
      nextRunAt: null,
      defaultTerminalLabel: null,
      roleName: 'x',
    });

    expect(schedule.role_name).toBe('x');
    expect(schedule.consecutive_failures).toBe(0);

    const found = agentsDb.getScheduleByRoleName(db, 'x');
    expect(found?.id).toBe('sch-role-1');
    expect(agentsDb.getScheduleByRoleName(db, 'does-not-exist')).toBeUndefined();

    agentsDb.setConsecutiveFailures(db, 'sch-role-1', 2);
    expect(agentsDb.getSchedule(db, 'sch-role-1')!.consecutive_failures).toBe(2);
  });

  it('createRun persists a given attempt number, defaulting to 1', () => {
    agentsDb.createSchedule(db, {
      id: 'sch-1', projectId: 'proj-1', name: 'A', provider: 'claude-code', workingDir: '/srv/tenex',
      prompt: 'go', scheduleKind: 'one-shot', runAt: null, recurrenceRule: null, timezone: 'UTC',
      enabled: true, nextRunAt: null, defaultTerminalLabel: null,
    });

    const defaultRun = agentsDb.createRun(db, {
      id: 'run-default', scheduleId: 'sch-1', projectId: 'proj-1', terminalId: null, provider: 'claude-code',
      promptSnapshot: 'go', status: 'queued', error: null, externalSessionId: null,
    });
    expect(defaultRun.attempt).toBe(1);

    const retryRun = agentsDb.createRun(db, {
      id: 'run-retry', scheduleId: 'sch-1', projectId: 'proj-1', terminalId: null, provider: 'claude-code',
      promptSnapshot: 'go', status: 'queued', error: null, externalSessionId: null, attempt: 2,
    });
    expect(retryRun.attempt).toBe(2);
    expect(agentsDb.getRun(db, 'run-retry')!.attempt).toBe(2);
  });
});
