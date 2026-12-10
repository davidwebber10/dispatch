import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as store from '../db/memory.js';
import { parseClaudeTranscript } from '../conversation/transcript.js';
import { parseCodexRollout } from '../conversation/codex-transcript.js';
import { MessageJournal } from '../journal/journal.js';
import { MemoryService, projectsFromDb } from './service.js';
import { updateMemorySettings } from './settings.js';
import { TurnIndexer } from './turn-indexer.js';
import { EventLog } from './event-log.js';

const claudeLine = (role: 'user' | 'assistant', text: string, uuid: string) => JSON.stringify(role === 'user'
  ? { type: 'user', uuid, timestamp: '2026-11-19T10:00:00Z', message: { role: 'user', content: text } }
  : { type: 'assistant', uuid, timestamp: '2026-11-19T10:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const codexLine = (role: 'user' | 'assistant', text: string) => JSON.stringify({
  type: 'response_item', timestamp: '2026-11-19T10:00:00Z',
  payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] },
});
const toolLine = JSON.stringify({ type: 'assistant', uuid: 'tool1', message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'cat billing-config.yaml', description: 'Read the config' } }] } });
const resultLine = JSON.stringify({ type: 'user', uuid: 'res1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'region: eu-west-1' }] }] } });
const thinkingLine = JSON.stringify({ type: 'assistant', uuid: 'th1', message: { content: [{ type: 'thinking', thinking: 'private musing' }] } });
const codexCall = JSON.stringify({ type: 'response_item', timestamp: '2026-11-19T10:00:02Z', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"command":["ls","logs"]}' } });
const codexOut = JSON.stringify({ type: 'response_item', timestamp: '2026-11-19T10:00:03Z', payload: { type: 'function_call_output', call_id: 'call_1', output: 'deploy.log' } });

/** The event log, L2 (spec 2026-11-17-memory-design.md, decision 9): every event of each thread, verbatim, append-only. */
describe('event log writer', () => {
  let db: Database.Database;
  let tmp: string;
  let memory: MemoryService;
  let indexer: TurnIndexer;
  let journal: MessageJournal;
  let log: EventLog;
  const files: Record<string, { file: string; parseLine: (l: string) => any[] }> = {};
  const kinds = (project: string, thread: string) => log.read(project, thread, 1, 100).events.map((e) => e.kind);

  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-log-'));
    log = new EventLog(path.join(tmp, 'log'));
    for (const id of ['A', 'B']) sessionsDb.create(db, { id, provider: 'claude-code', name: id, workingDir: tmp });
    terminalsDb.create(db, { id: 'claudeA', sessionId: 'A', type: 'claude-code', label: 'Claude in A' });
    terminalsDb.create(db, { id: 'codexA', sessionId: 'A', type: 'codex', label: 'Codex in A' });
    terminalsDb.create(db, { id: 'claudeB', sessionId: 'B', type: 'claude-code', label: 'Claude in B' });
    terminalsDb.create(db, { id: 'grokA', sessionId: 'A', type: 'grok', label: 'Grok in A' });
    files.claudeA = { file: path.join(tmp, 'a.jsonl'), parseLine: parseClaudeTranscript };
    files.codexA = { file: path.join(tmp, 'rollout.jsonl'), parseLine: parseCodexRollout };
    files.claudeB = { file: path.join(tmp, 'b.jsonl'), parseLine: parseClaudeTranscript };
    fs.writeFileSync(files.claudeA.file, [claudeLine('user', 'How do we deploy the billing service?', 'u1'), thinkingLine, toolLine, resultLine, claudeLine('assistant', 'Deploy it with the release workflow.', 'a1'), ''].join('\n'));
    fs.writeFileSync(files.codexA.file, [codexLine('user', 'Where is the deploy log kept?'), codexCall, codexOut, codexLine('assistant', 'In the logs folder.'), ''].join('\n'));
    fs.writeFileSync(files.claudeB.file, [claudeLine('user', 'Deploy notes for project B', 'b1'), ''].join('\n'));
    journal = new MessageJournal(db);
    journal.append('grokA', { kind: 'user', payload: { message: { content: 'Grok deploy question' } } } as any);
    journal.append('grokA', { kind: 'tool', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'read_file', input: { path: 'deploy.md' } }] } } } as any);
    journal.append('grokA', { kind: 'tool', payload: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'g1', content: 'Deploy on Fridays never.' }] } } } as any);
    journal.append('grokA', { kind: 'context', payload: { type: 'user', isMeta: true, message: { content: 'environment context' } } } as any);
    journal.append('grokA', { kind: 'assistant', payload: { type: 'assistant', parent_tool_use_id: 'sub1', message: { content: [{ type: 'text', text: 'subagent words' }] } } } as any);
    memory = new MemoryService({ db, log, projects: () => projectsFromDb(db), onActive: () => { void indexer.catchUp(); }, onBackOn: (t) => { void indexer.skipAhead(t); } });
    updateMemorySettings(db, { enabled: true }); // off by default
    indexer = new TurnIndexer({ db, journal, log, locate: (id) => files[id] ?? null, active: () => memory.active(), paused: () => memory.available() && memory.settings().paused, skip: (id) => memory.keepsOut(id) });
  });
  afterEach(() => { log.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('keeps words, tool calls and tool results verbatim from Claude, Codex and the journal; no thinking, no context', async () => {
    await indexer.catchUp();
    expect(log.projects().sort()).toEqual(['A', 'B']);
    expect(kinds('A', 'claudeA')).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    const [, call, result] = log.read('A', 'claudeA', 1, 4).events;
    expect(call).toMatchObject({ ord: 2, tool: 'Bash', callId: 'x', ref: 'tool1' });
    expect(JSON.parse(call.text)).toEqual({ command: 'cat billing-config.yaml', description: 'Read the config' }); // the whole input, as JSON
    expect(result).toMatchObject({ kind: 'tool_result', tool: 'Bash', callId: 'x', text: 'region: eu-west-1' });
    expect(kinds('A', 'codexA')).toEqual(['user', 'tool_call', 'tool_result', 'assistant']);
    expect(log.read('A', 'codexA', 2, 3).events).toEqual([
      expect.objectContaining({ kind: 'tool_call', tool: 'shell', callId: 'call_1', text: '{"command":["ls","logs"]}' }),
      expect.objectContaining({ kind: 'tool_result', tool: 'shell', callId: 'call_1', text: 'deploy.log' }),
    ]);
    expect(log.read('A', 'grokA', 1, 10).events.map((e) => [e.kind, e.tool, e.text])).toEqual([
      ['user', null, 'Grok deploy question'], ['tool_call', 'read_file', '{"path":"deploy.md"}'], ['tool_result', 'read_file', 'Deploy on Fridays never.'],
    ]);
    expect(log.search('A', 'musing')).toEqual([]);
    expect(log.search('A', 'subagent')).toEqual([]);
    const hit = log.search('A', 'eu-west')[0];
    expect(hit).toMatchObject({ thread: 'claudeA', threadName: 'Claude in A', kind: 'tool_result', ord: 3, tool: 'Bash' });
    expect(memory.searchLog('region', null, 'B')).toEqual([]);
  });

  it('reads only what is new, and waits for a line that is not finished', async () => {
    await indexer.catchUp();
    const before = store.getCursor(db, 'claudeA').fileOffset;
    expect(await indexer.indexThread('claudeA')).toBe(0);
    fs.appendFileSync(files.claudeA.file, claudeLine('user', 'Rollback steps please', 'u2') + '\n' + '{"type":"user","message":{"content":"half a li');
    expect(await indexer.indexThread('claudeA')).toBe(1);
    expect(store.getCursor(db, 'claudeA').fileOffset).toBeGreaterThan(before);
    fs.appendFileSync(files.claudeA.file, 'ne"},"uuid":"u3"}\n');
    expect(await indexer.indexThread('claudeA')).toBe(1);
    expect(log.search('A', 'half')).toHaveLength(1);
    expect(log.thread('A', 'claudeA')?.events).toBe(6);
    // A replaced (shorter) file is read from its start; the events go on with the next numbers.
    fs.writeFileSync(files.claudeA.file, claudeLine('user', 'fresh start', 'u9') + '\n');
    expect(await indexer.indexThread('claudeA')).toBe(1);
    expect(log.read('A', 'claudeA', 7, 7).events[0]).toMatchObject({ ord: 7, text: 'fresh start' });
  });

  it('a stop between the log write and the cursor move does not put a chunk in twice (file and journal)', async () => {
    await indexer.catchUp();
    expect(log.thread('A', 'claudeA')?.events).toBe(4);
    expect(log.thread('A', 'grokA')?.events).toBe(3);
    // The crash: the log holds the chunk, the cursor never moved (it is where it was before the read).
    store.moveCursor(db, 'claudeA', { fileOffset: 0 });
    store.moveCursor(db, 'grokA', { lastSeq: 0 });
    expect(await indexer.indexThread('claudeA')).toBe(0);
    expect(await indexer.indexThread('grokA')).toBe(0);
    expect(log.thread('A', 'claudeA')?.events).toBe(4);
    expect(log.thread('A', 'grokA')?.events).toBe(3);
    expect(store.getCursor(db, 'claudeA').fileOffset).toBe(fs.statSync(files.claudeA.file).size);
    // The same crash, and the file grew meanwhile: only the new line goes in.
    store.moveCursor(db, 'claudeA', { fileOffset: 0 });
    fs.appendFileSync(files.claudeA.file, claudeLine('user', 'after the crash', 'u7') + '\n');
    expect(await indexer.indexThread('claudeA')).toBe(1);
    expect(log.read('A', 'claudeA', 1, 100).events.map((e) => e.ord)).toEqual([1, 2, 3, 4, 5]);
    expect(log.search('A', 'billing')).toHaveLength(2);
  });

  it('a resumed Claude session copies its history into a new file: lines with ids the project log holds are not added again', async () => {
    await indexer.catchUp();
    expect(log.thread('A', 'claudeA')?.events).toBe(4);
    const copy = path.join(tmp, 'a-resumed.jsonl');
    fs.writeFileSync(copy, [fs.readFileSync(files.claudeA.file, 'utf8').trimEnd(), claudeLine('user', 'Resumed and asked again', 'u10'), ''].join('\n'));
    files.claudeA = { file: copy, parseLine: parseClaudeTranscript };
    expect(await indexer.indexThread('claudeA')).toBe(1);
    expect(log.read('A', 'claudeA', 1, 100).events.map((e) => e.ref)).toEqual(['u1', 'tool1', 'res1', 'a1', 'u10']);
    // Another thread of the same project whose file shares those ids adds only its own lines.
    terminalsDb.create(db, { id: 'claudeA2', sessionId: 'A', type: 'claude-code', label: 'Claude again in A' });
    const second = path.join(tmp, 'a2.jsonl');
    fs.writeFileSync(second, [claudeLine('user', 'How do we deploy the billing service?', 'u1'), claudeLine('assistant', 'Fresh words', 'z1'), ''].join('\n'));
    files.claudeA2 = { file: second, parseLine: parseClaudeTranscript };
    expect(await indexer.indexThread('claudeA2')).toBe(1);
    expect(log.search('A', 'billing')).toHaveLength(2);
    // Codex lines have no ids (their refs are byte offsets): two files with the same offsets both go in.
    expect(log.thread('A', 'codexA')?.events).toBe(4);
  });

  it('is append-only: an event cannot be changed, and a deleted thread keeps its events and its name', async () => {
    await indexer.catchUp();
    const raw = new Database(log.pathOf('A'));
    expect(() => raw.prepare("UPDATE events SET text = 'x' WHERE ord = 1").run()).toThrow(/append-only/);
    raw.close();
    db.prepare("DELETE FROM terminals WHERE id = 'claudeA'").run();
    expect(log.search('A', 'billing').map((h) => h.threadName)).toContain('Claude in A');
    expect(log.thread('A', 'claudeA')).toMatchObject({ name: 'Claude in A', harness: 'claude-code', events: 4 });
  });

  it('cuts the middle of a very long event and says so', async () => {
    fs.appendFileSync(files.claudeA.file, claudeLine('assistant', `START ${'x'.repeat(50_000)} END`, 'big') + '\n');
    await indexer.catchUp();
    const big = log.read('A', 'claudeA', 5, 5).events[0];
    expect(big.text.length).toBeLessThan(33_000);
    expect(big.text.startsWith('START')).toBe(true);
    expect(big.text.endsWith('END')).toBe(true);
    expect(big.text).toMatch(/\[\.\.\. \d+ characters cut \.\.\.\]/);
    expect(big.cut).toBeGreaterThan(17_000);
  });

  it('off the record: not kept, and what the log held is erased; paused: what is said during the pause never comes in', async () => {
    await indexer.catchUp();
    expect(log.search('A', 'billing')).toHaveLength(2); // the question and the tool call
    memory.setOffRecord('claudeA', true);
    expect(log.search('A', 'billing')).toEqual([]);
    expect(log.thread('A', 'claudeA')).toBeNull();
    fs.appendFileSync(files.claudeA.file, claudeLine('user', 'secret words', 'u5') + '\n');
    await indexer.indexThread('claudeA');
    memory.setOffRecord('claudeA', false);
    await indexer.indexThread('claudeA');
    expect(log.search('A', 'secret')).toEqual([]); // the words of that time stay out
    memory.updateSettings({ paused: true });
    fs.appendFileSync(files.codexA.file, codexLine('user', 'paused words') + '\n');
    await indexer.indexThread('codexA');
    expect(log.search('A', 'paused')).toEqual([]);
    // Words said during the pause and not read before it ended stay out too (security review 2026-12-10).
    fs.appendFileSync(files.codexA.file, codexLine('user', 'unread paused words') + '\n');
    memory.updateSettings({ paused: false });
    await indexer.idle();
    await indexer.indexThread('codexA');
    expect(log.search('A', 'paused')).toEqual([]);
    fs.appendFileSync(files.codexA.file, codexLine('user', 'after the pause') + '\n');
    await indexer.indexThread('codexA');
    expect(log.search('A', 'after pause')).toHaveLength(1);
  });

  it('a switch back on keeps nothing of the time it was off, even when the read was still waiting (security review 2026-12-10)', async () => {
    await indexer.catchUp();
    // A thread off the record: words land, no read runs, the switch goes back on, then the read runs.
    memory.setOffRecord('claudeA', true);
    fs.appendFileSync(files.claudeA.file, claudeLine('user', 'unread secret words', 'u7') + '\n');
    memory.setOffRecord('claudeA', false);
    await indexer.idle();
    await indexer.indexThread('claudeA');
    expect(log.search('A', 'secret')).toEqual([]);
    fs.appendFileSync(files.claudeA.file, claudeLine('user', 'back on the record', 'u8') + '\n');
    await indexer.indexThread('claudeA');
    expect(log.search('A', 'record')).toHaveLength(1);
    // A project not remembered: the same.
    memory.updateSettings({ projectsOff: ['B'] });
    fs.appendFileSync(files.claudeB.file, claudeLine('user', 'unread forgotten words', 'b2') + '\n');
    memory.updateSettings({ projectsOff: [] });
    await indexer.idle();
    await indexer.indexThread('claudeB');
    expect(log.search('B', 'forgotten')).toEqual([]);
    expect(log.search('B', 'Deploy notes')).toHaveLength(1);
  });

  it('a project that is not remembered keeps no log; forgetting a project deletes its file', async () => {
    updateMemorySettings(db, { projectsOff: ['B'] });
    await indexer.catchUp();
    expect(log.exists('B')).toBe(false);
    expect(log.exists('A')).toBe(true);
    expect(memory.forgetLog('A')).toEqual({ erased: ['A'] });
    expect(log.exists('A')).toBe(false);
    expect(fs.existsSync(`${log.pathOf('A')}-wal`)).toBe(false);
    expect(memory.searchLog('billing', null, null)).toEqual([]);
  });

  it('off (the default): no harness file is read; turning it on runs the catch-up once', async () => {
    memory.updateSettings({ enabled: false });
    await indexer.catchUp();
    indexer.schedule('claudeA');
    await indexer.idle();
    expect(log.projects()).toEqual([]);
    expect(store.getCursor(db, 'claudeA').fileOffset).toBe(0);
    memory.updateSettings({ enabled: true }); // off -> on: onActive starts the catch-up
    await indexer.idle();
    expect([...new Set(memory.searchLog('deploy', null, null).map((h) => h.thread))].sort()).toEqual(['claudeA', 'claudeB', 'codexA', 'grokA']);
  });

  /** Write a Claude Code subagent transcript beside claudeA's file, as Claude Code does. */
  const writeSubagent = (agent: string, toolUseId: string, lines: string[]) => {
    const dir = path.join(tmp, 'a', 'subagents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `agent-${agent}.jsonl`), [...lines, ''].join('\n'));
    fs.writeFileSync(path.join(dir, `agent-${agent}.meta.json`), JSON.stringify({ agentType: 'Explore', description: 'Find the deploy script', toolUseId }));
  };

  it('a Claude Code subagent\'s turns go to a thread of their own, linked to the parent thread and its tool call', async () => {
    writeSubagent('ab12', 'x', [claudeLine('user', 'Find where the zebra deploy script lives', 's1'), claudeLine('assistant', 'The zebra script is scripts/deploy.sh', 's2')]);
    await indexer.indexThread('claudeA');
    const sub = 'claudeA~ab12';
    expect(log.thread('A', sub)).toMatchObject({ name: 'Subagent: Find the deploy script', parent: { thread: 'claudeA', call: 'x' }, events: 2 });
    // Out of the default search and of the thread list; in with subagents.
    expect(log.search('A', 'zebra')).toEqual([]);
    expect(log.search('A', 'zebra', 20, { subagents: true }).map((h) => h.thread)).toEqual([sub, sub]);
    expect(log.threads('A').threads.map((t) => t.id)).not.toContain(sub);
    expect(log.threads('A').subagentThreads).toBe(1);
    expect(log.threads('A', 100, { subagents: true }).threads.map((t) => t.id)).toContain(sub);
    // Reached from the parent: the tool call that started it names the subagent's thread.
    const call = log.read('A', 'claudeA', 1, 10).events.find((e) => e.kind === 'tool_call');
    expect(call).toMatchObject({ callId: 'x', subagent: sub });
    // Read again: nothing twice. More lines: only those.
    await indexer.indexThread('claudeA');
    expect(log.thread('A', sub)?.events).toBe(2);
    fs.appendFileSync(path.join(tmp, 'a', 'subagents', 'agent-ab12.jsonl'), `${claudeLine('assistant', 'zebra done', 's3')}\n`);
    await indexer.indexThread('claudeA');
    expect(log.thread('A', sub)?.events).toBe(3);
    // The scent counts the threads' own turns.
    expect(log.stats('A')).toMatchObject({ threads: 1 });
  });

  it('an off-the-record thread keeps its subagents out too, and the erase takes them', async () => {
    writeSubagent('ab12', 'x', [claudeLine('user', 'zebra words', 's1')]);
    await indexer.indexThread('claudeA');
    expect(log.thread('A', 'claudeA~ab12')).not.toBeNull();
    memory.setOffRecord('claudeA', true);
    expect(log.thread('A', 'claudeA~ab12')).toBeNull();
    fs.appendFileSync(path.join(tmp, 'a', 'subagents', 'agent-ab12.jsonl'), `${claudeLine('assistant', 'zebra later', 's2')}\n`);
    await indexer.indexThread('claudeA');
    memory.setOffRecord('claudeA', false);
    await indexer.indexThread('claudeA');
    // The words of the off-the-record time never come in.
    expect(log.search('A', 'zebra', 20, { subagents: true })).toEqual([]);
  });

  it('a journal subagent\'s frames go to a thread of their own, named after the tool call', async () => {
    await indexer.indexThread('grokA');
    expect(log.search('A', 'subagent')).toEqual([]);
    expect(log.search('A', 'subagent', 20, { subagents: true })[0]).toMatchObject({ thread: 'grokA~sub1', kind: 'assistant' });
    expect(log.thread('A', 'grokA~sub1')).toMatchObject({ parent: { thread: 'grokA', call: 'sub1' } });
  });

  it('an Antigravity thread is recorded from the journal, as Grok and OpenCode are', async () => {
    terminalsDb.create(db, { id: 'agyA', sessionId: 'A', type: 'antigravity', label: 'Antigravity in A', config: { transport: 'structured' } });
    journal.append('agyA', { kind: 'user', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'whats your favorite walrus color?' }] }, dispatch_sent: true } } as any);
    journal.append('agyA', { kind: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Deep blue walrus.' }] } } } as any);
    await indexer.catchUp();
    expect(log.read('A', 'agyA', 1, 10).events.map((e) => [e.kind, e.text])).toEqual([['user', 'whats your favorite walrus color?'], ['assistant', 'Deep blue walrus.']]);
    expect(log.thread('A', 'agyA')).toMatchObject({ harness: 'antigravity' });
  });

  it('schedule runs one thread at a time and idle() waits for the queue', async () => {
    indexer.schedule('claudeA');
    indexer.schedule('codexA');
    await indexer.idle();
    expect(log.stats('A')).toMatchObject({ events: 8, threads: 2 });
  });

  it('the block carries one line of scent for the project', async () => {
    await indexer.catchUp();
    expect(memory.block('A')).toMatch(/This project's log holds 11 events from 3 threads, since 2026-11-19\./);
    expect(memory.block('B')).toMatch(/holds 1 event from 1 thread/);
  });
});
