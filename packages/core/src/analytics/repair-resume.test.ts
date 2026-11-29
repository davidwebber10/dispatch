import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessions from '../db/sessions.js';
import * as terminals from '../db/terminals.js';
import * as usageDb from '../db/usage.js';
import * as appState from '../db/app-state.js';
import { refreshTurn, type Tokens } from '../db/telemetry.js';
import { createAnalyticsRouter } from '../routes/analytics.js';
import { createApp } from '../server.js';
import {
  repairResumedClaudeTurns, restoreResumeRepair, resumeRepairStatus,
  RESUME_REPAIR_KEY, RESUME_REPAIR_ERROR_KEY,
} from './repair-resume.js';

/*
 * Rows as the code before this repair wrote them. The first result of each Claude CLI
 * process (a "scope") was booked whole: fact `claude:<scope>:<model>:1` holds the cumulative
 * total of the session, and the cost fact `claude:<scope>:cost:1` holds the cumulative
 * dollars in reported_cost_usd. The checkpoint of a scope holds the total at its end.
 *
 * The `main` terminal is the real case: one session, three scopes, the figures of
 * claude-fable-5-2 and of the cost counter copied from the real database.
 */
const FABLE = 'claude-fable-5-2';
const OPUS = 'claude-opus-5-5';
const SONNET = 'claude-sonnet-5-5';
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const C = 'cccccccc-0000-4000-8000-000000000003';
const D = 'dddddddd-0000-4000-8000-000000000004';
const X = 'eeeeeeee-0000-4000-8000-000000000005';
const Y = 'ffffffff-0000-4000-8000-000000000006';
const R = '11111111-0000-4000-8000-000000000007';
const S = '22222222-0000-4000-8000-000000000008';

let db: Database.Database;
let dir: string;
let backupDir: string;
let seq = 0;

const t = (input: number, output: number, cacheRead: number, cacheCreate: number): Tokens => ({ input, output, cacheRead, cacheCreate });
const OPUS_LIFETIME = t(5000, 25_159_573, 3_000_000_000, 60_000_000);

function terminal(id: string, config: Record<string, unknown> = {}) {
  terminals.create(db, { id, sessionId: 'p', type: 'claude-code', label: id, externalId: `session-${id}` });
  terminals.writeConfigRaw(db, id, config);
}
function turn(id: string, terminalId: string, startedAt: string, seconds: number, transport: 'structured' | 'pty' = 'structured') {
  usageDb.openTurn(db, { id, terminalId, projectId: 'p', provider: 'claude-code', model: 'opus', role: '', startedAt, transport, sessionId: `session-${terminalId}` });
  usageDb.closeTurn(db, id, new Date(Date.parse(startedAt) + seconds * 1000).toISOString(), 'idle');
}
function fact(turnId: string, scope: string, counter: string, revision: number, tokens: Tokens, costUsd: number | null = null) {
  const row = db.prepare('SELECT terminal_id, started_at FROM usage_turns WHERE id=?').get(turnId) as { terminal_id: string; started_at: string };
  const kind = counter === 'cost' ? 'cost' : 'usage';
  db.prepare(`INSERT INTO usage_facts VALUES (?, ?, ?, 'claude-code', ?, ?, ?, ?, 'structured', 1, 'reported', ?, ?, ?, ?, ?, 0, ?, NULL)`)
    .run(`fact-${String(++seq).padStart(3, '0')}`, turnId, row.terminal_id, `session-${row.terminal_id}`, `claude:${scope}:${counter}:${revision}`, kind,
      kind === 'cost' ? 'opus' : counter, row.started_at, tokens.input, tokens.output, tokens.cacheRead, tokens.cacheCreate, costUsd);
  refreshTurn(db, turnId);
}
const usage = (turnId: string, scope: string, model: string, revision: number, tokens: Tokens) => fact(turnId, scope, model, revision, tokens);
const cost = (turnId: string, scope: string, revision: number, usd: number) => fact(turnId, scope, 'cost', revision, t(0, 0, 0, 0), usd);
function checkpoint(terminalId: string, scope: string, counter: string, totals: Tokens, revision: number) {
  db.prepare('INSERT INTO usage_checkpoints VALUES (?, ?, ?, ?, ?, ?)')
    .run(terminalId, 'claude-code', `session-${terminalId}`, `claude:${scope}:${counter}`, JSON.stringify(totals), revision);
}
const usd = (value: number): Tokens => t(value, 0, 0, 0);

function realShapedHistory() {
  // main: a terminal thread first (one PTY turn), then Pretty, restarted two times.
  terminal('main');
  turn('p0', 'main', '2026-11-20T09:00:00.000Z', 30, 'pty');
  turn('a1', 'main', '2026-11-21T10:00:00.000Z', 40);
  usage('a1', A, FABLE, 1, t(900, 1_700_000, 80_000_000, 2_000_000));
  usage('a1', A, OPUS, 1, OPUS_LIFETIME);
  cost('a1', A, 1, 4600);
  turn('a2', 'main', '2026-11-21T10:05:00.000Z', 300);
  usage('a2', A, FABLE, 2, t(100, 51_124, 1_000_000, 30_000));
  cost('a2', A, 2, 119.558540499997);
  checkpoint('main', A, FABLE, t(1000, 1_751_124, 81_000_000, 2_030_000), 2);
  checkpoint('main', A, OPUS, OPUS_LIFETIME, 1);
  checkpoint('main', A, 'cost', usd(4719.558540499997), 2);

  turn('b1', 'main', '2026-11-22T08:00:00.000Z', 60);
  usage('b1', B, FABLE, 1, t(1040, 1_760_204, 81_500_000, 2_040_000));
  usage('b1', B, OPUS, 1, OPUS_LIFETIME);
  cost('b1', B, 1, 4727.360452099998);
  checkpoint('main', B, FABLE, t(1040, 1_760_204, 81_500_000, 2_040_000), 1);
  checkpoint('main', B, OPUS, OPUS_LIFETIME, 1);
  checkpoint('main', B, 'cost', usd(4727.360452099998), 1);

  turn('c1', 'main', '2026-11-23T08:00:00.000Z', 21);
  usage('c1', C, FABLE, 1, t(1050, 1_761_897, 81_700_000, 2_041_000));
  usage('c1', C, OPUS, 1, OPUS_LIFETIME);
  usage('c1', C, SONNET, 1, t(5, 777, 0, 100)); // a model first seen in a later scope
  cost('c1', C, 1, 4734.367434699998);
  checkpoint('main', C, FABLE, t(1050, 1_761_897, 81_700_000, 2_041_000), 1);
  checkpoint('main', C, OPUS, OPUS_LIFETIME, 1);
  checkpoint('main', C, SONNET, t(5, 777, 0, 100), 1);
  checkpoint('main', C, 'cost', usd(4734.367434699998), 1);

  // branch: a fork of another thread. Its first result holds the lifetime of the parent.
  terminal('branch', { branchFrom: 'session-main' });
  turn('d1', 'branch', '2026-11-24T08:00:00.000Z', 1200);
  usage('d1', D, OPUS, 1, t(4000, 9_000_000, 2_000_000_000, 40_000_000));
  cost('d1', D, 1, 2000);
  turn('d2', 'branch', '2026-11-24T09:00:00.000Z', 90);
  usage('d2', D, OPUS, 2, t(10, 500, 20_000, 300));
  usage('d2', D, SONNET, 1, t(3, 300, 0, 50)); // a model first used later in the same process
  cost('d2', D, 2, 0.75);
  checkpoint('branch', D, OPUS, t(4010, 9_000_500, 2_000_020_000, 40_000_300), 2);
  checkpoint('branch', D, SONNET, t(3, 300, 0, 50), 1);
  checkpoint('branch', D, 'cost', usd(2000.75), 2);

  // restart: a new thread, then a fresh process whose counters started again at zero.
  terminal('restart');
  turn('x1', 'restart', '2026-11-25T08:00:00.000Z', 600);
  usage('x1', X, OPUS, 1, t(100, 40_000, 900_000, 50_000));
  cost('x1', X, 1, 5.5);
  turn('x2', 'restart', '2026-11-25T09:00:00.000Z', 900);
  usage('x2', X, OPUS, 2, t(4900, 460_000, 8_100_000, 350_000));
  cost('x2', X, 2, 50);
  checkpoint('restart', X, OPUS, t(5000, 500_000, 9_000_000, 400_000), 2);
  checkpoint('restart', X, 'cost', usd(55.5), 2);
  turn('y1', 'restart', '2026-11-26T08:00:00.000Z', 45);
  usage('y1', Y, OPUS, 1, t(10, 1200, 0, 30_000));
  cost('y1', Y, 1, 0.4);
  checkpoint('restart', Y, OPUS, t(10, 1200, 0, 30_000), 1);
  checkpoint('restart', Y, 'cost', usd(0.4), 1);

  // rate: one scope, no fork, no earlier turn. 28 million output tokens in 21 seconds.
  terminal('rate');
  turn('r1', 'rate', '2026-11-27T08:00:00.000Z', 21);
  usage('r1', R, FABLE, 1, t(170, 28_095_889, 12_456_265, 172_761));
  cost('r1', R, 1, 4734.37);
  checkpoint('rate', R, FABLE, t(170, 28_095_889, 12_456_265, 172_761), 1);
  checkpoint('rate', R, 'cost', usd(4734.37), 1);

  // slow: one scope with a large but possible first turn (1,500,000 output in 1,000 seconds).
  terminal('slow');
  turn('s1', 'slow', '2026-11-27T09:00:00.000Z', 1000);
  usage('s1', S, FABLE, 1, t(900, 1_500_000, 30_000_000, 900_000));
  cost('s1', S, 1, 80);
  checkpoint('slow', S, FABLE, t(900, 1_500_000, 30_000_000, 900_000), 1);
  checkpoint('slow', S, 'cost', usd(80), 1);
}

const dump = (table: string) => JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY id`).all());
const snapshot = () => ({ facts: dump('usage_facts'), turns: dump('usage_turns') });
const factOf = (turnId: string, scope: string, counter: string, revision = 1) =>
  db.prepare('SELECT input_tokens AS input, output_tokens AS output, cache_read_tokens AS cacheRead, cache_create_tokens AS cacheCreate, reported_cost_usd AS cost FROM usage_facts WHERE turn_id=? AND event_id=?')
    .get(turnId, `claude:${scope}:${counter}:${revision}`) as Tokens & { cost: number | null };
const turnOf = (id: string) => db.prepare('SELECT * FROM usage_turns WHERE id=?').get(id) as usageDb.TurnRow & { coverage: string; reported_cost_usd: number | null };
const backupFiles = () => (fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : []);
const tableRows = (table: string) => (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
  ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n : -1);
const marker = () => JSON.parse(appState.get(db, RESUME_REPAIR_KEY) ?? 'null');
const NOW = () => new Date('2026-11-28T12:00:00.000Z');
/** Run the repair and require a success, so the figures of the result are typed. */
function repairDone() {
  const result = repairResumedClaudeTurns(db, { backupDir, now: NOW });
  if (result.state !== 'done') throw new Error(`the repair ended as ${result.state}`);
  return result;
}

beforeEach(() => {
  db = new Database(':memory:'); initSchema(db); seq = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-resume-'));
  backupDir = path.join(dir, 'backups');
  sessions.create(db, { id: 'p', provider: 'claude-code', name: 'P', workingDir: dir });
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('the one-time repair of resumed Claude turns', () => {
  it('corrects the real-shaped history: a resumed scope books its delta', () => {
    realShapedHistory();
    const before = snapshot();
    const result = repairResumedClaudeTurns(db, { backupDir, now: NOW });
    expect(result.state).toBe('done');

    // Scope B and scope C: the figures the CLI itself reported for those turns.
    expect(factOf('b1', B, FABLE)).toMatchObject({ input: 40, output: 9080, cacheRead: 500_000, cacheCreate: 10_000 });
    expect(factOf('b1', B, 'cost').cost).toBeCloseTo(7.80, 2);
    expect(factOf('b1', B, OPUS)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
    expect(factOf('c1', C, FABLE)).toMatchObject({ input: 10, output: 1693, cacheRead: 200_000, cacheCreate: 1000 });
    expect(factOf('c1', C, 'cost').cost).toBeCloseTo(7.01, 2);
    expect(factOf('c1', C, OPUS)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
    // A model first seen in a later scope keeps its fact.
    expect(factOf('c1', C, SONNET)).toMatchObject({ input: 5, output: 777, cacheCreate: 100 });
    // The turn projection follows the facts.
    expect(turnOf('b1')).toMatchObject({ output_tokens: 9080, input_tokens: 40, coverage: 'reported' });
    expect(turnOf('b1').cost_usd).toBeCloseTo(7.80, 2);
    expect(turnOf('c1')).toMatchObject({ output_tokens: 1693 + 777, coverage: 'reported' });
    expect(turnOf('c1').cost_usd).toBeCloseTo(7.01, 2);

    // Scope A is the first scope of a thread that had a terminal turn before: inherited.
    expect(factOf('a1', A, FABLE)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
    expect(factOf('a1', A, OPUS)).toMatchObject({ output: 0 });
    expect(factOf('a1', A, 'cost').cost).toBeNull();
    expect(turnOf('a1')).toMatchObject({ output_tokens: 0, cost_usd: 0, reported_cost_usd: null, coverage: 'partial' });
    // Later revisions are deltas already, and they stay.
    expect(factOf('a2', A, FABLE, 2)).toMatchObject({ output: 51_124 });
    expect(turnOf('a2').cost_usd).toBeCloseTo(119.558540499997, 9);
    expect(JSON.stringify(turnOf('p0'))).toBe(JSON.stringify(JSON.parse(before.turns).find((r: any) => r.id === 'p0')));
  });

  it('a resumed scope whose delta holds work from outside Pretty mode books nothing, and is partial', () => {
    // mixed: Pretty, then terminal mode (its own capture counted those turns), then Pretty again.
    // The real case: one 22-second turn kept 13,138,791 output tokens after the subtraction.
    const M1 = '33333333-0000-4000-8000-000000000009';
    const M2 = '44444444-0000-4000-8000-00000000000a';
    terminal('mixed');
    turn('m1', 'mixed', '2026-10-09T10:00:00.000Z', 600);
    usage('m1', M1, OPUS, 1, t(100, 40_000, 900_000, 50_000));
    cost('m1', M1, 1, 5.5);
    checkpoint('mixed', M1, OPUS, t(100, 40_000, 900_000, 50_000), 1);
    checkpoint('mixed', M1, 'cost', usd(5.5), 1);
    usage('m1', M1, SONNET, 1, t(10, 900, 0, 0));
    checkpoint('mixed', M1, SONNET, t(10, 900, 0, 0), 1);
    turn('mp', 'mixed', '2026-10-10T10:00:00.000Z', 300, 'pty');
    turn('m2', 'mixed', '2026-10-13T14:17:01.000Z', 22);
    usage('m2', M2, OPUS, 1, t(5100, 100_000, 30_000_000, 800_000)); // a small delta, and still not this turn's work
    // A model that only the terminal turns used before: no earlier Pretty scope has its counter.
    usage('m2', M2, FABLE, 1, t(9000, 13_138_791, 4_000_000_000, 80_000_000));
    cost('m2', M2, 1, 20);
    checkpoint('mixed', M2, OPUS, t(5100, 100_000, 30_000_000, 800_000), 1);
    checkpoint('mixed', M2, FABLE, t(9000, 13_138_791, 4_000_000_000, 80_000_000), 1);
    // A counter below the earlier total on one component (a different session): still not this turn's.
    usage('m2', M2, SONNET, 1, t(4, 2_536_239, 0, 0));
    checkpoint('mixed', M2, SONNET, t(4, 2_536_239, 0, 0), 1);
    checkpoint('mixed', M2, 'cost', usd(20), 1);

    // outside: no terminal turn between the scopes, but the delta is not possible in 25 seconds.
    const O1 = '55555555-0000-4000-8000-00000000000b';
    const O2 = '66666666-0000-4000-8000-00000000000c';
    terminal('outside');
    turn('o1', 'outside', '2026-10-19T10:00:00.000Z', 600);
    usage('o1', O1, OPUS, 1, t(100, 40_000, 900_000, 50_000));
    cost('o1', O1, 1, 5.5);
    checkpoint('outside', O1, OPUS, t(100, 40_000, 900_000, 50_000), 1);
    checkpoint('outside', O1, 'cost', usd(5.5), 1);
    turn('o2', 'outside', '2026-10-20T17:09:46.000Z', 25);
    usage('o2', O2, OPUS, 1, t(4100, 7_295_677, 2_000_000_000, 40_000_000));
    cost('o2', O2, 1, 863.64);
    checkpoint('outside', O2, OPUS, t(4100, 7_295_677, 2_000_000_000, 40_000_000), 1);
    checkpoint('outside', O2, 'cost', usd(863.64), 1);

    repairDone();
    for (const [turnId, scope] of [['m2', M2], ['o2', O2]] as const) {
      expect(factOf(turnId, scope, OPUS)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
      expect(factOf(turnId, scope, 'cost').cost).toBeNull();
      expect(turnOf(turnId)).toMatchObject({ output_tokens: 0, cost_usd: 0, coverage: 'partial' });
    }
    expect(factOf('m2', M2, FABLE)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
    expect(factOf('m2', M2, SONNET)).toMatchObject({ input: 0, output: 0 });
    expect(turnOf('m1')).toMatchObject({ output_tokens: 40_900, coverage: 'reported' });
    // The first scopes were true first turns of new threads: they stay.
    expect(turnOf('o1')).toMatchObject({ output_tokens: 40_000, coverage: 'reported' });
  });

  it('in a resumed process, only the first turn can hold terminal work: a model first used later keeps its figure', () => {
    const L1 = '77777777-0000-4000-8000-00000000000d';
    const L2 = '88888888-0000-4000-8000-00000000000e';
    const HAIKU = 'claude-haiku-5-5';
    terminal('later');
    turn('l1', 'later', '2026-10-09T10:00:00.000Z', 600);
    usage('l1', L1, OPUS, 1, t(100, 40_000, 900_000, 50_000));
    checkpoint('later', L1, OPUS, t(100, 40_000, 900_000, 50_000), 1);
    turn('lp', 'later', '2026-10-10T10:00:00.000Z', 300, 'pty');
    turn('l2', 'later', '2026-10-11T10:00:00.000Z', 60);
    usage('l2', L2, OPUS, 1, t(300, 90_000, 2_000_000, 90_000)); // holds the terminal turn's work: unknown
    turn('l3', 'later', '2026-10-11T11:00:00.000Z', 1800);
    usage('l3', L2, OPUS, 2, t(10, 2_000, 50_000, 1_000));
    usage('l3', L2, HAIKU, 1, t(10, 60_000, 0, 0)); // the process used this model for the first time here
    checkpoint('later', L2, OPUS, t(310, 92_000, 2_050_000, 91_000), 2);
    checkpoint('later', L2, HAIKU, t(10, 60_000, 0, 0), 1);

    repairDone();
    expect(turnOf('l2')).toMatchObject({ output_tokens: 0, coverage: 'partial' });
    expect(factOf('l3', L2, HAIKU)).toMatchObject({ input: 10, output: 60_000 });
    expect(turnOf('l3')).toMatchObject({ output_tokens: 62_000, coverage: 'reported' });
  });

  it('a turn with no duration is measured by the time to its facts, not by zero seconds', () => {
    // A new thread whose first turn was still open when the old daemon stopped: the start closes
    // it as interrupted, with no duration. Its first result came 30 minutes after the turn start.
    const I1 = '99999999-0000-4000-8000-00000000000f';
    terminal('intr');
    turn('i1', 'intr', '2026-11-27T10:00:00.000Z', 1);
    usage('i1', I1, OPUS, 1, t(500, 250_000, 9_000_000, 300_000));
    cost('i1', I1, 1, 40);
    checkpoint('intr', I1, OPUS, t(500, 250_000, 9_000_000, 300_000), 1);
    checkpoint('intr', I1, 'cost', usd(40), 1);
    db.prepare("UPDATE usage_facts SET observed_at='2026-11-27T10:30:00.000Z' WHERE turn_id='i1'").run();
    db.prepare("UPDATE usage_turns SET ended_at=started_at, outcome='interrupted', duration_ms=NULL WHERE id='i1'").run();
    // The same shape with a figure that is not possible in 30 minutes still goes.
    const I2 = 'aaaaaaaa-1111-4000-8000-000000000010';
    terminal('intr2');
    turn('j1', 'intr2', '2026-11-27T10:00:00.000Z', 1);
    usage('j1', I2, OPUS, 1, t(500, 28_095_889, 9_000_000, 300_000));
    checkpoint('intr2', I2, OPUS, t(500, 28_095_889, 9_000_000, 300_000), 1);
    db.prepare("UPDATE usage_facts SET observed_at='2026-11-27T10:30:00.000Z' WHERE turn_id='j1'").run();
    db.prepare("UPDATE usage_turns SET ended_at=started_at, outcome='interrupted', duration_ms=NULL WHERE id='j1'").run();

    repairDone();
    expect(factOf('i1', I1, OPUS)).toMatchObject({ output: 250_000 });
    expect(factOf('i1', I1, 'cost').cost).toBe(40);
    expect(factOf('j1', I2, OPUS)).toMatchObject({ output: 0 });
  });

  it('a new conversation on the same thread keeps its own figures: only the same session is a resume', () => {
    const N1 = 'bbbbbbbb-1111-4000-8000-000000000011';
    const N2 = 'cccccccc-1111-4000-8000-000000000012';
    terminal('newconv');
    turn('n1', 'newconv', '2026-11-20T10:00:00.000Z', 30);
    usage('n1', N1, OPUS, 1, t(5, 150, 1000, 100));
    cost('n1', N1, 1, 0.05);
    checkpoint('newconv', N1, OPUS, t(5, 150, 1000, 100), 1);
    checkpoint('newconv', N1, 'cost', usd(0.05), 1);
    turn('n2', 'newconv', '2026-11-21T10:00:00.000Z', 120);
    usage('n2', N2, OPUS, 1, t(50, 4_000, 20_000, 3_000));
    cost('n2', N2, 1, 0.9);
    checkpoint('newconv', N2, OPUS, t(50, 4_000, 20_000, 3_000), 1);
    checkpoint('newconv', N2, 'cost', usd(0.9), 1);
    // The conversation was lost: the second process has a session of its own and started at zero.
    db.prepare("UPDATE usage_facts SET external_session_id='conversation-2' WHERE turn_id='n2'").run();
    db.prepare("UPDATE usage_checkpoints SET external_session_id='conversation-2' WHERE counter_key LIKE ?").run(`claude:${N2}:%`);
    // The real-shaped thread is here too, so there is something to repair.
    realShapedHistory();

    repairDone();
    expect(factOf('n2', N2, OPUS)).toMatchObject({ input: 50, output: 4_000, cacheRead: 20_000, cacheCreate: 3_000 });
    expect(factOf('n2', N2, 'cost').cost).toBe(0.9);
    expect(turnOf('n2')).toMatchObject({ output_tokens: 4_000, coverage: 'reported' });
    expect(factOf('b1', B, FABLE)).toMatchObject({ output: 9080 }); // the same session: still a resume
  });

  it('two daemons on one database: one repairs, the other changes nothing, and the backup holds each row one time', () => {
    const file = path.join(dir, 'two.db');
    db.close();
    db = new Database(file); initSchema(db);
    sessions.create(db, { id: 'p', provider: 'claude-code', name: 'P', workingDir: dir });
    realShapedHistory();
    const before = snapshot();
    const other = new Database(file, { timeout: 50 });
    // The second daemon gets its turn at the moment the first one writes its backup file.
    const write = fs.writeFileSync;
    let otherResult: ReturnType<typeof repairResumedClaudeTurns> | undefined;
    const spy = vi.spyOn(fs, 'writeFileSync').mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
      spy.mockRestore();
      write(...args);
      otherResult = repairResumedClaudeTurns(other, { backupDir, now: NOW });
    }) as typeof fs.writeFileSync);
    const first = repairResumedClaudeTurns(db, { backupDir, now: NOW });
    const again = repairResumedClaudeTurns(other, { backupDir, now: NOW });
    other.close();

    expect([first.state, otherResult?.state].filter((state) => state === 'done')).toHaveLength(1);
    expect(again.state).toBe('skipped');
    const changed = (db.prepare('SELECT COUNT(DISTINCT id) AS ids, COUNT(*) AS n FROM usage_facts_repair_v1_backup').get() as { ids: number; n: number });
    expect(changed.n).toBe(changed.ids);
    expect(factOf('b1', B, FABLE)).toMatchObject({ output: 9080 });
    restoreResumeRepair(db);
    expect(snapshot()).toEqual(before);
  });

  it('a fork is inherited in its first turn only; a restart and a possible first turn stay', () => {
    realShapedHistory();
    repairResumedClaudeTurns(db, { backupDir, now: NOW });
    // branch
    expect(factOf('d1', D, OPUS)).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0 });
    expect(factOf('d1', D, 'cost').cost).toBeNull();
    expect(turnOf('d1')).toMatchObject({ output_tokens: 0, coverage: 'partial' });
    expect(factOf('d2', D, OPUS, 2)).toMatchObject({ output: 500 });
    expect(factOf('d2', D, SONNET)).toMatchObject({ output: 300 });
    expect(turnOf('d2')).toMatchObject({ output_tokens: 800, coverage: 'reported' });
    // restart: the counters of scope Y started again, so its first fact is a true delta
    expect(factOf('x1', X, OPUS)).toMatchObject({ output: 40_000 });
    expect(factOf('y1', Y, OPUS)).toMatchObject({ input: 10, output: 1200, cacheCreate: 30_000 });
    expect(factOf('y1', Y, 'cost').cost).toBe(0.4);
    expect(turnOf('y1')).toMatchObject({ output_tokens: 1200, coverage: 'reported' });
    // rate guard: 28,095,889 output tokens in 21 seconds is not one turn
    expect(factOf('r1', R, FABLE)).toMatchObject({ output: 0 });
    expect(factOf('r1', R, 'cost').cost).toBeNull();
    expect(turnOf('r1')).toMatchObject({ output_tokens: 0, coverage: 'partial' });
    // 1,500,000 output tokens in 1,000 seconds is possible
    expect(factOf('s1', S, FABLE)).toMatchObject({ output: 1_500_000 });
    expect(turnOf('s1')).toMatchObject({ output_tokens: 1_500_000, coverage: 'reported' });
    expect(turnOf('s1').cost_usd).toBe(80);
  });

  it('backs up every row it changes, in a file and in tables, and records what it did', () => {
    realShapedHistory();
    const before = snapshot();
    const outputBefore = (db.prepare('SELECT SUM(output_tokens) AS n FROM usage_facts').get() as { n: number }).n;
    const costBefore = (db.prepare('SELECT SUM(reported_cost_usd) AS n FROM usage_facts').get() as { n: number }).n;
    const result = repairDone();
    const outputAfter = (db.prepare('SELECT SUM(output_tokens) AS n FROM usage_facts').get() as { n: number }).n;
    const costAfter = (db.prepare('SELECT SUM(reported_cost_usd) AS n FROM usage_facts').get() as { n: number }).n;

    // a1, b1, c1: two models and the cost. d1 and r1: one model and the cost.
    expect(result).toMatchObject({ state: 'done', turns: 5, facts: 13 });
    expect(result.outputTokensRemoved).toBe(outputBefore - outputAfter);
    expect(result.costUsdRemoved).toBeCloseTo(costBefore - costAfter, 6);

    const files = backupFiles();
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^analytics-repair-resume-v1-2026-11-28.*\.json$/);
    const file = JSON.parse(fs.readFileSync(path.join(backupDir, files[0]), 'utf8'));
    const originalFacts = JSON.parse(before.facts) as any[];
    const originalTurns = JSON.parse(before.turns) as any[];
    expect(file.facts).toHaveLength(13);
    expect(file.turns.map((r: any) => r.id).sort()).toEqual(['a1', 'b1', 'c1', 'd1', 'r1']);
    for (const row of file.facts) expect(row).toEqual(originalFacts.find((f) => f.id === row.id));
    for (const row of file.turns) expect(row).toEqual(originalTurns.find((f) => f.id === row.id));

    expect(tableRows('usage_facts_repair_v1_backup')).toBe(13);
    expect(tableRows('usage_turns_repair_v1_backup')).toBe(5);
    expect(db.prepare('SELECT * FROM usage_facts_repair_v1_backup ORDER BY id').all()).toEqual(file.facts);

    expect(marker()).toEqual({ state: 'done', ranAt: '2026-11-28T12:00:00.000Z', turns: 5, facts: 13,
      outputTokensRemoved: result.outputTokensRemoved, costUsdRemoved: result.costUsdRemoved, backupFile: path.join(backupDir, files[0]) });
    expect(appState.get(db, RESUME_REPAIR_ERROR_KEY)).toBeNull();
    // Rows that the repair does not own are not touched.
    expect(db.prepare('SELECT COUNT(*) AS n FROM usage_checkpoints').get()).toEqual({ n: 21 });
  });

  it('a fresh install has nothing to repair: state none, and no backup file', () => {
    const result = repairResumedClaudeTurns(db, { backupDir, now: NOW });
    expect(result.state).toBe('none');
    expect(marker()).toEqual({ state: 'none', ranAt: '2026-11-28T12:00:00.000Z' });
    expect(fs.existsSync(backupDir)).toBe(false);
    expect(tableRows('usage_facts_repair_v1_backup')).toBeLessThanOrEqual(0);
  });

  it('correct history from the new recorder has nothing to repair', () => {
    terminal('new');
    turn('n1', 'new', '2026-11-28T08:00:00.000Z', 30);
    db.prepare(`INSERT INTO usage_facts VALUES ('n-fact', 'n1', 'new', 'claude-code', 'session-new', ?, 'usage', ?, 'structured', 1, 'reported', '2026-11-28T08:00:00.000Z', 170, 1693, 12456, 172, 0, 7.01, NULL)`)
      .run(`claude-result:some-uuid:${OPUS}`, OPUS);
    refreshTurn(db, 'n1');
    const before = snapshot();
    expect(repairResumedClaudeTurns(db, { backupDir, now: NOW }).state).toBe('none');
    expect(snapshot()).toEqual(before);
    expect(backupFiles()).toEqual([]);
  });

  it('a second run changes nothing', () => {
    realShapedHistory();
    repairResumedClaudeTurns(db, { backupDir, now: NOW });
    const after = snapshot();
    const state = appState.get(db, RESUME_REPAIR_KEY);
    const again = repairResumedClaudeTurns(db, { backupDir, now: () => new Date('2026-12-01T00:00:00.000Z') });
    expect(again.state).toBe('skipped');
    expect(snapshot()).toEqual(after);
    expect(appState.get(db, RESUME_REPAIR_KEY)).toBe(state);
    expect(backupFiles()).toHaveLength(1);
    expect(tableRows('usage_facts_repair_v1_backup')).toBe(13);
  });

  it('a second run changes nothing when the marker is gone but the backup tables hold rows', () => {
    realShapedHistory();
    repairResumedClaudeTurns(db, { backupDir, now: NOW });
    const after = snapshot();
    db.prepare('DELETE FROM app_state WHERE key=?').run(RESUME_REPAIR_KEY);
    const again = repairResumedClaudeTurns(db, { backupDir, now: () => new Date('2026-12-01T00:00:00.000Z') });
    expect(again.state).toBe('skipped');
    expect(snapshot()).toEqual(after);
    expect(backupFiles()).toHaveLength(1);
    expect(tableRows('usage_facts_repair_v1_backup')).toBe(13);
    expect(tableRows('usage_turns_repair_v1_backup')).toBe(5);
  });

  it('a backup directory that cannot be written leaves every row as it was, records the error and does not throw', () => {
    realShapedHistory();
    const before = snapshot();
    const blocked = path.join(dir, 'a-file');
    fs.writeFileSync(blocked, 'not a directory');
    let result: ReturnType<typeof repairResumedClaudeTurns> | undefined;
    expect(() => { result = repairResumedClaudeTurns(db, { backupDir: path.join(blocked, 'backups'), now: NOW }); }).not.toThrow();
    expect(result!.state).toBe('failed');
    expect(snapshot()).toEqual(before);
    expect(appState.get(db, RESUME_REPAIR_KEY)).toBeNull();
    expect(JSON.parse(appState.get(db, RESUME_REPAIR_ERROR_KEY)!)).toMatchObject({ at: '2026-11-28T12:00:00.000Z', message: expect.stringMatching(/ENOTDIR|EEXIST|not a directory/i) });
    expect(tableRows('usage_facts_repair_v1_backup')).toBeLessThanOrEqual(0);

    // A later start tries again, and a success clears the error.
    expect(repairResumedClaudeTurns(db, { backupDir, now: NOW }).state).toBe('done');
    expect(appState.get(db, RESUME_REPAIR_ERROR_KEY)).toBeNull();
    expect(factOf('b1', B, FABLE).output).toBe(9080);
  });

  it('a failure in the middle of the transaction rolls back every change', () => {
    realShapedHistory();
    const before = snapshot();
    let result: ReturnType<typeof repairResumedClaudeTurns> | undefined;
    expect(() => {
      result = repairResumedClaudeTurns(db, { backupDir, now: NOW, beforeCommit: () => {
        // The changes are really there at this point, so the rollback is what restores them.
        expect(factOf('b1', B, FABLE).output).toBe(9080);
        throw new Error('injected failure');
      } });
    }).not.toThrow();
    expect(result!.state).toBe('failed');
    expect(snapshot()).toEqual(before);
    expect(appState.get(db, RESUME_REPAIR_KEY)).toBeNull();
    expect(JSON.parse(appState.get(db, RESUME_REPAIR_ERROR_KEY)!)).toEqual({ at: '2026-11-28T12:00:00.000Z', message: 'injected failure' });
    expect(tableRows('usage_facts_repair_v1_backup')).toBeLessThanOrEqual(0);
    expect(tableRows('usage_turns_repair_v1_backup')).toBeLessThanOrEqual(0);

    expect(repairResumedClaudeTurns(db, { backupDir, now: NOW }).state).toBe('done');
    expect(appState.get(db, RESUME_REPAIR_ERROR_KEY)).toBeNull();
    expect(turnOf('c1').output_tokens).toBe(1693 + 777);
  });

  it('a database error in the transaction also leaves the rows as they were', () => {
    realShapedHistory();
    const before = snapshot();
    db.exec("CREATE TRIGGER fail_repair BEFORE UPDATE ON usage_facts WHEN OLD.turn_id='c1' BEGIN SELECT RAISE(ABORT,'disk failed'); END");
    expect(repairResumedClaudeTurns(db, { backupDir, now: NOW }).state).toBe('failed');
    expect(snapshot()).toEqual(before);
    expect(JSON.parse(appState.get(db, RESUME_REPAIR_ERROR_KEY)!).message).toMatch(/disk failed/);
  });

  it('restoreResumeRepair puts the original rows back', () => {
    realShapedHistory();
    const before = snapshot();
    repairResumedClaudeTurns(db, { backupDir, now: NOW });
    expect(snapshot()).not.toEqual(before);
    expect(restoreResumeRepair(db)).toEqual({ facts: 13, turns: 5 });
    expect(snapshot()).toEqual(before);
    // The repair does not run again by itself after a restore.
    expect(repairResumedClaudeTurns(db, { backupDir, now: NOW }).state).toBe('skipped');
    expect(snapshot()).toEqual(before);
    expect(resumeRepairStatus(db).state).toBe('none');
  });

  it('restoreResumeRepair does nothing on a database that was never repaired', () => {
    realShapedHistory();
    const before = snapshot();
    expect(restoreResumeRepair(db)).toEqual({ facts: 0, turns: 0 });
    expect(snapshot()).toEqual(before);
  });
});

describe('the repair notice of GET /api/analytics/tracking', () => {
  const tracking = async () => {
    const a = express(); a.use('/api/analytics', createAnalyticsRouter(db));
    return (await request(a).get('/api/analytics/tracking')).body;
  };

  it('is none before any repair and on a fresh install', async () => {
    expect((await tracking()).repair).toEqual({ state: 'none' });
    repairResumedClaudeTurns(db, { backupDir, now: NOW });
    const body = await tracking();
    expect(body.repair).toEqual({ state: 'none' });
    expect(typeof body.trackingStartedAt).toBe('string');
  });

  it('is done with the figures after a repair', async () => {
    realShapedHistory();
    const result = repairDone();
    expect((await tracking()).repair).toEqual({ state: 'done', ranAt: '2026-11-28T12:00:00.000Z', turns: 5,
      outputTokensRemoved: result.outputTokensRemoved, costUsdRemoved: result.costUsdRemoved });
  });

  it('is failed with the error after a failure', async () => {
    realShapedHistory();
    repairResumedClaudeTurns(db, { backupDir, now: NOW, beforeCommit: () => { throw new Error('injected failure'); } });
    expect((await tracking()).repair).toEqual({ state: 'failed', error: 'injected failure' });
  });
});

describe('the repair at daemon start', () => {
  it('runs by itself when the app is built, with no request', () => {
    realShapedHistory();
    createApp({ db, skipPty: true, secretsDir: dir });
    expect(marker()).toMatchObject({ state: 'done', turns: 5, facts: 13 });
    expect(factOf('b1', B, FABLE).output).toBe(9080);
    expect(backupFiles()).toHaveLength(1);
  });

  it('a failure never stops the start', () => {
    realShapedHistory();
    const before = snapshot();
    fs.writeFileSync(path.join(dir, 'backups'), 'a file where the backup directory must be');
    expect(() => createApp({ db, skipPty: true, secretsDir: dir })).not.toThrow();
    expect(snapshot()).toEqual(before);
    expect(appState.get(db, RESUME_REPAIR_ERROR_KEY)).toBeTruthy();
  });
});
