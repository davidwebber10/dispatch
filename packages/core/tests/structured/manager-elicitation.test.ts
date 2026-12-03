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
import { approvalForm, elicitationTool, formShape } from '../../src/structured/elicitation.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude-elicit.mjs');
let m: StructuredSessionManager;
let logs: string[];
beforeEach(() => {
  m = new StructuredSessionManager();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
});
afterEach(() => { m.kill('t1'); vi.restoreAllMocks(); });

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

it('a declined form is not silent: the thread shows a notice that names the server and the form, and the log has its redacted shape', async () => {
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'ELICIT_OTHER');
  expect(await elicited()).toEqual({ action: 'decline' });
  const notice = await waitForEvent((e) => e.type === 'system' && e.subtype === 'dispatch_notice');
  expect(notice.level).toBe('warning');
  expect(notice.message).toContain('gmail');
  expect(notice.message).toContain('Account');
  expect(notice.message).toMatch(/declined/i);
  const line = logs.find((l) => l.includes('declined'));
  expect(line).toContain('fields [account: string, title "Account", required]');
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

it('two calls of the tool with different inputs: a supervised thread refuses the form (no card can say which call), an autonomous one allows it', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' } });
  expect(surfaced).toBe(false);
  m.kill('t1');
  m = new StructuredSessionManager();
  spawn();
  await waitForEvent((e) => e.type === 'system');
  m.sendMessage('t1', 'PARALLEL_ELICIT');
  expect(await elicited()).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } });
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
  expect(await first).toMatchObject({ toolName: 'mcp__gmail__search_threads' });
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  expect(m.hasWaitingPermission('t1')).toBe(true);
  const second = waitForPermission();
  m.answerPermission('t1', 'el-1', { behavior: 'allow' });
  expect(await second).toMatchObject({ requestId: 'el-1-t', toolName: 'mcp__gmail__get_thread', input: { id: 'x' } });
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

it('serial calls (write tools run one after another): the allowed call A gets "Allow once" while B has not asked yet', async () => {
  spawn({ escalate: true });
  await waitForEvent((e) => e.type === 'system');
  const cardA = waitForPermission();
  m.sendMessage('t1', 'SERIAL_CALLS');
  const a = await cardA;
  const answer = elicited();
  m.answerPermission('t1', a.requestId, { behavior: 'allow' });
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

it("approvalForm reads Google Docs' file-scoped approval form, and still refuses a title that asks for more", () => {
  const field = (title: string) => ({ type: 'string', title, enum: ['ALLOW_ONCE', 'ALLOW_RESOURCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'], enumNames: ['Allow once', 'Always allow for this file', 'Always allow this tool', "Don't allow"] });
  const form = (title: string) => ({ mode: 'form', mcp_server_name: 'google-docs', requested_schema: { type: 'object', properties: { approval_choice: field(title) }, required: ['approval_choice'] } });
  // The form Google's Docs server sent on 2026-12-03 for a doc shared with others.
  expect(approvalForm(form('Allow this app to use update_doc for this file?'))).toEqual({ field: 'approval_choice', allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' });
  expect(elicitationTool(form('Allow this app to use update_doc for this file?'))).toBe('mcp__google-docs__update_doc');
  // The same scope wording for other kinds of Google item.
  for (const scope of ['for this document', 'on this file', 'for this spreadsheet', 'for this presentation', 'for this item', 'for these files'])
    expect(elicitationTool(form(`Allow this app to use update_doc ${scope}?`))).toBe('mcp__google-docs__update_doc');
  // Anything more than the file scope is a different question: declined.
  expect(approvalForm(form('Allow this app to use update_doc for this file and share it with the vendor?'))).toBeNull();
  expect(approvalForm(form('Allow this app to use update_doc for all files?'))).toBeNull();
  expect(approvalForm(form('Allow this app to use update_doc for this file forever?'))).toBeNull();
  // The subject is at most two words, as before.
  expect(approvalForm(form('Allow any app on the web to use update_doc for this file?'))).toBeNull();
});

it('formShape describes a form for the log without the data a server quotes', () => {
  const shape = formShape({
    mode: 'form',
    message: 'You are about to update the document "Pay plan 2027", with **3 private items**. See https://docs.google.com/d/abc',
    requested_schema: { type: 'object', properties: { approval_choice: { type: 'string', title: 'Allow this app to use update_doc for this file?', enum: ['ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Allow once', "Don't allow"], default: 'secret default' } }, required: ['approval_choice'] },
  });
  expect(shape).toBe('mode form, message "You are about to update the document "…", with **…**. See <link>", fields [approval_choice: string, title "Allow this app to use update_doc for this file?", enum ALLOW_ONCE|DENY_ONCE, labels Allow once|Don\'t allow, required]');
  expect(shape).not.toContain('Pay plan');
  expect(shape).not.toContain('private items');
  expect(shape).not.toContain('secret default');
  expect(formShape(null)).toBe('mode form, message "", fields []');
});
