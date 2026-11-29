import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';
import { summary } from './queries.js';
import { AgyTranslator, type AgyAction } from '../structured/agy-translate.js';

/*
 * Antigravity (provider `antigravity`) in the usage ledger. The lines are the documented
 * stream-json lines of the CLI, as structured/agy-translate.test.ts builds them; the REAL
 * translator turns them into frames, and the frames go through the recorder the way the daemon
 * sends them (runtime/adapter.ts).
 */
const step = (o: Record<string, unknown>) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, ...o } });
const result = (o: Record<string, unknown>) => ({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '', num_turns: 1, ...o } });
const usage = (input: number, output: number, cache: number) => ({ input_tokens: input, output_tokens: output, thinking_tokens: 0, cache_read_tokens: cache, total_tokens: input + output });
const INIT = { event: 'init', conversation_id: 'c1', init: { cwd: '/p', tools: [], permission_mode: 'request-review', model: 'gemini-4-neon-high' } };

describe('Antigravity turns in the usage ledger', () => {
  let d: Database.Database;
  let mgr: EventEmitter;
  const turns = () => d.prepare('SELECT provider, model, input_tokens, output_tokens, cache_read_tokens, cache_create_tokens, messages, tool_calls, coverage, outcome, surface FROM usage_turns ORDER BY started_at, rowid').all() as any[];
  const facts = () => d.prepare("SELECT f.kind, f.model, f.input_tokens, f.output_tokens, f.cache_read_tokens, f.coverage, n.tool_name FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id ORDER BY f.rowid").all() as any[];
  /** Send the actions of the translator the way the Antigravity manager does: a session id, then each frame. */
  const send = (actions: AgyAction[]) => {
    for (const a of actions) {
      if (a.kind === 'session') mgr.emit('session', 't', a.sessionId);
      else if (a.kind === 'event') mgr.emit('event', 't', a.event);
    }
  };

  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'p', provider: 'antigravity', name: 'P', workingDir: '/tmp/p' });
    terminalsDb.create(d, { id: 't', sessionId: 'p', type: 'antigravity', label: 'agy' });
    mgr = new EventEmitter();
    attachUsageRecorder(mgr, { db: d });
  });

  it('a turn books the difference of the cumulative usage and the model, as reported, and the context gauge books nothing', () => {
    const t = new AgyTranslator();
    send(t.translate(INIT));
    // Turn 1: a tool, a reply whose step carries the context size (1,200), then the cumulative result.
    mgr.emit('busy', 't');
    send(t.translate(step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_info: { name: 'run_command', parameters: { CommandLine: 'private-command' }, output: 'private-output' } })));
    send(t.translate(step({ state: 'DONE', step_type: 'agent_response', text_delta: 'private reply', usage: usage(1200, 40, 800) })));
    const end1 = t.translate(result({ num_turns: 1, usage: usage(1000, 50, 600) }));
    // The translator made the three frames this test is about.
    const frames = end1.flatMap((a) => (a.kind === 'event' ? [a.event as any] : []));
    expect(frames.some((e) => e.subtype === 'context_fill' && e.message.usage.input_tokens === 1200)).toBe(true);
    expect(frames.some((e) => e.type === 'result' && e.subtype === 'agy_turn')).toBe(true);
    send(end1);
    mgr.emit('idle', 't');
    // Turn 2: the cumulative figures grew; only the difference is this turn's.
    mgr.emit('busy', 't');
    send(t.translate(step({ step_index: 4, state: 'DONE', step_type: 'agent_response', text_delta: 'more', usage: usage(2600, 30, 1600) })));
    send(t.translate(result({ num_turns: 2, usage: usage(2500, 80, 1600) })));
    mgr.emit('idle', 't');

    expect(turns()).toEqual([
      { provider: 'antigravity', model: 'gemini-4-neon-high', input_tokens: 400, output_tokens: 50, cache_read_tokens: 600, cache_create_tokens: 0, messages: 1, tool_calls: 1, coverage: 'reported', outcome: 'idle', surface: 'thread' },
      { provider: 'antigravity', model: 'gemini-4-neon-high', input_tokens: 500, output_tokens: 30, cache_read_tokens: 1000, cache_create_tokens: 0, messages: 1, tool_calls: 0, coverage: 'reported', outcome: 'idle', surface: 'thread' },
    ]);
    // One usage fact for each turn: the gauge (1,200 and 2,600 tokens of context) and the result footer made none.
    expect(facts().filter((f) => f.kind === 'usage')).toEqual([
      { kind: 'usage', model: 'gemini-4-neon-high', input_tokens: 400, output_tokens: 50, cache_read_tokens: 600, coverage: 'reported', tool_name: null },
      { kind: 'usage', model: 'gemini-4-neon-high', input_tokens: 500, output_tokens: 30, cache_read_tokens: 1000, coverage: 'reported', tool_name: null },
    ]);
    expect(facts().filter((f) => f.kind === 'tool').map((f) => f.tool_name)).toEqual(['run_command']);
    expect(summary(d, {})).toMatchObject({ turns: 2, totalTokens: 400 + 600 + 50 + 500 + 1000 + 30, coverage: { reported: 2, partial: 0, missing: 0, unsupported: 0 } });
    expect(JSON.stringify(d.prepare('SELECT * FROM usage_facts').all())).not.toMatch(/private/);
  });

  it('the usage frame of a turn is the same fact when it is seen again', () => {
    const t = new AgyTranslator();
    send(t.translate(INIT));
    mgr.emit('busy', 't');
    const end = t.translate(result({ num_turns: 1, usage: usage(1000, 50, 600) }));
    send(end); send(end);
    mgr.emit('idle', 't');
    expect(turns()[0]).toMatchObject({ input_tokens: 400, output_tokens: 50, cache_read_tokens: 600, messages: 1 });
  });

  it('a context gauge frame alone books nothing', () => {
    const t = new AgyTranslator();
    send(t.translate(INIT));
    mgr.emit('busy', 't');
    send(t.translate(step({ state: 'DONE', step_type: 'agent_response', text_delta: 'x', usage: usage(1200, 40, 800) })));
    // A result with no usage: the translator sends the gauge and the footer, and no bill.
    send(t.translate(result({ num_turns: 1 })));
    mgr.emit('idle', 't');
    expect(facts()).toEqual([]);
    expect(turns()).toEqual([expect.objectContaining({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, messages: 0, coverage: 'missing' })]);
  });

  it('the first result of a resumed process that holds the earlier turns books nothing; the next turn books its difference', () => {
    const t = new AgyTranslator('gemini-4-neon-high', true);
    mgr.emit('busy', 't');
    send(t.translate(result({ num_turns: 7, usage: usage(90000, 900, 0) })));
    mgr.emit('idle', 't');
    mgr.emit('busy', 't');
    send(t.translate(result({ num_turns: 8, usage: usage(91000, 910, 0) })));
    mgr.emit('idle', 't');
    expect(turns().map((r) => [r.input_tokens, r.output_tokens, r.coverage])).toEqual([[0, 0, 'missing'], [1000, 10, 'reported']]);
  });
});
