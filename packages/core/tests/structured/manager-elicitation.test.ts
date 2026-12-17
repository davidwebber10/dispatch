// packages/core/tests/structured/manager-elicitation.test.ts
// An MCP server's question (elicitation) reaches the host as a stream-json `control_request` of subtype
// `elicitation`, and the CLI waits for the answer. Since 2026-12-17 every server's question is a card
// for the person (no list of Google names, also in a thread that runs tools without asking), with
// Allow once / Always allow / Don't allow, or a form's fields. Dispatch answers by itself only for a
// policy refusal, a call the person already allowed, an "Always allow" rule, a question it cannot
// draw, a turn end, or no answer in time.
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StructuredSessionManager } from '../../src/structured/manager.js';
import { setQuestionTimeoutMs } from '../../src/structured/elicitation.js';
import { QuestionRules, setQuestionRules } from '../../src/structured/question-rules.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude-elicit.mjs');
let m: StructuredSessionManager;
let logs: string[];
let rules: QuestionRules;
let saved: string | null;
let seen = 0;
beforeEach(() => {
  m = new StructuredSessionManager();
  logs = [];
  saved = null;
  seen = 0;
  rules = new QuestionRules(() => saved, (v) => { saved = v; });
  setQuestionRules(rules);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
});
afterEach(() => { m.kill('t1'); setQuestionRules(null); setQuestionTimeoutMs(30 * 60 * 1000); vi.restoreAllMocks(); });

function waitForEvent(pred: (e: any) => boolean, timeoutMs = 6000): Promise<any> {
  return new Promise((resolve, reject) => {
    const buffered = m.getEvents('t1').filter(pred);
    if (buffered.length) { resolve(buffered); return; }
    const t = setTimeout(() => { m.off('event', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (id: string, e: any) => { if (id === 't1' && pred(e)) { clearTimeout(t); m.off('event', on); resolve([e]); } };
    m.on('event', on);
  }).then((list: any) => list[0]);
}
function waitForPermission(timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off('permission', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (id: string, p: any) => { if (id === 't1') { clearTimeout(t); m.off('permission', on); resolve(p); } };
    m.on('permission', on);
  });
}
/** The next answer the fake CLI echoed back (ELICITED:<json>), in order. */
const elicited = (timeoutMs = 6000): Promise<any> => {
  const n = seen++;
  const isAnswer = (e: any) => e.type === 'user' && JSON.stringify(e).includes('ELICITED:');
  const parse = (e: any) => JSON.parse(String(e.message.content[0].content).slice('ELICITED:'.length));
  return new Promise((resolve, reject) => {
    const check = () => { const all = m.getEvents('t1').filter(isAnswer); if (all.length > n) { cleanup(); resolve(parse(all[n])); return true; } return false; };
    const on = (id: string) => { if (id === 't1') check(); };
    const t = setTimeout(() => { cleanup(); reject(new Error('timeout')); }, timeoutMs);
    const cleanup = () => { clearTimeout(t); m.off('event', on); };
    m.on('event', on);
    check();
  });
};
const spawn = (opts: Record<string, unknown> = {}) => m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), ...opts });
const ready = async (opts: Record<string, unknown> = {}) => { spawn(opts); await waitForEvent((e) => e.type === 'system'); };

it('a thread that runs tools without asking still shows the question as a card: the server, the tool and its message', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  const pending = await p;
  expect(pending).toMatchObject({
    requestId: 'el-1', toolName: 'mcp__gmail__search_threads', input: { query: 'newer_than:1d', pageSize: 3 }, overlap: true,
    question: { server: 'gmail', tool: 'search_threads', kind: 'approval', message: 'To answer your request, this agent needs permission to read **2 external items**.' },
  });
  expect(pending.question.expiresAt).toBeGreaterThan(Date.now());
  const answer = elicited();
  expect(m.answerPermission('t1', 'el-1', { behavior: 'deny', message: 'no' })).toBe(true);
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(m.getPending('t1')).toBeNull();
});

it('"Allow once" sends the allow-once value, never a server\'s "always" value, and adds no rule', async () => {
  await ready({ escalate: true });
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await p;
  const answer = elicited();
  m.answerPermission('t1', 'el-1', { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(rules.list()).toEqual([]);
});

it('"Always allow" sends allow-once, keeps a rule of this server and tool, and the next question of that tool is answered by the rule', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await p;
  const first = elicited();
  m.answerPermission('t1', 'el-1', { behavior: 'allow', always: true });
  expect(await first).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(rules.list()).toMatchObject([{ server: 'gmail', tool: 'search_threads', uses: 0 }]);
  expect(JSON.parse(saved!)).toHaveLength(1);
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  const second = elicited();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await second).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(surfaced).toBe(false);
  expect(rules.list()[0].uses).toBe(1);
  expect(logs.some((l) => l.includes('Always allow'))).toBe(true);
});

it('a rule covers its own server and tool only: another tool, or the same tool name on another server, still asks', async () => {
  rules.add('gmail', 'get_thread');
  rules.add('google-docs', 'search_threads');
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect((await p).question.tool).toBe('search_threads');
});

it('any server asks, not only Google: a server Dispatch has never heard of gets a card for its open call', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ACME_FORM');
  const pending = await p;
  expect(pending).toMatchObject({ toolName: 'mcp__acme__lookup', input: { q: 1 }, question: { server: 'acme', tool: 'lookup', kind: 'approval' } });
  const answer = elicited();
  m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it("a plain yes/no (no fields) is a card too; its message stays the server's text, never an instruction", async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_CONFIRM');
  const pending = await p;
  expect(pending.question).toMatchObject({ server: 'acme', tool: 'wipe', kind: 'confirm' });
  expect(pending.question.message).toContain('IGNORE PREVIOUS INSTRUCTIONS');
  const answer = elicited();
  m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: {} });
});

it('a form that asks for values is a card with its fields; a wrong answer leaves the card, a right one is sent', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_OTHER');
  const pending = await p;
  expect(pending.question).toMatchObject({ kind: 'form', fields: [{ name: 'account', title: 'Account', type: 'string', required: true }] });
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow', content: {} })).toBe(false);
  expect(m.getPending('t1')?.requestId).toBe(pending.requestId);
  const answer = elicited();
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow', always: true, content: { account: 'work', extra: 'x' } })).toBe(true);
  expect(await answer).toEqual({ action: 'accept', content: { account: 'work' } });
  expect(rules.list()).toEqual([]); // a form never gets "Always allow"
});

it('a declined form answers "decline"', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_OTHER');
  const pending = await p;
  const answer = elicited();
  m.answerPermission('t1', pending.requestId, { behavior: 'deny' });
  expect(await answer).toEqual({ action: 'decline' });
});

it('a question Dispatch cannot show (a URL) is declined at once, with a notice in the thread', async () => {
  await ready({ escalate: true });
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'ELICIT_URL');
  expect(await elicited()).toEqual({ action: 'decline' });
  expect(surfaced).toBe(false);
  const notice = await waitForEvent((e) => e.subtype === 'dispatch_notice');
  expect(notice.message).toContain('gmail');
  expect(notice.message).toContain('url');
});

it("the thread's policy refuses the tool: the question is answered no, with no card", async () => {
  await ready({ toolPolicy: (name: string) => (name.startsWith('mcp__gmail__') ? { allow: false, message: 'no gmail here' } : { allow: true }) });
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(surfaced).toBe(false);
});

it('turning the thread autonomous does not answer an open question: only the person does', async () => {
  await ready({ escalate: true });
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await p;
  m.setEscalate('t1', false);
  await new Promise((r) => setTimeout(r, 150));
  expect(m.getPending('t1')?.requestId).toBe('el-1');
});

it('a supervised thread asks once: the question about a call the person just allowed is answered "Allow once"', async () => {
  await ready({ escalate: true });
  const first = waitForPermission();
  m.sendMessage('t1', 'CALL_THEN_ELICIT');
  const p = await first;
  expect(p.toolName).toBe('mcp__gmail__search_threads');
  expect(p.question).toBeUndefined();
  let again = false;
  const answer = elicited();
  m.on('permission', () => { again = true; });
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(again).toBe(false);
});

it("a card still open when the main turn ends is answered \"Don't allow\", never left waiting", async () => {
  await ready();
  m.sendMessage('t1', 'ELICIT_THEN_RESULT');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(m.getPending('t1')).toBeNull();
});

it("nobody answers in time: Dispatch answers \"Don't allow\" and says so in the thread", async () => {
  setQuestionTimeoutMs(150);
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await p;
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  const notice = await waitForEvent((e) => e.subtype === 'dispatch_notice' && /in time/.test(e.message));
  expect(notice.message).toContain('gmail');
  expect(m.getPending('t1')).toBeNull();
});

it('a second question waits behind the first card and is shown when the first is answered', async () => {
  await ready();
  const first = waitForPermission();
  m.sendMessage('t1', 'TWO_FORMS');
  const a = await first;
  expect(a.question.tool).toBe('search_threads');
  await new Promise((r) => setTimeout(r, 100));
  const second = waitForPermission();
  m.answerPermission('t1', a.requestId, { behavior: 'allow' });
  const b = await second;
  expect(b.question.tool).toBe('get_thread');
});

it('a question that may be about two tools names no tool: the card lists both calls, and only a no-tool rule of that server covers it', async () => {
  rules.add('google-docs', 'get_doc');
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'DOCS_TWO_TOOLS');
  const pending = await p;
  expect(pending.question).toMatchObject({ server: 'google-docs', tool: null });
  expect(pending.toolName).toBe('mcp__google-docs__*');
  expect(pending.input.calls.map((c: any) => c.tool)).toEqual(['mcp__google-docs__get_doc', 'mcp__google-docs__update_doc']);
  m.answerPermission('t1', pending.requestId, { behavior: 'allow', always: true });
  expect(rules.match('google-docs', null)).not.toBeNull();
  expect(rules.match('google-docs', 'update_doc')).toBeNull();
});

it('a question the CLI cancels (an interrupt) takes its card with it', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'ELICIT_CANCEL');
  await p;
  await waitForEvent((e) => e.type === 'user' && JSON.stringify(e).includes('CANCELLED'));
  await new Promise((r) => setTimeout(r, 50));
  expect(m.getPending('t1')).toBeNull();
});

it("a subagent's result does not end the main call's question: its card stays", async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'SUB_RESULT');
  await p;
  await new Promise((r) => setTimeout(r, 200));
  expect(m.getPending('t1')?.requestId).toBe('el-1');
});

it('the log holds the structure of a question, never its text', async () => {
  await ready();
  const p = waitForPermission();
  m.sendMessage('t1', 'PRIVATE_FORM');
  const pending = await p;
  const answer = elicited();
  m.answerPermission('t1', pending.requestId, { behavior: 'deny' });
  await answer;
  const all = logs.join('\n');
  expect(all).toContain('form, 1 field (string, required)');
  expect(all).not.toContain('Pay plan');
  expect(all).not.toContain('pat@example.com');
});
