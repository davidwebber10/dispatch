// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { series, summary, type GroupBy, type Metric } from './queries.js';

/*
 * One word means one number on the whole screen. The main chart of the Usage view shows a metric
 * with a split: the series of a split must add up to the same metric with no split, for each
 * metric and each split. ("Turns" by model counted a turn with two models two times, and left out
 * a turn with no fact: 805 against a tile of 918 on a ledger of 3,000 turns.)
 */
const OPUS = 'claude-opus-5';
const SONNET = 'claude-sonnet-5';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

interface TurnSpec {
  id: string; terminalId?: string; projectId?: string; provider?: string; model?: string; at: string; seconds?: number; outcome?: string;
  surface?: usageDb.Surface; facts?: Partial<Measurement>[];
}
function turn(d: Database.Database, o: TurnSpec): void {
  const provider = o.provider ?? 'claude-code';
  const terminalId = o.terminalId ?? 't1';
  usageDb.openTurn(d, { id: o.id, terminalId, projectId: o.projectId ?? 'proj1', provider, model: o.model ?? OPUS, role: 'agent', startedAt: o.at, transport: 'structured', surface: o.surface ?? 'thread' });
  const context = { terminalId, provider, sessionId: 's', now: o.at };
  (o.facts ?? []).forEach((f, i) => recordMeasurement(d, o.id, context, { ...zero, model: o.model ?? OPUS, source: 'structured', eventId: `${o.id}:${i}`, coverage: 'reported', ...f }));
  usageDb.closeTurn(d, o.id, new Date(Date.parse(o.at) + (o.seconds ?? 60) * 1000).toISOString(), o.outcome ?? 'idle');
}
const tool = (): Partial<Measurement> => ({ kind: 'tool', toolCalls: 1, toolName: 'Read' });

describe('series: the series of a split add up to the metric with no split', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
    sessionsDb.create(d, { id: 'proj2', provider: 'codex', name: 'Project Two', workingDir: '/tmp/p2' });
    // A turn with usage of TWO models, and tool calls.
    turn(d, { id: 'a', at: '2026-11-20T10:00:00.000Z', seconds: 100, facts: [{ input: 1_000_000, output: 50_000 }, { input: 400_000, output: 9_000, model: SONNET }, tool(), tool()] });
    // A turn with NO fact at all: it is a turn, with a length.
    turn(d, { id: 'b', at: '2026-11-20T11:00:00.000Z', seconds: 30, outcome: 'needs_help' });
    // A turn with reported dollars for the whole turn (a cost fact with no model), in another project and harness.
    turn(d, { id: 'c', terminalId: 't2', projectId: 'proj2', provider: 'codex', model: SONNET, at: '2026-11-21T09:00:00.000Z', seconds: 200,
      facts: [{ input: 2_000_000, model: SONNET }, { kind: 'cost', model: '', reportedCostUsd: 1.5 }, tool()] });
    // A turn with no model, a run of a schedule, a turn that failed, and a turn with reported dollars on its usage.
    turn(d, { id: 'e', model: '', at: '2026-11-21T10:00:00.000Z', seconds: 10, outcome: 'error', facts: [tool()] });
    turn(d, { id: 'f', terminalId: 't3', surface: 'scheduled', at: '2026-11-22T08:00:00.000Z', seconds: 40, outcome: 'scheduled', facts: [{ input: 300_000, reportedCostUsd: 0.75 }] });
    turn(d, { id: 'g', at: '2026-11-22T09:00:00.000Z', seconds: 0, outcome: 'interrupted' });
    // A turn from before the ledger: its figures are on the turn.
    turn(d, { id: 'h', at: '2026-11-19T09:00:00.000Z', seconds: 50 });
    d.prepare("UPDATE usage_turns SET telemetry_version = 0, input_tokens = 5000, output_tokens = 700, messages = 2, tool_calls = 3, cost_usd = 0.2 WHERE id = 'h'").run();
  });

  const METRICS: Metric[] = ['turns', 'workSeconds', 'toolCalls', 'tokens', 'outputTokens', 'cost'];
  const SPLITS: GroupBy[] = ['model', 'provider', 'project', 'outcome'];
  const total = (metric: Metric, groupBy: GroupBy) => series(d, { metric, groupBy }).reduce((n, point) => n + point.value, 0);

  it.each(METRICS)('%s: each split adds up to the total', (metric) => {
    const whole = total(metric, 'none');
    expect(whole).toBeGreaterThan(0);
    for (const split of SPLITS) expect(total(metric, split), `${metric} by ${split}`).toBeCloseTo(whole, 6);
  });

  it('the totals are the figures of the summary', () => {
    const s = summary(d, {});
    expect(total('turns', 'none')).toBe(s.turns);
    expect(total('turns', 'model')).toBe(7);
    expect(total('toolCalls', 'none')).toBe(s.toolCalls);
    expect(total('workSeconds', 'none')).toBe(s.workSeconds);
    expect(total('tokens', 'none')).toBe(s.totalTokens);
    expect(total('cost', 'none')).toBeCloseTo(s.costUsd, 9);
  });

  it('turns by model: a turn belongs to the model of the turn, one time; a turn with no model has the empty key', () => {
    const byModel = new Map<string, number>();
    for (const point of series(d, { metric: 'turns', groupBy: 'model' })) byModel.set(point.key, (byModel.get(point.key) ?? 0) + point.value);
    // `a` used two models: it is one turn of its own model. `b`, `g` and `h` have no fact: they are turns.
    expect(Object.fromEntries(byModel)).toEqual({ [OPUS]: 5, [SONNET]: 1, '': 1 });
    // Each day also: the days of the split are the days of the total.
    const days = (groupBy: GroupBy) => [...new Set(series(d, { metric: 'turns', groupBy }).map((point) => point.day))].sort();
    expect(days('model')).toEqual(days('none'));
  });
});
