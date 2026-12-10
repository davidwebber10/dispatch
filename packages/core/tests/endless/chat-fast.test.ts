// Chat fast mode (owner, 2026-11-28): one switch in Settings > Chat, Off by default. Claude Chat turns on Opus 5.5 or
// Fable 5.2 get `fastMode: true` in `--settings`; Codex Chat turns ask for the fast service tier. Compactions and
// threads never do.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessService, FAST_UNSUPPORTED_REASON, type EndlessServiceOptions } from '../../src/endless/service.js';
import { createEndlessRouter } from '../../src/routes/endless.js';
import { appendLogged } from '../../src/endless/log.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { SUMMARY_MODEL } from '../../src/endless/claude-args.js';
import { FakeSummarizer, settle } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';

let root: string;
let db: Database.Database;
let claude: FakeManager;
let codex: FakeManager;
let svc: EndlessService;
let app: express.Express;
let events: Record<string, unknown>[];

function make(over: Partial<EndlessServiceOptions> = {}): EndlessService {
  const s = new EndlessService({
    db, broadcaster: { broadcast: (e) => events.push(e) }, manager: claude.asManager(), codexManager: codex.asManager(),
    chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(), timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 },
    toolSpecs: () => [], keys: new KeyRegistry(),
    ...over,
  });
  s.start(3999);
  return s;
}
function mount(s: EndlessService): express.Express {
  const a = express();
  a.use(express.json());
  a.use('/api/endless', createEndlessRouter(s));
  return a;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-fast-'));
  db = new Database(':memory:');
  initSchema(db);
  claude = new FakeManager();
  codex = new FakeManager();
  events = [];
  svc = make();
  app = mount(svc);
});
afterEach(() => { svc.stop(); fs.rmSync(root, { recursive: true, force: true }); });

const put = (body: object, a = app) => request(a).put('/api/endless/settings').send(body);
const get = async (a = app) => (await request(a).get('/api/endless/settings').expect(200)).body;
const userTurn = async () => {
  await request(app).post('/api/endless/send').send({ text: 'hello' }).expect(202);
  await settle();
};
/** A thread report reaches Chat: the turn it starts is a report turn. */
const reportTurn = () => {
  const [w] = appendLogged({ store: svc.store, views: svc.views, compactor: svc.compactor }, { kind: 'work', text: '[Fix] report: done', project: null, ref: 't1' });
  svc.turns.deliver({ i: w.i, kind: 'work', text: w.text, project: null });
};
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]);
const lastClaudeArgs = () => claude.spawned.at(-1)!.opts.args;

describe('the fast mode setting', () => {
  it('is off by default, and available on the default model (Opus)', async () => {
    expect(await get()).toMatchObject({ fast: false, fastAvailable: true, defaultModel: 'opus' });
    expect((await get()).fastReason).toBeUndefined();
  });

  it('turns on and off, is saved, and is announced to other devices', async () => {
    expect((await put({ fast: true }).expect(200)).body).toMatchObject({ fast: true, fastAvailable: true });
    expect(events).toContainEqual(expect.objectContaining({ type: 'endless:settings', fast: true }));
    expect(svc.store.getState('chat_fast')).toBe('1');
    expect((await put({ fast: false }).expect(200)).body).toMatchObject({ fast: false });
  });

  it('refuses a value that is not true or false', async () => {
    await put({ fast: 'yes' }).expect(400);
    await put({ fast: 1 }).expect(400);
  });

  it('on a Claude model with no fast mode: not available, with the reason', async () => {
    await put({ fast: true, model: 'sonnet' }).expect(200);
    expect(await get()).toMatchObject({ fast: true, fastAvailable: false, fastReason: FAST_UNSUPPORTED_REASON });
    await put({ model: 'fable' }).expect(200);
    expect(await get()).toMatchObject({ fast: true, fastAvailable: true });
  });
});

describe('a Claude Chat turn', () => {
  it('fast on: the turn gets fastMode: true in --settings', async () => {
    await put({ fast: true }).expect(200);
    await userTurn();
    expect(settingsOf(lastClaudeArgs())).toMatchObject({ fastMode: true, disableAllHooks: true });
  });

  it('fast off: the turn has no fastMode', async () => {
    await userTurn();
    expect(settingsOf(lastClaudeArgs())).not.toHaveProperty('fastMode');
  });

  it('fast on with an unsupported model (Sonnet): no flag is sent', async () => {
    await put({ fast: true, model: 'sonnet' }).expect(200);
    await userTurn();
    expect(lastClaudeArgs()[lastClaudeArgs().indexOf('--model') + 1]).toBe('sonnet');
    expect(settingsOf(lastClaudeArgs())).not.toHaveProperty('fastMode');
  });

  // Owner 2026-11-28: only the owner's own Chat turns run fast. A reply to a thread report is normal speed.
  it('a report turn runs at normal speed, even with fast on', async () => {
    await put({ fast: true }).expect(200);
    reportTurn();
    await settle();
    expect(settingsOf(lastClaudeArgs())).not.toHaveProperty('fastMode');
  });
});

describe('a memory compaction', () => {
  it('stays on Haiku with no fastMode while fast is on', async () => {
    const real = make({ summarizer: undefined });
    await put({ fast: true }, mount(real)).expect(200);
    const session = (real.compactor as any).d.summarizer.open({ systemPrompt: 'SYS', onFirstToken: () => {} });
    const args = claude.spawned.at(-1)!.opts.args;
    expect(args[args.indexOf('--model') + 1]).toBe(SUMMARY_MODEL);
    expect(settingsOf(args)).not.toHaveProperty('fastMode');
    session.close();
    real.stop();
  });
});

describe('a Codex Chat turn', () => {
  beforeEach(async () => { await put({ harness: 'codex', model: 'gpt-6.1-sol' }).expect(200); });

  it('fast is available on Codex for any model', async () => {
    expect(await get()).toMatchObject({ harness: 'codex', fast: false, fastAvailable: true });
  });

  it('fast on: the turn asks for the fast service tier (priority)', async () => {
    await put({ fast: true }).expect(200);
    await userTurn();
    expect(codex.spawned[0].opts.serviceTier).toBe('priority');
  });

  it('a report turn asks for no service tier, even with fast on', async () => {
    await put({ fast: true }).expect(200);
    reportTurn();
    await settle();
    expect(codex.spawned.at(-1)!.opts.serviceTier).toBeUndefined();
  });

  it('fast off: no service tier', async () => {
    await userTurn();
    expect(codex.spawned[0].opts.serviceTier).toBeUndefined();
  });
});

describe('threads never get fast mode', () => {
  // The fast settings live in the Chat args builder alone; no thread spawn path reads them or the setting.
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [path.join(dir, e.name)] : []);
  it('fastMode, FAST_CONTEXT_SETTINGS and chat_fast appear only in Chat code', () => {
    const hits = files(src).filter((f) => /fastMode|FAST_CONTEXT_SETTINGS|chat_fast/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(src, f)).sort();
    expect(hits).toEqual(['endless/claude-args.ts', 'endless/service.ts']);
  });
});
