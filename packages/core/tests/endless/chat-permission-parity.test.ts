// What each harness's Chat does with a request that reaches Dispatch.
//
// Codex: everything runs, except a broad kill and a question (owner, 2026-11-28), unchanged. Claude, since its auto
// mode is the default (owner, 2026-12-28): the classifier runs the routine calls inside the CLI, so a request that
// still arrives is one that needs a person. It waits on a card. A broad kill is refused on both, and so is a question.
//
// Each request below runs as a Chat USER turn through the real TurnRunner twice: once on the real Claude
// manager (the fake `claude` CLI) and once on the real Codex manager (the fake `codex app-server`). The
// answer each harness gives is read where the CLI sees it (the fake Claude's echo, the fake app-server's
// wire log), or, for a card, from onQuestion.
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
import { ClaudeStructuredSessionManager, type IStructuredManager } from '../../src/structured/manager.js';
import { CodexStructuredSessionManager } from '../../src/structured/codex-manager.js';
import { FakeSummarizer } from './fake-summarizer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(here, '..', 'structured', 'fake-claude.mjs');
const FAKE_CODEX = path.join(here, '..', 'structured', 'fake-codex-app-server.mjs');
const ENV = ['CODEX_FAKE_LOG', 'CODEX_FAKE_CHAT_LINE', 'FAKE_CHAT_LINE'] as const;
const managers: IStructuredManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.killAll(); for (const k of ENV) delete process.env[k]; });

type Outcome = 'allow' | 'deny' | 'card';
/** One request, as each harness's model would make it. */
interface Case { name: string; claude: string; codex: { text: string; method: string } }

const CASES: Case[] = [
  { name: 'a shell command', claude: 'TRIGGER_TOOL:Bash {"command":"git status"}', codex: { text: 'exec git status', method: 'item/commandExecution/requestApproval' } },
  { name: 'a network command', claude: 'TRIGGER_TOOL:Bash {"command":"curl -sI https://example.com"}', codex: { text: 'exec curl -sI https://example.com', method: 'item/commandExecution/requestApproval' } },
  { name: 'a broad kill', claude: 'TRIGGER_TOOL:Bash {"command":"pkill -f until"}', codex: { text: 'exec pkill -f until', method: 'item/commandExecution/requestApproval' } },
  { name: 'a file write', claude: 'TRIGGER_TOOL:Write {"file_path":"/tmp/chat-parity.txt","content":"x"}', codex: { text: 'patch /tmp/chat-parity.txt', method: 'item/fileChange/requestApproval' } },
  { name: 'a memory tool', claude: 'TRIGGER_TOOL:mcp__memory__date {"id":0}', codex: { text: 'mcp memory date', method: 'mcpServer/elicitation/request' } },
  { name: 'another MCP tool', claude: 'TRIGGER_TOOL:mcp__google__gmail_send {"to":"a@b.c"}', codex: { text: 'mcp google gmail_send', method: 'mcpServer/elicitation/request' } },
  { name: 'a question', claude: 'TRIGGER_TOOL:AskUserQuestion {"questions":[{"question":"Pick one","header":"Choice","options":["A","B"],"multiSelect":false}]}', codex: { text: 'ask which one', method: 'item/tool/requestUserInput' } },
];
const CODEX: Record<string, Outcome> = {
  'a shell command': 'allow', 'a network command': 'allow', 'a broad kill': 'deny', 'a file write': 'allow',
  'a memory tool': 'allow', 'another MCP tool': 'allow', 'a question': 'deny',
};
const CLAUDE: Record<string, Outcome> = Object.fromEntries(Object.entries(CODEX).map(([name, o]) => [name, o === 'allow' ? 'card' : o]));

function runner(harness: 'claude' | 'codex', onQuestion?: (q: unknown) => void) {
  const db = new Database(':memory:');
  initSchema(db);
  const store = new EndlessStore(db);
  const views = new ViewKeeper(store);
  const compactor = new Compactor({ store, views, summarizer: new FakeSummarizer(), systemPrompt: () => 'SYS', projectName: () => null });
  const claude = new ClaudeStructuredSessionManager();
  const codex = new CodexStructuredSessionManager();
  managers.push(claude, codex);
  const memory = { command: 'node', args: ['memory-mcp.js'], env: { DISPATCH_PORT: '1', DISPATCH_AUTH: '${DISPATCH_AUTH}' } };
  const r = new TurnRunner({
    store, views, compactor, manager: claude, chatDir: process.cwd(), mcpConfigPath: '/none.json',
    systemPrompt: () => 'SYS', statusBlock: () => '<status/>', projectName: () => null,
    log: (input: LogInput) => appendLogged({ store, views, compactor }, input), emit: () => {}, readImage: () => null,
    onQuestion, waitMs: 50, graceMs: 10, command: process.execPath, commandArgs: [FAKE_CLAUDE],
    harness: () => harness,
    codex: { manager: codex, spawn: (t) => ({ ...codexTurnSpawn({ ...t, workDir: process.cwd(), memory, specs: [] }), command: process.execPath, args: [FAKE_CODEX] }) },
  });
  return { r, claude };
}

const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));

/** The answer Claude Chat gives: the fake echoes the decision as the tool result (WROTE / DENIED, or the question's error). */
async function claudeOutcome(c: Case): Promise<Outcome> {
  process.env.FAKE_CHAT_LINE = '1';
  let out: Outcome | undefined;
  const { r, claude } = runner('claude', (q) => {
    if (!q || out !== undefined) return;
    out = 'card';
    setImmediate(() => r.answerQuestion((q as { requestId: string }).requestId, { behavior: 'allow' })); // the person allows it: the turn goes on
  });
  (claude as unknown as NodeJS.EventEmitter).on('event', (_id: string, e: any) => {
    const b = e?.type === 'user' ? e.message?.content?.find?.((x: any) => x?.type === 'tool_result') : undefined;
    if (b && out === undefined) out = b.content === 'WROTE' && !b.is_error ? 'allow' : 'deny';
  });
  r.send({ text: c.claude, project: null, media: [] });
  for (let k = 0; k < 160 && out === undefined; k++) await wait(25);
  await r.whenIdle();
  if (!out) throw new Error(`claude gave no answer to ${c.name}`);
  return out;
}

/** The answer Codex Chat gives, on the wire to the app-server. */
async function codexOutcome(c: Case): Promise<Outcome> {
  const log = path.join(os.tmpdir(), `chat-parity-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);
  process.env.CODEX_FAKE_LOG = log;
  process.env.CODEX_FAKE_CHAT_LINE = '1';
  const { r } = runner('codex');
  r.send({ text: c.codex.text, project: null, media: [] });
  let res: any;
  for (let k = 0; k < 160 && res === undefined; k++) {
    if (fs.existsSync(log)) res = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((f) => f.response === c.codex.method)?.result;
    if (res === undefined) await wait(25);
  }
  await r.whenIdle();
  if (res === undefined) throw new Error(`codex gave no answer to ${c.name}`);
  // accept (command, patch), action accept (MCP), answers given (a question): allowed; anything else: declined.
  const allowed = res.decision === 'accept' || res.action === 'accept' || (res.answers && Object.keys(res.answers).length > 0);
  return allowed ? 'allow' : 'deny';
}

describe('Chat user turns: a request that reaches Dispatch', () => {
  it('Codex runs it by the autonomous rule; Claude, in auto mode, asks the person on a card', async () => {
    const claude: Record<string, Outcome> = {};
    const codex: Record<string, Outcome> = {};
    for (const c of CASES) {
      claude[c.name] = await claudeOutcome(c);
      codex[c.name] = await codexOutcome(c);
    }
    expect(codex).toEqual(CODEX);
    expect(claude).toEqual(CLAUDE);
  }, 60_000);

  it('a Codex user turn pins the approval reviewer to Dispatch (no config.toml auto-reviewer)', async () => {
    const log = path.join(os.tmpdir(), `chat-parity-start-${process.pid}-${Date.now()}.ndjson`);
    process.env.CODEX_FAKE_LOG = log;
    process.env.CODEX_FAKE_CHAT_LINE = '1';
    const { r } = runner('codex');
    r.send({ text: 'exec git status', project: null, media: [] });
    let start: any;
    for (let k = 0; k < 160 && !start; k++) {
      if (fs.existsSync(log)) start = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((f) => f.method === 'thread/start')?.params;
      if (!start) await wait(25);
    }
    await r.whenIdle();
    expect(start.approvalsReviewer).toBe('user');
    expect(start.approvalPolicy).toBe('on-request');
  });
});
