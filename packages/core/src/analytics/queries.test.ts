// Day buckets are local time, so the assertions below only hold in a known zone.
// Set it before anything reads the clock; a test that passes only in one timezone
// is a defect, not a quirk.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { summary, series, top, records } from './queries.js';

function turn(d: Database.Database, o: Partial<usageDb.ClosedTurnInput> & { id: string; startedAt: string }) {
  usageDb.insertClosed(d, {
    terminalId: 'term1', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5',
    role: 'agent', endedAt: o.startedAt, outcome: 'idle',
    input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    ...o,
  } as usageDb.ClosedTurnInput);
}

describe('analytics queries', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    turn(d, { id: 'a', startedAt: '2026-08-10T10:00:00.000Z', endedAt: '2026-08-10T10:00:30.000Z', input: 100, output: 50 });
    turn(d, { id: 'b', startedAt: '2026-08-10T22:00:00.000Z', endedAt: '2026-08-10T22:00:10.000Z', input: 10, output: 5, model: 'claude-sonnet-5' });
    turn(d, { id: 'c', startedAt: '2026-08-12T09:00:00.000Z', endedAt: '2026-08-12T09:01:00.000Z', input: 1, output: 2, projectId: 'proj2', terminalId: 'term2' });
  });

  it('summarises tokens, turns and threads', () => {
    const s = summary(d, {});
    expect(s.turns).toBe(3);
    expect(s.threads).toBe(2);
    expect(s.inputTokens).toBe(111);
    expect(s.outputTokens).toBe(57);
    expect(s.totalTokens).toBe(168);
  });

  // A turn that reported no usage at all is not a turn that used nothing. Codex can
  // settle through its error path with no tokenUsage frame, and a PTY thread emits
  // no frames at all. Those must be countable separately so the UI never shows them
  // as a measured zero.
  it('counts turns that reported no usage separately', () => {
    turn(d, { id: 'silent', startedAt: '2026-08-12T15:00:00.000Z', endedAt: '2026-08-12T15:00:05.000Z', messages: 0 });
    const s = summary(d, {});
    expect(s.turns).toBe(4);
    expect(s.unreportedTurns).toBe(1);
    expect(summary(d, { from: '2026-08-13T00:00:00.000Z' }).unreportedTurns).toBe(0);
  });

  it('filters by project and by date range', () => {
    expect(summary(d, { projectId: 'proj2' }).turns).toBe(1);
    expect(summary(d, { from: '2026-08-11T00:00:00.000Z' }).turns).toBe(1);
    expect(summary(d, { to: '2026-08-11T00:00:00.000Z' }).turns).toBe(2);
  });

  it('buckets a series by day and splits by model', () => {
    const pts = series(d, { metric: 'tokens', groupBy: 'model' });
    const day10 = pts.filter((p) => p.day === '2026-08-10');
    expect(day10.length).toBe(2);
    expect(day10.find((p) => p.key === 'claude-opus-5')!.value).toBe(150);
    expect(day10.find((p) => p.key === 'claude-sonnet-5')!.value).toBe(15);
  });

  it('counts turns per day when grouping is none', () => {
    const pts = series(d, { metric: 'turns', groupBy: 'none' });
    expect(pts.find((p) => p.day === '2026-08-10')!.value).toBe(2);
    expect(pts.find((p) => p.day === '2026-08-12')!.value).toBe(1);
  });

  it('excludes zero-duration rows from the duration metric', () => {
    turn(d, { id: 'z', startedAt: '2026-08-12T12:00:00.000Z', endedAt: '2026-08-12T12:00:00.000Z', outcome: 'interrupted' });
    const pts = series(d, { metric: 'duration', groupBy: 'none' });
    // 2026-08-12 has one real 60s turn; the interrupted row must not drag the mean to 30s
    expect(pts.find((p) => p.day === '2026-08-12')!.value).toBe(60);
  });

  it('ranks top projects by tokens', () => {
    const rows = top(d, { dimension: 'project' });
    expect(rows[0].key).toBe('proj1');
    expect(rows[0].value).toBe(165);
  });

  it('ranks top threads by tokens, labelled by the terminal label', () => {
    const rows = top(d, { dimension: 'thread' });
    expect(rows[0].key).toBe('term1');
    expect(rows[0].value).toBe(165);
  });

  // A model with no entry in pricing.ts must still have its tokens counted
  // normally in every total — analytics has no notion of a "priced" model.
  it('counts tokens from a model that has no price entry like any other model', () => {
    turn(d, {
      id: 'unpriced', startedAt: '2026-08-12T14:00:00.000Z', endedAt: '2026-08-12T14:00:10.000Z',
      model: 'some-future-model', input: 1_000_000, output: 0,
    });
    const s = summary(d, {});
    expect(s.inputTokens).toBe(1_000_111);
  });

  it('summary filtered by provider returns only that provider\'s turns', () => {
    turn(d, {
      id: 'codex1', startedAt: '2026-08-11T10:00:00.000Z', endedAt: '2026-08-11T10:00:20.000Z',
      provider: 'codex', model: 'gpt-5-codex', input: 20, output: 10,
    });
    const s = summary(d, { provider: 'codex' });
    expect(s.turns).toBe(1);
    expect(s.inputTokens).toBe(20);
    expect(s.outputTokens).toBe(10);
  });

  it('series filtered by provider only aggregates that provider\'s turns', () => {
    turn(d, {
      id: 'codex1', startedAt: '2026-08-11T10:00:00.000Z', endedAt: '2026-08-11T10:00:20.000Z',
      provider: 'codex', model: 'gpt-5-codex', input: 20, output: 10,
    });
    const pts = series(d, { provider: 'codex', metric: 'tokens', groupBy: 'none' });
    expect(pts.length).toBe(1);
    expect(pts[0].day).toBe('2026-08-11');
    expect(pts[0].value).toBe(30);
  });

  it('combines provider with project and date range, narrowing rather than overriding', () => {
    turn(d, {
      id: 'codex-proj1', startedAt: '2026-08-11T10:00:00.000Z', endedAt: '2026-08-11T10:00:20.000Z',
      provider: 'codex', projectId: 'proj1', input: 20, output: 10,
    });
    // Same provider, different project: must be excluded by the projectId filter.
    turn(d, {
      id: 'codex-proj2', startedAt: '2026-08-11T11:00:00.000Z', endedAt: '2026-08-11T11:00:20.000Z',
      provider: 'codex', projectId: 'proj2', input: 5, output: 5,
    });
    // Same provider and project, but outside the date range: must be excluded by the range filter.
    turn(d, {
      id: 'codex-proj1-late', startedAt: '2026-08-13T10:00:00.000Z', endedAt: '2026-08-13T10:00:20.000Z',
      provider: 'codex', projectId: 'proj1', input: 999, output: 999,
    });
    // Same project and inside the same date window, but a DIFFERENT provider: this row
    // is invisible to the projectId and date predicates, so only the provider predicate
    // can exclude it. Without this row the test would pass even if provider filtering
    // were deleted entirely, because projectId + date range alone already isolate the
    // 'codex-proj1' turn.
    turn(d, {
      id: 'claude-proj1-same-window', startedAt: '2026-08-11T12:00:00.000Z', endedAt: '2026-08-11T12:00:20.000Z',
      provider: 'claude-code', projectId: 'proj1', input: 500, output: 500,
    });
    const s = summary(d, {
      provider: 'codex', projectId: 'proj1',
      from: '2026-08-11T00:00:00.000Z', to: '2026-08-12T00:00:00.000Z',
    });
    expect(s.turns).toBe(1);
    expect(s.inputTokens).toBe(20);
    expect(s.outputTokens).toBe(10);
  });

  // Filtering to a provider whose turns never carried a usage frame (a PTY thread,
  // for instance) must surface those turns as unreported, not silently as a
  // measured zero.
  it('reports unreportedTurns when filtered to a provider whose usage was never reported', () => {
    turn(d, {
      id: 'pty1', startedAt: '2026-08-11T12:00:00.000Z', endedAt: '2026-08-11T12:00:05.000Z',
      provider: 'pty', model: '', messages: 0,
    });
    const s = summary(d, { provider: 'pty' });
    expect(s.turns).toBe(1);
    expect(s.unreportedTurns).toBe(1);
    expect(s.totalTokens).toBe(0);
  });

  it('returns zeroes for an unknown provider rather than throwing', () => {
    expect(() => summary(d, { provider: 'nonexistent-provider' })).not.toThrow();
    const s = summary(d, { provider: 'nonexistent-provider' });
    expect(s.turns).toBe(0);
    expect(s.totalTokens).toBe(0);
    expect(s.unreportedTurns).toBe(0);
  });

  /*
   * The "equivalent API value" figure the design promised (spec section 4). One
   * rule per model group: a priced model is valued at list rates; an unpriced
   * model is valued at the cost its provider actually reported (OpenCode's ACP
   * cost delta, stored in cost_usd); a model with neither contributes tokens but
   * no dollars, and marks the figure partial so the tile never understates
   * silently.
   */
  it('keeps list-price estimates separate from reported cost', () => {
    turn(d, {
      id: 'oc', startedAt: '2026-08-12T10:00:00.000Z', endedAt: '2026-08-12T10:00:10.000Z',
      provider: 'opencode', model: 'openrouter/z-ai/glm-5.2',
      input: 1311, output: 6, cacheRead: 7425, costUsd: 0.0024469632,
    });
    const s = summary(d, {});
    // opus: (101 in × $5 + 52 out × $25) / 1e6; sonnet 5: (10 × $2 + 5 × $10) / 1e6
    expect(s.apiValueUsd).toBeCloseTo(0.001805 + 0.00007, 9);
    expect(s.valueIsPartial).toBe(true);
  });

  it('flags the value partial when tokens exist that are neither priced nor costed', () => {
    turn(d, {
      id: 'codex-unpriced', startedAt: '2026-08-12T11:00:00.000Z', endedAt: '2026-08-12T11:00:10.000Z',
      provider: 'codex', model: 'gpt-5.6-sol', input: 500, output: 100,
    });
    const s = summary(d, {});
    expect(s.valueIsPartial).toBe(true);
    // The known part still prices; the unknown part adds nothing rather than a guess.
    expect(s.apiValueUsd).toBeCloseTo(0.001875, 9);
  });

  /*
   * Granularity guard: partial is judged per TURN, not per model group. Every
   * OpenCode turn recorded before cost capture shipped carries cost_usd 0 — one
   * new costed turn of the same model must not hide those tokens behind an
   * unbadged figure.
   */
  it('flags partial when an unpriced model mixes costed and uncosted turns', () => {
    turn(d, {
      id: 'oc-old', startedAt: '2026-08-12T09:30:00.000Z', endedAt: '2026-08-12T09:30:10.000Z',
      provider: 'opencode', model: 'openrouter/z-ai/glm-5.2', input: 500, output: 0,
    });
    turn(d, {
      id: 'oc-new', startedAt: '2026-08-12T10:00:00.000Z', endedAt: '2026-08-12T10:00:10.000Z',
      provider: 'opencode', model: 'openrouter/z-ai/glm-5.2', input: 100, output: 5, costUsd: 0.002,
    });
    const s = summary(d, {});
    expect(s.valueIsPartial).toBe(true);
    expect(s.apiValueUsd).toBeCloseTo(0.001875, 9);
    expect(s.reportedCostUsd).toBeCloseTo(0.002, 9);
  });

  it('the api value respects the same filters as every other figure', () => {
    turn(d, {
      id: 'oc', startedAt: '2026-08-12T10:00:00.000Z', endedAt: '2026-08-12T10:00:10.000Z',
      provider: 'opencode', model: 'openrouter/z-ai/glm-5.2',
      input: 1311, output: 6, cacheRead: 7425, costUsd: 0.0024469632,
    });
    const s = summary(d, { provider: 'opencode' });
    expect(s.apiValueUsd).toBe(0);
    expect(s.reportedCostUsd).toBeCloseTo(0.0024469632, 9);
    expect(s.valueIsPartial).toBe(true);
  });

  /*
   * COST: for each turn and model, the dollars the harness reported when it reported
   * them, and the list-price estimate when it did not. `costEstimatedUsd` is the
   * estimated part.
   */
  describe('the blended cost', () => {
    const OPUS = 'claude-opus-5-5';
    let e: Database.Database;
    const ledgerTurn = (id: string, at: string) => {
      usageDb.openTurn(e, { id, terminalId: 'term1', projectId: 'proj1', provider: 'claude-code', model: 'opus', role: '', startedAt: at, transport: 'structured' });
      return (m: Partial<Measurement>) => recordMeasurement(e, id, { terminalId: 'term1', provider: 'claude-code', sessionId: 's', now: at },
        { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: OPUS, source: 'structured', ...m });
    };
    beforeEach(() => { e = new Database(':memory:'); initSchema(e); });

    it('uses the reported dollars of a measurement and estimates a measurement that has none', () => {
      // Turn 1: the CLI reported dollars per model (the list price would be $20).
      ledgerTurn('reported', '2026-08-10T10:00:00.000Z')({ eventId: 'r1', output: 1_000_000, reportedCostUsd: 7.01 });
      usageDb.closeTurn(e, 'reported', '2026-08-10T10:00:30.000Z', 'idle');
      // Turn 2: a terminal thread, tokens only: 1M output of claude-opus-5-5 = $20 at list price.
      ledgerTurn('estimated', '2026-08-10T11:00:00.000Z')({ eventId: 'e1', output: 1_000_000 });
      usageDb.closeTurn(e, 'estimated', '2026-08-10T11:00:30.000Z', 'idle');
      const s = summary(e, {});
      expect(s.reportedCostUsd).toBeCloseTo(7.01, 9);
      expect(s.costEstimatedUsd).toBeCloseTo(20, 9);
      expect(s.costUsd).toBeCloseTo(27.01, 9);
      expect(s.apiValueUsd).toBeCloseTo(40, 9); // unchanged: every token at list price
    });

    it('does not count a turn two times when it has tokens and a turn-level reported cost', () => {
      // The counter path: usage facts with no dollars, and one cost fact for the turn.
      const add = ledgerTurn('both', '2026-08-10T10:00:00.000Z');
      add({ eventId: 'u1', output: 1_000_000 });
      add({ eventId: 'u2', model: 'claude-fable-5-2', output: 1_000_000 });
      add({ eventId: 'c1', kind: 'cost', model: 'opus', reportedCostUsd: 3 });
      usageDb.closeTurn(e, 'both', '2026-08-10T10:00:30.000Z', 'idle');
      const s = summary(e, {});
      expect(s.costUsd).toBeCloseTo(3, 9);
      expect(s.costEstimatedUsd).toBe(0);
      expect(s.reportedCostUsd).toBeCloseTo(3, 9);
    });

    it('estimates only the model of a turn that has no reported dollars', () => {
      const add = ledgerTurn('mixed', '2026-08-10T10:00:00.000Z');
      add({ eventId: 'm1', output: 1_000_000, reportedCostUsd: 5 });
      add({ eventId: 'm2', model: 'claude-sonnet-5-5', output: 1_000_000 }); // $10 at list price
      add({ eventId: 'm3', model: 'some-future-model', output: 1_000_000 }); // no price: not valued
      usageDb.closeTurn(e, 'mixed', '2026-08-10T10:00:30.000Z', 'idle');
      const s = summary(e, {});
      expect(s.costUsd).toBeCloseTo(15, 9);
      expect(s.costEstimatedUsd).toBeCloseTo(10, 9);
      expect(s.valueIsPartial).toBe(true);
    });

    it('covers turns from before the ledger and obeys the filters', () => {
      turn(e, { id: 'old-priced', startedAt: '2026-08-10T10:00:00.000Z', endedAt: '2026-08-10T10:00:30.000Z', model: OPUS, output: 1_000_000 });
      turn(e, { id: 'old-reported', startedAt: '2026-08-12T10:00:00.000Z', endedAt: '2026-08-12T10:00:10.000Z',
        provider: 'opencode', model: 'openrouter/z-ai/glm-5.2', input: 100, output: 5, costUsd: 0.002 });
      const s = summary(e, {});
      expect(s.costEstimatedUsd).toBeCloseTo(20, 9);
      expect(s.costUsd).toBeCloseTo(20.002, 9);
      expect(summary(e, { provider: 'opencode' })).toMatchObject({ costEstimatedUsd: 0 });
      expect(summary(e, { provider: 'opencode' }).costUsd).toBeCloseTo(0.002, 9);
      expect(summary(e, { from: '2026-09-01T00:00:00.000Z' })).toMatchObject({ costUsd: 0, costEstimatedUsd: 0 });
    });

    it('names the price table version of this change', () => {
      expect(summary(e, {}).pricingVersion).toBe('claude-list-2026-11-28');
    });
  });

  /*
   * Real data has turns left open for days: one of 109.5 hours with 0 output tokens and
   * outcome `exit`. That is a thread nobody closed, not a long turn, and it must not be
   * the "Longest turn" record.
   */
  it('the longest turn record ignores a 109-hour exit turn with no usage', () => {
    turn(d, { id: 'stuck', startedAt: '2026-08-01T00:00:00.000Z', endedAt: '2026-08-05T13:30:00.000Z', outcome: 'exit', messages: 0 });
    expect(records(d).longestTurnSeconds).toBe(60);
  });

  it('the longest turn record counts only turns that reported usage and ended idle, needs_help or scheduled', () => {
    turn(d, { id: 'err', startedAt: '2026-08-02T00:00:00.000Z', endedAt: '2026-08-02T05:00:00.000Z', outcome: 'error', output: 5 });
    turn(d, { id: 'int', startedAt: '2026-08-03T00:00:00.000Z', endedAt: '2026-08-03T05:00:00.000Z', outcome: 'interrupted', output: 5 });
    turn(d, { id: 'silent-idle', startedAt: '2026-08-04T00:00:00.000Z', endedAt: '2026-08-04T05:00:00.000Z', outcome: 'idle', messages: 0 });
    expect(records(d).longestTurnSeconds).toBe(60);
    turn(d, { id: 'ask', startedAt: '2026-08-06T00:00:00.000Z', endedAt: '2026-08-06T00:02:00.000Z', outcome: 'needs_help', output: 5 });
    expect(records(d).longestTurnSeconds).toBe(120);
    turn(d, { id: 'wake', startedAt: '2026-08-07T00:00:00.000Z', endedAt: '2026-08-07T00:03:00.000Z', outcome: 'scheduled', output: 5 });
    expect(records(d).longestTurnSeconds).toBe(180);
    // A ledger turn (telemetry_version 1) uses its stored duration.
    usageDb.openTurn(d, { id: 'v1', terminalId: 'term1', projectId: 'proj1', provider: 'claude-code', model: '', role: '', startedAt: '2026-08-08T00:00:00.000Z', transport: 'structured' });
    usageDb.closeTurn(d, 'v1', '2026-08-08T00:10:00.000Z', 'idle');
    expect(records(d).longestTurnSeconds).toBe(180); // no usage fact: not a record
    d.prepare("UPDATE usage_turns SET messages=1 WHERE id='v1'").run();
    expect(records(d).longestTurnSeconds).toBe(600);
  });

  it('the duration series is the median of a bucket, not the mean', () => {
    const day = '2026-08-20';
    turn(d, { id: 'd1', startedAt: `${day}T01:00:00.000Z`, endedAt: `${day}T01:00:10.000Z` });
    turn(d, { id: 'd2', startedAt: `${day}T02:00:00.000Z`, endedAt: `${day}T02:00:20.000Z` });
    turn(d, { id: 'd3', startedAt: `${day}T03:00:00.000Z`, endedAt: `${day}T05:30:00.000Z` }); // 9000 s
    const point = () => series(d, { metric: 'duration', groupBy: 'none' }).find((p) => p.day === day);
    expect(point()).toEqual({ day, key: '', value: 20 });
    // An even count: the mean of the two middle values.
    turn(d, { id: 'd4', startedAt: `${day}T06:00:00.000Z`, endedAt: `${day}T06:00:40.000Z` });
    expect(point()!.value).toBe(30);
  });

  it('the duration series keeps one median per key and stays in day order', () => {
    turn(d, { id: 'e1', startedAt: '2026-08-10T12:00:00.000Z', endedAt: '2026-08-10T12:05:00.000Z', outcome: 'needs_help' });
    const pts = series(d, { metric: 'duration', groupBy: 'outcome' });
    expect(pts).toEqual([
      { day: '2026-08-10', key: 'idle', value: 20 },        // 30 s and 10 s
      { day: '2026-08-10', key: 'needs_help', value: 300 },
      { day: '2026-08-12', key: 'idle', value: 60 },
    ]);
  });

  it('reports all-time records', () => {
    const r = records(d);
    expect(r.totalTokens).toBe(168);
    expect(r.busiestDay).toBe('2026-08-10');
    expect(r.topModel).toBe('claude-opus-5');
    expect(r.activeDays).toBe(2);
  });
});

describe('claude-haiku-5-5 in Analytics (owner decision AN-11)', () => {
  it('values Haiku 5.5 tokens at $0.10 and $0.50 per million, in the API value and in the estimated cost', () => {
    const d = new Database(':memory:');
    initSchema(d);
    turn(d, { id: 'h', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:00:30.000Z', model: 'claude-haiku-5-5', input: 1_000_000, output: 1_000_000 });
    const s = summary(d, {});
    expect(s.apiValueUsd).toBeCloseTo(0.6, 9); // $6.00 at the claude-haiku-4-5 rates the row held before
    expect(s.costEstimatedUsd).toBeCloseTo(0.6, 9);
    expect(s.costUsd).toBeCloseTo(0.6, 9);
  });

  it('keeps the value of claude-haiku-4-5 tokens', () => {
    const d = new Database(':memory:');
    initSchema(d);
    turn(d, { id: 'h4', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:00:30.000Z', model: 'claude-haiku-4-5-20251001', input: 1_000_000, output: 1_000_000 });
    expect(summary(d, {}).apiValueUsd).toBeCloseTo(6, 9);
  });
});

describe('claude-sonnet-5 and claude-fable-5-1 in Analytics (owner decision AN-13)', () => {
  it('values a Fable 5.1 cache read at $0.25 and Sonnet 5 at $2 and $10 per million', () => {
    const d = new Database(':memory:');
    initSchema(d);
    turn(d, { id: 'f', startedAt: '2026-11-20T10:00:00.000Z', endedAt: '2026-11-20T10:00:30.000Z', model: 'claude-fable-5-1', cacheRead: 1_000_000 });
    expect(summary(d, {}).apiValueUsd).toBeCloseTo(0.25, 9); // $1.00 before
    expect(summary(d, {}).costEstimatedUsd).toBeCloseTo(0.25, 9);
    turn(d, { id: 's', startedAt: '2026-11-20T11:00:00.000Z', endedAt: '2026-11-20T11:00:30.000Z', model: 'claude-sonnet-5', input: 1_000_000, output: 1_000_000 });
    expect(summary(d, {}).apiValueUsd).toBeCloseTo(0.25 + 12, 9); // + $18.00 before
  });
});
