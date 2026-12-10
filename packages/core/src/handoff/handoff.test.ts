import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createDatabase } from '../db/connection.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { MessageJournal } from '../journal/journal.js';
import type { ConvItem } from '../conversation/transcript.js';
import { parseClaudeTranscript } from '../conversation/transcript.js';
import { parseCodexRollout } from '../conversation/codex-transcript.js';
import type { ConvPage } from '../conversation/reader.js';
import { buildHandoffPrompt, estimateTokens, TOOL_RESULT_CHARS } from './builder.js';
import { loadHandoffItems, type HandoffSourceDeps } from './source.js';
import { SessionService } from '../sessions/service.js';

const SRC = { label: 'Fix the login bug', harness: 'Claude Code', folder: '/proj/acme', terminalId: 't-src' };

/** A transcript reader over a fixed item list, in pages, the way ConversationReader answers. */
function pagedReader(items: ConvItem[]): HandoffSourceDeps['getConversation'] {
  return async (_id, o) => {
    const end = o.before ?? items.length;
    const limit = o.limit ?? 200;
    const start = Math.max(0, end - limit);
    return { items: items.slice(start, end), cursor: items.length, startLine: start, hasMore: start > 0 } satisfies ConvPage;
  };
}
const noJournal: HandoffSourceDeps['journalPage'] = () => ({ items: [], hasMore: false });

describe('buildHandoffPrompt', () => {
  const turns = (n: number): ConvItem[] => Array.from({ length: n }, (_, i) => ({ kind: i % 2 ? 'assistant' : 'user', text: `message ${i} ${'x'.repeat(400)}` } as ConvItem));

  it('stays inside the token budget and keeps the newest entries', () => {
    const items = turns(200);
    const r = buildHandoffPrompt(SRC, items, 4000);
    expect(r.estTokens).toBeLessThanOrEqual(4000);
    expect(estimateTokens(r.text)).toBe(r.estTokens);
    expect(r.text).toContain('message 199 ');
    expect(r.text).not.toContain('message 0 ');
    expect(r.included + r.omitted).toBe(200);
    expect(r.omitted).toBeGreaterThan(0);
    expect(r.text).toContain(`${r.omitted} older entries left out`);
    // Oldest first in the text.
    expect(r.text.indexOf('message 198 ')).toBeLessThan(r.text.indexOf('message 199 '));
  });

  it('keeps everything, with no omitted line, when the history fits', () => {
    const r = buildHandoffPrompt(SRC, turns(4));
    expect(r.omitted).toBe(0);
    expect(r.included).toBe(4);
    expect(r.text).not.toContain('left out');
  });

  it('cuts a long tool output and keeps its start and its end', () => {
    const out = `START${'y'.repeat(20_000)}END-ERROR`;
    const r = buildHandoffPrompt(SRC, [
      { kind: 'user', text: 'run the tests' },
      { kind: 'tool', toolId: 'a', toolName: 'Bash', toolInput: JSON.stringify({ command: 'npm test' }) },
      { kind: 'tool-result', toolId: 'a', text: out, isError: true },
    ]);
    expect(r.text).toContain('- Tool call Bash: npm test');
    expect(r.text).toContain('- Result of Bash (error):');
    expect(r.text).toContain('START');
    expect(r.text).toContain('END-ERROR');
    expect(r.text).toContain('characters cut');
    expect(r.text.length).toBeLessThan(out.length / 5);
    const block = r.text.slice(r.text.indexOf('START'), r.text.indexOf('END-ERROR') + 9);
    expect(block.length).toBeLessThanOrEqual(TOOL_RESULT_CHARS);
  });

  it('leaves out thinking and notices, and lists the files changed', () => {
    const r = buildHandoffPrompt(SRC, [
      { kind: 'thinking', text: 'SECRET-THOUGHT' },
      { kind: 'notice', text: 'a background task finished' },
      { kind: 'tool', toolName: 'Edit', toolInput: JSON.stringify({ file_path: 'src/a.ts', old_string: 'a', new_string: 'b' }) },
      { kind: 'tool', toolName: 'Read', toolInput: JSON.stringify({ file_path: 'src/only-read.ts' }) },
      { kind: 'assistant', text: 'done' },
    ]);
    expect(r.text).not.toContain('SECRET-THOUGHT');
    expect(r.text).not.toContain('background task');
    expect(r.text).toMatch(/## Files changed in the source thread\n- src\/a\.ts/);
    expect(r.text).not.toContain('- src/only-read.ts');
    expect(r.text).toContain('Fix the login bug');
    expect(r.text).toContain('/proj/acme');
  });
});

describe('loadHandoffItems: the history of each harness', () => {
  let tmp: string;
  let db: Database.Database;
  let journal: MessageJournal;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-handoff-'));
    db = createDatabase(path.join(tmp, 'test.db'));
    journal = new MessageJournal(db);
  });
  afterEach(() => { try { db.close(); } catch { /* closed */ } fs.rmSync(tmp, { recursive: true, force: true }); });
  const journalDeps = (): HandoffSourceDeps['journalPage'] => (id, o) => journal.page(id, o);

  it('claude-code: reads the Claude transcript, pages older lines, and builds a replay', async () => {
    const lines = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'add a logout button' } },
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 'tu1', name: 'Write', input: { file_path: 'web/Logout.tsx', content: 'x' } }] } },
      { type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'File written' }] } },
      { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'The logout button is in.' }] } },
    ].map((l) => JSON.stringify(l)).join('\n');
    const items = parseClaudeTranscript(lines);
    const got = await loadHandoffItems({ getConversation: pagedReader(items), journalPage: noJournal }, 't', 'claude-code');
    expect(got).toEqual(items);
    const r = buildHandoffPrompt(SRC, got);
    expect(r.text).toContain('### User\nadd a logout button');
    expect(r.text).toContain('- Tool call Write: web/Logout.tsx');
    expect(r.text).toContain('- Result of Write:');
    expect(r.text).toContain('- web/Logout.tsx');
    expect(r.text).toContain('The logout button is in.');
  });

  it('claude-code: a long transcript is read page by page, oldest first', async () => {
    const items: ConvItem[] = Array.from({ length: 1000 }, (_, i) => ({ kind: 'user', text: `n${i}` }));
    const got = await loadHandoffItems({ getConversation: pagedReader(items), journalPage: noJournal }, 't', 'claude-code');
    expect(got.map((i) => i.text)).toEqual(items.map((i) => i.text));
  });

  it('codex: reads the rollout (function_call, apply_patch) and names the patched files', async () => {
    const line = (payload: object) => JSON.stringify({ timestamp: '2026-11-28T10:00:00Z', type: 'response_item', payload });
    const rollout = [
      line({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }),
      line({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'rename the helper' }] }),
      line({ type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['bash', '-lc', 'rg helper'] }) }),
      line({ type: 'function_call_output', output: 'src/util.ts:3: helper' }),
      line({ type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/util.ts\n@@\n-helper\n+assist\n*** End Patch' }),
      line({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Renamed to assist.' }] }),
    ].join('\n');
    const items = parseCodexRollout(rollout);
    const got = await loadHandoffItems({ getConversation: pagedReader(items), journalPage: noJournal }, 't', 'codex');
    const r = buildHandoffPrompt({ ...SRC, harness: 'Codex' }, got);
    expect(r.text).toContain('### User\nrename the helper');
    expect(r.text).not.toContain('environment_context');
    expect(r.text).toContain('- Tool call shell: bash -lc rg helper');
    expect(r.text).toContain('src/util.ts:3: helper');
    expect(r.text).toMatch(/## Files changed in the source thread\n- src\/util\.ts/);
    expect(r.text).toContain('Renamed to assist.');
  });

  /** The journal rows an ACP harness (Grok, OpenCode) writes: Claude-shaped frames (journal/recorder.ts). */
  function seedAcpJournal(id: string, word: string) {
    journal.append(id, { kind: 'context', payload: { type: 'user', isMeta: true, message: { role: 'user', content: 'HARNESS-CONTEXT' } } });
    journal.append(id, { kind: 'user', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: `${word}: list the files` }] } } });
    journal.append(id, { kind: 'assistant', nativeId: 'tc1', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'README.md' } }] } } });
    journal.append(id, { kind: 'user', payload: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: [{ type: 'text', text: '# Acme' }] }] } } });
    journal.append(id, { kind: 'assistant', payload: { type: 'assistant', parent_tool_use_id: 'task1', message: { role: 'assistant', content: [{ type: 'text', text: 'SUBAGENT-INTERNAL' }] } } });
    journal.append(id, { kind: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${word} answer: one README.` }] } } });
    journal.append(id, { kind: 'result', payload: { type: 'result', subtype: 'success' } });
  }

  for (const type of ['grok', 'opencode'] as const) {
    it(`${type}: reads the message journal (no transcript), without context rows or subagent frames`, async () => {
      seedAcpJournal('tj', type);
      const getConversation = vi.fn(pagedReader([]));
      const got = await loadHandoffItems({ getConversation, journalPage: journalDeps() }, 'tj', type);
      expect(getConversation).not.toHaveBeenCalled();
      const r = buildHandoffPrompt({ ...SRC, harness: type }, got);
      expect(r.text).toContain(`### User\n${type}: list the files`);
      expect(r.text).toContain('- Tool call read_file: README.md');
      expect(r.text).toContain('- Result of read_file:\n```\n# Acme\n```');
      expect(r.text).toContain(`${type} answer: one README.`);
      expect(r.text).not.toContain('HARNESS-CONTEXT');
      expect(r.text).not.toContain('SUBAGENT-INTERNAL');
    });
  }

  it('claude-code with no transcript reads the journal instead', async () => {
    seedAcpJournal('tc', 'pretty');
    const got = await loadHandoffItems({ getConversation: pagedReader([]), journalPage: journalDeps() }, 'tc', 'claude-code');
    expect(got.some((i) => i.text === 'pretty answer: one README.')).toBe(true);
  });

  it('a long journal is read across pages, oldest first', async () => {
    for (let i = 0; i < 700; i++) journal.append('tl', { kind: 'user', payload: { type: 'user', message: { role: 'user', content: `m${i}` } } });
    const got = await loadHandoffItems({ getConversation: pagedReader([]), journalPage: journalDeps() }, 'tl', 'grok');
    expect(got.map((i) => i.text)).toEqual(Array.from({ length: 700 }, (_, i) => `m${i}`));
  });
});

describe('SessionService.handoffTerminal', () => {
  let tmp: string;
  let db: Database.Database;
  let svc: SessionService;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-handoff-svc-'));
    db = createDatabase(path.join(tmp, 'test.db'));
    svc = new SessionService(db, { isAlive: () => false, kill: () => {} } as any, path.join(tmp, 'mcp.json'));
    sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'Acme', workingDir: '/proj/acme' } as any);
    terminalsDb.create(db, { id: 'src', sessionId: 's1', type: 'grok', label: 'Fix the login bug', labelSource: 'user', workingDir: '/proj/acme/wt' } as any);
    new MessageJournal(db).append('src', { kind: 'user', payload: { type: 'user', message: { role: 'user', content: 'fix the login bug' } } });
    new MessageJournal(db).append('src', { kind: 'assistant', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed in auth.ts.' }] } } });
  });
  afterEach(() => { vi.restoreAllMocks(); try { db.close(); } catch { /* closed */ } fs.rmSync(tmp, { recursive: true, force: true }); });

  it('makes a new Pretty thread on the target harness, in the same folder, linked to the source, with the replay as its context and no message', async () => {
    vi.spyOn(svc, 'structuredManagerFor').mockReturnValue({} as any);
    const create = vi.spyOn(svc, 'createTerminal').mockImplementation((sessionId, type, label, _s, dir, _e, config) => ({ id: 'new', sessionId, type, label, workingDir: dir, config } as any));
    const send = vi.spyOn(svc, 'sendThreadMessage').mockReturnValue({ transport: 'structured', droppedNonText: false });
    const { terminal, handoff } = await svc.handoffTerminal('src', 'codex');
    const [sid, type, label, , dir, , config] = create.mock.calls[0] as any[];
    // No label: the new thread gets the normal title of a new thread (owner, 2026-11-28: "just show link back").
    expect([sid, type, label, dir]).toEqual(['s1', 'codex', undefined, '/proj/acme/wt']);
    expect(config).toMatchObject({ transport: 'structured', handoffFrom: { terminalId: 'src', type: 'grok', label: 'Fix the login bug' } });
    expect(terminal.id).toBe('new');
    expect(handoff).toMatchObject({ included: 2, omitted: 0 });
    // The replay is the thread's context (its system prompt), never a message: no turn starts.
    expect(send).not.toHaveBeenCalled();
    expect(config.handoffReplay).toContain('"Fix the login bug" (Grok');
    expect(config.handoffReplay).toContain('Fixed in auth.ts.');
    // The source thread is untouched.
    expect(terminalsDb.getById(db, 'src')?.label).toBe('Fix the login bug');
  });

  it('refuses the same harness, an unknown harness, a missing source and an empty history', async () => {
    vi.spyOn(svc, 'structuredManagerFor').mockReturnValue({} as any);
    await expect(svc.handoffTerminal('src', 'grok')).rejects.toMatchObject({ status: 400 });
    await expect(svc.handoffTerminal('src', 'shell')).rejects.toMatchObject({ status: 400 });
    await expect(svc.handoffTerminal('nope', 'codex')).rejects.toMatchObject({ status: 404 });
    terminalsDb.create(db, { id: 'empty', sessionId: 's1', type: 'opencode', label: 'New', labelSource: 'default', workingDir: '/proj/acme' } as any);
    await expect(svc.handoffTerminal('empty', 'codex')).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a target with no Pretty transport', async () => {
    vi.spyOn(svc, 'structuredManagerFor').mockReturnValue(undefined as any);
    await expect(svc.handoffTerminal('src', 'codex')).rejects.toMatchObject({ status: 409 });
  });
});
