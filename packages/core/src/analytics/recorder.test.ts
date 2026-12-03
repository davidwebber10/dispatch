import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';

const FRAME = {
  type: 'assistant',
  message: {
    model: 'claude-opus-5',
    content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'Read' }],
    usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 1 },
  },
};

function rows(d: Database.Database) {
  return d.prepare('SELECT * FROM usage_turns ORDER BY started_at').all() as usageDb.TurnRow[];
}

describe('usage recorder', () => {
  let d: Database.Database;
  let mgr: EventEmitter;
  let termId: string;

  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    // sessionsDb.create / terminalsDb.create both require a caller-supplied `id`
    // (brief's fixture omitted it; real CreateInput has `id: string` as required).
    const projectId = randomUUID();
    sessionsDb.create(d, { id: projectId, provider: 'claude-code', name: 'P', workingDir: '/tmp/p' });
    termId = randomUUID();
    terminalsDb.create(d, { id: termId, sessionId: projectId, type: 'claude-code', label: 'chat' });
    terminalsDb.writeConfigRaw(d, termId, { role: 'coordinator' });
    mgr = new EventEmitter();
    attachUsageRecorder(mgr, { db: d });
  });

  it('duplicate busy notifications and steering keep one open turn', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('idle', termId);
    expect(rows(d)).toHaveLength(1);
    expect(rows(d)[0]).toMatchObject({ input_tokens: 20, output_tokens: 40, outcome: 'idle' });
  });

  it('transport failure closes the active turn without reporting completion', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('failed', termId);
    expect(rows(d)[0].outcome).toBe('error');
    expect(usageDb.findOpenTurn(d, termId)).toBeNull();
  });

  it('does not accept another harness cost reported-cost dialect', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, { type: 'result', subtype: 'acp_turn', total_cost_usd: 1 });
    mgr.emit('idle', termId);
    expect(rows(d)[0].cost_usd).toBe(0);
  });

  it('records one closed turn for busy → frame → idle', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('idle', termId, { declared: true });

    const all = rows(d);
    expect(all.length).toBe(1);
    expect(all[0].output_tokens).toBe(20);
    expect(all[0].input_tokens).toBe(10);
    expect(all[0].cache_read_tokens).toBe(5);
    expect(all[0].tool_calls).toBe(1);
    expect(all[0].messages).toBe(1);
    expect(all[0].model).toBe('claude-opus-5');
    expect(all[0].outcome).toBe('idle');
    expect(all[0].ended_at).not.toBeNull();
  });

  // The regression test for the noteAgentCompletion trap: that hook returns early
  // on role !== 'agent', so a recorder hung off it would silently miss chat threads.
  it('records a turn for a non-agent chat thread', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('idle', termId, { declared: false });
    expect(rows(d).length).toBe(1);
    expect(rows(d)[0].role).toBe('coordinator');
  });

  it('sums several frames into one turn without double counting', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('event', termId, FRAME);
    mgr.emit('idle', termId, { declared: true });
    const all = rows(d);
    expect(all.length).toBe(1);
    expect(all[0].output_tokens).toBe(40);
    expect(all[0].messages).toBe(2);
  });

  it('closes with the right outcome for needs-help, scheduled and exit', () => {
    for (const [event, payload, outcome] of [
      ['needs-help', { ask: 'a', summary: 's', inferred: false }, 'needs_help'],
      ['scheduled', 'waking later', 'scheduled'],
      ['exit', 0, 'exit'],
    ] as const) {
      mgr.emit('busy', termId);
      mgr.emit('event', termId, FRAME);
      mgr.emit(event, termId, payload);
      const open = usageDb.findOpenTurn(d, termId);
      expect(open).toBeNull();
    }
    expect(rows(d).map((r) => r.outcome)).toEqual(['needs_help', 'scheduled', 'exit']);
  });

  /*
   * The turn opens with `terminal.config.model`, which sessions/service.ts writes
   * as modelFor(config) — a bare CLI tier alias, never a model id. A row that kept
   * the alias would appear as a second key in every by-model chart, splitting a
   * single model across two series. The frame knows the real id, so it wins.
   */
  it('replaces the config tier alias with the model the frame names', () => {
    terminalsDb.writeConfigRaw(d, termId, { role: 'coordinator', model: 'sonnet' });
    mgr.emit('busy', termId);
    // The row really did open with the alias — otherwise this test would pass for
    // the wrong reason.
    expect(usageDb.findOpenTurn(d, termId)!.model).toBe('sonnet');

    mgr.emit('event', termId, {
      type: 'assistant',
      message: { model: 'claude-sonnet-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } },
    });
    mgr.emit('idle', termId, { declared: true });

    expect(rows(d)[0].model).toBe('claude-sonnet-5');
  });

  /*
   * Codex must NOT be collateral damage. structured/codex-translate.ts names a
   * model only in its `init` frame, which carries no usage — its usage frames are
   * `{ type:'assistant', message:{ role, content: [], usage } }` with no `model`.
   * So the guard never fires and the Codex slug from config survives.
   */
  it('keeps a Codex slug when the frame names no model', () => {
    terminalsDb.writeConfigRaw(d, termId, { role: 'coordinator', model: 'gpt-5.6-sol' });
    mgr.emit('busy', termId);
    mgr.emit('event', termId, {
      type: 'assistant',
      message: { role: 'assistant', content: [], usage: { input_tokens: 7, cache_read_input_tokens: 2, output_tokens: 3 } },
    });
    mgr.emit('idle', termId, { declared: true });

    expect(rows(d)[0].model).toBe('gpt-5.6-sol');
    expect(rows(d)[0].output_tokens).toBe(3);
  });

  /*
   * The OpenCode shape: the context_fill gauge re-reports the whole context as
   * input_tokens on every publish, and the real per-turn bill arrives once at
   * the boundary (grok-translate.ts promptResult). Only the bill may land in
   * the row — counting the gauge recorded 8736 input / 0 output / 0 cache for
   * a turn that really cost 1311 / 6 / 7425.
   */
  it('records the OpenCode boundary usage frame and skips the context_fill gauge', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, {
      type: 'assistant', subtype: 'context_fill',
      message: { role: 'assistant', model: 'openrouter/z-ai/glm-5.2', content: [], usage: { input_tokens: 8736, output_tokens: 0 } },
    });
    mgr.emit('event', termId, {
      type: 'assistant',
      message: { role: 'assistant', model: 'openrouter/z-ai/glm-5.2', content: [], usage: { input_tokens: 1311, cache_read_input_tokens: 7425, output_tokens: 6 } },
    });
    mgr.emit('idle', termId, { declared: false });

    const all = rows(d);
    expect(all.length).toBe(1);
    expect(all[0].input_tokens).toBe(1311);
    expect(all[0].cache_read_tokens).toBe(7425);
    expect(all[0].output_tokens).toBe(6);
    expect(all[0].messages).toBe(1); // the gauge is not a usage-bearing message
  });

  /*
   * OpenCode reports a REAL per-turn dollar cost (the translator computes the
   * delta and rides it on the acp_turn result footer). pricing.ts deliberately
   * has no entry for OpenRouter models because this figure exists — so the
   * recorder has to actually store it, or the exclusion's premise is false.
   */
  it('adds a per-turn reported cost from an ACP result footer', () => {
    d.prepare('UPDATE terminals SET type = ? WHERE id = ?').run('opencode', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, {
      type: 'result', subtype: 'acp_turn', is_error: false,
      usage: { input_tokens: 1311, output_tokens: 6 }, total_cost_usd: 0.0024469632,
    });
    mgr.emit('idle', termId, { declared: false });
    expect(rows(d)[0].cost_usd).toBeCloseTo(0.0024469632, 10);
    // Footer usage is turn-aggregate, not a message — never double counted.
    expect(rows(d)[0].input_tokens).toBe(0);
  });

  /*
   * Claude's own result footer also carries total_cost_usd, but that figure is
   * SESSION-cumulative — summing it per turn would multiply the real number.
   * Claude turns are priced from their tokens instead; only the translator-owned
   * per-turn deltas (acp_turn / grok_turn) may be ingested.
   */
  it('never ingests a Claude result footer cost', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, {
      type: 'result', subtype: 'success', total_cost_usd: 1.23,
      usage: { input_tokens: 5, output_tokens: 5 },
    });
    mgr.emit('idle', termId, { declared: true });
    expect(rows(d)[0].cost_usd).toBe(0);
  });

  /*
   * grok_turn footers never carry total_cost_usd today (turnCompleted sets no
   * costUsd; Grok's wire cost is costUsdTicks, whose unit is unverified). Keep
   * the allow-list to the one subtype that actually reports a per-turn delta,
   * so an unexpected figure on a grok_turn footer cannot slip in unvetted.
   */
  it('ignores a total_cost_usd on a grok_turn footer', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, { type: 'result', subtype: 'grok_turn', total_cost_usd: 0.5, usage: {} });
    mgr.emit('idle', termId, { declared: true });
    expect(rows(d)[0].cost_usd).toBe(0);
  });

  it('ignores frames that arrive with no open turn', () => {
    mgr.emit('event', termId, FRAME);
    expect(rows(d).length).toBe(0);
  });

  it('ignores events for an unknown terminal', () => {
    mgr.emit('busy', 'ghost');
    mgr.emit('idle', 'ghost', { declared: true });
    expect(rows(d).length).toBe(0);
  });

  it('never throws when the database rejects a write', () => {
    d.exec('DROP TABLE usage_turns');
    expect(() => {
      mgr.emit('busy', termId);
      mgr.emit('event', termId, FRAME);
      mgr.emit('idle', termId, { declared: true });
    }).not.toThrow();
  });

  it('calls onTurnClosed once per closed turn', () => {
    let closed = 0;
    const m2 = new EventEmitter();
    attachUsageRecorder(m2, { db: d, onTurnClosed: () => { closed += 1; } });
    m2.emit('busy', termId);
    m2.emit('idle', termId, { declared: true });
    expect(closed).toBe(1);
  });
  it('records Claude final per-model counters across turns, replays, and process restarts', () => {
    const result = (scope: string, input: number, output: number, cost: number) => ({
      type: 'result', session_id: 'native', telemetry: { counterScope: scope }, total_cost_usd: cost,
      modelUsage: { 'claude-sonnet-5': { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    });
    mgr.emit('busy', termId);
    mgr.emit('event', termId, { ...FRAME, telemetry: { counterScope: 'process1' } });
    mgr.emit('event', termId, result('process1', 100, 80, 0.2));
    mgr.emit('event', termId, result('process1', 100, 80, 0.2));
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, result('process1', 125, 95, 0.3));
    mgr.emit('idle', termId);
    const restarted = new EventEmitter(); attachUsageRecorder(restarted, { db: d });
    restarted.emit('busy', termId);
    restarted.emit('event', termId, result('process2', 5, 7, 0.01));
    restarted.emit('idle', termId);
    const turns = rows(d);
    expect(turns.map(t => t.input_tokens)).toEqual([100,25,5]);
    expect(turns.map(t => t.output_tokens)).toEqual([80,15,7]);
    expect(turns.map(t => t.cost_usd)).toEqual([0.2, expect.closeTo(0.1), 0.01]);
  });

});

describe('usage recorder: surface, effort, account and fast mode of a turn', () => {
  let d: Database.Database;
  let mgr: EventEmitter;
  let termId: string;
  let projectId: string;
  const turn = () => d.prepare('SELECT surface, effort, account_id, fast, outcome FROM usage_turns ORDER BY started_at, rowid').all() as any[];
  const claudeResult = (extra: Record<string, unknown>) => ({
    type: 'result', session_id: 'native', telemetry: { counterScope: 'p1' }, total_cost_usd: 0.2,
    modelUsage: { 'claude-sonnet-5': { inputTokens: 100, outputTokens: 80, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } },
    ...extra,
  });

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

  it('a thread turn stores the effort and the account of the thread, and surface thread', () => {
    terminalsDb.writeConfigRaw(d, termId, { role: 'builder', effort: 'high', accountId: 'acct-2' });
    mgr.emit('busy', termId);
    mgr.emit('event', termId, FRAME);
    mgr.emit('idle', termId);
    expect(turn()).toEqual([{ surface: 'thread', effort: 'high', account_id: 'acct-2', fast: null, outcome: 'idle' }]);
  });

  it('a thread with no effort and no pinned account stores empty text, and bad config values are not stored', () => {
    mgr.emit('busy', termId); mgr.emit('idle', termId);
    terminalsDb.writeConfigRaw(d, termId, { effort: 7, accountId: { id: 'x' } });
    mgr.emit('busy', termId); mgr.emit('idle', termId);
    expect(turn().map((t) => [t.surface, t.effort, t.account_id])).toEqual([['thread', '', ''], ['thread', '', '']]);
  });

  it('a runner turn (a run of a schedule) is surface scheduled', () => {
    terminalsDb.writeConfigRaw(d, termId, { runner: true, runnerPrompt: 'never stored' });
    const runner = new EventEmitter();
    attachUsageRecorder(runner, { db: d, transport: 'runner' });
    runner.emit('busy', termId);
    runner.emit('event', termId, FRAME);
    runner.emit('idle', termId);
    expect(turn()).toEqual([{ surface: 'scheduled', effort: '', account_id: '', fast: null, outcome: 'idle' }]);
    expect((d.prepare('SELECT transport FROM usage_turns').get() as any).transport).toBe('runner');
  });

  it('the Claude result frame sets fast: on is 1, off is 0, and a turn with no result stays not known', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, claudeResult({ fast_mode_state: 'on' }));
    expect(turn()[0].fast).toBe(1); // written when the result arrives, before the turn ends
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, claudeResult({ fast_mode_state: 'off', total_cost_usd: 0.3,
      modelUsage: { 'claude-sonnet-5': { inputTokens: 130, outputTokens: 90, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } } }));
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, { ...FRAME, telemetry: { counterScope: 'p1' } });
    mgr.emit('idle', termId);
    expect(turn().map((t) => t.fast)).toEqual([1, 0, null]);
    // The fast flag changes no usage figure.
    expect(rows(d).map((t) => [t.input_tokens, t.output_tokens])).toEqual([[100, 80], [30, 10], [0, 0]]);
  });

  it('a fast mode state that is not on or off is not known', () => {
    mgr.emit('busy', termId);
    mgr.emit('event', termId, claudeResult({ fast_mode_state: 'cooldown' }));
    mgr.emit('idle', termId);
    mgr.emit('busy', termId);
    mgr.emit('event', termId, claudeResult({ total_cost_usd: 0.3 }));
    mgr.emit('idle', termId);
    expect(turn().map((t) => t.fast)).toEqual([null, null]);
  });

  it('a manager that knows the speed of its session (Codex) sets fast when usage arrives; not known sets nothing', () => {
    const codexId = randomUUID();
    terminalsDb.create(d, { id: codexId, sessionId: projectId, type: 'codex', label: 'cx' });
    let speed: boolean | null = true;
    const cx = Object.assign(new EventEmitter(), { reportedFastOf: (id: string) => (id === codexId ? speed : null) });
    attachUsageRecorder(cx, { db: d });
    const gauge = (total: number) => ({
      type: 'assistant', subtype: 'context_fill', message: { role: 'assistant', model: 'gpt-6.1-sol', content: [], usage: { input_tokens: 5, output_tokens: 1 } },
      telemetry: { sessionId: 'cx-thread', counter: { key: 'codex-tokens', baselineOnly: false, totals: { input: total, output: 10, cacheRead: 0, cacheCreate: 0 } } },
    });
    const rowsOf = () => d.prepare('SELECT fast, input_tokens FROM usage_turns WHERE terminal_id=? ORDER BY started_at, rowid').all(codexId) as any[];
    cx.emit('busy', codexId); cx.emit('event', codexId, gauge(100)); cx.emit('idle', codexId);
    speed = false;
    cx.emit('busy', codexId); cx.emit('event', codexId, gauge(150)); cx.emit('idle', codexId);
    speed = null;
    cx.emit('busy', codexId); cx.emit('event', codexId, gauge(175)); cx.emit('idle', codexId);
    expect(rowsOf().map((t) => t.fast)).toEqual([1, 0, null]);
    // The first reading of a counter is only the last call (partial); the next ones are differences.
    expect(rowsOf().map((t) => t.input_tokens)).toEqual([5, 50, 25]);
  });
});
