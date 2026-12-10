// Analytics tracking (2026-11-28): Chat's own turns and its memory summaries are in the usage ledger
// (surface `chat`). The in-memory lists that the Chat state gives are the same as before.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessService } from '../../src/endless/service.js';
import { createEndlessRouter } from '../../src/routes/endless.js';
import { ClaudeSummarizer } from '../../src/endless/summarizer-claude.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { FakeSummarizer, settle } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';
import { summary } from '../../src/analytics/queries.js';

let root: string; let db: Database.Database; let claude: FakeManager; let codex: FakeManager; let svc: EndlessService; let app: express.Express;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-ledger-'));
  db = new Database(':memory:');
  initSchema(db);
  claude = new FakeManager();
  codex = new FakeManager();
  svc = new EndlessService({
    db, broadcaster: { broadcast: () => {} }, manager: claude.asManager(), codexManager: codex.asManager(),
    chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 },
    keys: new KeyRegistry(),
  });
  svc.start(3999);
  app = express();
  app.use(express.json());
  app.use('/api/endless', createEndlessRouter(svc));
});
afterEach(() => { vi.restoreAllMocks(); svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });

const userTurn = async () => { await request(app).post('/api/endless/send').send({ text: 'private words of the owner' }).expect(202); await settle(); };
const ledger = () => db.prepare('SELECT * FROM usage_turns ORDER BY started_at, rowid').all() as any[];
const memory = () => (svc as any).state().usage as { turns: unknown[]; compactions: unknown[] };
const CLAUDE_USAGE = { input_tokens: 5, cache_read_input_tokens: 90, cache_creation_input_tokens: 3, output_tokens: 7 };
const reply = (model: string, extra: Record<string, unknown> = {}) => claude.emitEvent({ type: 'assistant', message: { id: 'msg_1', model, role: 'assistant', content: [{ type: 'text', text: 'private reply' }] }, ...extra });

describe('Chat turns in the usage ledger', () => {
  it('a Claude Chat turn is one closed chat turn with the model of the reply, its tokens and its speed', async () => {
    await userTurn();
    reply('claude-opus-5-5');
    claude.emitEvent({ type: 'result', subtype: 'success', uuid: 'r-1', is_error: false, usage: CLAUDE_USAGE, fast_mode_state: 'on' });
    await svc.turns.whenIdle();
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({
      surface: 'chat', terminal_id: 'chat', project_id: '', provider: 'claude-code', model: 'claude-opus-5-5', role: '',
      input_tokens: 5, output_tokens: 7, cache_read_tokens: 90, cache_create_tokens: 3, messages: 1, outcome: 'idle', coverage: 'reported', fast: 1,
      telemetry_version: 1, transport: 'structured',
    });
    expect(ledger()[0].ended_at).not.toBeNull();
    // The list in memory is the same object as before this change.
    expect(memory().turns).toEqual([{ input: 5, cacheRead: 90, cacheWrite: 3, output: 7, harness: 'claude' }]);
    // Privacy: counts, ids, model names and dollars only.
    expect(JSON.stringify([ledger(), db.prepare('SELECT * FROM usage_facts').all()])).not.toMatch(/private/);
  });

  it('a Claude Chat turn that ran a subagent is partial: the figure of the result leaves the subagent out', async () => {
    await userTurn();
    reply('claude-opus-5-5');
    claude.emitEvent({ type: 'assistant', parent_tool_use_id: 'toolu_sub', message: { id: 'msg_s', model: 'claude-haiku-5-5', role: 'assistant', content: [{ type: 'text', text: 'sub' }] } });
    claude.emitEvent({ type: 'result', subtype: 'success', uuid: 'r-2', is_error: false, usage: CLAUDE_USAGE });
    await svc.turns.whenIdle();
    expect(ledger()[0]).toMatchObject({ surface: 'chat', coverage: 'partial', model: 'claude-opus-5-5', fast: null });
  });

  it('a Codex Chat turn is a chat turn of provider codex with the model and the cached tokens', async () => {
    await request(app).put('/api/endless/settings').send({ harness: 'codex', model: 'gpt-6.1-sol' }).expect(200);
    await userTurn();
    const delta = (input: number, cached: number, out: number) => codex.emitEvent({
      type: 'assistant', subtype: 'usage_delta', message: { role: 'assistant', model: 'gpt-6.1-sol', content: [], usage: { input_tokens: input, cache_read_input_tokens: cached, output_tokens: out } },
    });
    delta(100, 900, 20);
    delta(50, 1000, 30);
    codex.emitEvent({ type: 'result', subtype: 'codex_turn', is_error: false, usage: { input_tokens: 1050, output_tokens: 30 } });
    await svc.turns.whenIdle();
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ surface: 'chat', terminal_id: 'chat', provider: 'codex', model: 'gpt-6.1-sol', role: '', input_tokens: 150, output_tokens: 50, cache_read_tokens: 1900, cache_create_tokens: 0, coverage: 'reported' });
    expect(memory().turns.at(-1)).toEqual({ input: 150, cacheRead: 1900, cacheWrite: 0, output: 50, harness: 'codex', model: 'gpt-6.1-sol' });
  });

  it('a memory summary is a chat turn with role summary, and the list in memory is the same as before', () => {
    (svc as any).note('compactions', { input: 800, cacheRead: 0, cacheWrite: 40, output: 120 }, { model: 'claude-haiku-5-5', durationMs: 2500 });
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ surface: 'chat', terminal_id: 'chat', provider: 'claude-code', model: 'claude-haiku-5-5', role: 'summary', input_tokens: 800, output_tokens: 120, cache_create_tokens: 40, duration_ms: 2500 });
    expect(memory().compactions).toEqual([{ input: 800, cacheRead: 0, cacheWrite: 40, output: 120 }]);
    expect(memory().turns).toEqual([]);
  });

  it('the same result is written one time', () => {
    const u = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, harness: 'claude' as const };
    (svc as any).note('turns', u, { id: 'r-9', model: 'claude-opus-5-5' });
    (svc as any).note('turns', u, { id: 'r-9', model: 'claude-opus-5-5' });
    expect(ledger()).toHaveLength(1);
  });

  it('a ledger that cannot be written does not stop a Chat turn, and the list in memory still gets the usage', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.exec('DROP TABLE usage_facts');
    await userTurn();
    reply('claude-opus-5-5');
    claude.emitEvent({ type: 'result', subtype: 'success', uuid: 'r-1', is_error: false, usage: CLAUDE_USAGE });
    await svc.turns.whenIdle();
    expect(memory().turns).toEqual([{ input: 5, cacheRead: 90, cacheWrite: 3, output: 7, harness: 'claude' }]);
    expect((svc as any).state().turn.status).not.toBe('error');
    expect(warn.mock.calls.some((c) => /usage/i.test(String(c[0])))).toBe(true);
  });
});

// Ask your memory (spec 2026-11-17-memory-design.md, 5.5): the Memory view sends with purpose 'memory'.
// The turn runs as any Chat turn (Chat's model and account), and its usage has the surface `memory`.
describe('a memory question in the usage ledger', () => {
  const ask = (body: Record<string, unknown>) => request(app).post('/api/endless/send').send({ text: 'Ask my memory (all projects): when?', ...body });

  it('a Claude turn that a memory question started is one closed turn of surface memory, with Chat\'s model', async () => {
    await ask({ purpose: 'memory' }).expect(202); await settle();
    reply('claude-opus-5-5');
    claude.emitEvent({ type: 'result', subtype: 'success', uuid: 'r-m1', is_error: false, usage: CLAUDE_USAGE });
    await svc.turns.whenIdle();
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ surface: 'memory', terminal_id: 'chat', project_id: '', provider: 'claude-code', model: 'claude-opus-5-5', role: '', input_tokens: 5 });
    expect(summary(db, { surface: 'all' }).bySurface.memory).toMatchObject({ turns: 1 });
    // The next ordinary message is a Chat turn again.
    await userTurn();
    reply('claude-opus-5-5');
    claude.emitEvent({ type: 'result', subtype: 'success', uuid: 'r-m2', is_error: false, usage: CLAUDE_USAGE });
    await svc.turns.whenIdle();
    expect(ledger().map((t) => t.surface)).toEqual(['memory', 'chat']);
  });

  it('a Codex turn that a memory question started has the surface memory and provider codex', async () => {
    await request(app).put('/api/endless/settings').send({ harness: 'codex', model: 'gpt-6.1-sol' }).expect(200);
    await ask({ purpose: 'memory' }).expect(202); await settle();
    codex.emitEvent({ type: 'assistant', subtype: 'usage_delta', message: { role: 'assistant', model: 'gpt-6.1-sol', content: [], usage: { input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 2 } } });
    codex.emitEvent({ type: 'result', subtype: 'codex_turn', is_error: false, usage: { input_tokens: 10, output_tokens: 2 } });
    await svc.turns.whenIdle();
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ surface: 'memory', provider: 'codex', model: 'gpt-6.1-sol' });
  });

  it.each(['chat', 'Memory', '', 7, true])('refuses the purpose %j with 400 and starts no turn', async (purpose) => {
    const r = await ask({ purpose });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: "purpose must be 'memory' when it is given" });
    expect(svc.turns.status).toBe('idle');
  });
});

describe('the Claude summarizer reports the model of its reply with the usage', () => {
  it('onUsage gets the usage as before, and the model beside it', async () => {
    const m = new FakeManager();
    const seen: unknown[][] = [];
    const s = new ClaudeSummarizer({ manager: m.asManager(), chatDir: root, mcpConfigPath: '/nowhere.json', askTimeoutMs: 60_000, onUsage: (...args: unknown[]) => { seen.push(args); } })
      .open({ systemPrompt: 'SYS', onFirstToken: () => {} });
    const first = s.ask('one');
    m.emitEvent({ type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'line' }] } });
    m.emitEvent({ type: 'result', is_error: false, usage: { input_tokens: 800, cache_creation_input_tokens: 40, output_tokens: 120 } });
    expect(await first).toBe('line');
    expect(seen).toHaveLength(1);
    expect(seen[0][0]).toEqual({ input: 800, cacheRead: 0, cacheWrite: 40, output: 120 });
    expect(seen[0][1]).toMatchObject({ model: 'claude-haiku-5-5' });
    expect(typeof (seen[0][1] as any).durationMs).toBe('number');
    s.close();
  });
});
