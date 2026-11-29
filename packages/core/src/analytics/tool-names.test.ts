import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';
import { measurementsFromFrame } from './normalize.js';
import { CodexTranslator } from '../structured/codex-translate.js';
import { GrokTranslator } from '../structured/grok-translate.js';
import { AgyTranslator } from '../structured/agy-translate.js';
import * as codexFx from '../structured/codex-frames.fixture.js';
import * as grokFx from '../structured/grok-frames.fixture.js';
import * as ocFx from '../structured/opencode-frames.fixture.js';

/** Only the `event` payloads of a translator's actions. */
const events = (actions: { kind: string }[]): any[] => actions.filter((a) => a.kind === 'event').map((a) => (a as any).event);

describe('measurementsFromFrame: the name of a tool call', () => {
  const frame = (content: unknown[]) => ({ type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5', content } });
  it('each tool_use block gives one tool fact that carries the name of the tool', () => {
    const out = measurementsFromFrame(frame([
      { type: 'text', text: 'private words' },
      { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/private/path' } },
      { type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'private command' } },
    ]));
    expect(out.map((m) => [m.kind, m.eventId, m.toolName, m.toolCalls])).toEqual([['tool', 'toolu_1', 'Read', 1], ['tool', 'toolu_2', 'Bash', 1]]);
    // Privacy: the name only. No text, no input.
    expect(JSON.stringify(out)).not.toMatch(/private/);
  });
  it('an MCP tool name is kept as it is', () => {
    const out = measurementsFromFrame(frame([{ type: 'tool_use', id: 'toolu_3', name: 'mcp__dispatch__report_status', input: {} }]));
    expect(out[0].toolName).toBe('mcp__dispatch__report_status');
  });
  it('a block with no text name gives a tool fact with no name', () => {
    const out = measurementsFromFrame(frame([{ type: 'tool_use', id: 'toolu_4' }, { type: 'tool_use', id: 'toolu_5', name: { not: 'text' } }]));
    expect(out.map((m) => [m.kind, m.toolCalls, m.toolName])).toEqual([['tool', 1, undefined], ['tool', 1, undefined]]);
  });
});

describe('tool names reach the ledger through the recorder', () => {
  let d: Database.Database;
  let projectId: string;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    projectId = randomUUID();
    sessionsDb.create(d, { id: projectId, provider: 'claude-code', name: 'P', workingDir: '/tmp/p' });
  });
  /** One turn of a thread of `type` that receives `frames`; returns its tool facts. */
  const book = (type: string, frames: unknown[]) => {
    const id = randomUUID();
    terminalsDb.create(d, { id, sessionId: projectId, type: type as any, label: type });
    const mgr = new EventEmitter();
    attachUsageRecorder(mgr, { db: d });
    mgr.emit('busy', id);
    for (const f of frames) mgr.emit('event', id, f);
    mgr.emit('idle', id);
    return {
      facts: d.prepare("SELECT f.event_id, n.tool_name, f.tool_calls FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.terminal_id=? AND f.kind='tool' ORDER BY f.rowid").all(id) as { event_id: string; tool_name: string | null; tool_calls: number }[],
      turn: d.prepare('SELECT tool_calls, messages FROM usage_turns WHERE terminal_id=?').get(id) as { tool_calls: number; messages: number },
      // Every stored value of the facts of the thread, with the names of the side table.
      all: JSON.stringify([d.prepare('SELECT * FROM usage_facts WHERE terminal_id=?').all(id),
        d.prepare('SELECT n.* FROM usage_fact_tools n JOIN usage_facts f ON f.id = n.fact_id WHERE f.terminal_id=?').all(id)]),
    };
  };

  it('Claude: the names of a built-in tool and of an MCP tool, and a usage fact has no tool name', () => {
    const r = book('claude-code', [{ type: 'assistant', message: { id: 'msg_1', model: 'claude-opus-5',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/private/path' } }, { type: 'tool_use', id: 'toolu_2', name: 'mcp__dispatch__report_status', input: { summary: 'private words' } }],
      usage: { input_tokens: 10, output_tokens: 20 } } }]);
    expect(r.facts).toEqual([{ event_id: 'toolu_1', tool_name: 'Read', tool_calls: 1 }, { event_id: 'toolu_2', tool_name: 'mcp__dispatch__report_status', tool_calls: 1 }]);
    expect(r.turn).toEqual({ tool_calls: 2, messages: 1 });
    expect(d.prepare("SELECT n.tool_name FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.kind='usage'").all()).toEqual([{ tool_name: null }]);
    expect(r.all).not.toMatch(/private/);
  });

  it('Codex: the tool name of a command arrives one time, also when the completed call is sent again', () => {
    const t = new CodexTranslator();
    const frames = [...events(t.translate(codexFx.cmdStarted as any)), ...events(t.translate(codexFx.cmdCompleted as any))];
    const r = book('codex', frames);
    expect(r.facts).toEqual([{ event_id: (codexFx.cmdStarted as any).params.item.id, tool_name: 'Shell', tool_calls: 1 }]);
    expect(r.turn.tool_calls).toBe(1);
    expect(r.all).not.toContain('RTK'); // neither the command nor its output
  });

  it('Grok: the tool name from the x.ai/tool meta arrives', () => {
    const t = new GrokTranslator();
    const r = book('grok', events(t.translate(grokFx.toolCall as any)));
    expect(r.facts).toEqual([{ event_id: 'call-8c526644-0', tool_name: 'run_terminal_command', tool_calls: 1 }]);
    expect(r.all).not.toContain('probe-tool-ok');
  });

  it('OpenCode: the original tool name arrives one time, also when the call is sent again with its real input', () => {
    const t = new GrokTranslator('opencode');
    const frames = [...events(t.translate(ocFx.toolCall as any)), ...events(t.translate(ocFx.toolCallInProgress as any))];
    const r = book('opencode', frames);
    expect(r.facts).toEqual([{ event_id: 'call_9cb2dac0', tool_name: 'bash', tool_calls: 1 }]);
    expect(r.all).not.toContain('dispatch-probe-ok');
  });

  it('Antigravity: the tool name of a tool step arrives', () => {
    const t = new AgyTranslator();
    const step = (o: Record<string, unknown>) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, ...o } });
    const info = { name: 'run_command', parameters: { CommandLine: 'private-command' } };
    const frames = events([
      ...t.translate(step({ state: 'ACTIVE', step_type: 'tool', tool_info: info })),
      ...t.translate(step({ state: 'DONE', step_type: 'tool', tool_info: { ...info, output: 'private-output' } })),
    ]);
    const r = book('antigravity', frames);
    expect(r.facts.map((f) => [f.tool_name, f.tool_calls])).toEqual([['run_command', 1]]);
    expect(r.all).not.toMatch(/private/);
  });
});
