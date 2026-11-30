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
import { series, summary, type GroupBy } from './queries.js';
import { overview } from './overview.js';
import { usageView } from './usage-view.js';
import { thread, threads } from './threads.js';

/*
 * Cost means one thing on the Analytics screen. The Cost tile of the Overview view
 * (overview().tiles.cost) and the Cost tile of the Usage view (summary().everySurface, which the
 * web view shows as it is) are the blended dollars of EVERY surface of the same filters: threads,
 * runs of a schedule, Chat, voice and plugin assist. It is also the total of the block
 * "By surface · cost" (summary().bySurface). The other figures of the summary stay thread turns.
 */
const OPUS = 'claude-opus-5';
const NO_PRICE = 'openrouter/mystery-1';
const D1 = '2026-11-20';
const D2 = '2026-11-21';
const NOW = new Date(`${D2}T23:00:00.000Z`);
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
const price = (input: number, output = 0) => notionalValueUsd({ model: OPUS, input, output, cacheRead: 0, cacheCreate: 0 })!;

interface TurnSpec {
  id: string; terminalId?: string; projectId?: string; provider?: string; transport?: 'structured' | 'pty' | 'runner';
  at: string; surface?: usageDb.Surface; facts?: Partial<Measurement>[];
}
function turn(d: Database.Database, o: TurnSpec): void {
  const provider = o.provider ?? 'claude-code';
  const terminalId = o.terminalId ?? 't1';
  usageDb.openTurn(d, { id: o.id, terminalId, projectId: o.projectId ?? 'proj1', provider, model: OPUS, role: 'agent', startedAt: o.at,
    transport: o.transport ?? 'structured', surface: o.surface ?? 'thread' });
  const context = { terminalId, provider, sessionId: 's', now: o.at };
  (o.facts ?? []).forEach((f, i) => recordMeasurement(d, o.id, context, { ...zero, model: OPUS, source: 'structured', eventId: `${o.id}:${i}`, coverage: 'reported', ...f }));
  usageDb.closeTurn(d, o.id, new Date(Date.parse(o.at) + 60_000).toISOString(), 'idle');
}

describe('the Cost tile of the Overview and of the Usage view is one number', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
    sessionsDb.create(d, { id: 'proj2', provider: 'codex', name: 'Project Two', workingDir: '/tmp/p2' });
    // A thread turn with no dollars: a list estimate.
    turn(d, { id: 'a', at: `${D1}T10:00:00.000Z`, facts: [{ input: 1_000_000, output: 100_000 }] });
    // A run of a schedule with reported dollars for the whole turn.
    turn(d, { id: 'b', terminalId: 't2', transport: 'runner', surface: 'scheduled', at: `${D1}T12:00:00.000Z`,
      facts: [{ input: 2_000_000 }, { kind: 'cost', model: '', reportedCostUsd: 1.5 }] });
    // A Codex thread turn in Project Two with reported dollars, and one with a model that has no list price.
    turn(d, { id: 'c', terminalId: 't3', projectId: 'proj2', provider: 'codex', at: `${D2}T08:00:00.000Z`, facts: [{ input: 300_000, reportedCostUsd: 0.75 }] });
    turn(d, { id: 'e', terminalId: 't3', projectId: 'proj2', provider: 'codex', at: `${D2}T08:30:00.000Z`, facts: [{ input: 700, model: NO_PRICE }] });
    // The other surfaces: Chat (an estimate), voice (dollars), plugin assist (dollars).
    recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt: `${D2}T09:00:10.000Z`, durationMs: 10_000, tokens: { input: 500_000, output: 0, cacheRead: 0, cacheCreate: 0 } });
    recordSurfaceTurn(d, { surface: 'voice', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: `${D2}T10:20:00.000Z`, durationMs: 1_200_000, tokens: { input: 300, output: 200, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
    recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', provider: 'claude-code', model: OPUS, endedAt: `${D2}T11:00:02.000Z`, durationMs: 2000, tokens: { input: 40, output: 20, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.25 });
  });

  const FILTERS = [
    {},
    { from: `${D2}T00:00:00.000Z` },
    { projectId: 'proj2' },
    { provider: 'claude-code' },
    { from: `${D1}T11:00:00.000Z`, provider: 'codex' },
  ];

  it('for each set of filters: the two tiles, the total of the surfaces, and the summary of every surface', () => {
    for (const filters of FILTERS) {
      const label = JSON.stringify(filters);
      const tile = overview(d, filters, NOW).tiles.cost;
      const s = summary(d, filters);
      expect(s.everySurface.costUsd, label).toBeCloseTo(tile.value, 9);
      expect(s.everySurface.costEstimatedUsd, label).toBeCloseTo(tile.estimatedUsd, 9);
      expect(s.everySurface.reportedCostUsd + s.everySurface.costEstimatedUsd, label).toBeCloseTo(s.everySurface.costUsd, 9);
      // The total of the block "By surface · cost".
      expect(Object.values(s.bySurface).reduce((n, surface) => n + surface.costUsd, 0), label).toBeCloseTo(tile.value, 9);
      // The same figures as a summary that asks for every surface.
      const all = summary(d, { ...filters, surface: 'all' });
      expect(s.everySurface.costUsd, label).toBeCloseTo(all.costUsd, 9);
      expect(s.everySurface.costEstimatedUsd, label).toBeCloseTo(all.costEstimatedUsd, 9);
      expect(all.everySurface, label).toEqual(s.everySurface);
    }
  });

  it('holds the dollars of Chat, voice and plugin assist, which the thread figures of the summary do not', () => {
    const s = summary(d, {});
    const tile = overview(d, {}, NOW).tiles.cost;
    // a: an estimate. b: $1.50. c: $0.75. e: no price. Chat: an estimate. Voice: $0.42. Assist: $0.25.
    const threads = price(1_000_000, 100_000) + 1.5 + 0.75;
    const others = price(500_000) + 0.42 + 0.25;
    expect(s.costUsd).toBeCloseTo(threads, 9);
    expect(s.everySurface.costUsd).toBeCloseTo(threads + others, 9);
    expect(tile.value).toBeCloseTo(threads + others, 9);
    expect(s.everySurface.reportedCostUsd).toBeCloseTo(1.5 + 0.75 + 0.42 + 0.25, 9);
    expect(s.everySurface.costEstimatedUsd).toBeCloseTo(price(1_000_000, 100_000) + price(500_000), 9);
    // The other figures of the summary stay thread turns.
    expect(s.turns).toBe(4);
  });

  it('says when a part of the usage has no cost figure: tokens with no dollars and no list price, or a turn with no measured usage', () => {
    // Turn `e` of Project Two has tokens of a model with no list price.
    expect(summary(d, { projectId: 'proj2' }).everySurface.costIsPartial).toBe(true);
    // The voice turn is measured, and its dollars are reported.
    expect(summary(d, { provider: 'openai' }).everySurface).toEqual({ costUsd: 0.42, costEstimatedUsd: 0, reportedCostUsd: 0.42, costIsPartial: false });
    // A thread turn with no usage at all.
    usageDb.openTurn(d, { id: 'n', terminalId: 't9', projectId: 'proj1', provider: 'grok', model: OPUS, role: 'agent', startedAt: `${D2}T12:00:00.000Z`, transport: 'pty', surface: 'thread' });
    usageDb.closeTurn(d, 'n', `${D2}T12:01:00.000Z`, 'idle');
    expect(summary(d, { provider: 'grok' }).everySurface).toEqual({ costUsd: 0, costEstimatedUsd: 0, reportedCostUsd: 0, costIsPartial: true });
  });

  /*
   * Review A2: each cost figure of the screen holds EVERY surface, so each list of costs adds up
   * to the Cost tile. (The lists by model and by project, and the cost chart, held the thread
   * turns only: $80 against a tile of $100 when Chat cost $20.)
   */
  it('the Usage lists "By model · cost" and "By project · cost" add up to the Cost tile, for each set of filters', () => {
    const sum = (rows: { costUsd: number }[]) => rows.reduce((n, row) => n + row.costUsd, 0);
    for (const filters of FILTERS) {
      const label = JSON.stringify(filters);
      const tile = overview(d, filters, NOW).tiles.cost.value;
      const v = usageView(d, filters);
      expect(sum(v.costByModel), `model ${label}`).toBeCloseTo(tile, 9);
      expect(sum(v.costByProject), `project ${label}`).toBeCloseTo(tile, 9);
      // The surface of the request is about the counts of the view: the cost lists hold every surface with it also.
      expect(usageView(d, { ...filters, surface: 'chat' }).costByModel, label).toEqual(v.costByModel);
      expect(usageView(d, { ...filters, surface: 'all' }).costByProject, label).toEqual(v.costByProject);
    }
  });

  it('by project: the cost that belongs to no project (Chat, voice, plugin assist) is ONE row with an empty key; by model: the voice model is a row', () => {
    const v = usageView(d, {});
    const none = v.costByProject.find((row) => row.key === '')!;
    expect(none).toMatchObject({ key: '', label: '', noPrice: false });
    expect(none.costUsd).toBeCloseTo(price(500_000) + 0.42 + 0.25, 9);
    expect(v.costByProject.map((row) => row.key).sort()).toEqual(['', 'proj1', 'proj2']);
    expect(v.costByModel.find((row) => row.key === 'gpt-realtime-2.1')).toEqual({ key: 'gpt-realtime-2.1', label: 'gpt-realtime-2.1', costUsd: 0.42, noPrice: false });
    // The counts of the view stay thread turns.
    expect(v.coverage.reduce((n, row) => n + row.measured + row.partial + row.noUsage, 0)).toBe(4);
  });

  it('the cost chart of every surface adds up to the Cost tile, for each split', () => {
    for (const filters of FILTERS) {
      const tile = overview(d, filters, NOW).tiles.cost.value;
      for (const groupBy of ['none', 'model', 'provider', 'project', 'surface'] as GroupBy[]) {
        const points = series(d, { ...filters, metric: 'cost', groupBy, surface: 'all' });
        expect(points.reduce((n, point) => n + point.value, 0), `${groupBy} ${JSON.stringify(filters)}`).toBeCloseTo(tile, 9);
      }
    }
  });

  it('the share of a thread is ONE number: the insight of the Overview, the detail of the thread, and the top threads divide by the cost of every surface', () => {
    // A thread that holds most of the cost, so the Overview shows the insight.
    turn(d, { id: 'big', terminalId: 'tBig', at: `${D2}T13:00:00.000Z`, facts: [{ kind: 'cost', model: '', reportedCostUsd: 12 }] });
    for (const filters of [{}, { from: `${D2}T00:00:00.000Z` }, { provider: 'claude-code' }]) {
      const label = JSON.stringify(filters);
      const o = overview(d, filters, NOW);
      const insight = o.insights.find((i) => i.id === 'costShare');
      expect(insight, label).toBeDefined();
      if (insight?.id !== 'costShare') continue;
      expect(insight.terminalId).toBe('tBig');
      expect(insight.totalUsd, label).toBeCloseTo(o.tiles.cost.value, 9);
      const one = thread(d, 'tBig', filters, NOW)!;
      expect(one.rangeShare, label).toBeCloseTo(insight.share, 12);
      expect(one.rangeShare, label).toBeCloseTo(12 / o.tiles.cost.value, 12);
      // The top threads: their cost against the same total.
      const list = threads(d, filters, NOW);
      const top = list.rows.map((row) => row.costUsd ?? 0).sort((a, b) => b - a).slice(0, 3).reduce((n, usd) => n + usd, 0);
      expect(list.topShare!.share, label).toBeCloseTo(top / o.tiles.cost.value, 12);
      expect(list.topShare!.share, label).toBeLessThan(1);
    }
  });

  it('an empty range has a cost of zero that is not partial', () => {
    expect(summary(d, { from: '2027-01-01T00:00:00.000Z' }).everySurface).toEqual({ costUsd: 0, costEstimatedUsd: 0, reportedCostUsd: 0, costIsPartial: false });
  });
});
