// packages/core/tests/structured/codex-identical-approvals.test.ts
//
// Two identical MCP calls that both wait for the person. Codex's approval request names no call, so Dispatch cannot
// tell which of the two a request is for, and Codex may send the requests in either order. What must hold: each card
// stays until it is answered, and a server's question is never taken for one of the two waiting calls.
// Driven through the real manager; the fake replays a script and waits for the answers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexStructuredSessionManager } from '../../src/structured/codex-manager.js';
import { QuestionRules, setQuestionRules } from '../../src/structured/question-rules.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex-app-server.mjs');
const SUB = 'sub-thread-1';

let m: CodexStructuredSessionManager;
let dir: string;
let rules: QuestionRules;
beforeEach(() => {
  m = new CodexStructuredSessionManager();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-identical-'));
  let saved: string | null = null;
  rules = new QuestionRules(() => saved, (v) => { saved = v; });
  setQuestionRules(rules);
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  setQuestionRules(null);
  m.killAll(); // the fake still writes its log until it is gone
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** The frames of one agent: the main one, or a subagent with its own thread and turn. */
function agent(where: 'main' | 'sub', server = 'suite') {
  const at = where === 'main' ? { threadId: '$MAIN', turnId: 'turn-fake-1' } : { threadId: SUB, turnId: 'turn-sub-1' };
  const item = (id: string, tool: string, doc: string | object, status: string) => ({ type: 'mcpToolCall', id, server, tool, status, arguments: typeof doc === 'string' ? { documentId: doc } : doc });
  const ask = (id: number, more: object) => ({ id, method: 'mcpServer/elicitation/request', params: { ...at, serverName: server, mode: 'form', ...more } });
  return {
    begin: where === 'main' ? [] : [
      { method: 'thread/started', params: { thread: { id: SUB, parentThreadId: '$MAIN', turns: [] } } },
      { method: 'turn/started', params: { threadId: SUB, turn: { id: 'turn-sub-1', items: [], status: 'inProgress' } } },
    ],
    call: (id: string, tool: string, doc: string | object = 'same') => ({ method: 'item/started', params: { ...at, item: item(id, tool, doc, 'inProgress') } }),
    end: (id: string, tool: string, doc = 'same') => ({ method: 'item/completed', params: { ...at, item: item(id, tool, doc, 'completed') } }),
    /** Codex's own approval, as codex-cli 0.178.0 sends it: the tool and its arguments, no call id. */
    approval: (id: number, tool: string, doc = 'same') => ask(id, { _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { documentId: doc } }, message: `Allow the suite MCP server to run tool "${tool}"?`, requestedSchema: { type: 'object', properties: {} } }),
    /** The same with a part left out: no arguments, or a message that names no tool. */
    vague: (id: number, text: string, args?: object) => ask(id, { _meta: { codex_approval_kind: 'mcp_tool_call', ...(args ? { tool_params: args } : {}) }, message: text, requestedSchema: { type: 'object', properties: {} } }),
    question: (id: number, named: string) => ask(id, { _meta: null, message: 'x', requestedSchema: { type: 'object', properties: { approval_choice: { type: 'string', title: `Allow this app to use ${named} for this file?`, enum: ['ALLOW_ONCE', 'DENY_ONCE'] } }, required: ['approval_choice'] } }),
  };
}

/** Runs a script in a thread that asks. `card()` is the card a chat shows (useChatSocket): the last one, gone when it is cleared or when a result has its call id. */
async function run(script: object[], opts: object = {}) {
  const file = path.join(dir, 'script.jsonl');
  const log = path.join(dir, 'log');
  fs.writeFileSync(file, script.map((f) => JSON.stringify(f)).join('\n'));
  let shown: any = null;
  const ended: string[] = [];
  m.on('permission', (_id, p) => { shown = p; });
  m.on('permission-cleared', () => { shown = null; });
  m.on('event', (_id, e: any) => {
    const b = e?.type === 'user' && Array.isArray(e.message?.content) ? e.message.content[0] : null;
    if (b?.type !== 'tool_result') return;
    if (shown?.toolUseId === b.tool_use_id) shown = null;
    ended.push(b.tool_use_id);
  });
  m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), env: { CODEX_FAKE_LOG: log }, escalate: true, ...opts });
  m.sendMessage('t1', `replay-file ${file}`);
  const answers = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((l) => l.response === 'replayed').map((l) => [l.id, l.result.action === 'accept' ? l.result.content.approval_choice ?? 'accept' : l.result.action]);
  return {
    card: () => shown, ended, answers,
    waiting: (n: number) => vi.waitFor(() => expect((m as any).sessions.get('t1').approvalQueue).toHaveLength(n), { timeout: 5000 }),
    answer: (card: any, behavior: 'allow' | 'deny', always = false) => m.answerPermission('t1', card.requestId, behavior === 'allow' ? { behavior, ...(always ? { always } : {}) } : { behavior, message: '' }),
  };
}

const AGENTS = ['main', 'sub'] as const;
const ORDERS = [['c1', 'c2'], ['c2', 'c1']] as const;
const CASES = AGENTS.flatMap((where) => ORDERS.map(([first, second]) => ({ where, first, second })));

describe.each(CASES)('two identical Codex calls that wait ($where agent, $first asks first)', ({ where, first, second }) => {
  const a = agent(where);
  const twins = (tool: string) => [...a.begin, a.call('c1', tool), a.call('c2', tool), a.approval(1, tool), a.approval(2, tool)];

  it.each([['allow', 'deny'], ['deny', 'allow']] as const)('%s one, then %s the other: each answer is for its own card, and the second card stays', async (one, two) => {
    const t = await run([...twins('update_doc'), { answered: 1 }, a.end(first, 'update_doc'), { answered: 2 }, a.end(second, 'update_doc')]);
    await t.waiting(1);
    const card1 = t.card();
    expect(t.answer(card1, one)).toBe(true);
    await vi.waitFor(() => expect(t.ended).toEqual([first]));
    const card2 = t.card();
    expect(card2).toMatchObject({ toolName: 'mcp__suite__update_doc', input: { documentId: 'same' } });
    expect(m.getPending('t1')).toBe(card2);
    // A second answer to the first card never reaches the second one.
    expect(card2.requestId).not.toBe(card1.requestId);
    expect(t.answer(card1, one)).toBe(false);
    expect(t.card()).toBe(card2);
    expect(t.answer(card2, two)).toBe(true);
    expect(t.card()).toBeNull();
    await vi.waitFor(() => expect(t.ended).toEqual([first, second]));
    const word = { allow: 'accept', deny: 'decline' };
    expect(t.answers()).toEqual([[1, word[one]], [2, word[two]]]);
  });

  it.each([
    ['update_doc', 'update_doc', 'docs_update_doc'],
    ['send_message', 'gmail_send_message', 'chat_send_message'],
  ])('"Always allow" on a question about %s, while two %s calls wait and %s runs, allows it once and saves no rule', async (named, tool, running) => {
    const t = await run([...twins(tool), a.call('c3', running, 'd3'), a.question(3, named), { answered: 3 }]);
    await t.waiting(2);
    for (const _ of [1, 2]) t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().toolUseId).toBeUndefined();
    expect(t.card().input.calls.map((c: any) => c.tool)).toContain(`mcp__suite__${running}`);
    t.answer(t.card(), 'allow', true);
    await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
    expect(rules.list()).toEqual([]);
  });

  it('the one that still waits may be either of them after the other ended: the question is for no tool', async () => {
    const t = await run([...twins('update_doc'), a.call('c3', 'docs_update_doc', 'd3'), { answered: 1 }, a.end(first, 'update_doc'), a.question(3, 'update_doc')]);
    await t.waiting(1);
    t.answer(t.card(), 'allow');
    await t.waiting(1);
    t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
  });

  it('the question of the one that runs stays when the other one is refused and ends', async () => {
    const t = await run([...twins('update_doc'), { answered: 1 }, a.question(3, 'update_doc'), { answered: 2 }, a.end(second, 'update_doc')]);
    await t.waiting(1);
    t.answer(t.card(), 'allow');
    await t.waiting(1);
    t.answer(t.card(), 'deny');
    await vi.waitFor(() => expect(t.ended).toEqual([second]));
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__update_doc', question: { tool: 'update_doc' } });
    expect(m.getPending('t1')).toBe(t.card());
  });

  it('a rule gives no yes to a question whose tool depends on which calls wait', async () => {
    rules.add('suite', 'chat_send_message');
    const t = await run([...twins('gmail_send_message'), a.call('c3', 'chat_send_message', 'd3'), a.question(3, 'send_message')]);
    await t.waiting(2);
    expect(t.answers()).toEqual([]);
  });

  it("the person's yes to a call does not answer its question while two others wait", async () => {
    const t = await run([...a.begin, a.call('c0', 'update_doc', 'd0'), a.approval(9, 'update_doc', 'd0'), { answered: 9 }, ...twins('update_doc').slice(a.begin.length), a.question(3, 'update_doc')]);
    await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await t.waiting(2);
    expect(t.answers()).toEqual([[9, 'accept']]);
  });

  it('a refused tool is still refused', async () => {
    const toolPolicy = (name: string) => (name === 'mcp__suite__docs_update_doc' ? { allow: false, message: 'no' } : { allow: true });
    const t = await run([...twins('update_doc'), a.call('c3', 'docs_update_doc', 'd3'), a.question(3, 'update_doc')], { toolPolicy });
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    await t.waiting(1);
  });

  it('both cards go when the turn ends', async () => {
    const turnEnd = { method: 'turn/completed', params: where === 'main' ? { threadId: '$MAIN', turn: { id: 'turn-fake-1', status: 'interrupted' } } : { threadId: SUB, turn: { id: 'turn-sub-1', status: 'interrupted' } } };
    const t = await run([...twins('update_doc'), { wait: 50 }, turnEnd]);
    await vi.waitFor(() => expect(t.answers()).toHaveLength(2), { timeout: 5000 });
    expect(t.answers().map(([, w]) => w)).toEqual(['decline', 'decline']);
    expect(m.getPending('t1')).toBeNull();
    expect(t.card()).toBeNull();
  });
});

describe.each(AGENTS)('calls that Dispatch can tell apart (%s agent)', (where) => {
  const a = agent(where);

  it('a single call keeps its own id on the card, and the card goes when the call ends', async () => {
    const t = await run([...a.begin, a.call('c1', 'update_doc'), a.approval(1, 'update_doc'), { wait: 50 }, a.end('c1', 'update_doc')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^mcp-approval-/), toolUseId: 'c1' }), { timeout: 5000, interval: 5 });
    await vi.waitFor(() => expect(t.ended).toEqual(['c1']));
    expect(t.card()).toBeNull();
  });

  it('an identical call that starts while the first one waits is the second one', async () => {
    rules.add('suite', 'docs_update_doc');
    const t = await run([...a.begin, a.call('c1', 'update_doc'), a.approval(1, 'update_doc'), a.call('c2', 'update_doc'), a.approval(2, 'update_doc'), a.call('c3', 'docs_update_doc', 'd3'), a.question(3, 'update_doc')]);
    // Both calls are known, so the rule answers the question as it did before.
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    expect(t.card()).toMatchObject({ toolUseId: 'c1' });
    t.answer(t.card(), 'allow');
    expect(t.card()).toMatchObject({ toolUseId: 'c2' });
  });
});

describe.each(AGENTS)('approvals that fit more calls than wait (%s agent)', (where) => {
  const a = agent(where);
  const RUN = 'Allow the suite MCP server to run tool "update_doc"?';
  const three = [...a.begin, a.call('c1', 'update_doc', 'd1'), a.call('c2', 'update_doc', 'd2'), a.call('c3', 'update_doc', 'd3')];

  it('the policy sees every call that may have asked, so a refused one is refused also with a rule', async () => {
    rules.add('suite', 'update_doc');
    const toolPolicy = (_name: string, input: any) => (input?.documentId === 'd2' ? { allow: false, message: 'no' } : { allow: true });
    const t = await run([...three, a.vague(1, RUN), a.vague(2, RUN), a.question(3, 'update_doc')], { toolPolicy });
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
  });

  it('a guess does not make three calls look like one: no call is named, and the card lists them all', async () => {
    const t = await run([...three, a.vague(1, RUN), a.vague(2, RUN), a.question(3, 'update_doc')]);
    await t.waiting(2);
    for (const _ of [1, 2]) t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ question: { tool: 'update_doc' } });
    expect(t.card().input.calls.map((c: any) => c.input.documentId)).toEqual(['d1', 'd2', 'd3']);
    expect(t.card().toolUseId).toBeUndefined();
  });

  it('different tools: the card names none, and "Always allow" saves no rule', async () => {
    const say = 'Allow this action?';
    const t = await run([...a.begin, a.call('c1', 'read_doc'), a.call('c2', 'update_doc'), a.call('c3', 'share_doc'),
      a.vague(1, say, { documentId: 'same' }), a.vague(2, say, { documentId: 'same' }), a.question(3, 'something_else'), { answered: 3 }]);
    await t.waiting(2);
    for (const _ of [1, 2]) t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.answer(t.card(), 'allow', true)).toBe(true);
    await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
    expect(rules.list()).toEqual([]);
    expect(m.getEvents('t1')).toContainEqual(expect.objectContaining({ subtype: 'dispatch_notice', message: expect.stringContaining('saved no "Always allow" rule') }));
  });

  it.each([['the arguments of both calls', 'same'], ['arguments of neither call', 'other']])('one request with no tool name and %s: the question is for no tool, names no call and saves no rule', async (_what, doc) => {
    const t = await run([...a.begin, a.call('c1', 'chat_send_message'), a.call('c2', 'gmail_send_message'), a.vague(1, 'Allow this action?', { documentId: doc }), a.question(3, 'send_message')]);
    await t.waiting(1);
    t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().toolUseId).toBeUndefined();
    expect(t.card().input.calls.map((c: any) => c.tool)).toEqual(['mcp__suite__chat_send_message', 'mcp__suite__gmail_send_message']);
    expect(t.answer(t.card(), 'allow', true)).toBe(true);
    await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
    expect(rules.list()).toEqual([]);
  });

  // The second request names nothing, and one of the two calls it fits waits on the first: so it is for the other one.
  const deduced = [...a.begin, a.call('c1', 'gmail_send', 'd1'), a.call('c2', 'gmail_send', 'd2'), a.approval(1, 'gmail_send', 'd2'), a.vague(2, 'Allow this action?'),
    a.call('c3', 'chat_send', 'd3'), a.question(3, 'send')];

  it('no rule answers a question whose tool only such a deduction gives', async () => {
    rules.add('suite', 'chat_send');
    const t = await run(deduced);
    await t.waiting(2);
    expect(t.answers()).toEqual([]);
  });

  it('a refused call that only such a deduction leaves out still refuses the question', async () => {
    const t = await run(deduced, { toolPolicy: (_name: string, input: any) => (input?.documentId === 'd1' ? { allow: false, message: 'no' } : { allow: true }) });
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
  });

  it.each([['share_doc', 'share_doc'], ['something_else', null]])('different tools: no rule answers a question that names %s', async (named, tool) => {
    rules.add('suite', tool);
    const t = await run([...a.begin, a.call('c1', 'read_doc'), a.call('c2', 'share_doc'), a.vague(1, 'Allow this action?', { documentId: 'same' }), a.question(3, named)]);
    await t.waiting(1);
    expect(t.answers()).toEqual([]);
  });
});

describe.each(AGENTS)('an approval that carries no arguments (%s agent)', (where) => {
  const a = agent(where);
  const ANY = 'Allow this action?';
  const READ = 'Allow the suite MCP server to run tool "read"?';
  // The two requests may be for any two of the three calls, not for the two reads because those have no arguments.
  const three = [...a.begin, a.call('r1', 'read', {}), a.call('r2', 'read', {}), a.call('w', 'write', 'd'), a.vague(1, ANY), a.vague(2, ANY), a.question(3, 'something_else')];

  it('does not name the calls with no arguments: the question is for no tool and saves no rule', async () => {
    const t = await run(three);
    await t.waiting(2);
    for (const _ of [1, 2]) t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().input.calls).toHaveLength(3);
    expect(t.answer(t.card(), 'allow', true)).toBe(true);
    expect(rules.list()).toEqual([]);
  });

  it('a policy that refuses one of the calls refuses the question', async () => {
    const t = await run(three, { toolPolicy: (name: string) => (name === 'mcp__suite__write' ? { allow: false, message: 'no' } : { allow: true }) });
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
  });

  it('names the tool only: either call of that tool may be the one', async () => {
    const t = await run([...a.begin, a.call('r1', 'read', {}), a.call('r2', 'read', 'd'), a.vague(1, READ), a.question(3, 'read')]);
    await t.waiting(1);
    expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^mcp-approval-/), toolName: 'mcp__suite__read' });
    expect(t.card().toolUseId).toBeUndefined();
    t.answer(t.card(), 'allow');
    expect(t.card()).toMatchObject({ question: { tool: 'read' } });
    expect(t.card().toolUseId).toBeUndefined();
    expect(t.card().input.calls.map((c: any) => c.input)).toEqual([{}, { documentId: 'd' }]);
  });

  it('overlapping approvals: the question is not named after a call that waits, and saves no rule', async () => {
    const y = { documentId: 'y' };
    const t = await run([...a.begin, a.call('c0', 'gmail_send_message', {}), a.call('c1', 'gmail_send_message', y), a.call('c2', 'send_message', y),
      a.vague(1, ANY, y), a.vague(2, ANY, {}), a.vague(3, 'Allow the suite MCP server to run tool "gmail_send_message"?'), a.call('c3', 'chat_send_message', y), a.question(4, 'send_message')]);
    await t.waiting(3);
    for (const _ of [1, 2, 3]) t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    t.answer(t.card(), 'allow', true);
    expect(rules.list()).toEqual([]);
  });

  it.each([['the tool', READ, 'read'], ['no tool', ANY, 'write']])('names %s, and two calls fit: the yes answers no question, also when only the call with no arguments is left', async (_what, text, other) => {
    const t = await run([...a.begin, a.call('r2', other, 'd'), a.call('r1', 'read', {}), a.vague(1, text), { answered: 1 }, a.end('r2', other, 'd'), a.question(3, 'read')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^mcp-approval-/) }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolUseId: 'r1', question: { tool: 'read' } }));
    expect(t.answers()).toEqual([[1, 'accept']]);
  });

  it.each([['no arguments, and the call is the only one', undefined, []], ['explicit empty arguments', {}, [a.call('r2', 'read', 'd')]]])('%s: the call is known, and the yes answers its question too', async (_what, args, more) => {
    const t = await run([...a.begin, ...more, a.call('r1', 'read', {}), a.vague(1, READ, args), { answered: 1 }, ...(more.length ? [a.end('r2', 'read', 'd')] : []), a.question(3, 'read')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolUseId: 'r1' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'accept'], [3, 'ALLOW_ONCE']]));
  });
});

describe.each([
  ['another server, main agent', agent('main'), agent('main', 'other')],
  ['another server, subagent', agent('sub'), agent('sub', 'other')],
  ['the main agent, question in a subagent', agent('main'), agent('sub')],
  ['a subagent, question in the main agent', agent('sub'), agent('main')],
])('an approval that fits two calls of %s', (_what, vague, asks) => {
  const server = asks.call('x', 'x').params.item.server;
  const script = [...new Set([...vague.begin, ...asks.begin])].concat(vague.call('c1', 'update_doc'), vague.call('c2', 'update_doc'), vague.approval(1, 'update_doc'),
    asks.call('c3', 'read_doc'), asks.call('c4', 'share_doc'), asks.question(3, 'something_else'));

  it('does not stop the saved rule of the question', async () => {
    rules.add(server, null);
    const t = await run(script);
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
  });

  it('does not stop "Always allow" on the question', async () => {
    const t = await run(script);
    await t.waiting(1);
    t.answer(t.card(), 'deny');
    t.answer(t.card(), 'allow', true);
    expect(rules.list()).toMatchObject([{ server, tool: null }]);
  });
});

describe.each(AGENTS)('a late approval of an older turn (%s agent)', (where) => {
  const a = agent(where);
  const READ = 'Allow the suite MCP server to run tool "read"?';
  const late = (id: number) => { const f = a.vague(id, READ, {}); return { ...f, params: { ...f.params, turnId: 'turn-old' } }; };

  it.each([['two', ['r1', 'r2']], ['one', ['r1']]])('is not for the calls of the turn that runs: with %s live, the question is never named after the other tool', async (_n, reads) => {
    const t = await run([...a.begin, ...reads.map((id) => a.call(id, 'read', {})), a.call('w', 'write', 'd'), ...reads.map((_, i) => late(i + 1)), a.question(3, 'something_else')]);
    await t.waiting(reads.length);
    for (const _ of reads) {
      expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read', input: {} });
      t.answer(t.card(), 'deny');
    }
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().input.calls).toHaveLength(reads.length + 1);
    t.answer(t.card(), 'allow', true);
    expect(rules.list().map((r) => r.tool)).not.toContain('write');
  });

  it('keeps its card when a call of the turn that runs ends', async () => {
    const t = await run([...a.begin, a.call('r1', 'read', {}), late(1), late(2), a.end('r1', 'read')]);
    await vi.waitFor(() => expect(t.ended).toEqual(['r1']), { timeout: 5000 });
    const first = t.card();
    expect(first).toMatchObject({ toolName: 'mcp__suite__read' });
    expect(t.answer(first, 'deny')).toBe(true);
    // A second answer to the first card never reaches the second one.
    expect(t.answer(first, 'allow')).toBe(false);
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read' });
  });

  it('while an identical call of the stopped turn is still open, is for that one, and the new call still counts', async () => {
    const old = (f: any) => ({ ...f, params: { ...f.params, turnId: 'turn-old' } });
    const turn = (id: string) => ({ method: 'turn/started', params: { threadId: where === 'main' ? '$MAIN' : SUB, turn: { id, items: [], status: 'inProgress' } } });
    const t = await run([...a.begin, turn('turn-old'), old(a.call('o1', 'read', {})), turn(where === 'main' ? 'turn-fake-1' : 'turn-sub-1'), a.call('r1', 'read', {}), a.call('w', 'write', 'd'), late(1), a.question(3, 'something_else')]);
    await t.waiting(1);
    expect(t.card()).toMatchObject({ toolUseId: 'o1', toolName: 'mcp__suite__read' });
    t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().input.calls.map((c: any) => c.tool)).toEqual(['mcp__suite__read', 'mcp__suite__write']);
    t.answer(t.card(), 'allow', true);
    expect(rules.list().map((r) => r.tool)).not.toContain('write');
  });

  it('that the policy refuses does not take away the card of another request', async () => {
    const old = (f: any) => ({ ...f, params: { ...f.params, turnId: 'turn-old' } });
    const main = where === 'main';
    const toolPolicy = (_name: string, input: any) => (input?.documentId === 'd2' ? { allow: false, message: 'no' } : { allow: true });
    const turn = (id: string) => ({ method: 'turn/started', params: { threadId: main ? '$MAIN' : SUB, turn: { id, items: [], status: 'inProgress' } } });
    const t = await run([...a.begin, turn('turn-old'), old(a.call('o1', 'read', 'd1')), turn(main ? 'turn-fake-1' : 'turn-sub-1'), old(a.approval(1, 'read', 'd1')), old(a.approval(2, 'read', 'd2'))], { toolPolicy });
    await vi.waitFor(() => expect(t.answers()).toEqual([[2, 'decline']]), { timeout: 5000 });
    expect(t.card()).toMatchObject({ input: { documentId: 'd1' } });
    expect(m.getPending('t1')).toBe(t.card());
  });
});

describe.each(AGENTS)('a title that is the name of one open tool and the short name of another (%s agent)', (where) => {
  const a = agent(where);
  const both = [a.call('c1', 'send_message', 'd1'), a.call('c2', 'gmail_send_message', 'd2')];
  const late = (() => { const f = a.approval(1, 'send_message', 'd1'); return { ...f, params: { ...f.params, turnId: 'turn-old' } }; })();

  describe.each([['a late approval of an older turn waits', [late]], ['no approval waits', []]])('%s', (_what, waits) => {
    const script = (title = 'send_message') => [...a.begin, ...both, ...waits, a.question(3, title)];

    it('a policy that refuses either tool refuses the question, also with a rule', async () => {
      rules.add('suite', 'send_message');
      const t = await run(script(), { toolPolicy: (name: string) => (name === 'mcp__suite__gmail_send_message' ? { allow: false, message: 'no' } : { allow: true }) });
      await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it.each([['the title', 'send_message'], ['a title with a full stop', 'send_message.']])('%s: the card names no tool, no rule answers it, and "Always allow" saves none', async (_t, title) => {
      rules.add('suite', 'send_message');
      rules.add('suite', null);
      const t = await run(script(title));
      await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
      await t.waiting(waits.length);
      for (const _ of waits) t.answer(t.card(), 'deny');
      expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
      expect(t.card().toolUseId).toBeUndefined();
      expect(t.card().input.calls.map((c: any) => c.tool)).toEqual(['mcp__suite__send_message', 'mcp__suite__gmail_send_message']);
      const before = rules.list().length;
      t.answer(t.card(), 'allow', true);
      await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
      expect(rules.list()).toHaveLength(before);
    });

    it('"Always allow" with no rule yet saves none', async () => {
      const t = await run(script());
      await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
      await t.waiting(waits.length);
      for (const _ of waits) t.answer(t.card(), 'deny');
      t.answer(t.card(), 'allow', true);
      expect(rules.list()).toEqual([]);
    });
  });

  describe.each([['a late approval of an older turn waits', [{ ...late, params: { ...late.params, message: 'Allow the suite MCP server to run tool "send_message."?' } }]], ['no approval waits', []]])('%s, and a title with a full stop is the exact name of two open tools', (_what, waits) => {
    const script = [...a.begin, a.call('c1', 'send_message', 'd1'), a.call('c2', 'send_message.', 'd2'), ...waits, a.question(3, 'send_message.')];

    it('a policy that refuses the one without the full stop refuses the question, also with a rule', async () => {
      rules.add('suite', 'send_message.');
      const t = await run(script, { toolPolicy: (name: string) => (name === 'mcp__suite__send_message' ? { allow: false, message: 'no' } : { allow: true }) });
      await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('the card names no tool, and no rule answers it', async () => {
      rules.add('suite', 'send_message.');
      const t = await run(script);
      await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
      await t.waiting(waits.length);
      for (const _ of waits) t.answer(t.card(), 'deny');
      expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    });
  });

  describe.each([['a late approval of an older turn waits', [{ ...late, params: { ...late.params, message: 'Allow the suite MCP server to run tool "chat_send_message"?' } }]], ['no approval waits', []]])('%s, and only a reading between the first and the last fits the other tool', (_what, waits) => {
    const script = [...a.begin, a.call('c1', 'gmail_send_message.', 'd1'), a.call('c2', 'chat_send_message', 'd2'), ...waits, a.question(3, 'send_message..')];

    it('a policy that refuses that tool refuses the question, also with a rule for the other', async () => {
      rules.add('suite', 'chat_send_message');
      const t = await run(script, { toolPolicy: (name: string) => (name === 'mcp__suite__gmail_send_message.' ? { allow: false, message: 'no' } : { allow: true }) });
      await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('the card names no tool, no rule answers it, and "Always allow" saves none', async () => {
      rules.add('suite', 'chat_send_message');
      const t = await run(script);
      await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
      await t.waiting(waits.length);
      for (const _ of waits) t.answer(t.card(), 'deny');
      expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
      t.answer(t.card(), 'allow', true);
      expect(rules.list()).toHaveLength(1);
    });
  });

  describe.each([['a late approval of an older turn waits', [{ ...late, params: { ...late.params, message: 'Allow the suite MCP server to run tool "gmail_send_message."?' } }]], ['no approval waits', []]])('%s, and a title that names no tool fits two open tools', (_what, waits) => {
    const script = [...a.begin, a.call('c1', 'send_message.', 'd1'), a.call('c2', 'gmail_send_message.', 'd2'), ...waits, a.question(3, 'send_message..')];

    it('a policy that refuses one of them refuses the question', async () => {
      const t = await run(script, { toolPolicy: (name: string) => (name === 'mcp__suite__gmail_send_message.' ? { allow: false, message: 'no' } : { allow: true }) });
      // The late approval names the refused tool, so the policy refuses it too.
      await vi.waitFor(() => expect(t.answers()).toEqual([...waits.map(() => [1, 'decline']), [3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('a rule for questions with no known tool does not answer it: the person gets the card, and "Always allow" saves no rule', async () => {
      rules.add('suite', null);
      const t = await run(script);
      await vi.waitFor(() => expect(t.card()).toBeTruthy(), { timeout: 5000 });
      await t.waiting(waits.length);
      for (const _ of waits) t.answer(t.card(), 'deny');
      expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
      expect(t.answers().filter(([id]) => id === 3)).toEqual([]);
      t.answer(t.card(), 'allow', true);
      await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
      expect(rules.list()).toHaveLength(1);
    });
  });

  it.each([['one call', ['c1']], ['two calls of that tool', ['c1', 'c2']]])('the same title with %s of one tool open: its rule answers, with no card', async (_what, ids) => {
    rules.add('suite', 'send_message.');
    const t = await run([...a.begin, ...ids.map((id) => a.call(id, 'send_message.', 'd1')), a.question(3, 'send_message..')]);
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
  });

  it('a title that fits no open tool: the rule for questions with no known tool answers it, as before', async () => {
    rules.add('suite', null);
    const t = await run([...a.begin, a.call('c1', 'read_doc', 'd1'), a.call('c2', 'share_doc', 'd2'), a.question(3, 'send_message..')]);
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
  });

  describe('two tools open, a title that fits neither, and a rule for questions with no known tool', () => {
    const lateFor = (tool: string) => ({ ...late, params: { ...late.params, message: `Allow the suite MCP server to run tool "${tool}"?` } });
    const script = (waits: any[]) => [...a.begin, a.call('c1', 'read_doc', 'd1'), a.call('c2', 'share_doc', 'd2'), ...waits, a.question(3, 'other')];

    it('a late approval of an older turn that names one of them waits: the person gets the card, and "Always allow" saves no rule', async () => {
      rules.add('suite', null);
      const t = await run(script([lateFor('share_doc')]));
      await t.waiting(1);
      t.answer(t.card(), 'deny');
      await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__*', question: { tool: null } }), { timeout: 5000 });
      expect(t.answers().filter(([id]) => id === 3)).toEqual([]);
      t.answer(t.card(), 'allow', true);
      await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([3, 'ALLOW_ONCE']));
      expect(rules.list()).toHaveLength(1);
    });

    it('a late approval for a call of the older turn that names one of them waits: the person gets the card', async () => {
      rules.add('suite', null);
      const { threadId, turnId } = a.call('x', 'x').params;
      const inTurn = (id: string) => ({ method: 'turn/started', params: { threadId, turn: { id, items: [], status: 'inProgress' } } });
      const oldCall = a.call('o1', 'share_doc', 'd2');
      const t = await run([...a.begin, inTurn('turn-old'), { ...oldCall, params: { ...oldCall.params, turnId: 'turn-old' } },
        { method: 'turn/completed', params: { threadId, turn: { id: 'turn-old', items: [], status: 'interrupted' } } }, inTurn(turnId),
        ...script([lateFor('share_doc')]).slice(a.begin.length)]);
      await t.waiting(1);
      t.answer(t.card(), 'deny');
      await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__*', question: { tool: null } }), { timeout: 5000 });
      expect(t.answers().filter(([id]) => id === 3)).toEqual([]);
    });

    describe('a call of the older turn and a live call have the same ID', () => {
      // Old turn: share_doc is X. Live turn: share_doc C, list_doc D, the late approval pairs with the old X, then read_doc
      // starts as X and its server asks a question whose title names no tool.
      const reuse = (liveShare = true) => {
        const { threadId, turnId } = a.call('x', 'x').params;
        const inTurn = (id: string) => ({ method: 'turn/started', params: { threadId, turn: { id, items: [], status: 'inProgress' } } });
        const oldX = a.call('X', 'share_doc', 'd9');
        return [...a.begin, inTurn('turn-old'), { ...oldX, params: { ...oldX.params, turnId: 'turn-old' } },
          { method: 'turn/completed', params: { threadId, turn: { id: 'turn-old', items: [], status: 'interrupted' } } }, inTurn(turnId),
          ...(liveShare ? [a.call('C', 'share_doc', 'd2')] : []), a.call('D', 'list_doc', 'd3'), { ...lateFor('share_doc'), params: { ...lateFor('share_doc').params, _meta: { codex_approval_kind: 'mcp_tool_call', tool_params: { documentId: 'd9' } } } },
          a.call('X', 'read_doc', 'd1'), a.question(3, 'other')];
      };

      it('a policy that refuses the live call refuses the question, also with a rule', async () => {
        rules.add('suite', null);
        const t = await run(reuse(), { toolPolicy: (name: string) => (name === 'mcp__suite__read_doc' ? { allow: false, message: 'no' } : { allow: true }) });
        await vi.waitFor(() => expect(t.answers().filter(([id]) => id === 3)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
      });

      it('a policy that allows it: the person gets the card, and no rule answers it', async () => {
        rules.add('suite', null);
        const t = await run(reuse());
        await t.waiting(1);
        t.answer(t.card(), 'deny');
        await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__*', question: { tool: null } }), { timeout: 5000 });
        expect(t.card().input.calls.map((c: any) => c.tool).sort()).toEqual(['mcp__suite__list_doc', 'mcp__suite__read_doc', 'mcp__suite__share_doc']);
        expect(t.answers().filter(([id]) => id === 3)).toEqual([]);
      });

      it('with no live call of the tool that the late approval names: the person still gets the card', async () => {
        rules.add('suite', null);
        const t = await run(reuse(false));
        await t.waiting(1);
        t.answer(t.card(), 'deny');
        await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__*', question: { tool: null } }), { timeout: 5000 });
        expect(t.answers().filter(([id]) => id === 3)).toEqual([]);
      });
    });

    it('no approval waits: the rule answers, as on main', async () => {
      rules.add('suite', null);
      const t = await run(script([]));
      await vi.waitFor(() => expect(t.answers().filter(([id]) => id === 3)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    });
  });

  it('a thread that runs tools without asking shows the card', async () => {
    const t = await run([...a.begin, ...both, a.question(3, 'send_message')], { escalate: false });
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } }), { timeout: 5000 });
    expect(t.answers()).toEqual([]);
  });

  it("the person's yes to the call of one of the two does not answer the question", async () => {
    const t = await run([...a.begin, both[0], a.approval(1, 'send_message', 'd1'), { answered: 1 }, both[1], a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolUseId: 'c1' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } }));
    expect(t.answers()).toEqual([[1, 'accept']]);
  });

  it.each([['send_message', 'd1', 'gmail_send_message'], ['gmail_send_message', 'd2', 'send_message']])('%s surely waits on its own card: the question is about the other one, and its rule answers', async (waits, doc, runs) => {
    rules.add('suite', runs);
    const t = await run([...a.begin, ...both, a.approval(1, waits, doc), a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    expect(t.card()).toMatchObject({ toolName: `mcp__suite__${waits}` });
  });

  it.each([['alone', []], ['with an unrelated tool', [a.call('c2', 'read_doc', 'd2')]]])('the tool %s is named as before, and its rule answers', async (_what, more) => {
    const script = [...a.begin, a.call('c1', 'send_message', 'd1'), ...more, a.question(3, 'send_message')];
    rules.add('suite', 'send_message');
    const t = await run(script);
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
  });

  it.each([['alone', []], ['with an unrelated tool', [a.call('c2', 'read_doc', 'd2')]]])('the tool %s: "Always allow" saves its rule as before', async (_what, more) => {
    const t = await run([...a.begin, a.call('c1', 'send_message', 'd1'), ...more, a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ question: { tool: 'send_message' } }), { timeout: 5000 });
    t.answer(t.card(), 'allow', true);
    expect(rules.list()).toMatchObject([{ server: 'suite', tool: 'send_message' }]);
  });
});

describe.each(AGENTS)('the reason of a policy refusal (%s agent)', (where) => {
  const a = agent(where);
  const RUN = 'Allow the suite MCP server to run tool "read"?';
  const refuse = (bad: (input: any) => boolean) => ({ toolPolicy: (_name: string, input: any) => (bad(input) ? { allow: false, message: 'REFUSED' } : { allow: true }) });
  /** What the chat shows per call id: the last result wins. */
  const shown = () => {
    const uses = new Map<string, any>(), results = new Map<string, any>();
    for (const e of m.getEvents('t1') as any[]) for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
      if (b.type === 'tool_use') uses.set(b.id, b);
      if (b.type === 'tool_result') results.set(b.tool_use_id, b.content);
    }
    return { uses, results };
  };
  const refusedIds = () => [...shown().results].filter(([, c]) => c === 'REFUSED').map(([id]) => id);

  it('is not for a call with other arguments than the policy judged, whose own result stays', async () => {
    const t = await run([...a.begin, a.call('Z', 'read', {}), a.call('N2', 'read', { a: 1 }), a.vague(1, RUN), { answered: 1 }, a.end('N2', 'read')], refuse((i) => i?.a === undefined));
    await vi.waitFor(() => expect(t.ended).toContain('N2'), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'decline']]);
    expect(refusedIds()).toEqual(['Z']);
    expect(shown().uses.has('Z')).toBe(true);
  });

  it('that judged arguments no open call has is a row of its own, never a result without its call', async () => {
    const t = await run([...a.begin, a.call('Z', 'read', { b: 1 }), a.call('N2', 'read', { a: 1 }), a.vague(1, RUN, { x: 1 }), { answered: 1 }, a.end('N2', 'read'), a.end('Z', 'read')], refuse((i) => i?.x === 1));
    await vi.waitFor(() => expect(t.ended).toEqual(expect.arrayContaining(['N2', 'Z'])), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'decline']]);
    expect(refusedIds()).toEqual([expect.stringMatching(/^mcp-approval-/)]);
    expect(shown().uses.get(refusedIds()[0])).toMatchObject({ name: 'mcp__suite__read', input: { x: 1 } });
  });

  it('does not take away the card of a question about the call', async () => {
    const t = await run([...a.begin, a.call('N2', 'read', {}), a.question(3, 'read'), a.call('Z', 'read', {}), a.vague(1, RUN)], { toolPolicy: (() => { let n = 0; return () => (n++ ? { allow: false, message: 'REFUSED' } : { allow: true }); })() });
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'decline']]), { timeout: 5000 });
    expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/) });
    expect(refusedIds()).toEqual(['Z']);
  });

  it('does not take away the card of a question about the newest of two identical calls', async () => {
    let n = 0;
    const t = await run([...a.begin, a.call('Z', 'read', {}), a.approval(9, 'read'), a.call('N2', 'read', {}), a.question(3, 'read'), { wait: 100 }, { answered: 9 }, a.vague(1, RUN)], { toolPolicy: () => (n++ > 1 ? { allow: false, message: 'REFUSED' } : { allow: true }) });
    await t.waiting(1);
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.answers()).toEqual([[9, 'accept'], [1, 'decline']]), { timeout: 5000 });
    expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolUseId: 'N2' });
    expect(refusedIds()).not.toContain('N2');
  });

  it('is for the newest of two identical calls, as before', async () => {
    const t = await run([...a.begin, a.call('Z', 'read', {}), a.call('N2', 'read', {}), a.vague(1, RUN, {})], refuse(() => true));
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'decline']]), { timeout: 5000 });
    expect(refusedIds()).toEqual(['N2']);
  });

  it('for a question about several calls is a row of its own', async () => {
    const t = await run([...a.begin, a.call('Z', 'read', { a: 1 }), a.call('N2', 'read', { a: 2 }), a.question(3, 'read')], refuse(() => true));
    await vi.waitFor(() => expect(t.answers()).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    const [id] = refusedIds();
    expect(refusedIds()).toHaveLength(1);
    expect(shown().uses.get(id)).toMatchObject({ name: 'mcp__suite__read' });
  });
});

describe.each([['main', 'sub'], ['sub', 'main']] as const)('the same call id in two agents: %s waits, %s asks', (one, two) => {
  const w = agent(one);
  const q = agent(two);

  it.each([['two calls', [w.call('B', 'read'), w.call('A', 'read')]], ['one call', [w.call('A', 'read')]]])('an approval that fits %s says nothing about the other agent', async (_n, calls) => {
    const t = await run([...w.begin, ...q.begin, ...calls, w.approval(1, 'read'), q.call('A', 'read'), q.call('D', 'share'), q.question(3, 'something_else')]);
    await t.waiting(1);
    t.answer(t.card(), 'deny');
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__*', question: { tool: null } });
    expect(t.card().input.calls).toHaveLength(2);
    t.answer(t.card(), 'allow', true);
    expect(rules.list()).toMatchObject([{ server: 'suite', tool: null }]);
  });

  it("the person's yes to the call of one agent does not answer the question of the other", async () => {
    const t = await run([...w.begin, ...q.begin, w.call('A', 'read'), w.approval(1, 'read'), { answered: 1 }, q.call('A', 'read'), q.question(3, 'read')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolUseId: 'A' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ question: { tool: 'read' } }));
    expect(t.answers()).toEqual([[1, 'accept']]);
  });
});

describe.each(AGENTS)('an item ID that comes back in a later turn (%s agent)', (where) => {
  const a = agent(where);
  const { threadId, turnId: live } = a.call('x', 'x').params;
  const inTurn = (id: string) => ({ method: 'turn/started', params: { threadId, turn: { id, items: [], status: 'inProgress' } } });
  const done = (id: string, status: string) => ({ method: 'turn/completed', params: { threadId, turn: { id, items: [], status } } });
  const of = (turn: string, f: any) => ({ ...f, params: { ...f.params, turnId: turn } });

  it.each([['its own turn ID', 't-1'], ['the turn ID of the later turn', live]])("the person's yes to a call of an earlier turn (%s) does not answer the question of a later call with that ID", async (_what, first) => {
    const t = await run([...a.begin, inTurn(first), of(first, a.call('X', 'read_doc', 'd1')), of(first, a.approval(1, 'read_doc', 'd1')), { answered: 1 },
      of(first, a.end('X', 'read_doc', 'd1')), done(first, 'completed'), inTurn('t-2'), of('t-2', a.call('X', 'share_doc', 'd2')), done('t-2', 'interrupted'),
      inTurn(live), a.call('X', 'send_message', 'd3'), a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'accept']]);
  });

  it("the person's yes to a call that ended does not answer the question of a later call with that ID in the same turn", async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 }, a.end('X', 'read_doc', 'd1'),
      a.call('X', 'send_message', 'd3'), a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'accept']]);
  });

  it("the person's yes to a call does not answer a question after its turn starts again with the same turn ID and no end", async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 }, inTurn(live),
      a.call('X', 'send_message', 'd3'), a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'accept']]);
  });

  it.each([['its turn starts again with the same turn ID', [inTurn(live)]], ['its call ends', [a.end('X', 'read_doc', 'd1')]], ['a call with that ID starts', []]])(
    "a yes that comes after %s does not answer the question of a later call with that ID", async (_what, gap) => {
      const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), ...gap, a.call('X', 'send_message', 'd3'), { answered: 1 },
        a.question(3, 'send_message')]);
      // The later call started: the frames before it were read.
      const translator = () => (where === 'main' ? (m as any).sessions.get('t1') : (m as any).subThreads.get(SUB))?.translator;
      await vi.waitFor(() => expect(translator()?.itemDetails.get('X')?.tool).toBe('send_message'), { timeout: 5000 });
      const old = m.getPending('t1');
      expect(old).toMatchObject({ toolName: 'mcp__suite__read_doc' });
      expect(t.answer(old, 'allow')).toBe(true);
      // The question comes: either its card shows, or Dispatch answered it.
      await vi.waitFor(() => expect(m.getPending('t1')?.question ?? t.answers()[1]).toBeTruthy(), { timeout: 5000 });
      expect(t.answers()).toEqual([[1, 'accept']]);
      expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__send_message', question: { tool: 'send_message' } });
    });

  it("the person's yes to a call does not answer the question of a later call that starts with that ID before the first ends", async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 }, a.call('X', 'send_message', 'd3'),
      a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(m.getPending('t1')?.question ?? t.answers()[1]).toBeTruthy(), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'accept']]);
    expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__send_message', question: { tool: 'send_message' } });
  });

  it('a late approval of a turn that starts again does not hide its live call with that ID from the policy', async () => {
    // Turn T runs share_doc as X, turn R share_doc as C; both are stopped. A late approval of T waits. T starts again:
    // read_doc is X now, list_doc is D, and the server asks a question whose title names neither.
    rules.add('suite', 'list_doc');
    const t = await run([...a.begin, inTurn('T'), of('T', a.call('X', 'share_doc', 'd9')), done('T', 'interrupted'), inTurn('R'), of('R', a.call('C', 'share_doc', 'd2')),
      done('R', 'interrupted'), of('T', a.approval(1, 'share_doc', 'd9')), inTurn('T'), of('T', a.call('X', 'read_doc', 'd1')), of('T', a.call('D', 'list_doc', 'd3')),
      of('T', a.question(3, 'other'))], { toolPolicy: (name: string) => (name === 'mcp__suite__read_doc' ? { allow: false, message: 'no' } : { allow: true }) });
    await vi.waitFor(() => expect(t.answers().filter(([id]) => id === 3)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__share_doc' });
  });

  describe('while an approval waits whose turn or call ID started again', () => {
    const third = (t: any) => t.answers().filter(([id]: any) => id === 3);
    const refuse = (...no: ((name: string, input: any) => boolean)[]) => ({ toolPolicy: (name: string, input: any) => (no.some((f) => f(name, input)) ? { allow: false, message: 'no' } : { allow: true }) });
    /** Turn T runs share_doc as X, turn R as C; both are stopped. A late approval of T waits. T starts again. */
    const again = (x: string | object = 'd9', c: string | object = 'd2') => [...a.begin, inTurn('T'), of('T', a.call('X', 'share_doc', x)), done('T', 'interrupted'), inTurn('R'), of('R', a.call('C', 'share_doc', c)),
      done('R', 'interrupted'), of('T', a.vague(1, 'Allow the suite MCP server to run tool "share_doc"?', typeof x === 'string' ? { documentId: x } : x)), inTurn('T')];
    /** The same call starts twice: a frame that came again. */
    const twice = [...a.begin, inTurn('T'), of('T', a.call('X', 'read_doc', 'd1')), of('T', a.approval(1, 'read_doc', 'd1')), of('T', a.call('X', 'read_doc', 'd1'))];
    const asked = async (t: any) => {
      await t.waiting(1);
      expect(third(t)).toEqual([]);
      t.answer(m.getPending('t1'), 'deny');
      await vi.waitFor(() => expect(m.getPending('t1')?.question).toBeTruthy(), { timeout: 5000 });
      expect(third(t)).toEqual([]);
    };

    it.each([['{}', {}, {}, {}, {}], ['different', 'd9', 'd2', 'd1', 'd3']])('the policy sees the live call with that ID (%s arguments)', async (_what, old, c, x, d) => {
      rules.add('suite', 'list_doc');
      const t = await run([...again(old, c), of('T', a.call('X', 'read_doc', x)), of('T', a.call('D', 'list_doc', d)), of('T', a.question(3, 'other'))], refuse((n) => n === 'mcp__suite__read_doc'));
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('a new approval is for each call that fits: the policy sees them all', async () => {
      rules.add('suite', 'read_doc');
      const t = await run([...again(), of('T', a.call('X', 'read_doc', 'd1')), of('T', a.call('D', 'read_doc', 'd3')), of('T', a.approval(2, 'read_doc', 'd-unmatched')), of('T', a.question(3, 'read_doc'))],
        refuse((_n, i) => i?.documentId === 'd3', (n) => !/^mcp__suite__\w+_doc$/.test(n)));
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('a new approval is for each call that fits, also when the old one is answered', async () => {
      rules.add('suite', 'read_doc');
      const t = await run([...again(), of('T', a.call('X', 'read_doc', 'd1')), of('T', a.call('D', 'read_doc', 'd3')), of('T', a.approval(2, 'read_doc', 'd-unmatched')), { answered: 1 }, of('T', a.question(3, 'read_doc'))],
        refuse((_n, i) => i?.documentId === 'd3'));
      await t.waiting(1);
      t.answer(m.getPending('t1'), 'deny');
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it.each([['its call starts twice', twice], ['its turn starts again', [...again(), of('T', a.call('X', 'read_doc', 'd1'))]]])('%s: the rule for questions with no known tool does not answer', async (_what, script) => {
      rules.add('suite', null);
      await asked(await run([...script, of('T', a.call('D', 'list_doc', 'd3')), of('T', a.question(3, 'other'))]));
    });

    it('no rule of the tool answers, and "Always allow" saves none', async () => {
      rules.add('suite', 'list_doc');
      const t = await run([...twice, of('T', a.call('D', 'list_doc', 'd3')), of('T', a.question(3, 'list_doc'))]);
      await asked(t);
      t.answer(m.getPending('t1'), 'allow', true);
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
      expect(rules.list()).toHaveLength(1);
    });

    it("the person's yes to another call does not answer", async () => {
      const t = await run([...a.begin, inTurn('T'), of('T', a.call('D', 'list_doc', 'd3')), of('T', a.approval(2, 'list_doc', 'd3')), { answered: 2 }, ...twice.slice(a.begin.length + 1), of('T', a.question(3, 'list_doc'))]);
      await vi.waitFor(() => expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__list_doc' }), { timeout: 5000 });
      t.answer(m.getPending('t1'), 'allow');
      await asked(t);
    });

    const rest = [of('T', a.call('D', 'list_doc', 'd3')), of('T', a.question(3, 'list_doc')), of('T', a.call('E', 'write_doc', 'd4')), of('T', a.approval(4, 'write_doc', 'd4')), { answered: 4 }, of('T', a.question(5, 'write_doc'))];
    it.each([['answered', [{ answered: 1 }, ...rest]], ['dropped with its turn', [done('T', 'interrupted'), inTurn('T'), ...rest]]])('when it is %s, rules and the yes to a call answer again', async (what, then) => {
      rules.add('suite', 'list_doc');
      const t = await run([...twice, ...then]);
      if (what === 'answered') {
        await vi.waitFor(() => expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
        t.answer(m.getPending('t1'), 'deny');
      }
      await vi.waitFor(() => expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__write_doc' }), { timeout: 5000 });
      expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]);
      t.answer(m.getPending('t1'), 'allow');
      await vi.waitFor(() => expect(t.answers().at(-1)).toEqual([5, 'ALLOW_ONCE']), { timeout: 5000 });
    });

    it('a question of another agent gets its rule', async () => {
      rules.add('suite', 'list_doc');
      const other = agent(where === 'main' ? 'sub' : 'main');
      const t = await run([...twice, ...other.begin, other.call('D', 'list_doc', 'd3'), other.question(3, 'list_doc')]);
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    });
  });

  describe('while an approval waits that fits no running call of the turn', () => {
    const third = (t: any) => t.answers().filter(([id]: any) => id === 3);
    const late = (tool: string, args: object = {}) => of('T', a.vague(1, `Allow the suite MCP server to run tool "${tool}"?`, args));
    const begin = [...a.begin, inTurn('T'), done('T', 'interrupted'), inTurn('R')];
    const r = (...frames: any[]) => frames.map((f) => of('R', f));
    const asked = async (t: any, tool: string | null) => {
      await vi.waitFor(() => expect((m as any).sessions.get('t1').approvalQueue.length + third(t).length).toBeGreaterThan(0), { timeout: 5000 });
      expect(third(t)).toEqual([]);
      t.answer(m.getPending('t1'), 'deny');
      await vi.waitFor(() => expect(m.getPending('t1')).toMatchObject({ question: { tool } }), { timeout: 5000 });
      expect(third(t)).toEqual([]);
    };

    it.each([
      ['it names the tool that the ID of a running call had before', [...r(a.call('X', 'read_doc', {})), late('read_doc'), ...r(a.call('X', 'share_doc', 'd1'))]],
      ['it names a tool with no running call', [late('write_doc'), ...r(a.call('X', 'share_doc', 'd1'))]],
      ['it is of this turn', [...r(a.vague(1, 'Allow the suite MCP server to run tool "write_doc"?', {})), ...r(a.call('X', 'share_doc', 'd1'))]],
    ])('%s: no rule answers a question with no known tool, and "Always allow" saves none', async (_what, script) => {
      rules.add('suite', null);
      const t = await run([...begin, ...script, ...r(a.call('D', 'list_doc', 'd1'), a.question(3, 'zzz'))]);
      await asked(t, null);
      t.answer(m.getPending('t1'), 'allow', true);
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
      expect(rules.list()).toHaveLength(1);
    });

    it('no rule of the tool that the title names answers', async () => {
      rules.add('suite', 'list_doc');
      await asked(await run([...begin, late('write_doc'), ...r(a.call('D', 'list_doc', 'd1'), a.question(3, 'list_doc'))]), 'list_doc');
    });

    it('the policy still refuses', async () => {
      rules.add('suite', null);
      const t = await run([...begin, late('write_doc'), ...r(a.call('X', 'share_doc', 'd1'), a.call('D', 'list_doc', 'd1'), a.question(3, 'zzz'))],
        { toolPolicy: (name: string) => (name === 'mcp__suite__share_doc' ? { allow: false, message: 'no' } : { allow: true }) });
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'DENY_ONCE']]), { timeout: 5000 });
    });

    it('a call that surely waits on its own approval still does not count', async () => {
      const t = await run([...begin, late('write_doc'), ...r(a.call('X', 'share_doc', 'd1'), a.approval(2, 'share_doc', 'd1'), a.call('D', 'list_doc', 'd1'), a.question(3, 'zzz'))]);
      await t.waiting(2);
      t.answer(m.getPending('t1'), 'deny');
      t.answer(m.getPending('t1'), 'deny');
      expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__list_doc', toolUseId: 'D', question: { tool: 'list_doc' } });
    });

    it('when it is answered, the rule answers again', async () => {
      rules.add('suite', null);
      const t = await run([...begin, late('write_doc'), { answered: 1 }, ...r(a.call('X', 'share_doc', 'd1'), a.call('D', 'list_doc', 'd1'), a.question(3, 'zzz'))]);
      await vi.waitFor(() => expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__write_doc' }), { timeout: 5000 });
      t.answer(m.getPending('t1'), 'deny');
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    });

    it('an approval for a running call of another server changes nothing: the rule answers', async () => {
      rules.add('suite', null);
      const mail = agent(where, 'mail');
      const t = await run([...begin, ...r(mail.call('M', 'send', {}), mail.vague(1, 'Allow the mail MCP server to run tool "send"?', {}), a.call('X', 'share_doc', 'd1'), a.call('D', 'list_doc', 'd1'), a.question(3, 'zzz'))]);
      await vi.waitFor(() => expect(third(t)).toEqual([[3, 'ALLOW_ONCE']]), { timeout: 5000 });
    });
  });

  it('a stale approval waits and the title names one open tool: the policy checks that tool only, and the answer is a card, never a yes', async () => {
    rules.add('suite', 'list_doc');
    const t = await run([...a.begin, inTurn('T'), of('T', a.call('X', 'share_doc', 'd9')), of('T', a.approval(1, 'share_doc', 'd9')), of('T', a.call('X', 'read_doc', 'd1')), of('T', a.call('D', 'list_doc', 'd3')),
      of('T', a.question(3, 'list_doc'))], { toolPolicy: (name: string) => (name === 'mcp__suite__read_doc' ? { allow: false, message: 'no' } : { allow: true }) });
    await vi.waitFor(() => expect((m as any).sessions.get('t1').approvalQueue.length + t.answers().length).toBe(1), { timeout: 5000 });
    expect(t.answers()).toEqual([]);
    t.answer(m.getPending('t1'), 'deny');
    expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__suite__list_doc', question: { tool: 'list_doc' } });
  });

  it("the end of call X keeps the person's yes to the call with the ID call:X", async () => {
    const t = await run([...a.begin, a.call('X', 'share_doc', 'd2'), a.call('call:X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 },
      a.end('X', 'share_doc', 'd2'), a.question(3, 'read_doc')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc', toolUseId: 'call:X' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'accept'], [3, 'ALLOW_ONCE']]), { timeout: 5000 });
    expect(m.getPending('t1')).toBeNull();
  });

  it('a second answer from the card of an older turn does not answer the live card with that call ID', async () => {
    const t = await run([...a.begin, inTurn('turn-old'), of('turn-old', a.call('X', 'share_doc', 'd2')), done('turn-old', 'interrupted'), inTurn(live),
      of('turn-old', a.approval(1, 'share_doc', 'd2')), { answered: 1 }, a.call('X', 'send_message', 'd3'), a.approval(4, 'send_message', 'd3'), { answered: 4 }]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__share_doc' }), { timeout: 5000 });
    const old = t.card();
    t.answer(old, 'deny');
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message', toolUseId: 'X' }), { timeout: 5000 });
    expect(t.answer(old, 'allow')).toBe(false);
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message' });
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'decline']]));
    t.answer(t.card(), 'deny');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'decline'], [4, 'decline']]));
  });
});

describe.each(AGENTS)('after the Codex app-server stops and starts again (%s agent)', (where) => {
  const a = agent(where);
  /** Kills the app-server, waits for the new one, and plays the next script there. Its requests count from 1 again. */
  const restartWith = async (script: object[]) => {
    const restarted = new Promise((r) => m.once('process-restarted', r));
    process.kill((m as any).conn.pid, 'SIGKILL');
    await restarted;
    const file = path.join(dir, 'script2.jsonl');
    fs.writeFileSync(file, script.map((f) => JSON.stringify(f)).join('\n'));
    await (m as any).sessions.get('t1').ready;
    m.sendMessage('t1', `replay-file ${file}`);
  };

  it('a late answer on a card of the old app-server does not answer a card of the new one', async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 }]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    const old = t.card();
    await restartWith([...a.begin, a.call('Y', 'send_message', 'd3'), a.approval(1, 'send_message', 'd3'), { answered: 1 }]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answer(old, 'allow')).toBe(false);
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message' });
    t.answer(t.card(), 'deny');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'decline']]));
  });

  it('a late "Always allow" on a question card of the old app-server answers no card of the new one and saves no rule', async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.question(1, 'read_doc')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc', question: { tool: 'read_doc' } }), { timeout: 5000 });
    const old = t.card();
    await restartWith([...a.begin, a.call('Y', 'send_message', 'd3'), a.question(1, 'send_message'), { answered: 1 }]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answer(old, 'allow', true)).toBe(false);
    expect(rules.list()).toEqual([]);
    expect(t.card()).toMatchObject({ toolName: 'mcp__suite__send_message' });
    t.answer(t.card(), 'deny');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'DENY_ONCE']]));
  });

  it("the person's yes from before the restart does not answer a question after it", async () => {
    const t = await run([...a.begin, a.call('X', 'read_doc', 'd1'), a.approval(1, 'read_doc', 'd1'), { answered: 1 }]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ toolName: 'mcp__suite__read_doc' }), { timeout: 5000 });
    t.answer(t.card(), 'allow');
    await vi.waitFor(() => expect(t.answers()).toEqual([[1, 'accept']]));
    await restartWith([...a.begin, a.call('X', 'send_message', 'd3'), a.question(3, 'send_message')]);
    await vi.waitFor(() => expect(t.card()).toMatchObject({ requestId: expect.stringMatching(/^form:/), toolName: 'mcp__suite__send_message' }), { timeout: 5000 });
    expect(t.answers()).toEqual([[1, 'accept']]);
  });
});
