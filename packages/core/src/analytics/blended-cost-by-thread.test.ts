// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { summary, blendedCostByThread } from './queries.js';

/*
 * `blendedCostByThread` is the blended cost of `summary()` for every surface (`surface: 'all'`),
 * with the part of each thread, from one read of the facts. analytics/overview.ts reads it for
 * the Cost tile and for the `costShare` insight.
 */
const DAY = '2026-11-20';
const OPUS = 'claude-opus-5';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const price = (input: number) => notionalValueUsd({ model: OPUS, input, output: 0, cacheRead: 0, cacheCreate: 0 })!;

describe('blendedCostByThread', () => {
  let d: Database.Database;
  const turn = (o: { id: string; terminalId: string; at: string; surface?: usageDb.Surface; projectId?: string; facts: Partial<Measurement>[] }) => {
    usageDb.openTurn(d, { id: o.id, terminalId: o.terminalId, projectId: o.projectId ?? 'proj1', provider: 'claude-code', model: OPUS, role: 'agent', startedAt: o.at, transport: 'structured', surface: o.surface ?? 'thread' });
    const context = { terminalId: o.terminalId, provider: 'claude-code', sessionId: 's', now: o.at };
    o.facts.forEach((f, i) => recordMeasurement(d, o.id, context, { ...zero, model: OPUS, source: 'structured', eventId: `${o.id}:${i}`, coverage: 'reported', ...f }));
    usageDb.closeTurn(d, o.id, new Date(Date.parse(o.at) + 60_000).toISOString(), 'idle');
  };
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    turn({ id: 'a', terminalId: 't1', at: `${DAY}T10:00:00.000Z`, facts: [{ input: 1_000_000 }, { kind: 'tool', toolCalls: 1, toolName: 'Read' }] });
    turn({ id: 'b', terminalId: 't1', at: `${DAY}T11:00:00.000Z`, facts: [{ input: 2_000_000 }, { kind: 'cost', reportedCostUsd: 1.5 }] });
    turn({ id: 'c', terminalId: 't2', at: `${DAY}T12:00:00.000Z`, surface: 'scheduled', projectId: 'proj2', facts: [{ input: 500_000, reportedCostUsd: 0.75 }, { kind: 'tool', toolCalls: 1, toolName: 'Bash' }] });
    turn({ id: 'd', terminalId: 'chat', at: `${DAY}T13:00:00.000Z`, surface: 'chat', facts: [{ input: 100_000 }, { kind: 'tool', toolCalls: 1, toolName: 'WebSearch' }] });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: `${DAY}T14:00:00.000Z`, durationMs: 60_000, tokens: zero, reportedCostUsd: 0.42 });
  });

  it('gives the blended dollars of every surface, and the part of each thread', () => {
    const cost = blendedCostByThread(d, {});
    const all = summary(d, { surface: 'all' });
    expect(cost.costUsd).toBeCloseTo(price(1_000_000) + 1.5 + 0.75 + price(100_000) + 0.42, 9);
    expect(cost.costUsd).toBeCloseTo(all.costUsd, 9);
    expect(cost.costEstimatedUsd).toBeCloseTo(all.costEstimatedUsd, 9);
    // A Chat or voice turn has no thread: its dollars are in the total, and in no thread.
    expect([...cost.byThread.keys()].sort()).toEqual(['t1', 't2']);
    expect(cost.byThread.get('t1')).toBeCloseTo(price(1_000_000) + 1.5, 9);
    expect(cost.byThread.get('t2')).toBeCloseTo(0.75, 9);
    // The threads alone are the summary of a range with no surface.
    expect([...cost.byThread.values()].reduce((a, b) => a + b, 0)).toBeCloseTo(summary(d, {}).costUsd, 9);
  });

  it('takes the range, the project and the provider as bound values', () => {
    expect(blendedCostByThread(d, { projectId: 'proj2' }).costUsd).toBeCloseTo(0.75, 9);
    expect(blendedCostByThread(d, { from: `${DAY}T11:30:00.000Z`, to: `${DAY}T13:30:00.000Z` }).costUsd).toBeCloseTo(0.75 + price(100_000), 9);
    expect(blendedCostByThread(d, { provider: "x' OR '1'='1" })).toEqual({ costUsd: 0, costEstimatedUsd: 0, byThread: new Map(), estimatedByThread: new Map(), unpricedThreads: new Set() });
  });

  // The Threads view (analytics/threads.ts) reads these two for each row: the estimated part, and "no price".
  it('gives the estimated part of each thread: the parts of a thread add up to its cost', () => {
    const cost = blendedCostByThread(d, {});
    expect([...cost.estimatedByThread.keys()].sort()).toEqual(['t1', 't2']);
    expect(cost.estimatedByThread.get('t1')).toBeCloseTo(price(1_000_000), 9); // turn `a`; turn `b` has a cost fact
    expect(cost.estimatedByThread.get('t2')).toBe(0);                          // every dollar of `c` was reported
    expect(cost.unpricedThreads).toEqual(new Set());
  });

  it('names the threads that hold tokens with no reported dollars and no list price', () => {
    turn({ id: 'e', terminalId: 't3', at: `${DAY}T15:00:00.000Z`, facts: [{ model: 'mystery-1', input: 5000 }] });
    turn({ id: 'f', terminalId: 't1', at: `${DAY}T16:00:00.000Z`, facts: [{ model: 'mystery-1', input: 5000 }] });
    // A cost fact covers its turn: the tokens of `g` need no price.
    turn({ id: 'g', terminalId: 't4', at: `${DAY}T17:00:00.000Z`, facts: [{ model: 'mystery-1', input: 5000 }, { kind: 'cost', reportedCostUsd: 0 }] });
    turn({ id: 'h', terminalId: 'chat', at: `${DAY}T18:00:00.000Z`, surface: 'chat', facts: [{ model: 'mystery-1', input: 5000 }] });
    const cost = blendedCostByThread(d, {});
    expect(cost.unpricedThreads).toEqual(new Set(['t1', 't3']));
    expect(cost.byThread.get('t3')).toBe(0);
    expect(cost.estimatedByThread.get('t3')).toBe(0);
    expect(cost.byThread.get('t1')).toBeCloseTo(price(1_000_000) + 1.5, 9);
    expect(cost.byThread.get('t4')).toBe(0);
  });
});
