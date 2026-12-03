import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';
import { claudeMeasurements } from './normalize.js';

/*
 * The shape of a real Claude Code 2.1.x result frame. After `claude --resume` (and
 * after a fork) `modelUsage` and `total_cost_usd` hold the WHOLE SESSION LIFETIME.
 * `model_usage_since_last_result` is the true per-turn figure per model, and it
 * stays small right after a restart.
 */
const OPUS = 'claude-opus-5-5';
const FABLE = 'claude-fable-5-2';
const perModel = (input: number, output: number, cacheRead: number, cacheCreate: number, costUSD?: number) => ({
  inputTokens: input, outputTokens: output, cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheCreate,
  ...(costUSD === undefined ? {} : { costUSD }), costBasis: 'list',
});
const resumed = (scope: string, uuid: string | undefined, since: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
  type: 'result', subtype: 'success', session_id: 'native', ...(uuid ? { uuid } : {}),
  telemetry: { counterScope: scope },
  total_cost_usd: 4734.367434699998,
  usage: { input_tokens: 12, output_tokens: 900, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 },
  modelUsage: { [OPUS]: perModel(81_220, 25_159_573, 4_100_000_000, 91_000_000, 4000) },
  ...(since === undefined ? {} : { model_usage_since_last_result: since }),
  ...extra,
});

/** The measurements that book usage: all but the baselines of the cumulative counters. */
const booked = (all: ReturnType<typeof claudeMeasurements>) => all.filter(m => !m.counter);

describe('claudeMeasurements: the per-turn delta of a result frame', () => {
  it('uses model_usage_since_last_result and never the lifetime counters', () => {
    const all = claudeMeasurements(resumed('p2', 'u-1', { [OPUS]: perModel(170, 1693, 12_456, 172, 7.01) }));
    const out = booked(all);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ model: OPUS, input: 170, output: 1693, cacheRead: 12_456, cacheCreate: 172,
      coverage: 'reported', reportedCostUsd: 7.01, eventId: `claude-result:u-1:${OPUS}`, sessionId: 'native' });
    expect(out[0].counter).toBeUndefined();
    expect(out[0].kind ?? 'usage').toBe('usage');
    expect(out.some(m => m.kind === 'cost')).toBe(false);
  });

  it('emits one measurement per model and skips a model with no usage and no cost', () => {
    const out = booked(claudeMeasurements(resumed('p2', 'u-2', {
      [OPUS]: perModel(1, 2, 3, 4, 0.5), [FABLE]: perModel(0, 0, 0, 0, 0), 'claude-sonnet-5-5': perModel(0, 9, 0, 0),
    })));
    expect(out.map(m => m.model)).toEqual([OPUS, 'claude-sonnet-5-5']);
    expect(out[1].reportedCostUsd ?? null).toBeNull();
    expect(new Set(out.map(m => m.eventId)).size).toBe(2);
  });

  it('emits nothing for a turn with an empty delta', () => {
    expect(booked(claudeMeasurements(resumed('p2', 'u-3', {})))).toEqual([]);
  });

  it('keeps a stable event id when the frame has no uuid', () => {
    const a = booked(claudeMeasurements(resumed('p2', undefined, { [OPUS]: perModel(1, 2, 3, 4, 0.5) })));
    const b = booked(claudeMeasurements(resumed('p2', undefined, { [OPUS]: perModel(1, 2, 3, 4, 0.5) })));
    expect(a[0].eventId).toBeTruthy();
    expect(a[0].eventId).toBe(b[0].eventId);
    expect(a[0].eventId).toContain('p2');
    // The next result of the process has other cumulative figures, so it has another id.
    const next = booked(claudeMeasurements(resumed('p2', undefined, { [OPUS]: perModel(1, 2, 3, 4, 0.5) }, { total_cost_usd: 4734.87 })));
    expect(next[0].eventId).not.toBe(a[0].eventId);
  });

  it('the delta path also keeps the baselines of the cumulative counters, and books none of them', () => {
    const all = claudeMeasurements(resumed('p2', 'u-9', { [OPUS]: perModel(170, 1693, 12_456, 172, 7.01) }));
    const counters = all.filter(m => m.counter);
    expect(counters.map(m => m.counter!.key).sort()).toEqual([`claude:p2:${OPUS}`, 'claude:p2:cost']);
    expect(counters.every(m => m.counter!.baselineOnly === true)).toBe(true);
    expect(counters.find(m => m.kind === 'cost')!.counter!.totals.input).toBeCloseTo(4734.367434699998, 9);
    // The measurement that names the model of the turn comes last: the recorder takes the last model.
    expect(all[all.length - 1].counter).toBeUndefined();
  });

  it('an older CLI: the first result of a process sets baselines and books the turn usage as partial', () => {
    const out = claudeMeasurements(resumed('p2', 'u-4', undefined, { telemetry: { counterScope: 'p2', firstResult: true } }));
    const counters = out.filter(m => m.counter);
    expect(counters.map(m => m.counter!.key).sort()).toEqual([`claude:p2:${OPUS}`, 'claude:p2:cost']);
    expect(counters.every(m => m.counter!.baselineOnly === true)).toBe(true);
    const usage = out.filter(m => !m.counter);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ input: 12, output: 900, cacheRead: 300, cacheCreate: 40, coverage: 'partial', eventId: 'u-4' });
  });

  it('an older CLI: a later result keeps the counter behaviour', () => {
    const out = claudeMeasurements(resumed('p2', 'u-5', undefined));
    expect(out).toHaveLength(2);
    expect(out[0].counter).toMatchObject({ key: `claude:p2:${OPUS}`, initialIsDelta: true, final: true });
    expect(out[0].counter!.baselineOnly).toBeUndefined();
    expect(out[1]).toMatchObject({ kind: 'cost', counter: { key: 'claude:p2:cost', unit: 'usd' } });
  });
});

describe('a resumed Claude Pretty thread through recordHarnessUsage', () => {
  let d: Database.Database;
  let mgr: EventEmitter;
  let termId: string;
  const rows = () => d.prepare('SELECT * FROM usage_turns ORDER BY rowid').all() as (usageDb.TurnRow & { coverage: string; reported_cost_usd: number | null })[];

  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    const projectId = randomUUID();
    sessionsDb.create(d, { id: projectId, provider: 'claude-code', name: 'P', workingDir: '/tmp/p' });
    termId = randomUUID();
    terminalsDb.create(d, { id: termId, sessionId: projectId, type: 'claude-code', label: 'chat' });
    terminalsDb.writeConfigRaw(d, termId, { role: 'coordinator', model: 'opus' });
    mgr = new EventEmitter();
    attachUsageRecorder(mgr, { db: d });
  });

  it('books 1,693 output tokens and $7.01, not the 25,159,573 token lifetime', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, resumed('p2', 'u-1', { [OPUS]: perModel(170, 1693, 12_456, 172, 7.01) }));
    mgr.emit('idle', termId);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ output_tokens: 1693, input_tokens: 170, cache_read_tokens: 12_456, cache_create_tokens: 172,
      model: OPUS, coverage: 'reported' });
    expect(rows()[0].cost_usd).toBeCloseTo(7.01, 10);
  });

  it('books two deltas for two results of one process', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, resumed('p2', 'u-1', { [OPUS]: perModel(170, 9080, 0, 0, 7.8) }));
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, resumed('p2', 'u-2', { [OPUS]: perModel(10, 1693, 0, 0, 7.01), [FABLE]: perModel(1, 20, 0, 0, 0.25) }));
    mgr.emit('idle', termId);
    expect(rows().map(r => r.output_tokens)).toEqual([9080, 1713]);
    expect(rows()[0].cost_usd).toBeCloseTo(7.8, 10);
    expect(rows()[1].cost_usd).toBeCloseTo(7.26, 10);
    expect(d.prepare("SELECT COUNT(*) AS n FROM usage_facts WHERE kind='usage'").get()).toEqual({ n: 3 });
  });

  it('does not count a replayed result uuid two times', () => {
    const frame = resumed('p2', 'u-1', { [OPUS]: perModel(170, 1693, 0, 0, 7.01) });
    mgr.emit('busy', termId);
    mgr.emit('event', termId, frame);
    mgr.emit('event', termId, frame);
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, frame);
    mgr.emit('idle', termId);
    expect(rows().map(r => r.output_tokens)).toEqual([1693, 0]);
    expect(rows().reduce((n, r) => n + r.cost_usd, 0)).toBeCloseTo(7.01, 10);
  });

  it('a result with no delta field, after one that had it, books the exact difference and not the lifetime', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, resumed('p2', 'u-1', { [OPUS]: perModel(10, 900, 0, 0, 0.3) }));
    mgr.emit('idle', termId);
    // An error result: no model_usage_since_last_result, cumulative figures 300 tokens and $0.20 higher.
    mgr.emit('busy', termId);
    mgr.emit('event', termId, resumed('p2', 'u-2', undefined, {
      modelUsage: { [OPUS]: perModel(81_220, 25_159_873, 4_100_000_000, 91_000_000, 4000) }, total_cost_usd: 4734.567434699998,
    }));
    mgr.emit('idle', termId);
    const [first, second] = rows();
    expect(first).toMatchObject({ output_tokens: 900, model: OPUS });
    expect(second.output_tokens).toBe(300);
    expect(second.cost_usd).toBeCloseTo(0.2, 6);
  });

  it('an older CLI: the first result only sets baselines, and the second result books the exact delta', () => {
    const old = (first: boolean, uuid: string, output: number, cost: number, turnOutput: number) => ({
      type: 'result', subtype: 'success', session_id: 'native', uuid,
      telemetry: { counterScope: 'p2', ...(first ? { firstResult: true } : {}) },
      total_cost_usd: cost, usage: { input_tokens: 3, output_tokens: turnOutput },
      modelUsage: { [OPUS]: perModel(500, output, 0, 0) },
    });
    mgr.emit('busy', termId);
    mgr.emit('event', termId, old(true, 'u-1', 25_159_573, 4734.37, 40));
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, old(false, 'u-2', 25_159_673, 4734.87, 100));
    mgr.emit('idle', termId);
    const [first, second] = rows();
    expect(first).toMatchObject({ output_tokens: 40, input_tokens: 3, coverage: 'partial', cost_usd: 0 });
    expect(second).toMatchObject({ output_tokens: 100, input_tokens: 0 });
    expect(second.cost_usd).toBeCloseTo(0.5, 6);
    expect(d.prepare('SELECT COUNT(*) AS n FROM usage_checkpoints').get()).toEqual({ n: 2 });
  });
});
