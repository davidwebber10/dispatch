// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import { recordMeasurement, type Measurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { summary, series } from './queries.js';
import { usageView } from './usage-view.js';

/*
 * The payload of the Usage view (analytics/usage-view.ts): the coverage by harness and transport,
 * how the turns end, the turn length, the tool calls for each turn, fast mode, and the blended
 * cost by model and by project.
 */
const ALL = { surface: 'all' } as const;
const D1 = '2026-11-20';
const D2 = '2026-11-21';
const OPUS = 'claude-opus-5';
const NO_PRICE = 'openrouter/mystery-1';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const price = (input: number, output = 0) => notionalValueUsd({ model: OPUS, input, output, cacheRead: 0, cacheCreate: 0 })!;

interface TurnSpec {
  id: string; terminalId?: string; projectId?: string; provider?: string; transport?: 'structured' | 'pty' | 'runner';
  at: string; seconds: number; outcome?: string; surface?: usageDb.Surface; fast?: 0 | 1; coverage?: 'missing' | 'unsupported';
  facts?: Partial<Measurement>[];
}

function newDb(): Database.Database {
  const d = new Database(':memory:');
  initSchema(d);
  sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
  sessionsDb.create(d, { id: 'proj2', provider: 'codex', name: 'Project Two', workingDir: '/tmp/p2' });
  return d;
}

/** One closed ledger turn with its facts. */
function turn(d: Database.Database, o: TurnSpec): void {
  const provider = o.provider ?? 'claude-code';
  const terminalId = o.terminalId ?? 't1';
  usageDb.openTurn(d, { id: o.id, terminalId, projectId: o.projectId ?? 'proj1', provider, model: OPUS, role: 'agent', startedAt: o.at,
    transport: o.transport ?? 'structured', surface: o.surface ?? 'thread', coverage: o.coverage });
  const context = { terminalId, provider, sessionId: 's', now: o.at };
  (o.facts ?? []).forEach((f, i) => recordMeasurement(d, o.id, context, { ...zero, model: OPUS, source: 'structured', eventId: `${o.id}:${i}`, coverage: 'reported', ...f }));
  usageDb.closeTurn(d, o.id, new Date(Date.parse(o.at) + o.seconds * 1000).toISOString(), o.outcome ?? 'idle');
  if (o.fast !== undefined) d.prepare('UPDATE usage_turns SET fast=? WHERE id=?').run(o.fast, o.id);
}
const tool = (): Partial<Measurement> => ({ kind: 'tool', toolCalls: 1, toolName: 'Read' });
const tools = (n: number): Partial<Measurement>[] => Array.from({ length: n }, tool);
const usage = (input: number, more: Partial<Measurement> = {}): Partial<Measurement> => ({ input, ...more });

describe('usageView: the payload of the Usage view', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = newDb();
    // Claude Code, Pretty. `a`: measured, 100 s, fast, 4 tool calls, no dollars (a list estimate).
    turn(d, { id: 'a', at: `${D1}T10:00:00.000Z`, seconds: 100, fast: 1, facts: [usage(1_000_000, { output: 100_000 }), ...tools(4)] });
    // `b`: a run of a schedule, 9 hours, standard speed, dollars for the whole turn (a cost fact with no model), 1 tool call.
    turn(d, { id: 'b', terminalId: 't2', transport: 'runner', surface: 'scheduled', at: `${D1}T12:00:00.000Z`, seconds: 9 * 3600, fast: 0,
      facts: [usage(2_000_000), { kind: 'cost', model: '', reportedCostUsd: 1.5 }, tool()] });
    // `c`: Codex in a terminal, no usage at all, 30 s, it asked the owner. Project Two.
    turn(d, { id: 'c', terminalId: 't3', projectId: 'proj2', provider: 'codex', transport: 'pty', at: `${D1}T13:00:00.000Z`, seconds: 30, outcome: 'needs_help' });
    // `e`: Claude Code, Pretty, a part of its usage, a model with no list price, 33 minutes, it failed. Project Two.
    turn(d, { id: 'e', projectId: 'proj2', at: `${D2}T08:00:00.000Z`, seconds: 2000, outcome: 'error',
      facts: [usage(700, { model: NO_PRICE, coverage: 'partial' }), ...tools(2)] });
    // `f`: Codex in a terminal, a transport that reports no usage, 6 s, the harness process ended.
    turn(d, { id: 'f', terminalId: 't3', projectId: 'proj2', provider: 'codex', transport: 'pty', coverage: 'unsupported', at: `${D2}T09:00:00.000Z`, seconds: 6, outcome: 'exit' });
    // `g`: a turn that a restart cut: no length.
    turn(d, { id: 'g', at: `${D2}T09:30:00.000Z`, seconds: 0, outcome: 'interrupted' });
    d.prepare("UPDATE usage_turns SET duration_ms=NULL WHERE id='g'").run();
    // Other surfaces: Chat (an estimate), voice (dollars, 20 minutes), plugin assist (dollars).
    recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt: `${D2}T09:00:10.000Z`, durationMs: 10_000, tokens: { input: 500_000, output: 0, cacheRead: 0, cacheCreate: 0 } });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: `${D2}T10:20:00.000Z`, durationMs: 1_200_000, tokens: { input: 300, output: 200, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
    recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', provider: 'claude-code', model: OPUS, endedAt: `${D2}T11:00:02.000Z`, durationMs: 2000, tokens: { input: 40, output: 20, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.25 });
  });

  describe('the coverage by harness and transport', () => {
    it('counts the thread turns of each harness and transport by coverage, the largest group first', () => {
      expect(usageView(d, {}).coverage).toEqual([
        { provider: 'claude-code', transport: 'structured', measured: 1, partial: 1, noUsage: 1 }, // a, e, g
        { provider: 'codex', transport: 'pty', measured: 0, partial: 0, noUsage: 2 },              // c (missing), f (unsupported)
        { provider: 'claude-code', transport: 'runner', measured: 1, partial: 0, noUsage: 0 },     // b
      ]);
    });
    it('adds up to the coverage of the summary of the same range', () => {
      for (const r of [{}, ALL, { provider: 'codex' }, { projectId: 'proj2' }, { from: `${D2}T00:00:00.000Z` }, { surface: 'voice' }]) {
        const rows = usageView(d, r).coverage;
        const c = summary(d, r).coverage;
        expect(rows.reduce((n, row) => n + row.measured, 0), JSON.stringify(r)).toBe(c.reported);
        expect(rows.reduce((n, row) => n + row.partial, 0), JSON.stringify(r)).toBe(c.partial);
        expect(rows.reduce((n, row) => n + row.noUsage, 0), JSON.stringify(r)).toBe(c.missing + c.unsupported);
      }
    });
    it('a turn from before the ledger has the transport `legacy`: partial with a message, no usage with none', () => {
      usageDb.insertClosed(d, { id: 'old-1', terminalId: 't1', projectId: 'proj1', provider: 'opencode', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:00:00.000Z`, endedAt: `${D1}T08:00:30.000Z`, outcome: 'idle', input: 10, output: 5, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false });
      usageDb.insertClosed(d, { id: 'old-2', terminalId: 't1', projectId: 'proj1', provider: 'opencode', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:10:00.000Z`, endedAt: `${D1}T08:10:30.000Z`, outcome: 'idle', input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 0, toolCalls: 0, backfilled: false });
      expect(usageView(d, { provider: 'opencode' }).coverage).toEqual([{ provider: 'opencode', transport: 'legacy', measured: 0, partial: 1, noUsage: 1 }]);
    });
    it('with every surface it also holds the turns of Chat, voice and plugin assist', () => {
      const rows = usageView(d, ALL).coverage;
      expect(rows.find((row) => row.provider === 'openai')).toEqual({ provider: 'openai', transport: 'structured', measured: 1, partial: 0, noUsage: 0 });
      expect(rows.reduce((n, row) => n + row.measured + row.partial + row.noUsage, 0)).toBe(9);
    });
  });

  describe('how the turns end', () => {
    it('counts finished, asked, error and interrupted turns, and they add up to the turns', () => {
      const v = usageView(d, {});
      // finished: a, b. asked: c. error: e. interrupted: g (a restart) and f (the process ended).
      expect(v.outcomes).toEqual({ finished: 2, asked: 1, error: 1, interrupted: 2, other: 0 });
      expect(Object.values(v.outcomes).reduce((n, x) => n + x, 0)).toBe(summary(d, {}).turns);
    });
    it('a run of a schedule that ended `scheduled` is finished, and an end that is not known is other', () => {
      d.prepare("UPDATE usage_turns SET outcome='scheduled' WHERE id='b'").run();
      d.prepare("UPDATE usage_turns SET outcome='something-new' WHERE id='a'").run();
      expect(usageView(d, {}).outcomes).toEqual({ finished: 1, asked: 1, error: 1, interrupted: 2, other: 1 });
    });
    it('follows the filters and the surface', () => {
      expect(usageView(d, { provider: 'codex' }).outcomes).toEqual({ finished: 0, asked: 1, error: 0, interrupted: 1, other: 0 });
      expect(usageView(d, ALL).outcomes).toEqual({ finished: 5, asked: 1, error: 1, interrupted: 2, other: 0 });
    });
  });

  describe('the turn length', () => {
    it('gives the median and five groups, over the turns that have a length', () => {
      // Lengths of the thread turns: 6 (f), 30 (c), 100 (a), 2000 (e), 32400 (b). `g` has no length.
      expect(usageView(d, {}).turnLength).toEqual({ turns: 5, medianSeconds: 100, buckets: [2, 1, 1, 0, 1] });
    });
    it('an even number of turns gives the mean of the two middle turns', () => {
      expect(usageView(d, { from: `${D2}T00:00:00.000Z` }).turnLength).toEqual({ turns: 2, medianSeconds: (6 + 2000) / 2, buckets: [1, 0, 1, 0, 0] });
    });
    // The ledger keeps a length as a float of milliseconds (59999.99997 for one minute): the groups compare whole milliseconds.
    it('the ends of the groups: 60 s is in "1 to 10 minutes", 600 s in "10 to 60 minutes", 3600 s and 6 hours in "1 to 6 hours"', () => {
      const e = newDb();
      [59, 60, 599, 600, 3599, 3600, 6 * 3600, 6 * 3600 + 1].forEach((seconds, i) => turn(e, { id: `x${i}`, terminalId: `x${i}`, at: `${D1}T00:00:00.000Z`, seconds }));
      expect(usageView(e, {}).turnLength.buckets).toEqual([1, 2, 2, 2, 1]);
      e.close();
    });
    it('is the median of the series of the same turns', () => {
      // One local day holds each turn of day 2: the series gives the same median for it.
      const day2 = series(d, { metric: 'duration', groupBy: 'none', from: `${D2}T00:00:00.000Z` });
      expect(day2).toEqual([{ day: D2, key: '', value: usageView(d, { from: `${D2}T00:00:00.000Z` }).turnLength.medianSeconds }]);
    });
    it('a turn from before the ledger has the time between its two instants', () => {
      const e = newDb();
      usageDb.insertClosed(e, { id: 'old-1', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:00:00.000Z`, endedAt: `${D1}T08:02:00.000Z`, outcome: 'idle', input: 10, output: 5, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false });
      const length = usageView(e, {}).turnLength;
      expect(length.turns).toBe(1);
      expect(length.medianSeconds).toBe(120);
      expect(length.buckets).toEqual([0, 1, 0, 0, 0]);
      e.close();
    });
    it('with one surface it is of the turns of that surface', () => {
      expect(usageView(d, { surface: 'voice' }).turnLength).toEqual({ turns: 1, medianSeconds: 1200, buckets: [0, 0, 1, 0, 0] });
    });
  });

  describe('the tool calls for each turn', () => {
    it('is the median over the turns that reported usage or a tool call', () => {
      // a: 4, b: 1, e: 2. The turns c, f and g reported nothing: they are not turns with 0 tool calls.
      expect(usageView(d, {}).toolCallsPerTurn).toEqual({ turns: 3, median: 2 });
    });
    it('a turn that reported usage and no tool call counts 0; an even number gives the mean of the two middle turns', () => {
      turn(d, { id: 'h', at: `${D2}T12:00:00.000Z`, seconds: 10, facts: [usage(10)] });
      expect(usageView(d, {}).toolCallsPerTurn).toEqual({ turns: 4, median: 1.5 }); // 0, 1, 2, 4
    });
    it('a turn with a tool call and no usage is in', () => {
      turn(d, { id: 'h', at: `${D2}T12:00:00.000Z`, seconds: 10, facts: tools(9) });
      expect(d.prepare("SELECT coverage FROM usage_turns WHERE id='h'").pluck().get()).toBe('missing');
      expect(usageView(d, {}).toolCallsPerTurn).toEqual({ turns: 4, median: 3 }); // 1, 2, 4, 9
    });
  });

  describe('fast mode', () => {
    it('counts the turns whose speed is known, and the ones of them in fast mode', () => {
      expect(usageView(d, {}).fast).toEqual({ known: 2, fast: 1 }); // a: fast, b: standard
      expect(usageView(d, { surface: 'scheduled' }).fast).toEqual({ known: 1, fast: 0 });
      expect(usageView(d, { provider: 'codex' }).fast).toEqual({ known: 0, fast: 0 });
      // The same count as the summary.
      expect(usageView(d, {}).fast.fast).toBe(summary(d, {}).fastTurns);
    });
  });

  describe('the blended cost by model and by project', () => {
    it('by model: reported dollars first, the list estimate otherwise; a cost fact with no model belongs to the model of its turn', () => {
      // Every surface: a cost figure of the screen always holds them all.
      const rows = usageView(d, {}).costByModel;
      expect(rows.map((row) => row.key)).toEqual([OPUS, 'gpt-realtime-2.1', NO_PRICE]);
      // a: an estimate. b: 1.5 reported for the whole turn, and no estimate for its tokens. Chat: an estimate. Plugin assist: 0.25.
      expect(rows[0]).toMatchObject({ key: OPUS, label: OPUS, noPrice: false });
      expect(rows[0].costUsd).toBeCloseTo(price(1_000_000, 100_000) + 1.5 + price(500_000) + 0.25, 9);
      // e: tokens with no reported dollars and no list price. Its cost is not known: it is not 0 dollars.
      expect(rows[2]).toEqual({ key: NO_PRICE, label: NO_PRICE, costUsd: 0, noPrice: true });
    });
    it('by project: the name of the project, the largest cost first', () => {
      const rows = usageView(d, {}).costByProject;
      // The cost of Chat, voice and plugin assist belongs to no project: one row with an empty key.
      expect(rows.map((row) => [row.key, row.label, row.noPrice])).toEqual([['proj1', 'Project One', false], ['', '', false], ['proj2', 'Project Two', true]]);
      expect(rows[0].costUsd).toBeCloseTo(price(1_000_000, 100_000) + 1.5, 9);
      expect(rows[1].costUsd).toBeCloseTo(price(500_000) + 0.42 + 0.25, 9);
      expect(rows[2].costUsd).toBe(0);
    });
    it('a project that was deleted keeps its id as its label', () => {
      d.prepare("UPDATE usage_turns SET project_id='gone' WHERE id='a'").run();
      expect(usageView(d, {}).costByProject.find((row) => row.key === 'gone')).toMatchObject({ label: 'gone' });
    });
    it('a model with reported dollars and no list price shows its dollars', () => {
      turn(d, { id: 'h', at: `${D2}T12:00:00.000Z`, seconds: 10, facts: [usage(900, { model: 'openrouter/paid-1', reportedCostUsd: 0.3 })] });
      expect(usageView(d, {}).costByModel.find((row) => row.key === 'openrouter/paid-1')).toEqual({ key: 'openrouter/paid-1', label: 'openrouter/paid-1', costUsd: 0.3, noPrice: false });
    });
    it('the rows add up to the cost of every surface of the summary (the Cost tile), for each range and surface', () => {
      for (const r of [{}, ALL, { provider: 'claude-code' }, { projectId: 'proj1' }, { from: `${D2}T00:00:00.000Z` }, { surface: 'voice' }, { surface: 'chat' }]) {
        const v = usageView(d, r);
        const total = summary(d, r).everySurface.costUsd;
        expect(v.costByModel.reduce((n, row) => n + row.costUsd, 0), `model ${JSON.stringify(r)}`).toBeCloseTo(total, 9);
        expect(v.costByProject.reduce((n, row) => n + row.costUsd, 0), `project ${JSON.stringify(r)}`).toBeCloseTo(total, 9);
      }
    });
    it('the voice model has its reported dollars, with each surface of the request', () => {
      for (const r of [{}, ALL, { surface: 'thread' }]) {
        expect(usageView(d, r).costByModel.find((row) => row.key === 'gpt-realtime-2.1'), JSON.stringify(r)).toEqual({ key: 'gpt-realtime-2.1', label: 'gpt-realtime-2.1', costUsd: 0.42, noPrice: false });
      }
    });
    it('a turn from before the ledger: its dollars when it has them, the list estimate otherwise', () => {
      usageDb.insertClosed(d, { id: 'old-1', terminalId: 't1', projectId: 'proj1', provider: 'opencode', model: 'unpriced-model', role: 'agent',
        startedAt: `${D1}T08:00:00.000Z`, endedAt: `${D1}T08:00:30.000Z`, outcome: 'idle', input: 10, output: 5, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false, costUsd: 0.07 });
      usageDb.insertClosed(d, { id: 'old-2', terminalId: 't1', projectId: 'proj2', provider: 'claude-code', model: OPUS, role: 'agent',
        startedAt: `${D1}T08:10:00.000Z`, endedAt: `${D1}T08:10:30.000Z`, outcome: 'idle', input: 1_000_000, output: 0, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false });
      const v = usageView(d, {});
      expect(v.costByModel.find((row) => row.key === 'unpriced-model')).toEqual({ key: 'unpriced-model', label: 'unpriced-model', costUsd: 0.07, noPrice: false });
      expect(v.costByProject.find((row) => row.key === 'proj2')!.costUsd).toBeCloseTo(price(1_000_000), 9);
      expect(v.costByModel.reduce((n, row) => n + row.costUsd, 0)).toBeCloseTo(summary(d, {}).everySurface.costUsd, 9);
    });
  });

  describe('the edges', () => {
    it('an empty ledger gives an empty payload', () => {
      const e = newDb();
      const empty = {
        coverage: [], outcomes: { finished: 0, asked: 0, error: 0, interrupted: 0, other: 0 },
        turnLength: { turns: 0, medianSeconds: null, buckets: [0, 0, 0, 0, 0] },
        toolCallsPerTurn: { turns: 0, median: null }, fast: { known: 0, fast: 0 }, costByModel: [], costByProject: [],
      };
      expect(usageView(e, {})).toEqual(empty);
      expect(usageView(e, ALL)).toEqual(empty);
      expect(usageView(e, { from: `${D1}T00:00:00.000Z`, to: `${D2}T00:00:00.000Z`, projectId: 'proj1', provider: 'codex' })).toEqual(empty);
      e.close();
    });
    it('an open turn is not in the payload', () => {
      const before = usageView(d, {});
      usageDb.openTurn(d, { id: 'open', terminalId: 't9', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent', startedAt: `${D2}T15:00:00.000Z`, transport: 'structured' });
      expect(usageView(d, {})).toEqual(before);
    });
    it('a range with a from and a to takes the turns that started in it', () => {
      const v = usageView(d, { from: `${D1}T00:00:00.000Z`, to: `${D2}T00:00:00.000Z` });
      expect(v.outcomes).toEqual({ finished: 2, asked: 1, error: 0, interrupted: 0, other: 0 });
      // Project Two has one turn in it (`c`), and that turn reported no usage: it has no cost row.
      expect(v.costByProject.map((row) => row.key)).toEqual(['proj1']);
    });
    it('each filter value is a bound value', () => {
      expect(usageView(d, { provider: "x' OR '1'='1" }).coverage).toEqual([]);
      expect(usageView(d, { surface: "chat' OR '1'='1" }).coverage).toEqual([]);
    });
  });
});
