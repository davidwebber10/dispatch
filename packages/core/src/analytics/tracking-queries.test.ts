// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { summary, series, top } from './queries.js';

/*
 * The analytics API for the tracking data: the surface filter and group, the cost, work-time and
 * tool-call series, the top tools and surfaces, and the compactions, fast turns and surfaces of
 * the summary.
 *
 * A query with no surface is about threads only (`thread` and `scheduled`); `surface: 'all'` asks
 * for every surface (surface-default.test.ts). A test here that reads across the surfaces says `ALL`.
 */
const ALL = { surface: 'all' } as const;
const D1 = '2026-11-20';
const D2 = '2026-11-21';
const OPUS = 'claude-opus-5';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

describe('analytics queries for the tracking data', () => {
  let d: Database.Database;
  /** One closed v1 thread turn with its facts. */
  const thread = (o: { id: string; terminalId: string; at: string; seconds: number; surface?: usageDb.Surface; provider?: string; fast?: 0 | 1; facts: Partial<Measurement>[] }) => {
    const provider = o.provider ?? 'claude-code';
    usageDb.openTurn(d, { id: o.id, terminalId: o.terminalId, projectId: 'proj1', provider, model: OPUS, role: 'agent', startedAt: o.at, transport: 'structured', surface: o.surface ?? 'thread' });
    const context = { terminalId: o.terminalId, provider, sessionId: 's', now: o.at };
    o.facts.forEach((f, i) => recordMeasurement(d, o.id, context, { ...zero, model: OPUS, source: 'structured', eventId: `${o.id}:${i}`, coverage: 'reported', ...f }));
    usageDb.closeTurn(d, o.id, new Date(Date.parse(o.at) + o.seconds * 1000).toISOString(), 'idle');
    if (o.fast !== undefined) d.prepare('UPDATE usage_turns SET fast=? WHERE id=?').run(o.fast, o.id);
  };
  const tool = (name: string | null): Partial<Measurement> => ({ kind: 'tool', toolCalls: 1, ...(name ? { toolName: name } : {}) });

  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
    terminalsDb.create(d, { id: 't1', sessionId: 'proj1', type: 'claude-code', label: 'Thread one' });
    terminalsDb.create(d, { id: 't2', sessionId: 'proj1', type: 'claude-code', label: 'Nightly run' });
    // Day 1. A thread turn with tools, a compaction, fast mode, and NO reported dollars: its cost is a list estimate.
    thread({ id: 'a', terminalId: 't1', at: `${D1}T10:00:00.000Z`, seconds: 100, fast: 1, facts: [
      { input: 1_000_000, output: 100_000 }, tool('Read'), tool('Read'), tool('mcp__dispatch__report_status'), tool(null), { kind: 'compaction' },
    ] });
    // Day 1. A run of a schedule with reported dollars (a cost fact for the whole turn) and a turn left open for 9 hours.
    thread({ id: 'b', terminalId: 't2', at: `${D1}T12:00:00.000Z`, seconds: 9 * 3600, surface: 'scheduled', fast: 0, facts: [
      { input: 2_000_000, output: 0 }, { kind: 'cost', reportedCostUsd: 1.5 }, tool('Bash'),
    ] });
    // Day 2. Chat (no dollars: estimate), voice (dollars), assist (dollars).
    recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt: `${D2}T09:00:10.000Z`, durationMs: 10_000, tokens: { input: 500_000, output: 0, cacheRead: 0, cacheCreate: 0 } });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: `${D2}T10:20:00.000Z`, durationMs: 1_200_000, tokens: { input: 300, output: 200, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
    recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', provider: 'claude-code', model: OPUS, endedAt: `${D2}T11:00:02.000Z`, durationMs: 2000, tokens: { input: 40, output: 20, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.25 });
  });
  const price = (input: number, output = 0) => notionalValueUsd({ model: OPUS, input, output, cacheRead: 0, cacheCreate: 0 })!;

  describe('the surface filter', () => {
    it('summary, series and top take a surface, as a bound value', () => {
      expect(summary(d, {}).turns).toBe(2);   // the thread turn and the run of the schedule
      expect(summary(d, ALL).turns).toBe(5);
      expect(summary(d, { surface: 'chat' })).toMatchObject({ turns: 1, threads: 0, totalTokens: 500_000 });
      expect(summary(d, { surface: 'scheduled' })).toMatchObject({ turns: 1, threads: 1, reportedCostUsd: 1.5 });
      expect(summary(d, { surface: "chat' OR '1'='1" }).turns).toBe(0);
      expect(series(d, { metric: 'tokens', groupBy: 'none', surface: 'voice' })).toEqual([{ day: D2, key: '', value: 500 }]);
      expect(series(d, { metric: 'turns', groupBy: 'none', surface: 'thread' })).toEqual([{ day: D1, key: '', value: 1 }]);
      expect(top(d, { dimension: 'model', surface: 'assist' })).toEqual([{ key: OPUS, label: OPUS, value: 60 }]);
      expect(top(d, { dimension: 'thread', surface: 'scheduled' })).toEqual([{ key: 't2', label: 'Nightly run', value: 2_000_000 }]);
      expect(top(d, { dimension: 'thread', surface: 'chat' })).toEqual([]); // a Chat row is never a thread
    });
    it('the median turn duration is of thread turns, or of the surface that is asked for', () => {
      expect(series(d, { metric: 'duration', groupBy: 'none' })).toEqual([{ day: D1, key: '', value: Math.round((100 + 9 * 3600) / 2) }]);
      expect(series(d, { metric: 'duration', groupBy: 'none', surface: 'voice' })).toEqual([{ day: D2, key: '', value: 1200 }]);
    });
  });

  describe('series', () => {
    it('groups by surface', () => {
      expect(series(d, { ...ALL, metric: 'turns', groupBy: 'surface' })).toEqual([
        { day: D1, key: 'scheduled', value: 1 }, { day: D1, key: 'thread', value: 1 },
        { day: D2, key: 'assist', value: 1 }, { day: D2, key: 'chat', value: 1 }, { day: D2, key: 'voice', value: 1 },
      ]);
      expect(series(d, { ...ALL, metric: 'tokens', groupBy: 'surface' }).find((p) => p.key === 'chat')).toEqual({ day: D2, key: 'chat', value: 500_000 });
      // With no surface, the groups are the two thread surfaces.
      expect(series(d, { metric: 'turns', groupBy: 'surface' })).toEqual([{ day: D1, key: 'scheduled', value: 1 }, { day: D1, key: 'thread', value: 1 }]);
    });
    it('cost is the blended dollars: reported dollars first, the list estimate otherwise', () => {
      const byDay = series(d, { ...ALL, metric: 'cost', groupBy: 'none' });
      expect(byDay.map((p) => p.day)).toEqual([D1, D2]);
      expect(byDay[0].value).toBeCloseTo(price(1_000_000, 100_000) + 1.5, 9);   // a: estimate; b: its reported dollars, no estimate for its tokens
      expect(byDay[1].value).toBeCloseTo(price(500_000) + 0.42 + 0.25, 9);      // chat: estimate; voice and assist: reported
      // The same rule as the summary: the days add up to its cost.
      expect(byDay.reduce((n, p) => n + p.value, 0)).toBeCloseTo(summary(d, ALL).costUsd, 9);
      // With no surface: the dollars of the thread turns, and the same rule.
      const threadDays = series(d, { metric: 'cost', groupBy: 'none' });
      expect(threadDays.map((p) => p.day)).toEqual([D1]);
      expect(threadDays[0].value).toBeCloseTo(byDay[0].value, 9);
      expect(threadDays[0].value).toBeCloseTo(summary(d, {}).costUsd, 9);
      const bySurface = Object.fromEntries(series(d, { ...ALL, metric: 'cost', groupBy: 'surface' }).map((p) => [p.key, p.value]));
      expect(bySurface.thread).toBeCloseTo(price(1_000_000, 100_000), 9);
      expect(bySurface.scheduled).toBeCloseTo(1.5, 9);
      expect(bySurface.chat).toBeCloseTo(price(500_000), 9);
      expect(bySurface.voice).toBeCloseTo(0.42, 9);
      expect(bySurface.assist).toBeCloseTo(0.25, 9);
      expect(series(d, { metric: 'cost', groupBy: 'none', surface: 'voice' })).toEqual([{ day: D2, key: '', value: 0.42 }]);
    });
    // 2026-11-29. A cost fact holds the dollars of its whole turn, and the harnesses write it with no model.
    it('cost by model: a cost fact that names no model belongs to the model of its turn', () => {
      d.prepare("UPDATE usage_facts SET model='' WHERE kind='cost' AND turn_id='b'").run();
      const byModel = series(d, { metric: 'cost', groupBy: 'model' });
      // Day 1, thread turns: `a` (an estimate) and `b` (1.5 reported for the whole turn). The two are turns of one model.
      expect(byModel.map((p) => [p.day, p.key])).toEqual([[D1, OPUS]]);
      expect(byModel[0].value).toBeCloseTo(price(1_000_000, 100_000) + 1.5, 9);
      // A turn with two models: the dollars of a usage fact stay with the model of that fact.
      thread({ id: 'two', terminalId: 't1', at: `${D2}T15:00:00.000Z`, seconds: 20, facts: [
        { input: 1_000_000 }, { input: 500, model: 'gpt-6-codex', reportedCostUsd: 0.2 }, { kind: 'cost', model: '', reportedCostUsd: 0.6 },
      ] });
      const day2 = Object.fromEntries(series(d, { metric: 'cost', groupBy: 'model', from: `${D2}T00:00:00.000Z` }).map((p) => [p.key, p.value]));
      expect(Object.keys(day2).sort()).toEqual([OPUS, 'gpt-6-codex']);
      expect(day2['gpt-6-codex']).toBeCloseTo(0.2, 9);
      expect(day2[OPUS]).toBeCloseTo(0.6, 9); // the cost fact covers the turn: no estimate for its tokens
      // The models of each surface add up to the cost of the summary.
      expect(series(d, { ...ALL, metric: 'cost', groupBy: 'model' }).reduce((n, p) => n + p.value, 0)).toBeCloseTo(summary(d, ALL).costUsd, 9);
    });
    it('workSeconds is the sum of the turn durations, each one capped at 6 hours', () => {
      expect(series(d, { ...ALL, metric: 'workSeconds', groupBy: 'none' })).toEqual([
        { day: D1, key: '', value: 100 + 6 * 3600 }, // the 9-hour turn counts 6 hours
        { day: D2, key: '', value: 10 + 1200 + 2 },
      ]);
      expect(series(d, { metric: 'workSeconds', groupBy: 'none' })).toEqual([{ day: D1, key: '', value: 100 + 6 * 3600 }]); // thread turns
      expect(series(d, { metric: 'workSeconds', groupBy: 'surface' }).find((p) => p.key === 'scheduled')).toEqual({ day: D1, key: 'scheduled', value: 6 * 3600 });
    });
    it('toolCalls is the number of tool calls', () => {
      expect(series(d, { ...ALL, metric: 'toolCalls', groupBy: 'none' })).toEqual([{ day: D1, key: '', value: 5 }, { day: D2, key: '', value: 0 }]);
      expect(series(d, { metric: 'toolCalls', groupBy: 'none' })).toEqual([{ day: D1, key: '', value: 5 }]); // thread turns
      expect(series(d, { metric: 'toolCalls', groupBy: 'surface' }).filter((p) => p.value > 0)).toEqual([{ day: D1, key: 'scheduled', value: 1 }, { day: D1, key: 'thread', value: 4 }]);
    });
  });

  describe('top', () => {
    it('dimension tool counts the tool facts by name, and leaves out a fact with no name', () => {
      expect(top(d, { dimension: 'tool' })).toEqual([
        { key: 'Read', label: 'Read', value: 2 },
        { key: 'Bash', label: 'Bash', value: 1 },
        { key: 'mcp__dispatch__report_status', label: 'mcp__dispatch__report_status', value: 1 },
      ]);
      expect(top(d, { dimension: 'tool', surface: 'scheduled' })).toEqual([{ key: 'Bash', label: 'Bash', value: 1 }]);
      expect(top(d, { dimension: 'tool', from: `${D2}T00:00:00.000Z` })).toEqual([]);
      expect(top(d, { dimension: 'tool', limit: 1 })).toHaveLength(1);
    });
    it('dimension surface gives the tokens of each surface', () => {
      expect(top(d, { ...ALL, dimension: 'surface' })).toEqual([
        { key: 'scheduled', label: 'scheduled', value: 2_000_000 },
        { key: 'thread', label: 'thread', value: 1_100_000 },
        { key: 'chat', label: 'chat', value: 500_000 },
        { key: 'voice', label: 'voice', value: 500 },
        { key: 'assist', label: 'assist', value: 60 },
      ]);
      expect(top(d, { dimension: 'surface' })).toEqual([
        { key: 'scheduled', label: 'scheduled', value: 2_000_000 }, { key: 'thread', label: 'thread', value: 1_100_000 },
      ]);
    });
  });

  describe('summary', () => {
    it('counts the compactions and the fast turns', () => {
      expect(summary(d, {})).toMatchObject({ compactions: 1, fastTurns: 1 });
      expect(summary(d, { surface: 'scheduled' })).toMatchObject({ compactions: 0, fastTurns: 0 });
      expect(summary(d, { from: `${D2}T00:00:00.000Z` })).toMatchObject({ compactions: 0, fastTurns: 0 });
    });
    // The Usage view (2026-11-29): the agent work and the tool calls of the range, from the rows that the summary reads.
    it('gives the agent work (each turn capped at 6 hours) and the tool calls of the surfaces of the range', () => {
      // Thread turns: `a` (100 s, 4 tool calls) and `b` (9 hours, which count 6 hours; 1 tool call).
      expect(summary(d, {})).toMatchObject({ workSeconds: 100 + 6 * 3600, toolCalls: 5 });
      expect(summary(d, ALL)).toMatchObject({ workSeconds: 100 + 6 * 3600 + 10 + 1200 + 2, toolCalls: 5 });
      expect(summary(d, { surface: 'voice' })).toMatchObject({ workSeconds: 1200, toolCalls: 0 });
      expect(summary(d, { surface: 'scheduled' })).toMatchObject({ workSeconds: 6 * 3600, toolCalls: 1 });
      // A range with no turn.
      expect(summary(d, { from: `${D2}T00:00:00.000Z` })).toMatchObject({ workSeconds: 0, toolCalls: 0 });
      // The rule of the series: its days add up to the figures of the summary.
      const days = (metric: 'workSeconds' | 'toolCalls', r: { surface?: string } = {}) => series(d, { ...r, metric, groupBy: 'none' }).reduce((n, p) => n + p.value, 0);
      expect(days('workSeconds')).toBe(summary(d, {}).workSeconds);
      expect(days('toolCalls')).toBe(summary(d, {}).toolCalls);
      expect(days('workSeconds', ALL)).toBe(summary(d, ALL).workSeconds);
    });
    it('an empty ledger has no agent work and no tool call; a ledger of legacy turns counts the time between their two instants', () => {
      const empty = new Database(':memory:');
      initSchema(empty);
      expect(summary(empty, {})).toMatchObject({ turns: 0, workSeconds: 0, toolCalls: 0 });
      expect(summary(empty, ALL)).toMatchObject({ turns: 0, workSeconds: 0, toolCalls: 0 });
      // Only rows from before the ledger: 30 seconds with 2 tool calls, and 7 hours (6 hours count) with 3.
      usageDb.insertClosed(empty, { id: 'old-1', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:00:00.000Z`, endedAt: `${D1}T08:00:30.000Z`, outcome: 'idle', input: 10, output: 5, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false });
      usageDb.insertClosed(empty, { id: 'old-2', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent',
        startedAt: `${D1}T09:00:00.000Z`, endedAt: `${D1}T16:00:00.000Z`, outcome: 'idle', input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0, toolCalls: 3, backfilled: false });
      expect(summary(empty, {})).toMatchObject({ turns: 2, workSeconds: 30 + 6 * 3600, toolCalls: 5 });
      empty.close();
    });
    it('bySurface gives the turns, tokens and blended dollars of each surface, and they add up to the totals', () => {
      const s = summary(d, ALL);
      expect(Object.keys(s.bySurface).sort()).toEqual(['assist', 'chat', 'scheduled', 'thread', 'voice']);
      expect(s.bySurface.thread).toMatchObject({ turns: 1, tokens: 1_100_000 });
      expect(s.bySurface.thread.costUsd).toBeCloseTo(price(1_000_000, 100_000), 9);
      expect(s.bySurface.scheduled).toEqual({ turns: 1, tokens: 2_000_000, costUsd: 1.5 });
      expect(s.bySurface.chat.costUsd).toBeCloseTo(price(500_000), 9);
      expect(s.bySurface.voice).toEqual({ turns: 1, tokens: 500, costUsd: 0.42 });
      expect(s.bySurface.assist).toEqual({ turns: 1, tokens: 60, costUsd: 0.25 });
      const all = Object.values(s.bySurface);
      expect(all.reduce((n, v) => n + v.turns, 0)).toBe(s.turns);
      expect(all.reduce((n, v) => n + v.tokens, 0)).toBe(s.totalTokens);
      expect(all.reduce((n, v) => n + v.costUsd, 0)).toBeCloseTo(s.costUsd, 9);
      // bySurface is the view across the surfaces: it does not follow the surface of the range.
      expect(summary(d, { surface: 'voice' }).bySurface).toEqual(s.bySurface);
      expect(summary(d, {}).bySurface).toEqual(s.bySurface);
      // With no surface, the totals are the thread and scheduled parts.
      const threads = summary(d, {});
      expect(threads.turns).toBe(s.bySurface.thread.turns + s.bySurface.scheduled.turns);
      expect(threads.totalTokens).toBe(s.bySurface.thread.tokens + s.bySurface.scheduled.tokens);
      expect(threads.costUsd).toBeCloseTo(s.bySurface.thread.costUsd + s.bySurface.scheduled.costUsd, 9);
    });
    it('a legacy turn (from before the ledger) is a thread turn, and its dollars follow the same rule in the series', () => {
      usageDb.insertClosed(d, { id: 'old-1', terminalId: 't1', projectId: 'proj1', provider: 'opencode', model: 'unpriced-model', role: 'agent',
        startedAt: `${D1}T08:00:00.000Z`, endedAt: `${D1}T08:00:30.000Z`, outcome: 'idle', input: 10, output: 5, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false, costUsd: 0.07 });
      usageDb.insertClosed(d, { id: 'old-2', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:10:00.000Z`, endedAt: `${D1}T08:10:30.000Z`, outcome: 'idle', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false });
      const s = summary(d, ALL);
      expect(s.bySurface.thread.turns).toBe(3);
      expect(series(d, { ...ALL, metric: 'cost', groupBy: 'none' }).reduce((n, p) => n + p.value, 0)).toBeCloseTo(s.costUsd, 9);
      expect(Object.values(s.bySurface).reduce((n, v) => n + v.costUsd, 0)).toBeCloseTo(s.costUsd, 9);
      // The same with no surface: the legacy turns are thread turns.
      const threads = summary(d, {});
      expect(threads.turns).toBe(4);
      expect(series(d, { metric: 'cost', groupBy: 'none' }).reduce((n, p) => n + p.value, 0)).toBeCloseTo(threads.costUsd, 9);
      expect(threads.costUsd).toBeCloseTo(s.bySurface.thread.costUsd + s.bySurface.scheduled.costUsd, 9);
      expect(series(d, { metric: 'toolCalls', groupBy: 'none' })[0]).toEqual({ day: D1, key: '', value: 7 });
    });
  });
});
