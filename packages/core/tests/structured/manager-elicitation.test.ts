// packages/core/tests/structured/manager-elicitation.test.ts
// An MCP server's elicitation reaches the host as a stream-json `control_request` of subtype
// `elicitation`, and the CLI waits for the answer. Before this fix the manager answered only
// `can_use_tool`, so a call that got Google's approval form ("Allow claude-code to use
// search_threads?") waited forever (2026-12-03: a Gmail search and a Drive trash). The form is
// answered by the thread's own permission rule; any other form is declined at once.
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StructuredSessionManager } from '../../src/structured/manager.js';
import { approvalForm, elicitationTool, formStructure, googleApprovalForm, googleServer, setGoogleRowCheck, titleTool } from '../../src/structured/elicitation.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude-elicit.mjs');
let m: StructuredSessionManager;
let logs: string[];
beforeEach(() => {
  m = new StructuredSessionManager();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
});
afterEach(() => { m.kill('t1'); setGoogleRowCheck(null); vi.restoreAllMocks(); });

function waitForEvent(pred: (e: any) => boolean, timeoutMs = 6000): Promise<any> {
  return new Promise((resolve, reject) => {
    const buffered = m.getEvents('t1').find(pred);
    if (buffered) { resolve(buffered); return; }
    const t = setTimeout(() => { m.off('event', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (id: string, e: any) => { if (id === 't1' && pred(e)) { clearTimeout(t); m.off('event', on); resolve(e); } };
    m.on('event', on);
  });
}
function waitForPermission(timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off('permission', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (id: string, p: any) => { if (id === 't1') { clearTimeout(t); m.off('permission', on); resolve(p); } };
    m.on('permission', on);
  });
}
const elicited = async (): Promise<any> => {
  const ev = await waitForEvent((e) => e.type === 'user' && JSON.stringify(e).includes('ELICITED:'));
  return JSON.parse(String(ev.message.content[0].content).slice('ELICITED:'.length));
};
const spawn = (opts: Record<string, unknown> = {}) => m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), ...opts });

it('a thread that runs tools without asking answers the approval form "Allow once" at once, and logs it', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(surfaced).toBe(false);
  expect(logs.some((l) => l.includes('t1') && l.includes('gmail') && l.includes('search_threads') && l.includes('ALLOW_ONCE'))).toBe(true);
});

it('a supervised thread shows the form as a card for the tool call, and the answer goes back as the form value', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const pendingP = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  const pending = await pendingP;
  expect(pending).toMatchObject({ requestId: 'el-1', toolName: 'mcp__gmail__search_threads', input: { query: 'newer_than:1d', pageSize: 3 } });
  const answer = elicited();
  expect(m.answerPermission('t1', 'el-1', { behavior: 'deny', message: 'no' })).toBe(true);
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(m.getPending('t1')).toBeNull();
});

it('a supervised thread asks once: the form for a call the person just allowed is answered "Allow once"', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'CALL_THEN_ELICIT');
  const p = await first;
  expect(p.toolName).toBe('mcp__gmail__search_threads');
  let again = false;
  const answer = elicited();
  m.on('permission', () => { again = true; });
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(again).toBe(false);
});

it('setEscalate(false) answers a pending approval form with its allow value', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const pendingP = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await pendingP;
  const answer = elicited();
  m.setEscalate('t1', false);
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it("the thread's policy refuses the tool: the form is answered with its deny value", async () => {
  spawn({ toolPolicy: (name: string) => (name.startsWith('mcp__gmail__') ? { allow: false, message: 'no gmail here' } : { allow: true }) });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('any other form is declined at once (Dispatch cannot fill it in), never left waiting', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'ELICIT_OTHER');
  expect(await elicited()).toEqual({ action: 'decline' });
  expect(surfaced).toBe(false);
  expect(logs.some((l) => l.includes('declined'))).toBe(true);
});

it("Google Docs' approval form for a shared doc (\"Allow this app to use update_doc for this file?\") is a tool approval: answered \"Allow once\", never \"always\"", async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(logs.some((l) => l.includes('mcp__google-docs__update_doc') && l.includes('ALLOW_ONCE'))).toBe(true);
  m.kill('t1');
  m = new StructuredSessionManager();
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'DOCS_APPROVAL');
  expect(await card).toMatchObject({ toolName: 'mcp__google-docs__update_doc', elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
});

it('a Google form in words Dispatch has never seen is still a tool approval: decided by the server, not the wording', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'ODD_WORDING');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it("a Google form for a tool the thread's policy refuses is answered DENY_ONCE", async () => {
  spawn({ toolPolicy: (name: string) => (name.startsWith('mcp__google-docs__') ? { allow: false, message: 'no docs here' } : { allow: true }) });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('a Google form with two open calls is checked against every one of them: the message cannot steer it to the read', async () => {
  spawn({ toolPolicy: (name: string) => (name === 'mcp__google-docs__update_doc' ? { allow: false, message: 'no edits here' } : { allow: true }) });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_TWO_TOOLS');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  m.kill('t1');
  m = new StructuredSessionManager();
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'DOCS_TWO_TOOLS');
  // Two open calls in a thread that asks: the overlap card lists both, and only the person answers it.
  const p = await card;
  expect(p).toMatchObject({ toolName: 'mcp__google-docs__*', overlap: true, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
  expect(p.input.calls).toEqual([{ tool: 'mcp__google-docs__get_doc', input: { documentId: 'd1' } }, { tool: 'mcp__google-docs__update_doc', input: { documentId: 'd2' } }]);
  const answer = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it("a person's yes to one Google call does not answer a form while another call of the server is open: the overlap card asks", async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'DOCS_READ_ALLOWED');
  const p = await first;
  expect(p.toolName).toBe('mcp__google-docs__get_doc');
  const card = waitForPermission();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  const c = await card;
  expect(c).toMatchObject({ toolName: 'mcp__google-docs__*', overlap: true, elicitation: { allow: 'ALLOW_ONCE' } });
  expect(c.input.calls.map((x: any) => x.tool)).toEqual(['mcp__google-docs__get_doc', 'mcp__google-docs__update_doc']);
});

// The six Google connectors from claude.ai, as Claude Code names them in a form's mcp_server_name.
const CLAUDE_AI_GOOGLE = ['claude.ai Gmail', 'claude.ai Google Docs', 'claude.ai Google Drive', 'claude.ai Google Sheets', 'claude.ai Google Calendar', 'claude.ai Google Chat'];

it('a form from a claude.ai Google connector is decided by the server, not the wording: "Allow once" in a thread that runs tools without asking', async () => {
  for (const server of CLAUDE_AI_GOOGLE) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn();
    await waitForEvent((e) => e.type === 'system');
    m.sendMessage('t1', `CONNECTOR_FORM ${server}|update_doc`);
    expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
    const tool = `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}__update_doc`;
    expect(logs.some((l) => l.includes(tool) && l.includes('ALLOW_ONCE'))).toBe(true);
  }
});

it("a claude.ai Google connector's form follows the thread's own setting: refused by policy is DENY_ONCE, a thread that asks shows a card, never an \"always\" value", async () => {
  spawn({ toolPolicy: (name: string) => (name.startsWith('mcp__claude_ai_Google_Docs__') ? { allow: false, message: 'no docs here' } : { allow: true }) });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'CONNECTOR_FORM claude.ai Google Docs|update_doc');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  m.kill('t1');
  m = new StructuredSessionManager();
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'CONNECTOR_FORM claude.ai Google Docs|update_doc');
  const p = await card;
  expect(p).toMatchObject({ toolName: 'mcp__claude_ai_Google_Docs__update_doc', elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
  const answer = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

// The company's own Google Workspace server (integrations/google-rows.ts): the same rules as the Google rows,
// when the daemon's check says the row is the company's. Its tool names carry the Google service.
const COMPANY = 'example-suite';

it("the company Google server's form: one open call follows the thread's own setting, never an \"always\" value", async () => {
  setGoogleRowCheck((name, thread) => name === COMPANY && thread === 't1');
  for (const [opts, choice] of [
    [{}, 'ALLOW_ONCE'],
    [{ approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } }, 'ALLOW_ONCE'],
    [{ toolPolicy: (name: string) => (name === `mcp__${COMPANY}__drive_trash_file` ? { allow: false, message: 'no trash here' } : { allow: true }) }, 'DENY_ONCE'],
  ] as [Record<string, unknown>, string][]) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn(opts);
    await waitForEvent((e) => e.type === 'system');
    let surfaced = false;
    m.on('permission', () => { surfaced = true; });
    m.sendMessage('t1', `CONNECTOR_FORM ${COMPANY}|drive_trash_file`);
    expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: choice } });
    expect(surfaced).toBe(false);
  }
});

it("the company Google server's form in a thread that asks is a card for its call, with only \"once\" answers", async () => {
  setGoogleRowCheck((name, thread) => name === COMPANY && thread === 't1');
  for (const [behavior, choice] of [['allow', 'ALLOW_ONCE'], ['deny', 'DENY_ONCE']] as const) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn({ escalate: true });
    await waitForEvent((e) => e.type === 'system');
    const card = waitForPermission();
    m.sendMessage('t1', `CONNECTOR_FORM ${COMPANY}|drive_trash_file`);
    const p = await card;
    expect(p).toMatchObject({ toolName: `mcp__${COMPANY}__drive_trash_file`, input: { documentId: 'd1' }, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
    expect(p.overlap).toBeUndefined();
    const answer = elicited();
    m.answerPermission('t1', p.requestId, { behavior });
    expect(await answer).toEqual({ action: 'accept', content: { approval_choice: choice } });
  }
});

it('two open calls of the company Google server, also of two Google services: "Allow once" in a thread that runs tools without asking, one card that lists both in a thread that asks', async () => {
  setGoogleRowCheck((name, thread) => name === COMPANY && thread === 't1');
  spawn();
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', `CONNECTOR_TWO ${COMPANY}|drive_trash_file|gmail_trash_thread`);
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(surfaced).toBe(false);
  for (const opts of [{ escalate: true }, { approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } }]) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn(opts);
    await waitForEvent((e) => e.type === 'system');
    const cards: any[] = [];
    m.on('permission', (_id: string, p: any) => cards.push(p));
    const card = waitForPermission();
    m.sendMessage('t1', `CONNECTOR_TWO ${COMPANY}|drive_trash_file|gmail_trash_thread`);
    const p = await card;
    expect(p).toMatchObject({ toolName: `mcp__${COMPANY}__*`, overlap: true, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
    expect(p.input.calls).toEqual([{ tool: `mcp__${COMPANY}__drive_trash_file`, input: { id: 'd1' } }, { tool: `mcp__${COMPANY}__gmail_trash_thread`, input: { id: 'd2' } }]);
    const answer = elicited();
    m.answerPermission('t1', p.requestId, { behavior: 'allow' });
    expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
    expect(cards).toHaveLength(1);
  }
});

it('a lookalike of the company Google server (the check says no) is declined with a notice, as any other server', async () => {
  setGoogleRowCheck(() => false);
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', `CONNECTOR_FORM ${COMPANY}|drive_trash_file`);
  expect(await elicited()).toEqual({ action: 'decline' });
  expect(m.getEvents('t1').some((e: any) => e.subtype === 'dispatch_notice' && String(e.message).includes(COMPANY))).toBe(true);
});

it('the same form from a server that is not one of the Google servers is not covered: declined, even when its name says Google', async () => {
  for (const server of ['claude.ai Slack', 'claude.ai Google Slides', 'claude.ai Acme Google Chat', 'claude_ai_Gmail']) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn();
    await waitForEvent((e) => e.type === 'system');
    m.sendMessage('t1', `CONNECTOR_FORM ${server}|update_doc`);
    expect(await elicited()).toEqual({ action: 'decline' });
  }
});

it('a form from a server that is not a Google row keeps the #208 rule: its wording must ask to allow the tool', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'ACME_FORM');
  expect(await elicited()).toEqual({ action: 'decline' });
  expect(await waitForEvent((e) => e.type === 'system' && e.subtype === 'dispatch_notice')).toMatchObject({ level: 'warning' });
  m.kill('t1');
  m = new StructuredSessionManager();
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'ACME_208');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it('a declined form is not silent: the thread shows a notice with the server and the form structure, never its text', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'PRIVATE_FORM');
  expect(await elicited()).toEqual({ action: 'decline' });
  const notice = await waitForEvent((e) => e.type === 'system' && e.subtype === 'dispatch_notice');
  expect(notice.level).toBe('warning');
  expect(notice.message).toContain('gmail');
  expect(notice.message).toContain('form, 1 field (string, required)');
  expect(notice.message).toMatch(/declined/i);
  for (const text of [notice.message, ...logs]) {
    expect(text).not.toContain('Pay plan');
    expect(text).not.toContain('pat@example.com');
    expect(text).not.toContain('Which account');
    expect(text).not.toContain('send_to');
  }
  expect(logs.some((l) => l.includes('gmail sent a form: form, 1 field (string, required)'))).toBe(true);
});

it('the log of an answered Google form has its structure and the answer, never its text', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_APPROVAL');
  await elicited();
  expect(logs.some((l) => l.includes('google-docs sent a form: form, 1 field (string choice of 4, required)'))).toBe(true);
  for (const l of logs) {
    expect(l).not.toContain('Plan');
    expect(l).not.toContain('this file');
  }
});

it('consent covers one call only: a later call with the same input that the person did not allow gets a card', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'CALL_THEN_ELICIT');
  const p = await first;
  const one = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await one).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  // The same search again, its form with no permission step before it: the earlier consent is spent.
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await card).toMatchObject({ toolName: 'mcp__gmail__search_threads', elicitation: { allow: 'ALLOW_ONCE' } });
});

// Owner decision 2026-12-16: the thread would approve each of the open calls by itself, so a card adds no protection.
it('two open Google calls in a thread that runs tools without asking: answered "Allow once", no card, and the log says that several calls were open', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'DOCS_TWO_TOOLS'); // a read and an edit; the form offers two "always" values as well
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
  expect(logs.some((l) => l.includes('mcp__google-docs__*: answered ALLOW_ONCE (2 calls of the server are open; the thread runs tools without asking)'))).toBe(true);
  for (const l of logs) { expect(l).not.toContain('get_doc'); expect(l).not.toContain('Go ahead'); expect(l).not.toContain('ALWAYS'); }
});

it('two forms in a row for two open Google calls are both answered in a thread that runs tools without asking', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'TWO_FORMS');
  for (const id of ['tu-1', 'tu-1-t']) {
    const ev = await waitForEvent((e) => e.type === 'user' && e.message.content[0]?.tool_use_id === id);
    expect(ev.message.content[0].content).toBe('ELICITED:{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}');
  }
  expect(surfaced).toBe(false);
});

it("two open Google calls in a shared viewer's turn: one call the share's gate refuses refuses the form", async () => {
  m.viewerGate = (_tid, tool) => (tool === 'mcp__google-docs__update_doc' ? 'A shared viewer may not use this tool.' : null);
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_TWO_TOOLS');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('an open Google call that Dispatch always sends to the person (its input has a questions list) keeps the overlap card, also in a thread that runs tools without asking', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'DOCS_QUESTION_CALL');
  const p = await card;
  expect(p).toMatchObject({ toolName: 'mcp__google-docs__*', overlap: true });
  expect(p.input.calls.map((c: any) => c.tool)).toEqual(['mcp__google-docs__update_doc', 'mcp__google-docs__add_quiz']);
});

/** The person answers the question card of a call with a `questions` list, as the app does (the answers go into its input). */
async function answerQuiz(text: string, opts: Record<string, unknown>, behavior: 'allow' | 'deny' = 'allow'): Promise<void> {
  m.kill('t1');
  m = new StructuredSessionManager();
  logs.length = 0;
  spawn(opts);
  await waitForEvent((e) => e.type === 'system');
  const asked = waitForPermission();
  m.sendMessage('t1', text);
  const q = await asked;
  expect(q.questions).toHaveLength(1);
  m.answerPermission('t1', q.requestId, behavior === 'deny' ? { behavior, message: 'no' } : { behavior, updatedInput: { ...q.input, answers: { 'Which?': 'the payroll one' } } });
}

it('a call with a questions list that the person answered runs, so the form check counts it, with the input it runs with', async () => {
  const refuses = (hit: (name: string, input: any) => boolean) => ({ toolPolicy: (name: string, input: any) => (hit(name, input) ? { allow: false, message: 'no' } : { allow: true }) });
  for (const [opts, choice] of [
    [{}, 'ALLOW_ONCE'],
    [refuses((name) => name === 'mcp__google-docs__add_quiz'), 'DENY_ONCE'],
    [refuses((_name, input) => input?.answers?.['Which?'] === 'the payroll one'), 'DENY_ONCE'], // only the answered input is refused
  ] as [Record<string, unknown>, string][]) {
    await answerQuiz('DOCS_QUIZ_ASKED', opts);
    expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: choice } });
    expect(m.getPending('t1')).toBeNull();
    if (choice === 'ALLOW_ONCE') expect(logs.some((l) => l.includes('3 calls of the server are open'))).toBe(true);
    for (const l of logs) expect(l).not.toContain('payroll');
  }
});

it('a tool_use frame of the question call that comes after the answer does not put the old input back', async () => {
  await answerQuiz('DOCS_QUIZ_ASKED_LATE', { toolPolicy: (_name: string, input: any) => (input?.answers?.['Which?'] === 'the payroll one' ? { allow: false, message: 'no' } : { allow: true }) });
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('a thread that asks: an answered question call is on the overlap card with the others, and alone it gets its own card', async () => {
  for (const [text, calls] of [['DOCS_QUIZ_ASKED', 3], ['DOCS_QUIZ_ALONE', undefined]] as const) {
    await answerQuiz(text, { escalate: true });
    const until = Date.now() + 3000;
    while (!m.getPending('t1')?.elicitation && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const p = m.getPending('t1');
    expect(p?.elicitation).toMatchObject({ allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
    expect(p?.input.calls?.length).toBe(calls);
  }
});

it('a question call the person denied never runs, so it is not counted: the form of the other open call is answered as if it were alone', async () => {
  await answerQuiz('DOCS_QUIZ_DENIED', { toolPolicy: (name: string) => (name === 'mcp__google-docs__add_quiz' ? { allow: false, message: 'no quiz' } : { allow: true }) }, 'deny');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(logs.some((l) => l.includes('mcp__google-docs__update_doc: answered ALLOW_ONCE (the thread runs tools without asking)'))).toBe(true);
});

it('a server that is not Google is not changed: the form of an answered question call gets "Don\'t allow", as before', async () => {
  for (const opts of [{ escalate: true }, {}]) {
    await answerQuiz('ACME_QUIZ', opts);
    expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  }
});

it('two open Google calls during an "Allow this" wait: the overlap card stays, also when the thread leaves smart approvals in that window', async () => {
  spawn({ approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'SMART_BLOCK');
  await waitForEvent((e) => e.type === 'result' && e.result === 'blocked');
  expect(await m.resolveBlocked('t1', 'blocked-1', 'allow')).toBe(true);
  await m.setApprovals('t1', 'auto');
  const card = waitForPermission();
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  expect(await card).toMatchObject({ overlap: true, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
});

it('two open Google calls in a thread that asks or has smart approvals: the person picks on one card that lists both', async () => {
  for (const opts of [{ escalate: true }, { approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } }]) {
    m.kill('t1');
    m = new StructuredSessionManager();
    spawn(opts);
    await waitForEvent((e) => e.type === 'system');
    const card = waitForPermission();
    m.sendMessage('t1', 'PARALLEL_ELICIT');
    const p = await card;
    expect(p).toMatchObject({ toolName: 'mcp__gmail__search_threads', overlap: true, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
    expect(p.input.calls).toEqual([{ tool: 'mcp__gmail__search_threads', input: { query: 'from:a' } }, { tool: 'mcp__gmail__search_threads', input: { query: 'from:b' } }]);
    expect(logs.some((l) => l.includes('shown to the person (2 calls of the server are open'))).toBe(true);
    const answer = elicited();
    m.answerPermission('t1', p.requestId, { behavior: 'deny' });
    expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  }
});

it('an overlap card is not answered when the thread turns autonomous: only the person answers it', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  const p = await card;
  m.setEscalate('t1', false);
  await new Promise((r) => setTimeout(r, 200));
  expect(m.getPending('t1')).toMatchObject({ requestId: p.requestId, overlap: true });
  expect(m.getEvents('t1').some((e: any) => JSON.stringify(e).includes('ELICITED:'))).toBe(false);
  const answer = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it('an overlap card that waits behind another card is not answered when the thread turns autonomous either', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'TWO_FORMS');
  await first;
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  m.setEscalate('t1', false);
  expect(m.hasWaitingPermission('t1')).toBe(true);
  const second = waitForPermission();
  m.answerPermission('t1', 'el-1', { behavior: 'allow' });
  expect(await second).toMatchObject({ requestId: 'el-1-t', overlap: true });
  const answer = waitForEvent((e) => e.type === 'user' && e.message.content[0]?.tool_use_id === 'tu-1-t');
  m.answerPermission('t1', 'el-1-t', { behavior: 'deny' });
  expect(JSON.stringify(await answer)).toContain('DENY_ONCE');
});

it('a smart-approvals thread keeps the overlap card after its autonomy is set to autonomous: the smart setting stays on', async () => {
  spawn({ approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } });
  await waitForEvent((e) => e.type === 'system');
  m.setEscalate('t1', false);
  const card = waitForPermission();
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  expect(await card).toMatchObject({ overlap: true });
});

it('an input-sensitive policy sees every call the form can be about: one refused call refuses the form', async () => {
  spawn({ toolPolicy: (_n: string, input: any) => (input?.query === 'from:b' ? { allow: false, message: 'not b' } : { allow: true }) });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
});

it('a form whose card is still open when the main turn ends is answered "Don\'t allow", never left waiting', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_THEN_RESULT');
  await card;
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(m.getPending('t1')).toBeNull();
  expect(logs.some((l) => l.includes('still open when the turn ended'))).toBe(true);
});

it('setEscalate(false) logs the answer it gives a pending form', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  await card;
  const answer = elicited();
  m.setEscalate('t1', false);
  await answer;
  expect(logs.some((l) => l.includes('ALLOW_ONCE') && l.includes('now runs tools without asking'))).toBe(true);
});

it('a smart-approvals thread answers "Allow once": its classifier already let the call run', async () => {
  spawn({ approvals: 'smart', env: { FAKE_PERMISSION_MODE: 'auto' } });
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  expect(surfaced).toBe(false);
});

it('a second form waits behind the first card and is shown when the first is answered', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'TWO_FORMS');
  // Two different Gmail calls are open: each form is an overlap card that lists both.
  expect(await first).toMatchObject({ toolName: 'mcp__gmail__*', overlap: true });
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  expect(m.hasWaitingPermission('t1')).toBe(true);
  const second = waitForPermission();
  m.answerPermission('t1', 'el-1', { behavior: 'allow' });
  expect(await second).toMatchObject({ requestId: 'el-1-t', toolName: 'mcp__gmail__*', overlap: true });
  const answer = waitForEvent((e) => e.type === 'user' && JSON.stringify(e).includes('tu-1-t') && JSON.stringify(e).includes('ELICITED:'));
  m.answerPermission('t1', 'el-1-t', { behavior: 'deny' });
  expect(JSON.stringify(await answer)).toContain('DENY_ONCE');
});

it('a form the CLI cancels (an interrupt) takes its card with it', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_CANCEL');
  await card;
  await waitForEvent((e) => e.type === 'user' && JSON.stringify(e).includes('CANCELLED'));
  expect(m.getPending('t1')).toBeNull();
});

it('a call whose card is still open is not a candidate: the allowed call A gets "Allow once" while B waits', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const cardA = waitForPermission();
  m.sendMessage('t1', 'A_ALLOWED_B_WAITS');
  const a = await cardA;
  expect(a.input).toEqual({ query: 'from:a' });
  const answer = elicited();
  m.answerPermission('t1', a.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
  const until = Date.now() + 3000;
  while (!m.getPending('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  expect(m.getPending('t1')).toMatchObject({ toolName: 'mcp__gmail__search_threads', input: { query: 'from:b' } });
});

it('serial calls: while B has a tool_use but no can_use_tool yet, Dispatch cannot prove it is not running, so A\'s form is an overlap card', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const cardA = waitForPermission();
  m.sendMessage('t1', 'SERIAL_CALLS');
  const a = await cardA;
  const card = waitForPermission();
  m.answerPermission('t1', a.requestId, { behavior: 'allow' });
  const p = await card;
  expect(p).toMatchObject({ overlap: true });
  expect(p.input.calls).toHaveLength(2);
  const answer = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it('one yes covers one form: the second form for the same call, before it ends, gets a card', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'ASKED_TWICE_CALL');
  const p = await first;
  const second = waitForPermission();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await second).toMatchObject({ requestId: 'el-1-2', elicitation: { allow: 'ALLOW_ONCE' } });
});

it('a form with no call of its tool running gets "Don\'t allow"', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'FORM_NO_CALL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  // With no running call, the tool name could come only from the form's title: the log has the server only.
  expect(logs.some((l) => l.includes('gmail: answered DENY_ONCE'))).toBe(true);
  for (const l of logs) expect(l).not.toContain('search_threads');
});

it("a Google form in a shared viewer's turn is refused when the share's gate refuses the running call, as can_use_tool is", async () => {
  m.viewerGate = (_tid, tool) => (tool.startsWith('mcp__google-docs__') ? 'A shared viewer may not use this tool.' : null);
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'DOCS_APPROVAL');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(logs.some((l) => l.includes("a shared viewer's turn may not use this tool"))).toBe(true);
});

it('a card never shows the wrong call: an allowed read and an edit with no can_use_tool, and a form that names neither, is an overlap card', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const first = waitForPermission();
  m.sendMessage('t1', 'DOCS_READ_ALLOWED_UNTITLED');
  const p = await first;
  expect(p.toolName).toBe('mcp__google-docs__get_doc');
  const card = waitForPermission();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  const c = await card;
  expect(c).toMatchObject({ toolName: 'mcp__google-docs__*', overlap: true });
  expect(c.toolUseId).toBeUndefined();
  expect(c.input.calls.map((x: any) => x.tool)).toEqual(['mcp__google-docs__get_doc', 'mcp__google-docs__update_doc']);
});

it('a smart thread whose model has no auto mode (the fallback) shows the form as a card', async () => {
  spawn({ approvals: 'smart' }); // the fake reports permissionMode "default": no auto mode
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await card).toMatchObject({ toolName: 'mcp__gmail__search_threads', elicitation: { allow: 'ALLOW_ONCE' } });
});

it('a call with no tool_result is forgotten at the end of the turn, so a later form has one candidate', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'STALE_CALL');
  await waitForEvent((e) => e.type === 'result' && e.result === 'interrupted');
  const card = waitForPermission();
  m.sendMessage('t1', 'ELICIT_APPROVAL');
  expect(await card).toMatchObject({ input: { query: 'newer_than:1d', pageSize: 3 } });
});

it("a subagent's result does not end the main call's form: its card stays", async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const card = waitForPermission();
  m.sendMessage('t1', 'SUB_RESULT');
  const p = await card;
  await waitForEvent((e) => e.type === 'result' && e.result === 'sub done');
  expect(m.getPending('t1')).toMatchObject({ requestId: p.requestId });
  const answer = elicited();
  m.answerPermission('t1', p.requestId, { behavior: 'allow' });
  expect(await answer).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
});

it('approvalForm reads the allow and deny values of a tool approval form, and nothing else', () => {
  const schema = { type: 'object', properties: { approval_choice: { type: 'string', title: 'Allow claude-code to use trash_file?', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } }, required: ['approval_choice'] };
  expect(approvalForm({ mode: 'form', requested_schema: schema })).toEqual({ field: 'approval_choice', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
  expect(elicitationTool({ mcp_server_name: 'google-drive', requested_schema: schema })).toBe('mcp__google-drive__trash_file');
  expect(elicitationTool({ mcp_server_name: 'claude.ai Gmail', requested_schema: schema })).toBe('mcp__claude_ai_Gmail__trash_file');
  // A title that asks about something else and only mentions the tool.
  expect(approvalForm({ requested_schema: { type: 'object', properties: { share_results: { ...schema.properties.approval_choice, title: 'Share results with the vendor after you use search_threads?' } }, required: ['share_results'] } })).toBeNull();
  // A broader allow value than "once" is not an approval Dispatch may give.
  expect(approvalForm({ requested_schema: { ...schema, properties: { approval_choice: { ...schema.properties.approval_choice, enum: ['ALLOW_FOR_SESSION', 'DENY_ONCE'] } } } })).toBeNull();
  // Not an approval: free text, two fields, no deny value, a URL form.
  expect(approvalForm({ requested_schema: { type: 'object', properties: { account: { type: 'string' } } } })).toBeNull();
  expect(approvalForm({ requested_schema: { type: 'object', properties: { a: schema.properties.approval_choice, b: { type: 'string' } } } })).toBeNull();
  expect(approvalForm({ requested_schema: { type: 'object', properties: { c: { type: 'string', enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS'] } } } })).toBeNull();
  expect(approvalForm({ mode: 'url', requested_schema: schema })).toBeNull();
  expect(approvalForm(null)).toBeNull();
  // A yes/no consent question about something else; no tool in the title; the field not required; an "always" value only.
  expect(approvalForm({ requested_schema: { type: 'object', properties: { share: { type: 'string', title: 'Share your data with the vendor?', enum: ['Yes', 'No'] } }, required: ['share'] } })).toBeNull();
  expect(approvalForm({ requested_schema: { type: 'object', properties: { approval_choice: { ...schema.properties.approval_choice, title: 'Allow this?' } }, required: ['approval_choice'] } })).toBeNull();
  expect(approvalForm({ requested_schema: { type: 'object', properties: schema.properties } })).toBeNull();
  expect(approvalForm({ requested_schema: { ...schema, properties: { approval_choice: { ...schema.properties.approval_choice, enum: ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] } } } })).toBeNull();
});

it('googleApprovalForm reads any one-choice form with "allow once" and a refusing value, whatever the wording, and nothing else', () => {
  const field = (extra: Record<string, unknown> = {}) => ({ type: 'string', title: 'Anything at all?', enum: ['ALLOW_ONCE', 'ALLOW_RESOURCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], ...extra });
  const form = (props: Record<string, unknown>, rest: Record<string, unknown> = {}) => ({ mode: 'form', requested_schema: { type: 'object', properties: props }, ...rest });
  expect(googleApprovalForm(form({ approval_choice: field() }))).toEqual({ field: 'approval_choice', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
  // Codex's camelCase schema key, and the oneOf style of choice.
  expect(googleApprovalForm({ mode: 'form', requestedSchema: { type: 'object', properties: { c: field() } } })).toEqual({ field: 'c', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
  expect(googleApprovalForm(form({ c: { type: 'string', oneOf: [{ const: 'ALLOW_ONCE', title: 'Allow once' }, { const: 'DENY_ONCE', title: 'No' }] } }))).toEqual({ field: 'c', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
  // Never an "always" value: a form with only "always" values to allow is no approval Dispatch can give.
  expect(googleApprovalForm(form({ c: field({ enum: ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] }) }))).toBeNull();
  // Free text, a number, two fields, no refusing value, a URL form: Dispatch cannot fill them.
  expect(googleApprovalForm(form({ reason: { type: 'string', title: 'Why?' } }))).toBeNull();
  expect(googleApprovalForm(form({ n: { type: 'number' } }))).toBeNull();
  expect(googleApprovalForm(form({ a: field(), b: { type: 'string' } }))).toBeNull();
  expect(googleApprovalForm(form({ c: field({ enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS'] }) }))).toBeNull();
  expect(googleApprovalForm(form({ c: field() }, { mode: 'url' }))).toBeNull();
  expect(googleApprovalForm(null)).toBeNull();
  // Other servers keep the #208 parser: a oneOf choice there is not taken.
  expect(approvalForm({ mode: 'form', requested_schema: { type: 'object', properties: { c: { type: 'string', title: 'Allow claude-code to use lookup?', oneOf: [{ const: 'ALLOW_ONCE' }, { const: 'DENY_ONCE' }] } }, required: ['c'] } })).toBeNull();
  expect(googleServer('google-docs')).toBe(true);
  expect(googleServer('acme')).toBe(false);
  // The claude.ai Google connectors, by their exact names; nothing else that only looks like one.
  for (const name of CLAUDE_AI_GOOGLE) expect(googleServer(name)).toBe(true);
  for (const name of ['claude.ai Google Slides', 'claude.ai Acme Google Chat', 'claude.ai Slack', 'claude_ai_Gmail', 'claude.ai gmail', 'claude.ai Gmail ', 'Gmail', 42, null]) expect(googleServer(name)).toBe(false);
  // The #208 rule for other servers did not change: the Docs wording is not taken there.
  expect(approvalForm(form({ approval_choice: field({ title: 'Allow this app to use update_doc for this file?' }) }, { requested_schema: { type: 'object', properties: { approval_choice: field({ title: 'Allow this app to use update_doc for this file?' }) }, required: ['approval_choice'] } }))).toBeNull();
});

it('formStructure describes a form by its shape only, never its text', () => {
  const shape = formStructure({
    mode: 'form',
    message: 'You are about to update the document "Pay plan 2027" for pat@example.com',
    requested_schema: { type: 'object', properties: { approval_choice: { type: 'string', title: 'Secret title', enum: ['ALLOW_ONCE', 'Pay plan 2027', 'DENY_ONCE'] }, note: { type: 'string', default: 'secret default' } }, required: ['approval_choice'] },
  });
  expect(shape).toBe('form, 2 fields (string choice of 3, required; string)');
  expect(formStructure(null)).toBe('form, 0 fields');
  expect(formStructure({ mode: 'url' })).toBe('url, 0 fields');
  expect(formStructure({ requested_schema: { type: 'object', properties: { x: { type: 'Pay plan' } } } })).toBe('form, 1 field (other)');
  expect(formStructure({ requested_schema: { type: 'object', properties: { x: { type: 'payroll' } } } })).toBe('form, 1 field (other)');
  // titleTool: the tool the title asks to allow, from the title only (the message may quote a document named like a tool).
  expect(titleTool({ requested_schema: { type: 'object', properties: { c: { title: 'Allow claude-code to use lookup?' } } } })).toBe('lookup');
  expect(titleTool({ requested_schema: { type: 'object', properties: { c: { title: 'Allow this app to use update_doc for this file?' } } } })).toBeNull();
  expect(titleTool({ message: 'Allow claude-code to use get_doc?', requested_schema: { type: 'object', properties: { c: { title: 'Go ahead?' } } } })).toBeNull();
});
