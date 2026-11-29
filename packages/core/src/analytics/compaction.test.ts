import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';
import { claudeMeasurements } from './normalize.js';
import { subscribeHarnessEvents } from '../runtime/adapter.js';
import { StatusService } from '../status/service.js';
import type { HarnessEvent } from '../runtime/events.js';

/*
 * Claude Code ends a compaction with a system status frame (structured/manager.ts compact(),
 * tests/structured/fake-claude.mjs): `{status:"compacting"}` while it runs, then
 * `{status:null, compact_result:"success"}`. A real system frame carries `uuid` and `session_id`
 * (tests/fixtures/claude-stream.jsonl). The manager stamps `telemetry.counterScope` on each frame.
 */
const running = { type: 'system', subtype: 'status', status: 'compacting', session_id: 'native', uuid: 'u-running', telemetry: { counterScope: 'p1' } };
const done = (uuid?: string, extra: Record<string, unknown> = {}) => ({
  type: 'system', subtype: 'status', status: null, compact_result: 'success', session_id: 'native',
  ...(uuid ? { uuid } : {}), telemetry: { counterScope: 'p1' }, ...extra,
});
const ASSISTANT = { type: 'assistant', telemetry: { counterScope: 'p1' }, message: { id: 'msg_1', model: 'claude-opus-5', content: [{ type: 'text', text: 'hi' }] } };
const RESULT = {
  type: 'result', session_id: 'native', uuid: 'r-1', telemetry: { counterScope: 'p1' }, total_cost_usd: 0.2,
  modelUsage: { 'claude-opus-5': { inputTokens: 100, outputTokens: 80, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
};

describe('claudeMeasurements: a compaction', () => {
  it('the result frame of a compaction that worked gives one compaction measurement with a stable id and no tokens', () => {
    expect(claudeMeasurements(done('u-1'))).toEqual([{
      input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: '', source: 'structured', sessionId: 'native',
      kind: 'compaction', coverage: 'reported', eventId: 'compaction:u-1',
    }]);
  });
  it('the start frame, a cleared status with no result, and a failed compaction give nothing', () => {
    expect(claudeMeasurements(running)).toEqual([]);
    expect(claudeMeasurements({ type: 'system', subtype: 'status', status: null, uuid: 'u-2', telemetry: { counterScope: 'p1' } })).toEqual([]);
    expect(claudeMeasurements(done('u-3', { compact_result: 'failed', compact_error: 'private error text' }))).toEqual([]);
  });
});

describe('compactions reach the ledger', () => {
  let d: Database.Database;
  let mgr: EventEmitter;
  let termId: string;
  let projectId: string;
  const compactions = () => d.prepare("SELECT turn_id, event_id, input_tokens + output_tokens + cache_read_tokens + cache_create_tokens AS tokens, tool_calls FROM usage_facts WHERE kind='compaction' ORDER BY rowid").all() as any[];
  const turns = () => d.prepare('SELECT id, input_tokens, output_tokens, messages, tool_calls, coverage, ended_at FROM usage_turns ORDER BY started_at, rowid').all() as any[];

  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    projectId = randomUUID();
    sessionsDb.create(d, { id: projectId, provider: 'claude-code', name: 'P', workingDir: '/tmp/p' });
    termId = randomUUID();
    terminalsDb.create(d, { id: termId, sessionId: projectId, type: 'claude-code', label: 'chat' });
    mgr = new EventEmitter();
    attachUsageRecorder(mgr, { db: d });
  });

  it('a compaction during a turn is one compaction fact on the open turn, and changes no figure of the turn', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, ASSISTANT);
    mgr.emit('event', termId, running);
    expect(compactions()).toEqual([]); // the start of a compaction is not a compaction
    mgr.emit('event', termId, done('u-1'));
    mgr.emit('event', termId, RESULT);
    mgr.emit('idle', termId);
    const [turn] = turns();
    expect(compactions()).toEqual([{ turn_id: turn.id, event_id: 'compaction:u-1', tokens: 0, tool_calls: 0 }]);
    expect(turn).toMatchObject({ input_tokens: 100, output_tokens: 80, messages: 1, tool_calls: 0, coverage: 'reported' });
  });

  it('the same compaction result seen again is not a second compaction; another one is', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, done('u-1'));
    mgr.emit('event', termId, done('u-1'));
    expect(compactions()).toHaveLength(1);
    mgr.emit('event', termId, done('u-2'));
    mgr.emit('idle', termId);
    // A replay in a later turn belongs to the first turn.
    mgr.emit('busy', termId);
    mgr.emit('event', termId, done('u-1'));
    mgr.emit('idle', termId);
    expect(compactions().map((c) => c.event_id)).toEqual(['compaction:u-1', 'compaction:u-2']);
    expect(new Set(compactions().map((c) => c.turn_id)).size).toBe(1);
  });

  it('result frames with no uuid still count one time each', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, done());
    mgr.emit('event', termId, done());
    mgr.emit('idle', termId);
    expect(compactions()).toHaveLength(2);
    expect(new Set(compactions().map((c) => c.event_id)).size).toBe(2);
  });

  it('a compaction with no open turn (the Compact button) goes on the most recent closed turn of the thread', () => {
    mgr.emit('busy', termId); mgr.emit('event', termId, RESULT); mgr.emit('idle', termId);
    const [turn] = turns();
    mgr.emit('event', termId, running);
    mgr.emit('event', termId, done('u-9'));
    expect(compactions()).toEqual([{ turn_id: turn.id, event_id: 'compaction:u-9', tokens: 0, tool_calls: 0 }]);
    // The closed turn is still closed, with the same figures.
    expect(turns()).toHaveLength(1);
    expect(turns()[0]).toMatchObject({ input_tokens: 100, output_tokens: 80, messages: 1, ended_at: turn.ended_at });
  });

  it('a compaction of a thread that has no turn at all books nothing and does not throw', () => {
    expect(() => mgr.emit('event', termId, done('u-1'))).not.toThrow();
    expect(compactions()).toEqual([]);
    expect(turns()).toEqual([]);
  });

  it('a harness that is not Claude books no compaction from this frame', () => {
    const codexId = randomUUID();
    terminalsDb.create(d, { id: codexId, sessionId: projectId, type: 'codex', label: 'cx' });
    mgr.emit('busy', codexId); mgr.emit('event', codexId, done('u-1')); mgr.emit('idle', codexId);
    expect(compactions()).toEqual([]);
  });

  it('the lifecycle owner accepts a compaction that arrives after its turn closed', () => {
    const status = new StatusService(d, { broadcast: vi.fn() });
    const live = new EventEmitter();
    const seen: HarnessEvent[] = [];
    subscribeHarnessEvents(live, (id) => terminalsDb.getById(d, id)?.type, (event) => { seen.push(event); status.accept(event); });
    live.emit('busy', termId); live.emit('event', termId, RESULT); live.emit('idle', termId);
    const [turn] = turns();
    expect(turn.ended_at).not.toBeNull();
    live.emit('event', termId, running);
    live.emit('event', termId, done('u-9'));
    expect(compactions()).toEqual([{ turn_id: turn.id, event_id: 'compaction:u-9', tokens: 0, tool_calls: 0 }]);
    // The start frame of a compaction makes no harness event.
    expect(seen.filter((e) => e.type === 'usage.observed')).toHaveLength(2);
    // And a compaction during a turn, through the same owner, goes on the open turn.
    live.emit('busy', termId); live.emit('event', termId, done('u-10')); live.emit('idle', termId);
    expect(compactions().map((c) => c.event_id)).toEqual(['compaction:u-9', 'compaction:u-10']);
    expect(compactions()[1].turn_id).not.toBe(turn.id);
  });
});
