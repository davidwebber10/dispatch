/**
 * In-page Ask of the Memory tab (contract 2026-12-10, item 4): one read-only `claude -p` process with the
 * memory read tools only, on the account and model of the memory settings. Nothing enters the Chat log.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessService } from '../../src/endless/service.js';
import { lookupClaudeArgs } from '../../src/endless/claude-args.js';
import { runMemoryAsk, parseAskAnswer, AskError, ASK_SYSTEM_PROMPT, ASK_REFUSAL } from '../../src/memory/ask.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { FakeSummarizer, settle } from './fake-summarizer.js';
import { FakeManager, texts } from './fake-manager.js';

describe('parseAskAnswer', () => {
  it('takes the last fenced sources block, strips it and keeps well-formed entries', () => {
    const r = parseAskAnswer('A [1] and B [2].\n\n```sources\n[{"n":1,"project":"A","thread":"t","from":3,"to":2,"quote":"q"},{"n":"x"},{"n":2,"project":"B","thread":"u","from":1,"to":1,"quote":"' + 'z'.repeat(400) + '"}]\n```');
    expect(r.answer).toBe('A [1] and B [2].');
    expect(r.sources).toEqual([
      { n: 1, project: 'A', thread: 't', from: 2, to: 3, quote: 'q' },
      { n: 2, project: 'B', thread: 'u', from: 1, to: 1, quote: `${'z'.repeat(299)}…` },
    ]);
  });
  it('a json block of the same shape counts too; no block or a broken one gives no sources', () => {
    expect(parseAskAnswer('X [1]\n```json\n[{"n":1,"project":"A","thread":"t","from":1,"to":1,"quote":""}]\n```').sources).toHaveLength(1);
    expect(parseAskAnswer('Just text.')).toEqual({ answer: 'Just text.', sources: [] });
    expect(parseAskAnswer('Yes.\n```sources\nnot json\n```')).toEqual({ answer: 'Yes.', sources: [] });
    // A code block that is part of the answer stays.
    expect(parseAskAnswer('Run:\n```sh\nls\n```').answer).toBe('Run:\n```sh\nls\n```');
  });
});

describe('runMemoryAsk', () => {
  let fake: FakeManager; let keys: KeyRegistry; let usage: unknown[];
  const opts = () => ({
    manager: fake.asManager(), workDir: '/tmp/chat', mcpConfigPath: '/tmp/memory.mcp.json', keys: () => keys,
    env: { CLAUDE_CODE_OAUTH_TOKEN: 'tok' }, timeoutMs: 200, onUsage: (u: unknown) => { usage.push(u); },
  });
  beforeEach(() => { fake = new FakeManager(); keys = new KeyRegistry(); usage = []; });

  it('starts one process with an Ask key and the memory read tools only; returns the final text and the model', async () => {
    const p = runMemoryAsk(opts(), { prompt: 'Question: what?', system: ASK_SYSTEM_PROMPT, model: 'opus', accountId: 'acc' });
    const { opts: spawned, id } = fake.spawned[0];
    expect(spawned.args).toEqual(lookupClaudeArgs({ model: 'opus', systemPrompt: ASK_SYSTEM_PROMPT, mcpConfigPath: '/tmp/memory.mcp.json' }));
    expect(spawned.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: 'tok' });
    expect(keys.resolve(spawned.env!.DISPATCH_AUTH)).toMatchObject({ kind: 'chat', startedBy: 'ask' });
    for (const t of ['memory_search', 'memory_read_log', 'memory_describe', 'memory_read', 'memory_sql']) expect(spawned.toolPolicy!(`mcp__memory__${t}`, {})).toEqual({ allow: true });
    for (const t of ['mcp__memory__zoom', 'mcp__memory__spawn_agent', 'mcp__memory__list_threads', 'mcp__crm__memory_search', 'Bash']) expect(spawned.toolPolicy!(t, {})).toEqual({ allow: false, message: ASK_REFUSAL });
    expect(texts(fake.sent[0].content)).toEqual(['Question: what?']);
    fake.emitEvent({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool_use', id: 't', name: 'mcp__memory__memory_search', input: {} }] } });
    fake.emitEvent({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'It was Tuesday [1].' }] } });
    fake.emitEvent({ type: 'result', subtype: 'success', is_error: false, uuid: 'r1', duration_ms: 1200, usage: { input_tokens: 10, output_tokens: 5 } });
    await expect(p).resolves.toEqual({ text: 'It was Tuesday [1].', model: 'claude-opus-5-5' });
    expect(usage).toEqual([expect.objectContaining({ input: 10, output: 5, model: 'claude-opus-5-5', id: 'r1', durationMs: 1200 })]);
    expect(fake.killed).toEqual([id]);
    expect(keys.resolve(spawned.env!.DISPATCH_AUTH)).toBeNull();
  });

  it('a timeout is a 504; an exit, an error result and a login notice are 502', async () => {
    await expect(runMemoryAsk(opts(), { prompt: 'p', system: 's', model: 'sonnet', accountId: null })).rejects.toMatchObject({ status: 504 });
    let p = runMemoryAsk(opts(), { prompt: 'p', system: 's', model: 'sonnet', accountId: null }); fake.emitExit(1);
    await expect(p).rejects.toBeInstanceOf(AskError);
    p = runMemoryAsk(opts(), { prompt: 'p', system: 's', model: 'sonnet', accountId: null }); fake.emitEvent({ type: 'result', is_error: true });
    await expect(p).rejects.toMatchObject({ status: 502 });
    p = runMemoryAsk(opts(), { prompt: 'p', system: 's', model: 'sonnet', accountId: null });
    fake.emitEvent({ type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'Failed to authenticate' }] } });
    await expect(p).rejects.toThrow(/login|limit/);
  });
});

describe('the Ask of the Chat service', () => {
  let root: string; let db: Database.Database; let svc: EndlessService; let fake: FakeManager; let logins: (string | null)[];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-ask-'));
    db = new Database(':memory:');
    initSchema(db);
    fake = new FakeManager();
    logins = [];
    svc = new EndlessService({
      db, broadcaster: { broadcast: () => {} }, manager: fake.asManager(), chatDir: path.join(root, 'chat'), home: path.join(root, 'home'),
      summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 },
      claudeLoginEnv: (id): Record<string, string> => { logins.push(id); return id ? { ACCOUNT: id } : {}; },
      claudeAccounts: { has: (id) => id === 'cli' || id === 'acc', defaultId: () => 'cli' },
    });
    svc.start(3999);
  });
  afterEach(() => { svc.stop(); fake.killAll(); fs.rmSync(root, { recursive: true, force: true }); });

  it('runs on the asked account with the memory server only, writes nothing to the Chat log, and counts usage under memory', async () => {
    svc.log({ kind: 'user', text: 'hello' });
    const before = db.prepare('SELECT COUNT(*) AS n FROM endless_messages').get();
    const p = svc.memoryAsk({ prompt: 'Question: x', system: 's', model: 'sonnet', accountId: 'acc' });
    await settle();
    const spawned = fake.spawned[fake.spawned.length - 1].opts;
    expect(spawned.env).toMatchObject({ ACCOUNT: 'acc' });
    expect(logins).toContain('acc');
    expect(spawned.args[spawned.args.indexOf('--mcp-config') + 1]).toBe(svc.mcpConfigPath);
    fake.emitEvent({ type: 'assistant', message: { model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Answer.' }] } });
    fake.emitEvent({ type: 'result', is_error: false, uuid: 'u1', duration_ms: 50, usage: { input_tokens: 7, output_tokens: 3 } });
    await expect(p).resolves.toEqual({ text: 'Answer.', model: 'claude-sonnet-4-5' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM endless_messages').get()).toEqual(before);
    const rows = db.prepare("SELECT surface, model, account_id, input_tokens, output_tokens FROM usage_turns WHERE surface = 'memory'").all();
    expect(rows).toEqual([{ surface: 'memory', model: 'claude-sonnet-4-5', account_id: 'acc', input_tokens: 7, output_tokens: 3 }]);
  });

  it('refuses when Chat is not running', async () => {
    const idle = new EndlessService({ db, broadcaster: { broadcast: () => {} }, manager: fake.asManager(), chatDir: path.join(root, 'chat2'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC' });
    await expect(idle.memoryAsk({ prompt: 'p', system: 's', model: 'sonnet', accountId: null })).rejects.toMatchObject({ status: 503 });
  });
});
