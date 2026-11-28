// Codex never approves its own requests in Chat (owner, 2026-11-28, before 4.16.0). A Chat user turn on
// Codex sends every permission request to the owner approval path; a Chat turn has no approver in the
// turn, so each one is declined. Driven end to end: TurnRunner → the REAL Codex manager → the fake
// `codex app-server`, and the answers are read on the wire.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessStore } from '../../src/endless/store.js';
import { ViewKeeper } from '../../src/endless/view-keeper.js';
import { Compactor } from '../../src/endless/compactor.js';
import { appendLogged, type LogInput } from '../../src/endless/log.js';
import { TurnRunner } from '../../src/endless/turn-runner.js';
import { codexTurnSpawn } from '../../src/endless/codex-turn.js';
import { CodexStructuredSessionManager } from '../../src/structured/codex-manager.js';
import { FakeSummarizer } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'structured', 'fake-codex-app-server.mjs');
const managers: CodexStructuredSessionManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.killAll(); delete process.env.CODEX_FAKE_LOG; delete process.env.CODEX_FAKE_CHAT_LINE; });

function setup() {
  const log = path.join(os.tmpdir(), `chat-codex-approvals-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);
  process.env.CODEX_FAKE_LOG = log;
  process.env.CODEX_FAKE_CHAT_LINE = '1';
  const db = new Database(':memory:');
  initSchema(db);
  const store = new EndlessStore(db);
  const views = new ViewKeeper(store);
  const compactor = new Compactor({ store, views, summarizer: new FakeSummarizer(), systemPrompt: () => 'SYS', projectName: () => null });
  const codex = new CodexStructuredSessionManager();
  managers.push(codex);
  const memory = { command: 'node', args: ['memory-mcp.js'], env: { DISPATCH_PORT: '1', DISPATCH_AUTH: '${DISPATCH_AUTH}' } };
  const runner = new TurnRunner({
    store, views, compactor, manager: new FakeManager().asManager(), chatDir: process.cwd(), mcpConfigPath: '/none.json',
    systemPrompt: () => 'SYS', statusBlock: () => '<status/>', projectName: () => null,
    log: (input: LogInput) => appendLogged({ store, views, compactor }, input), emit: () => {}, readImage: () => null,
    waitMs: 50, graceMs: 10,
    harness: () => 'codex',
    codex: {
      manager: codex,
      spawn: (t) => ({ ...codexTurnSpawn({ ...t, workDir: process.cwd(), memory, specs: [] }), command: process.execPath, args: [fake] }),
    },
  });
  const frames = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { runner, frames, store };
}

/** Run one user turn and return Codex's answer to the request it makes. */
async function answerTo(text: string, method: string): Promise<{ answer: any; start: any }> {
  const t = setup();
  t.runner.send({ text, project: null, media: [] });
  let answer: any;
  for (let k = 0; k < 160 && answer === undefined; k++) {
    answer = t.frames().find((f) => f.response === method)?.result;
    if (answer === undefined) await new Promise((r) => setTimeout(r, 50));
  }
  await t.runner.whenIdle();
  if (answer === undefined) throw new Error(`no answer to ${method}`);
  return { answer, start: t.frames().find((f) => f.method === 'thread/start')!.params };
}

describe('a Chat user turn on Codex never approves its own requests', () => {
  it('declines a command that needs approval, and pins the reviewer to the user', async () => {
    const { answer, start } = await answerTo('exec git push', 'item/commandExecution/requestApproval');
    expect(answer).toEqual({ decision: 'decline' });
    expect(start.approvalPolicy).toBe('on-request');
    expect(start.approvalsReviewer).toBe('user'); // a config.toml auto-reviewer cannot answer in Dispatch's place
  });

  it('declines a file change that needs approval', async () => {
    const { answer } = await answerTo('patch /etc/hosts', 'item/fileChange/requestApproval');
    expect(answer).toEqual({ decision: 'decline' });
  });

  it('declines an MCP tool approval', async () => {
    const { answer } = await answerTo('mcp google gmail_send', 'mcpServer/elicitation/request');
    expect(answer.action).not.toBe('accept');
  });
});
