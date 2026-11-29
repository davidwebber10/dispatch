import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initSchema } from '../db/schema.js';
import * as terminals from '../db/terminals.js';
import * as sessions from '../db/sessions.js';
import { attachPtyCapture } from './pty-capture.js';
import { StatusService } from '../status/service.js';
import { summary } from './queries.js';

const fixture = vi.hoisted(() => ({ file: '', codex: { model: 'gpt-test', totals: { input: 100, output: 10, cached: 20 } } }));
vi.mock('../sessions/transcript-path.js', () => ({ resolveTranscriptPath: () => fixture.file || undefined }));
vi.mock('./codex-locate.js', () => ({ locateCodexTranscript: () => fixture.file || undefined }));
vi.mock('./codex-frames.js', () => ({ readCodexTail: () => fixture.codex }));

let db: Database.Database;
let dir: string;
let structured: boolean;
let at: string;
let status: StatusService;
let deferred: (() => void)[];
const frame = (id: string, model: string, input = 10) => JSON.stringify({ type: 'assistant', message: { id, model, usage: { input_tokens: input, output_tokens: 2 }, content: [] } }) + '\n';
const rows = () => db.prepare('SELECT * FROM usage_turns').all() as any[];

beforeEach(() => {
  db = new Database(':memory:'); initSchema(db);
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-pty-'));
  fixture.file = path.join(dir, 'transcript.jsonl'); fs.writeFileSync(fixture.file, frame('old', 'old-model', 1000));
  fixture.codex = { model: 'gpt-test', totals: { input: 100, output: 10, cached: 20 } };
  at = '2026-09-18T10:00:00Z'; structured = false;
  sessions.create(db, { id: 'p', provider: 'claude-code', name: 'P', workingDir: dir });
  terminals.create(db, { id: 't', sessionId: 'p', type: 'claude-code', label: 'T', externalId: 's' });
  status = new StatusService(db, { broadcast: vi.fn() });
  deferred = [];
  status.addTurnBoundaryListener(attachPtyCapture({ db, isStructured: () => structured, now: () => at, defer: (fn) => { deferred.push(fn); } }));
});
afterEach(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
const start = () => status.ingest('claude', 't', { hook_event_name: 'UserPromptSubmit', session_id: 's' });
const end = () => { at = '2026-09-18T10:00:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' }); };

describe('PTY authoritative turn capture', () => {
  it('captures the first turn while excluding pre-existing history', () => {
    start(); fs.appendFileSync(fixture.file, frame('new', 'claude-sonnet-5')); end();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ input_tokens: 10, output_tokens: 2, coverage: 'reported', transport: 'pty' });
    expect(rows()[0].duration_ms).toBeCloseTo(30000, 0);
  });
  it('captures even if a timing loop already changed display status to waiting', () => {
    start(); fs.appendFileSync(fixture.file, frame('new', 'claude-sonnet-5'));
    terminals.updateStatus(db, 't', 'waiting'); end();
    expect(rows()[0].input_tokens).toBe(10);
  });
  it('permission pauses neither close the turn nor reset its baseline', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5'));
    status.ingest('claude', 't', { hook_event_name: 'PermissionRequest', tool_name: 'Write' });
    expect(rows()[0].ended_at).toBeNull();
    status.markWorking('t'); fs.appendFileSync(fixture.file, frame('b', 'claude-opus-5')); end();
    expect(rows()).toHaveLength(1); expect(rows()[0].input_tokens).toBe(20);
    expect(db.prepare('SELECT DISTINCT model FROM usage_facts').all()).toHaveLength(2);
  });
  it('deduplicates native response IDs and duplicate completion hooks', () => {
    start(); const line = frame('repeat', 'claude-sonnet-5'); fs.appendFileSync(fixture.file, line + line); end(); end();
    expect(rows()).toHaveLength(1); expect(rows()[0].input_tokens).toBe(10);
  });
  it('does not invent a turn from SessionStart or an idle notification', () => {
    status.ingest('claude', 't', { hook_event_name: 'SessionStart' });
    status.ingest('claude', 't', { hook_event_name: 'Notification', notification_type: 'idle_prompt' });
    expect(rows()).toEqual([]);
  });
  it('records unsupported transport coverage', () => {
    db.prepare("UPDATE terminals SET type='grok' WHERE id='t'").run();
    status.ingest('grok', 't', { hook_event_name: 'UserPromptSubmit' });
    status.ingest('grok', 't', { hook_event_name: 'Idle' });
    expect(rows()[0]).toMatchObject({ coverage: 'unsupported', input_tokens: 0 });
  });
  it('marks an unavailable or relocated transcript partial', () => {
    start(); fixture.file = path.join(dir, 'other.jsonl'); fs.writeFileSync(fixture.file, frame('old2', 'old', 500)); end();
    expect(rows()[0]).toMatchObject({ coverage: 'partial', input_tokens: 0 });
  });
  it('never re-counts a truncated transcript', () => {
    start(); fs.writeFileSync(fixture.file, '{}\n'); end();
    expect(rows()[0]).toMatchObject({ coverage: 'partial', input_tokens: 0 });
  });
  it('leaves structured recording to the shared live recorder', () => {
    structured = true; start(); end(); expect(rows()).toEqual([]);
  });
  it('closes a process failure as an error', () => {
    start(); fs.appendFileSync(fixture.file, frame('before-crash', 'claude-sonnet-5')); status.markExited('t', 1);
    expect(rows()[0]).toMatchObject({ outcome: 'error', input_tokens: 10 });
  });
  it('records Codex transcript increments with honest model coverage', () => {
    db.prepare("UPDATE terminals SET type='codex' WHERE id='t'").run();
    status.markWorking('t');
    fixture.codex.totals = { input: 160, output: 20, cached: 40 };
    status.ingest('codex', 't', { type: 'agent-turn-complete', 'turn-id': 'c1' });
    expect(rows()[0]).toMatchObject({ input_tokens: 40, output_tokens: 10, cache_read_tokens: 20, coverage: 'partial' });
  });
  it('keeps Codex counter resets out of token totals', () => {
    db.prepare("UPDATE terminals SET type='codex' WHERE id='t'").run(); status.markWorking('t');
    fixture.codex.totals = { input: 5, output: 1, cached: 0 };
    status.ingest('codex', 't', { type: 'agent-turn-complete' });
    expect(rows()[0]).toMatchObject({ input_tokens: 0, coverage: 'partial' });
  });
  it('records a fresh Codex session whose transcript appears during the first turn', () => {
    db.prepare("UPDATE terminals SET type='codex', external_id=NULL WHERE id='t'").run();
    const file = fixture.file; fixture.file = '';
    status.markWorking('t'); fixture.file = file;
    status.ingest('codex', 't', { type: 'agent-turn-complete', 'thread-id': 'fresh' });
    expect(rows()[0]).toMatchObject({ input_tokens: 80, output_tokens: 10, cache_read_tokens: 20, coverage: 'partial' });
  });
  it('marks a partially written final transcript frame as partial coverage', () => {
    start(); fs.appendFileSync(fixture.file, frame('complete', 'claude-sonnet-5') + '{"type":'); end();
    expect(rows()[0]).toMatchObject({ input_tokens: 10, coverage: 'partial' });
  });

});

/*
 * Claude writes the final assistant line of a turn to the transcript AFTER the Stop
 * hook fires. The settle read misses it. In real data 165 of 168 lost messages were
 * the last message of their turn, and 46 short turns lost everything.
 */
describe('PTY late sweep: a line written after the Stop hook', () => {
  const next = (time: string) => { at = time; };
  const runDeferred = () => { for (const fn of deferred.splice(0)) fn(); };
  const facts = () => (db.prepare("SELECT COUNT(*) AS n FROM usage_facts WHERE kind='usage'").get() as { n: number }).n;

  it('books a final line written after Stop on the turn it belongs to, at the next start', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end();
    fs.appendFileSync(fixture.file, frame('final', 'claude-sonnet-5'));
    next('2026-09-18T10:01:00Z'); start();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ input_tokens: 20, output_tokens: 4, messages: 2, coverage: 'reported' });
    expect(rows()[1]).toMatchObject({ input_tokens: 0, ended_at: null });
    fs.appendFileSync(fixture.file, frame('b', 'claude-sonnet-5')); at = '2026-09-18T10:01:30Z';
    status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    expect(rows().map(r => r.input_tokens)).toEqual([20, 10]);
  });

  it('a turn whose only message arrives late becomes reported', () => {
    start(); end();
    expect(rows()[0]).toMatchObject({ coverage: 'missing', messages: 0 });
    fs.appendFileSync(fixture.file, frame('only', 'claude-sonnet-5'));
    next('2026-09-18T10:01:00Z'); start();
    expect(rows()[0]).toMatchObject({ coverage: 'reported', messages: 1, input_tokens: 10, output_tokens: 2 });
    expect(rows()[0].ended_at).toBe('2026-09-18T10:00:30Z'); // the end of the turn does not move
  });

  it('the deferred sweep books the late line without a next turn', () => {
    start(); end();
    expect(deferred).toHaveLength(1);
    fs.appendFileSync(fixture.file, frame('only', 'claude-sonnet-5'));
    runDeferred();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ coverage: 'reported', input_tokens: 10, messages: 1 });
  });

  it('does not count a line two times when both sweeps run', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end();
    fs.appendFileSync(fixture.file, frame('final', 'claude-sonnet-5'));
    runDeferred();
    next('2026-09-18T10:01:00Z'); start(); runDeferred();
    status.ingest('claude', 't', { hook_event_name: 'SessionStart' });
    expect(rows().map(r => r.input_tokens)).toEqual([20, 0]);
    expect(facts()).toBe(2);
  });

  it('a deferred sweep that runs after the next turn started leaves the new lines to that turn', () => {
    start(); end();
    fs.appendFileSync(fixture.file, frame('final', 'claude-sonnet-5'));
    next('2026-09-18T10:01:00Z'); start();
    fs.appendFileSync(fixture.file, frame('b', 'claude-opus-5', 7));
    runDeferred();
    expect(rows().map(r => r.input_tokens)).toEqual([10, 0]);
    at = '2026-09-18T10:01:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    expect(rows().map(r => r.input_tokens)).toEqual([10, 7]);
    expect(facts()).toBe(2);
  });

  it('a SessionStart baseline books the late line and does not skip it', () => {
    start(); end();
    fs.appendFileSync(fixture.file, frame('final', 'claude-sonnet-5'));
    status.ingest('claude', 't', { hook_event_name: 'SessionStart' });
    expect(rows()[0]).toMatchObject({ coverage: 'reported', input_tokens: 10 });
  });

  it('does not book a rewritten transcript as late lines', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end();
    fs.writeFileSync(fixture.file, frame('rewritten', 'claude-sonnet-5', 999));
    next('2026-09-18T10:01:00Z'); start(); runDeferred();
    expect(rows().map(r => r.input_tokens)).toEqual([10, 0]);
    expect(facts()).toBe(1);
  });

  it('the first sighting of a thread still excludes its history', () => {
    status.ingest('claude', 't', { hook_event_name: 'SessionStart' });
    start(); end(); runDeferred();
    expect(rows()[0]).toMatchObject({ coverage: 'missing', input_tokens: 0 });
  });
});

/*
 * Claude Code writes the usage of a subagent to its own file: for the main transcript
 * <dir>/<session>.jsonl that is <dir>/<session>/subagents/*.jsonl. The line format is
 * the same and the message ids are distinct.
 */
describe('PTY capture of subagent transcripts', () => {
  const sub = (name: string) => path.join(dir, 'transcript', 'subagents', name);
  const writeSub = (name: string, content: string) => { fs.mkdirSync(path.dirname(sub(name)), { recursive: true }); fs.appendFileSync(sub(name), content); };
  const facts = () => db.prepare("SELECT event_id, model, input_tokens FROM usage_facts WHERE kind='usage' ORDER BY event_id").all();
  const runDeferred = () => { for (const fn of deferred.splice(0)) fn(); };

  it('books a subagent file created during a turn on that turn', () => {
    start(); fs.appendFileSync(fixture.file, frame('main', 'claude-opus-5'));
    writeSub('agent-a1.jsonl', frame('sub-1', 'claude-haiku-5', 30) + frame('sub-2', 'claude-haiku-5', 40));
    end();
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ input_tokens: 80, output_tokens: 6, messages: 3, coverage: 'reported' });
    expect(facts()).toEqual([
      { event_id: 'main', model: 'claude-opus-5', input_tokens: 10 },
      { event_id: 'sub-1', model: 'claude-haiku-5', input_tokens: 30 },
      { event_id: 'sub-2', model: 'claude-haiku-5', input_tokens: 40 },
    ]);
  });

  it('does not book a subagent file that existed before the first sighting, only its new lines', () => {
    writeSub('agent-old.jsonl', frame('history', 'claude-haiku-5', 5000));
    start(); end();
    expect(rows()[0]).toMatchObject({ input_tokens: 0, coverage: 'missing' });
    at = '2026-09-18T10:01:00Z'; start();
    writeSub('agent-old.jsonl', frame('fresh', 'claude-haiku-5', 7));
    at = '2026-09-18T10:01:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    expect(rows().map(r => r.input_tokens)).toEqual([0, 7]);
  });

  it('a second settle does not book a subagent file again', () => {
    start(); writeSub('agent-a1.jsonl', frame('sub-1', 'claude-haiku-5', 30)); end(); end();
    runDeferred();
    at = '2026-09-18T10:01:00Z'; start();
    at = '2026-09-18T10:01:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    runDeferred();
    expect(rows().map(r => r.input_tokens)).toEqual([30, 0]);
    expect(facts()).toHaveLength(1);
  });

  it('a capture state from before this column never books the history of the subagent files', () => {
    writeSub('agent-old.jsonl', frame('history', 'claude-haiku-5', 5000));
    start(); end();
    db.prepare('UPDATE usage_pty_state SET aux_offsets=NULL').run(); // the row of an install that updates
    runDeferred();
    at = '2026-09-18T10:01:00Z'; start();
    writeSub('agent-old.jsonl', frame('fresh', 'claude-haiku-5', 7));
    at = '2026-09-18T10:01:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    expect(rows().map(r => r.input_tokens)).toEqual([0, 7]);
    db.prepare('UPDATE usage_pty_state SET aux_offsets=NULL').run();
    writeSub('agent-old.jsonl', frame('unseen', 'claude-haiku-5', 900));
    at = '2026-09-18T10:02:00Z'; start();
    at = '2026-09-18T10:02:30Z'; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' });
    expect(rows().map(r => r.input_tokens)).toEqual([0, 7, 0]);
  });

  it('the late sweep books subagent lines written after the turn end on that turn', () => {
    start(); writeSub('agent-a1.jsonl', frame('sub-1', 'claude-haiku-5', 30)); end();
    writeSub('agent-a1.jsonl', frame('sub-2', 'claude-haiku-5', 40));
    writeSub('agent-b2.jsonl', frame('sub-3', 'claude-haiku-5', 1));
    runDeferred();
    expect(rows()[0]).toMatchObject({ input_tokens: 71, messages: 3 });
    at = '2026-09-18T10:01:00Z'; start();
    expect(rows().map(r => r.input_tokens)).toEqual([71, 0]);
  });

  it('a terminal turn stores the effort and the account of the thread, and surface thread', () => {
    terminals.writeConfigRaw(db, 't', { effort: 'xhigh', accountId: 'acct-9', model: 'opus' });
    start(); fs.appendFileSync(fixture.file, frame('new', 'claude-sonnet-5')); end();
    expect(rows()[0]).toMatchObject({ surface: 'thread', effort: 'xhigh', account_id: 'acct-9', fast: null, transport: 'pty' });
  });

  it('a terminal turn with no effort and no pinned account stores empty text', () => {
    start(); end();
    expect(rows()[0]).toMatchObject({ surface: 'thread', effort: '', account_id: '', fast: null });
  });

  const toolLine = (id: string, tools: [string, string][], input = 10) => JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-5',
    usage: { input_tokens: input, output_tokens: 2 }, content: [{ type: 'text', text: 'private words' }, ...tools.map(([toolId, name]) => ({ type: 'tool_use', id: toolId, name, input: { command: 'private command' } }))] } }) + '\n';
  const transcript = () => toolLine('m1', [['tu1', 'Read'], ['tu2', 'Bash']]) + toolLine('m2', [['tu3', 'mcp__dispatch__report_status']]) + frame('m3', 'claude-sonnet-5');

  it('the tool calls of a terminal turn are the same number as before the named tool facts', () => {
    // Before: the tool count was on the usage fact of each message (2 + 1 + 0). Now: one tool fact per call.
    start(); fs.appendFileSync(fixture.file, transcript()); end();
    expect(rows()[0]).toMatchObject({ tool_calls: 3, messages: 3, input_tokens: 30, output_tokens: 6, coverage: 'reported' });
  });

  it('a terminal turn has one named tool fact for each call, the usage facts hold no tool count, and a replay adds nothing', () => {
    start(); fs.appendFileSync(fixture.file, transcript() + transcript()); end();
    const tools = db.prepare("SELECT f.event_id, n.tool_name, f.tool_calls, f.input_tokens + f.output_tokens AS tokens FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.kind='tool' ORDER BY f.event_id").all();
    expect(tools).toEqual([
      { event_id: 'tu1', tool_name: 'Read', tool_calls: 1, tokens: 0 },
      { event_id: 'tu2', tool_name: 'Bash', tool_calls: 1, tokens: 0 },
      { event_id: 'tu3', tool_name: 'mcp__dispatch__report_status', tool_calls: 1, tokens: 0 },
    ]);
    expect(db.prepare("SELECT SUM(tool_calls) AS n, COUNT(*) AS facts FROM usage_facts WHERE kind='usage'").get()).toEqual({ n: 0, facts: 3 });
    expect(rows()[0]).toMatchObject({ tool_calls: 3, messages: 3, input_tokens: 30 });
    expect(JSON.stringify(db.prepare('SELECT * FROM usage_facts').all())).not.toMatch(/private/);
  });

  it('a message that Claude wrote over two lines counts both of its tool calls', () => {
    // Claude Code writes one line per content block; the lines of one message share the message id and its usage.
    start(); fs.appendFileSync(fixture.file, toolLine('m1', [['tu1', 'Read']]) + toolLine('m1', [['tu2', 'Grep']])); end();
    expect(rows()[0]).toMatchObject({ tool_calls: 2, messages: 1, input_tokens: 10 });
  });

  it('the late sweep books a tool call written after the turn end on that turn, one time', () => {
    start(); fs.appendFileSync(fixture.file, toolLine('m1', [['tu1', 'Read']])); end();
    fs.appendFileSync(fixture.file, toolLine('m2', [['tu2', 'Edit']]));
    runDeferred(); runDeferred();
    expect(rows()[0]).toMatchObject({ tool_calls: 2, messages: 2 });
    expect(db.prepare("SELECT n.tool_name FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.kind='tool' ORDER BY f.event_id").all()).toEqual([{ tool_name: 'Read' }, { tool_name: 'Edit' }]);
  });
});

/*
 * A Claude terminal thread writes one `compact_boundary` line to its transcript for each
 * compaction of its context (the shape is from real transcripts). The capture books each one as
 * one fact of kind `compaction`: the same fact a Claude Pretty thread books (analytics/normalize.ts).
 */
describe('PTY capture of compactions', () => {
  const runDeferred = () => { for (const fn of deferred.splice(0)) fn(); };
  const compactLine = (uuid?: string, trigger = 'auto') => JSON.stringify({
    type: 'system', subtype: 'compact_boundary', ...(uuid ? { uuid } : {}), timestamp: '2026-09-18T10:00:10.000Z', isSidechain: false, sessionId: 's',
    content: 'private summary words', compactMetadata: { trigger, preTokens: 230627, postTokens: 18715, durationMs: 57804 },
  }) + '\n';
  const compactions = () => db.prepare(`SELECT turn_id, event_id, source, coverage, model,
    input_tokens + output_tokens + cache_read_tokens + cache_create_tokens AS tokens, tool_calls, reported_cost_usd
    FROM usage_facts WHERE kind='compaction' ORDER BY rowid`).all() as any[];
  const turns = () => db.prepare('SELECT * FROM usage_turns ORDER BY started_at, rowid').all() as any[];
  const figures = (turn: any) => ({ input: turn.input_tokens, output: turn.output_tokens, cacheRead: turn.cache_read_tokens, cacheCreate: turn.cache_create_tokens,
    messages: turn.messages, toolCalls: turn.tool_calls, coverage: turn.coverage, costUsd: turn.cost_usd, reportedCostUsd: turn.reported_cost_usd });
  const stop = (time: string) => { at = time; status.ingest('claude', 't', { hook_event_name: 'Stop', session_id: 's' }); };
  const startAt = (time: string) => { at = time; start(); };

  it('a turn with one compaction line has the same messages and tokens, and the summary counts the compaction', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end();
    startAt('2026-09-18T10:01:00Z'); fs.appendFileSync(fixture.file, frame('b', 'claude-sonnet-5') + compactLine('c-1')); stop('2026-09-18T10:01:30Z');
    const [plain, compacted] = turns();
    expect(figures(compacted)).toEqual(figures(plain));
    expect(figures(compacted)).toMatchObject({ input: 10, output: 2, messages: 1, toolCalls: 0, coverage: 'reported' });
    expect(compactions()).toEqual([{ turn_id: compacted.id, event_id: 'compaction:c-1', source: 'pty', coverage: 'reported', model: '', tokens: 0, tool_calls: 0, reported_cost_usd: null }]);
    expect(summary(db, {})).toMatchObject({ compactions: 1, turns: 2, inputTokens: 20, outputTokens: 4 });
    expect(summary(db, { terminalId: 't' }).compactions).toBe(1);
  });

  it('an auto and a manual compaction in one turn are two facts', () => {
    start(); fs.appendFileSync(fixture.file, compactLine('c-1') + frame('a', 'claude-sonnet-5') + compactLine('c-2', 'manual')); end();
    expect(compactions().map((c) => c.event_id)).toEqual(['compaction:c-1', 'compaction:c-2']);
    expect(figures(turns()[0])).toMatchObject({ input: 10, messages: 1 });
    expect(summary(db, {}).compactions).toBe(2);
  });

  it('the same bytes read again are one fact: a line written two times, the cursor moved back, and a replay in a later turn', () => {
    const before = fs.statSync(fixture.file).size;
    const rewind = () => db.prepare('UPDATE usage_pty_state SET byte_offset=?').run(before);
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5') + compactLine('c-1') + compactLine('c-1')); end();
    expect(compactions()).toHaveLength(1);
    const first = turns()[0];
    // The late sweep reads the same bytes again.
    rewind(); runDeferred();
    expect(compactions()).toHaveLength(1);
    // The settle read of the next turn reads them again: the fact stays on the first turn.
    startAt('2026-09-18T10:01:00Z'); rewind(); stop('2026-09-18T10:01:30Z');
    rewind(); runDeferred();
    expect(compactions()).toEqual([expect.objectContaining({ turn_id: first.id, event_id: 'compaction:c-1' })]);
    expect(turns().map(figures)).toEqual([figures(first), expect.objectContaining({ input: 0, messages: 0 })]);
    expect(summary(db, {}).compactions).toBe(1);
  });

  it('a compaction line with no uuid books nothing, and a turn with only a compaction reported no usage', () => {
    start(); fs.appendFileSync(fixture.file, compactLine()); end();
    expect(compactions()).toEqual([]);
    startAt('2026-09-18T10:01:00Z'); fs.appendFileSync(fixture.file, compactLine('c-1')); stop('2026-09-18T10:01:30Z');
    expect(compactions()).toHaveLength(1);
    expect(figures(turns()[1])).toMatchObject({ input: 0, output: 0, messages: 0, toolCalls: 0, coverage: 'missing' });
    expect(summary(db, {})).toMatchObject({ compactions: 1, unreportedTurns: 2, totalTokens: 0 });
  });

  it('the late sweep books a compaction line written after the turn end on that turn, one time', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end();
    const closed = turns()[0];
    fs.appendFileSync(fixture.file, compactLine('c-late'));
    runDeferred(); runDeferred();
    startAt('2026-09-18T10:01:00Z'); runDeferred(); stop('2026-09-18T10:01:30Z'); runDeferred();
    expect(compactions()).toEqual([expect.objectContaining({ turn_id: closed.id, event_id: 'compaction:c-late', tokens: 0 })]);
    // The closed turn keeps its end and its figures.
    expect(turns()[0]).toMatchObject({ ended_at: closed.ended_at, duration_ms: closed.duration_ms });
    expect(figures(turns()[0])).toEqual(figures(closed));
  });

  it('a compaction between two turns (no turn is open) goes on the turn before it, at the next start', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5')); end(); runDeferred();
    fs.appendFileSync(fixture.file, compactLine('c-manual', 'manual'));
    startAt('2026-09-18T10:05:00Z'); fs.appendFileSync(fixture.file, frame('b', 'claude-sonnet-5')); stop('2026-09-18T10:05:30Z');
    const [before, after] = turns();
    expect(compactions()).toEqual([expect.objectContaining({ turn_id: before.id, event_id: 'compaction:c-manual' })]);
    expect([figures(before).messages, figures(after).messages]).toEqual([1, 1]);
  });

  // A subagent has a context of its own. A compaction of it is not a compaction of the thread: a
  // Pretty thread counts only the compactions of the thread itself, and a terminal thread does the same.
  it('a compaction line in a subagent transcript is not a compaction of the thread: it books nothing, at the settle read and at the late sweep', () => {
    const sub = (name: string) => path.join(dir, 'transcript', 'subagents', name);
    const writeSub = (name: string, content: string) => { fs.mkdirSync(path.dirname(sub(name)), { recursive: true }); fs.appendFileSync(sub(name), content); };
    const subTool = JSON.stringify({ type: 'assistant', message: { id: 'sub-2', model: 'claude-haiku-5', usage: { input_tokens: 5, output_tokens: 2 },
      content: [{ type: 'tool_use', id: 'tu-sub', name: 'Grep', input: { pattern: 'private pattern' } }] } }) + '\n';
    start(); fs.appendFileSync(fixture.file, frame('main', 'claude-opus-5'));
    writeSub('agent-a1.jsonl', frame('sub-1', 'claude-haiku-5', 30) + compactLine('c-sub') + subTool);
    end(); end();
    expect(compactions()).toEqual([]);
    writeSub('agent-a1.jsonl', compactLine('c-sub-late') + frame('sub-3', 'claude-haiku-5', 7));
    runDeferred(); runDeferred();
    const [turn] = turns();
    expect(compactions()).toEqual([]);
    expect(summary(db, {}).compactions).toBe(0);
    // The usage and the tool call of the subagent stay on the turn: the lines before and after each compaction line.
    expect(figures(turn)).toMatchObject({ input: 10 + 30 + 5 + 7, messages: 4, toolCalls: 1, coverage: 'reported' });
    expect(db.prepare(`SELECT f.event_id, n.tool_name FROM usage_facts f LEFT JOIN usage_fact_tools n ON n.fact_id = f.id WHERE f.kind='tool'`).all())
      .toEqual([{ event_id: 'tu-sub', tool_name: 'Grep' }]);
    // The cursor of the subagent file is at its end: the compaction lines are read, and not read again.
    const cursors = JSON.parse((db.prepare("SELECT aux_offsets FROM usage_pty_state WHERE terminal_id='t'").get() as { aux_offsets: string }).aux_offsets);
    expect(cursors).toEqual({ 'agent-a1.jsonl': fs.statSync(sub('agent-a1.jsonl')).size });
  });

  it('a compaction of the thread itself is still counted when a subagent file has compaction lines too', () => {
    const sub = (name: string) => path.join(dir, 'transcript', 'subagents', name);
    const writeSub = (name: string, content: string) => { fs.mkdirSync(path.dirname(sub(name)), { recursive: true }); fs.appendFileSync(sub(name), content); };
    start(); fs.appendFileSync(fixture.file, frame('main', 'claude-opus-5') + compactLine('c-main'));
    // A subagent line can have the uuid of a line of the thread (a fork copies lines): it is still not a compaction of the thread.
    writeSub('agent-a1.jsonl', compactLine('c-sub') + compactLine('c-main') + frame('sub-1', 'claude-haiku-5', 30));
    end();
    writeSub('agent-a1.jsonl', compactLine('c-sub-late'));
    fs.appendFileSync(fixture.file, compactLine('c-main-late', 'manual'));
    runDeferred();
    const [turn] = turns();
    expect(compactions().map((c) => [c.turn_id, c.event_id])).toEqual([[turn.id, 'compaction:c-main'], [turn.id, 'compaction:c-main-late']]);
    expect(summary(db, {}).compactions).toBe(2);
    expect(figures(turn)).toMatchObject({ input: 40, messages: 2, coverage: 'reported' });
  });

  it('stores nothing from the text or the metadata of the line', () => {
    start(); fs.appendFileSync(fixture.file, frame('a', 'claude-sonnet-5') + compactLine('c-1', 'manual')); end();
    expect(compactions()).toHaveLength(1);
    const stored = JSON.stringify([db.prepare('SELECT * FROM usage_facts').all(), db.prepare('SELECT * FROM usage_turns').all(), db.prepare('SELECT * FROM usage_pty_state').all()]);
    expect(stored).not.toMatch(/private|230627|18715|57804|manual/);
  });
});
