// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { recordMeasurement } from '../db/telemetry.js';
import { recordSurfaceTurn } from './surfaces.js';
import { notionalValueUsd } from './pricing.js';
import { summary, series, top, records, type Range, type Metric, type GroupBy, type Dimension } from './queries.js';

/*
 * The existing API keeps its meaning. The Usage page sends no `surface`. Before the ledger held
 * other surfaces, every answer was an answer about threads. So:
 *
 *   no `surface`     the turns of threads only (`thread` and `scheduled`)
 *   surface: 'all'   every surface
 *   surface: <name>  that surface only
 *
 * `summary().bySurface` is the view across the surfaces: it is the same for each of the three.
 *
 * The scenario: one thread turn, then one voice session, five failed plugin assist calls and one
 * Chat turn. With no `surface`, each answer is the answer of a ledger that holds the thread turn only.
 */
const DAY = '2026-11-20';
const OPUS = 'claude-opus-5';
const VOICE_MODEL = 'gpt-realtime-2.1';
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

function ledger(withOtherSurfaces: boolean): Database.Database {
  const d = new Database(':memory:');
  initSchema(d);
  sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
  terminalsDb.create(d, { id: 't1', sessionId: 'proj1', type: 'claude-code', label: 'Thread one' });
  // The thread turn: a priced model, reported usage, two tool calls, 30 seconds.
  const at = `${DAY}T10:00:00.000Z`;
  usageDb.openTurn(d, { id: 'thread-1', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: 'agent', startedAt: at, transport: 'structured', surface: 'thread' });
  const context = { terminalId: 't1', provider: 'claude-code', sessionId: 's', now: at };
  recordMeasurement(d, 'thread-1', context, { ...zero, input: 1000, output: 500, model: OPUS, source: 'structured', eventId: 'msg_1', coverage: 'reported' });
  recordMeasurement(d, 'thread-1', context, { ...zero, model: OPUS, source: 'structured', eventId: 'toolu_1', kind: 'tool', toolCalls: 1, toolName: 'Read' });
  recordMeasurement(d, 'thread-1', context, { ...zero, model: OPUS, source: 'structured', eventId: 'toolu_2', kind: 'tool', toolCalls: 1, toolName: 'Bash' });
  usageDb.closeTurn(d, 'thread-1', `${DAY}T10:00:30.000Z`, 'idle');
  if (!withOtherSurfaces) return d;

  // One voice session of 20 minutes: more tokens than the thread, a model with no list price, reported dollars.
  recordSurfaceTurn(d, { surface: 'voice', key: 'v1', terminalId: 'voice', provider: 'openai', model: VOICE_MODEL, endedAt: `${DAY}T12:20:00.000Z`, durationMs: 1_200_000,
    tokens: { input: 30_000, output: 20_000, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
  // Five plugin assist calls that failed: no model, no tokens.
  for (let i = 0; i < 5; i++) recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', provider: 'claude-code', model: '', endedAt: `${DAY}T13:0${i}:00.000Z`, durationMs: 400, outcome: 'error',
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 } });
  // One Chat turn.
  recordSurfaceTurn(d, { surface: 'chat', key: 'turns:c1', terminalId: 'chat', provider: 'claude-code', model: OPUS, endedAt: `${DAY}T14:00:05.000Z`, durationMs: 5000,
    tokens: { input: 2000, output: 1000, cacheRead: 0, cacheCreate: 0 } });
  return d;
}

const SERIES: [Metric, GroupBy][] = [
  ['turns', 'outcome'], ['turns', 'provider'], ['turns', 'model'], ['turns', 'none'], ['turns', 'surface'],
  ['tokens', 'model'], ['tokens', 'none'], ['outputTokens', 'provider'],
  ['duration', 'none'], ['duration', 'model'], ['cost', 'none'], ['cost', 'model'], ['workSeconds', 'none'], ['toolCalls', 'none'],
];
const TOPS: Dimension[] = ['model', 'thread', 'project', 'tool', 'surface'];
/** Every answer of the API for a range, in one object. `bySurface` and `everySurface` are apart: they are the view across the surfaces. */
function answers(d: Database.Database, r: Range) {
  const { bySurface, everySurface, ...totals } = summary(d, r);
  return {
    summary: totals, bySurface, everySurface,
    series: Object.fromEntries(SERIES.map(([metric, groupBy]) => [`${metric} by ${groupBy}`, series(d, { ...r, metric, groupBy })])),
    top: Object.fromEntries(TOPS.map((dimension) => [dimension, top(d, { ...r, dimension })])),
  };
}

const THREAD = { turns: 1, tokens: 1500 };
const VOICE = { turns: 1, tokens: 50_000, costUsd: 0.42 };
const ASSIST = { turns: 5, tokens: 0, costUsd: 0 };
const CHAT = { turns: 1, tokens: 3000 };

describe('the surface of a query: threads by default, every surface when asked', () => {
  it('the scenario is real: the voice model has no list price, and the thread model has one', () => {
    expect(notionalValueUsd({ model: VOICE_MODEL, input: 30_000, output: 20_000, cacheRead: 0, cacheCreate: 0 })).toBeNull();
    expect(notionalValueUsd({ model: OPUS, input: 1000, output: 500, cacheRead: 0, cacheCreate: 0 })).toBeGreaterThan(0);
    const d = ledger(true);
    expect(d.prepare('SELECT surface, COUNT(*) AS n FROM usage_turns GROUP BY surface ORDER BY surface').all())
      .toEqual([{ surface: 'assist', n: 5 }, { surface: 'chat', n: 1 }, { surface: 'thread', n: 1 }, { surface: 'voice', n: 1 }]);
  });

  it('with no surface, summary, series and top give the answers of a ledger that holds only the thread turn', () => {
    const only = answers(ledger(false), {});
    const mixed = answers(ledger(true), {});
    // The figures that the other surfaces moved: 1 turn (not 8), no partial mark, no reported dollars.
    expect(only.summary).toMatchObject({ turns: 1, threads: 1, totalTokens: 1500, unreportedTurns: 0, valueIsPartial: false, reportedCostUsd: null,
      coverage: { reported: 1, partial: 0, missing: 0, unsupported: 0 }, compactions: 0, fastTurns: 0 });
    expect(mixed.summary).toEqual(only.summary);
    // The cost of every surface is the view across the surfaces: the thread only, then also the voice dollars and the Chat estimate.
    expect(only.everySurface.costUsd).toBeCloseTo(only.summary.costUsd, 9);
    expect(mixed.everySurface.costUsd).toBeCloseTo(Object.values(mixed.bySurface).reduce((n, surface) => n + surface.costUsd, 0), 9);
    expect(mixed.everySurface.reportedCostUsd).toBeCloseTo(0.42, 9);
    expect(mixed.everySurface.costUsd).toBeGreaterThan(only.everySurface.costUsd + 0.42);
    expect(only.series['turns by outcome']).toEqual([{ day: DAY, key: 'idle', value: 1 }]);            // no `error: 5`
    expect(only.series['turns by provider']).toEqual([{ day: DAY, key: 'claude-code', value: 1 }]);     // no `openai`
    expect(only.series['tokens by model']).toEqual([{ day: DAY, key: OPUS, value: 1500 }]);            // no voice model
    expect(only.series['duration by none']).toEqual([{ day: DAY, key: '', value: 30 }]);
    expect(only.top.model).toEqual([{ key: OPUS, label: OPUS, value: 1500 }]);                         // no '' row
    expect(only.top.thread).toEqual([{ key: 't1', label: 'Thread one', value: 1500 }]);
    expect(only.top.project).toEqual([{ key: 'proj1', label: 'Project One', value: 1500 }]);
    expect(mixed.series).toEqual(only.series);
    expect(mixed.top).toEqual(only.top);
  });

  it('records stays about threads: the same answers as a ledger that holds only the thread turn', () => {
    const only = records(ledger(false));
    expect(only).toEqual({ totalTokens: 1500, totalTurns: 1, busiestDay: DAY, busiestDayTokens: 1500, topModel: OPUS, activeDays: 1, longestTurnSeconds: 30 });
    expect(records(ledger(true))).toEqual(only); // not 8 turns, and not the voice model
  });

  it("with surface 'all', each answer is the total of every surface", () => {
    const d = ledger(true);
    const all = answers(d, { surface: 'all' });
    expect(all.summary).toMatchObject({ turns: 8, threads: 1, inputTokens: 33_000, outputTokens: 21_500, totalTokens: 54_500,
      valueIsPartial: true, reportedCostUsd: 0.42, coverage: { reported: 8, partial: 0, missing: 0, unsupported: 0 } });
    expect(all.series['turns by outcome']).toEqual([{ day: DAY, key: 'error', value: 5 }, { day: DAY, key: 'idle', value: 3 }]);
    expect(all.series['turns by provider']).toEqual([{ day: DAY, key: 'claude-code', value: 7 }, { day: DAY, key: 'openai', value: 1 }]);
    expect(all.series['turns by surface']).toEqual([
      { day: DAY, key: 'assist', value: 5 }, { day: DAY, key: 'chat', value: 1 }, { day: DAY, key: 'thread', value: 1 }, { day: DAY, key: 'voice', value: 1 },
    ]);
    expect(all.series['tokens by none']).toEqual([{ day: DAY, key: '', value: 54_500 }]);
    // The median of every turn that has a duration: 0.4 s (five times), 5 s, 30 s, 1,200 s.
    expect(all.series['duration by none']).toEqual([{ day: DAY, key: '', value: 0 }]);
    expect(all.top.model).toEqual([{ key: VOICE_MODEL, label: VOICE_MODEL, value: 50_000 }, { key: OPUS, label: OPUS, value: 4500 }, { key: '', label: '', value: 0 }]);
    expect(all.top.surface).toEqual([
      { key: 'voice', label: 'voice', value: 50_000 }, { key: 'chat', label: 'chat', value: 3000 }, { key: 'thread', label: 'thread', value: 1500 }, { key: 'assist', label: 'assist', value: 0 },
    ]);
    // A row that is not a thread is never a thread or a project, also when every surface is asked for.
    expect(all.top.thread).toEqual([{ key: 't1', label: 'Thread one', value: 1500 }]);
    expect(all.top.project).toEqual([{ key: 'proj1', label: 'Project One', value: 1500 }]);
    // The dollars: the reported ones of the voice session, and the list estimate of the thread and Chat turns.
    const estimate = notionalValueUsd({ model: OPUS, input: 3000, output: 1500, cacheRead: 0, cacheCreate: 0 })!;
    expect(all.summary.costUsd).toBeCloseTo(0.42 + estimate, 9);
    expect(all.summary.costEstimatedUsd).toBeCloseTo(estimate, 9);
    expect(all.series['cost by none'][0].value).toBeCloseTo(all.summary.costUsd, 9);
  });

  it("with surface 'voice', each answer is the voice session only", () => {
    const d = ledger(true);
    const voice = answers(d, { surface: 'voice' });
    expect(voice.summary).toMatchObject({ turns: 1, threads: 0, inputTokens: 30_000, outputTokens: 20_000, totalTokens: 50_000,
      costUsd: 0.42, costEstimatedUsd: 0, reportedCostUsd: 0.42, valueIsPartial: true, coverage: { reported: 1, partial: 0, missing: 0, unsupported: 0 } });
    expect(voice.series['turns by outcome']).toEqual([{ day: DAY, key: 'idle', value: 1 }]);
    expect(voice.series['turns by provider']).toEqual([{ day: DAY, key: 'openai', value: 1 }]);
    expect(voice.series['tokens by model']).toEqual([{ day: DAY, key: VOICE_MODEL, value: 50_000 }]);
    expect(voice.series['duration by none']).toEqual([{ day: DAY, key: '', value: 1200 }]);
    expect(voice.series['cost by none']).toEqual([{ day: DAY, key: '', value: 0.42 }]);
    expect(voice.top.model).toEqual([{ key: VOICE_MODEL, label: VOICE_MODEL, value: 50_000 }]);
    expect(voice.top.surface).toEqual([{ key: 'voice', label: 'voice', value: 50_000 }]);
    expect(voice.top.thread).toEqual([]);
    expect(voice.top.tool).toEqual([]);
    // The thread surface by name is the default with no runs of schedules.
    expect(answers(d, { surface: 'thread' }).summary).toEqual(answers(d, {}).summary);
    // A surface that is not known has no turn. (The route refuses it: routes/analytics.test.ts.)
    expect(summary(d, { surface: 'no-such-surface' })).toMatchObject({ turns: 0, threads: 0, totalTokens: 0, costUsd: 0, reportedCostUsd: null });
  });

  it('bySurface is the view across the surfaces: the same with no surface, with all, and with one surface', () => {
    const d = ledger(true);
    const plain = summary(d, {}).bySurface;
    expect(Object.keys(plain).sort()).toEqual(['assist', 'chat', 'thread', 'voice']);
    expect(plain.thread).toMatchObject(THREAD);
    expect(plain.voice).toEqual(VOICE);
    expect(plain.assist).toEqual(ASSIST);
    expect(plain.chat).toMatchObject(CHAT);
    expect(plain.thread.costUsd).toBeCloseTo(notionalValueUsd({ model: OPUS, input: 1000, output: 500, cacheRead: 0, cacheCreate: 0 })!, 9);
    expect(summary(d, { surface: 'all' }).bySurface).toEqual(plain);
    expect(summary(d, { surface: 'voice' }).bySurface).toEqual(plain);
    expect(summary(d, { surface: 'no-such-surface' }).bySurface).toEqual(plain);
    // It follows the other filters of the range.
    expect(Object.keys(summary(d, { provider: 'openai' }).bySurface)).toEqual(['voice']);
    expect(Object.keys(summary(d, { surface: 'chat', projectId: 'proj1' }).bySurface)).toEqual(['thread']);
    expect(summary(d, { from: '2026-11-21T00:00:00.000Z' }).bySurface).toEqual({});
  });

  it('with no surface, the thread and scheduled parts of bySurface add up to the totals of the summary', () => {
    const d = ledger(true);
    terminalsDb.create(d, { id: 't2', sessionId: 'proj1', type: 'claude-code', label: 'Nightly run' });
    // A run of a schedule with reported dollars for the whole turn.
    const at = `${DAY}T16:00:00.000Z`;
    usageDb.openTurn(d, { id: 'sched-1', terminalId: 't2', projectId: 'proj1', provider: 'claude-code', model: OPUS, role: '', startedAt: at, transport: 'runner', surface: 'scheduled' });
    const context = { terminalId: 't2', provider: 'claude-code', sessionId: 's2', now: at };
    recordMeasurement(d, 'sched-1', context, { ...zero, input: 700, output: 300, model: OPUS, source: 'runner', eventId: 'msg_s', coverage: 'reported' });
    recordMeasurement(d, 'sched-1', context, { ...zero, model: OPUS, source: 'runner', eventId: 'cost_s', kind: 'cost', reportedCostUsd: 1.5 });
    usageDb.closeTurn(d, 'sched-1', `${DAY}T16:00:10.000Z`, 'scheduled');

    const s = summary(d, {});
    const parts = [s.bySurface.thread, s.bySurface.scheduled];
    expect(s).toMatchObject({ turns: 2, threads: 2, totalTokens: 2500, reportedCostUsd: 1.5 });
    expect(parts.reduce((n, p) => n + p.turns, 0)).toBe(s.turns);
    expect(parts.reduce((n, p) => n + p.tokens, 0)).toBe(s.totalTokens);
    expect(parts.reduce((n, p) => n + p.costUsd, 0)).toBeCloseTo(s.costUsd, 9);
    // With every surface, all the parts add up.
    const all = summary(d, { surface: 'all' });
    const every = Object.values(all.bySurface);
    expect(every.reduce((n, p) => n + p.turns, 0)).toBe(all.turns);
    expect(every.reduce((n, p) => n + p.tokens, 0)).toBe(all.totalTokens);
    expect(every.reduce((n, p) => n + p.costUsd, 0)).toBeCloseTo(all.costUsd, 9);
    expect(all.turns).toBe(9);
    // One surface: its part is the summary.
    const voice = summary(d, { surface: 'voice' });
    expect([voice.turns, voice.totalTokens, voice.costUsd]).toEqual([voice.bySurface.voice.turns, voice.bySurface.voice.tokens, voice.bySurface.voice.costUsd]);
  });
});
