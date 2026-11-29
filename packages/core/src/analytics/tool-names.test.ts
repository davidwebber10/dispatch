import { describe, it, expect, beforeEach } from 'vitest';
import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { attachUsageRecorder } from './recorder.js';
import { measurementsFromFrame } from './normalize.js';
import { recordMeasurement, toolNameOf } from '../db/telemetry.js';
import { openTurn } from '../db/usage.js';
import { CodexTranslator } from '../structured/codex-translate.js';
import { GrokTranslator } from '../structured/grok-translate.js';
import { AgyTranslator } from '../structured/agy-translate.js';
import * as codexFx from '../structured/codex-frames.fixture.js';
import * as grokFx from '../structured/grok-frames.fixture.js';
import * as ocFx from '../structured/opencode-frames.fixture.js';

/** Only the `event` payloads of a translator's actions. */
const events = (actions: { kind: string }[]): any[] => actions.filter((a) => a.kind === 'event').map((a) => (a as any).event);

/*
 * A tool name is a NAME, never free text. Grok and OpenCode (ACP) have no tool name on some
 * frames, and the translator then shows the ACP `title` in the chat: a real fixture shows that the
 * title can be the command line, or a sentence with a path. A plugin key with `read:analytics`
 * reads the names (`top?dimension=tool`), so analytics stores a name only when it has the form of
 * a name. A call with no stored name is still a fact, and it is still counted.
 */
const LEAKS = ['cat /Users/me/secret/.env', 'Read /Users/me/private/notes.md'];
const NAME_128 = `a${'b'.repeat(127)}`;

describe('toolNameOf: what analytics keeps as the name of a tool', () => {
  it('keeps a Codex tool-server call in the form that Claude uses, so one tool is one row', () => {
    // structured/codex-translate.ts names an MCP call `mcp:<server>/<tool>`; Claude names it `mcp__<server>__<tool>`.
    expect(toolNameOf('mcp:dispatch/report_status')).toBe('mcp__dispatch__report_status');
    expect(toolNameOf('mcp:plugin-previews/preview')).toBe('mcp__plugin-previews__preview');
    // Free text in either part is still dropped, and so is the placeholder of a call with no server or tool.
    for (const value of ['mcp:dispatch/cat /Users/me/.env', 'mcp:my server/tool', 'mcp:a/b/c', 'mcp:?/?', 'mcp:/tool', 'mcp:server/']) {
      expect(toolNameOf(value), value).toBeNull();
    }
  });

  it('keeps a name', () => {
    for (const name of ['Bash', 'Read', 'apply_patch', 'run_terminal_command', 'mcp__dispatch__report_status',
      'mcp__plugin_playwright_playwright__browser_click', 'Shell', 'bash', 'functions.exec', 'web-search', 'ns:tool', 'A', NAME_128]) {
      expect(toolNameOf(name), name).toBe(name);
    }
    expect(NAME_128).toHaveLength(128);
  });
  it('drops free text, a path, a name that is too long, an empty name and a value that is not text', () => {
    for (const value of [...LEAKS, `${NAME_128}c`, 'Read file', 'a/b', 'a\\b', 'Bash\n', '\nBash', 'Ba\nsh', ' Bash', 'Bash ', '"Bash"', "it's", '', '_private', '9lives', '-x',
      'echo dispatch-probe-ok', 'naïve', 42, null, undefined, {}, ['Bash'], true]) {
      expect(toolNameOf(value), JSON.stringify(value)).toBeNull();
    }
    expect(`${NAME_128}c`).toHaveLength(129);
  });
});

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
  it('a block whose name is free text gives a tool fact with no name: the call is still counted', () => {
    const out = measurementsFromFrame(frame([
      { type: 'tool_use', id: 'toolu_6', name: LEAKS[0], input: {} }, { type: 'tool_use', id: 'toolu_7', name: LEAKS[1], input: {} },
      { type: 'tool_use', id: 'toolu_8', name: 'Read', input: {} },
    ]));
    expect(out.map((m) => [m.kind, m.eventId, m.toolCalls, m.toolName])).toEqual([['tool', 'toolu_6', 1, undefined], ['tool', 'toolu_7', 1, undefined], ['tool', 'toolu_8', 1, 'Read']]);
    expect(JSON.stringify(out)).not.toMatch(/Users|secret|private/);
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

  it('OpenCode: a tool_call_update that arrives without its tool_call has only a title, and no name is stored', () => {
    // The repo fixture: the title of the update is the command line (`echo dispatch-probe-ok`).
    const t = new GrokTranslator('opencode');
    const frames = events(t.translate(ocFx.toolCallInProgress as any));
    // The chat still shows the title: the frame of the translator is not changed.
    expect(frames).toHaveLength(1);
    expect(frames[0].message.content[0]).toMatchObject({ type: 'tool_use', id: 'call_9cb2dac0', name: 'echo dispatch-probe-ok' });
    const r = book('opencode', frames);
    expect(r.facts).toEqual([{ event_id: 'call_9cb2dac0', tool_name: null, tool_calls: 1 }]);
    expect(r.turn.tool_calls).toBe(1);
    expect(r.all).not.toContain('dispatch-probe-ok');
    expect(r.all).not.toContain('echo');
  });

  it('Grok: a tool_call with no x.ai/tool meta has only a title, and a title that is a command or a sentence with a path stores no name', () => {
    LEAKS.forEach((title, i) => {
      const update = { ...(grokFx.toolCall as any).params.update, toolCallId: `call-leak-${i}`, title, rawInput: {} };
      delete update._meta;
      const t = new GrokTranslator();
      const frames = events(t.translate({ ...(grokFx.toolCall as any), params: { ...(grokFx.toolCall as any).params, update } }));
      expect(frames[0].message.content[0]).toMatchObject({ type: 'tool_use', name: title }); // the chat is not changed
      const r = book('grok', frames);
      expect(r.facts, title).toEqual([{ event_id: `call-leak-${i}`, tool_name: null, tool_calls: 1 }]);
      expect(r.turn.tool_calls, title).toBe(1);
      expect(r.all, title).not.toMatch(/Users|secret|private|notes/);
    });
  });

  it('recordMeasurement is the last line of defence: a writer that passes free text stores no name, and the call is counted', () => {
    const at = '2026-11-28T10:00:00.000Z';
    openTurn(d, { id: 'turn', terminalId: 't', projectId: projectId, provider: 'grok', model: '', role: '', startedAt: at, transport: 'structured' });
    const context = { terminalId: 't', provider: 'grok', sessionId: 's', now: at };
    const tool = (eventId: string, toolName: unknown) => recordMeasurement(d, 'turn', context,
      { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: '', source: 'structured', eventId, kind: 'tool', toolCalls: 1, toolName: toolName as string });
    [...LEAKS, `${NAME_128}c`, 'Read file', 'a/b', 'Bash\n', '', 42].forEach((value, i) => expect(tool(`bad-${i}`, value), JSON.stringify(value)).toBe(true));
    ['Bash', 'mcp__dispatch__report_status', NAME_128].forEach((value, i) => tool(`good-${i}`, value));
    expect(d.prepare(`SELECT f.event_id, n.tool_name FROM usage_fact_tools n JOIN usage_facts f ON f.id = n.fact_id ORDER BY f.event_id`).all())
      .toEqual([{ event_id: 'good-0', tool_name: 'Bash' }, { event_id: 'good-1', tool_name: 'mcp__dispatch__report_status' }, { event_id: 'good-2', tool_name: NAME_128 }]);
    expect(d.prepare("SELECT COUNT(*) AS facts, SUM(tool_calls) AS calls FROM usage_facts WHERE kind='tool'").get()).toEqual({ facts: 11, calls: 11 });
    expect(d.prepare("SELECT tool_calls FROM usage_turns WHERE id='turn'").get()).toEqual({ tool_calls: 11 });
    // A free-text name that arrives later for a call that has no name is not added.
    tool('bad-0', LEAKS[1]);
    expect((d.prepare('SELECT COUNT(*) AS n FROM usage_fact_tools').get() as { n: number }).n).toBe(3);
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
