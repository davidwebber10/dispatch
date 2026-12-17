// packages/core/src/structured/codex-manager.policy.test.ts
//
// Task 5: the Codex manager must actually CONSULT `toolPolicy` in `handleApproval`, same
// semantics as the Claude manager's can_use_tool deny path (see manager.ts) — a deny answers
// the approval in-turn, on the same request, and NEVER creates a pending / involves the human.
// Reuses the fake `codex app-server` test harness from tests/structured/codex-manager.test.ts
// (extended with `exec <cmd>` / `ask ...` triggers for commandExecution + requestUserInput
// approvals) so these tests drive the manager through its real public surface, not internals.
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CodexStructuredSessionManager } from './codex-manager.js';
import { setQuestionTimeoutMs } from './elicitation.js';
import { QuestionRules, setQuestionRules } from './question-rules.js';
import { makeCoordinatorPolicy, coordinatorMemoryDirFor } from '../overseer/coordinator-policy.js';

const fake = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', 'tests', 'structured', 'fake-codex-app-server.mjs',
);
const spawnFake = (m: CodexStructuredSessionManager, id: string, opts: any = {}) =>
  m.spawn(id, { command: process.execPath, args: [fake], workDir: process.cwd(), ...opts });

function waitForEvent(m: CodexStructuredSessionManager, id: string, pred: (e: any) => boolean, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    const buffered = m.getEvents(id).find(pred);
    if (buffered) { resolve(buffered); return; }
    const t = setTimeout(() => { m.off('event', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (eid: string, e: any) => { if (eid === id && pred(e)) { clearTimeout(t); m.off('event', on); resolve(e); } };
    m.on('event', on);
  });
}

function waitForManagerEvent(m: CodexStructuredSessionManager, event: string, id: string, timeoutMs = 5000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off(event, on); reject(new Error(`timeout waiting for '${event}'`)); }, timeoutMs);
    const on = (eid: string, ...rest: any[]) => { if (eid === id) { clearTimeout(t); m.off(event, on); resolve(rest); } };
    m.on(event, on);
  });
}

/** Denies any Bash command containing "git push" (post-adaptForPolicy shape: Bash/{command}). */
const denyGitPush = (toolName: string, input: unknown) => {
  const command = (input as any)?.command;
  if (toolName === 'Bash' && typeof command === 'string' && command.includes('git push')) {
    return { allow: false as const, message: 'ground rule: no git push without a human' };
  }
  return { allow: true as const };
};

/** A fresh CODEX_FAKE_LOG file path per test, so the fake app-server's request/response log
 *  (see fake-codex-app-server.mjs's logRequest/logResponse) can be read back and asserted on —
 *  the only way to see the actual WIRE response the manager sent for an approval, as opposed to
 *  the manager's own in-process events (Fix 2: a deny→allow regression at the response would
 *  pass every other assertion in this file). */
function makeFakeLogPath(): string {
  return path.join(os.tmpdir(), `codex-fake-log-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ndjson`);
}
function readFakeLog(logPath: string): Array<{ method?: string; response?: string; result?: unknown }> {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
/** Poll for a log entry rather than reading once: the fake app-server is a SEPARATE process, so
 *  its `fs.appendFileSync` for a response only happens after it has read the manager's write off
 *  the pipe — strictly later than the manager's own in-process 'event' emit the test awaited
 *  above. Reading the file exactly once right after that in-process event is a real race (seen
 *  flaking under full-suite load), not a hypothetical one. */
async function waitForLogEntry(logPath: string, pred: (e: any) => boolean, timeoutMs = 5000): Promise<any> {
  const start = Date.now();
  for (;;) {
    const found = readFakeLog(logPath).find(pred);
    if (found) return found;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for a fake-log entry in ${logPath}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

let m: CodexStructuredSessionManager;
beforeEach(() => { m = new CodexStructuredSessionManager(); });
afterEach(() => { m.killAll(); });

it('a toolPolicy denying "git push" declines a commandExecution approval, in-turn, with no pending/permission emit', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: denyGitPush, env: { CODEX_FAKE_LOG: logPath } }); // escalate defaults false
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  m.sendMessage('t1', 'exec git push');

  // The synthetic tool_result carrying the deny message lands in the ring (the coordinator's
  // only way to see WHY, since Codex's own decline envelope carries no message field).
  const denyResult = await waitForEvent(
    m, 't1',
    (e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].is_error === true,
  );
  expect(denyResult.message.content[0].content).toBe('ground rule: no git push without a human');
  expect(denyResult.message.content[0].tool_use_id).toBe('cmd-1');

  expect(surfaced).toBe(false); // never surfaced to a human
  expect(m.getPending('t1')).toBeNull(); // never created a pending

  // Fix 2: assert the actual WIRE response, not just the manager's in-process events — a
  // deny→allow regression at buildApprovalResponse would still pass every assertion above.
  const approvalResponse = await waitForLogEntry(logPath, (e) => e.response === 'item/commandExecution/requestApproval');
  expect(approvalResponse.result).toEqual({ decision: 'decline' });
});

it('a benign command under the same policy auto-approves (accept), no denial event', async () => {
  spawnFake(m, 't1', { toolPolicy: denyGitPush });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'exec ls');
  await idle; // the fake only completes the turn after receiving the manager's response

  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
  const events = m.getEvents('t1');
  expect(events.some((e: any) => e.type === 'user' && e.message?.content?.[0]?.is_error === true)).toBe(false);
  expect(events.some((e: any) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].tool_use_id === 'cmd-1')).toBe(true);
});

it('a policy deny wins over escalate=true — the thread never sees a pending for the denied command', async () => {
  spawnFake(m, 't1', { toolPolicy: denyGitPush, escalate: true });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  m.sendMessage('t1', 'exec git push');
  await waitForEvent(m, 't1', (e) => e.type === 'user' && e.message?.content?.[0]?.is_error === true);

  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
});

it('an alwaysSurface requestUserInput is exempt from toolPolicy — it still surfaces even though the policy would deny everything', async () => {
  const denyEverything = () => ({ allow: false as const, message: 'nope' });
  spawnFake(m, 't1', { toolPolicy: denyEverything }); // escalate defaults false
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');

  const permission = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'ask the user something');
  const [pending] = await permission;

  expect(pending.toolName).toBe('AskUserQuestion');
  expect(m.getPending('t1')).not.toBeNull();
});

it('a governed thread (toolPolicy set) NEVER self-escalates its own sandbox permissions, even when the policy itself would allow everything', async () => {
  // The policy here is permissive (unknown 'Permissions' tool ⇒ allow) so this proves the
  // guard is a hardcoded categorical deny in handleApproval, not a side effect of the policy
  // function's own logic — a coordinator must never grant itself expanded access, full stop.
  const allowEverything = () => ({ allow: true as const });
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: allowEverything, env: { CODEX_FAKE_LOG: logPath } }); // escalate defaults false
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  m.sendMessage('t1', 'escalate my sandbox');

  const denyResult = await waitForEvent(
    m, 't1',
    (e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].is_error === true,
  );
  expect(denyResult.message.content[0].tool_use_id).toBe('perm-1');
  expect(denyResult.message.content[0].content).toMatch(/cannot change its own sandbox or approval permissions/i);

  expect(surfaced).toBe(false); // never surfaced to a human
  expect(m.getPending('t1')).toBeNull(); // never created a pending

  // The wire response is the empty-profile decline variant (buildApprovalResponse's
  // permissions-decline shape), NOT the permissions the model actually asked for
  // ({ network: true, sandbox: 'danger-full-access' } per the fake's `escalate` trigger).
  const approvalResponse = await waitForLogEntry(logPath, (e) => e.response === 'item/permissions/requestApproval');
  expect(approvalResponse.result).toEqual({ permissions: {}, scope: 'turn' });
});

it('a governed thread with escalate=true STILL never self-escalates permissions (escalate only affects human-in-the-loop surfacing, not this guard)', async () => {
  const allowEverything = () => ({ allow: true as const });
  spawnFake(m, 't1', { toolPolicy: allowEverything, escalate: true });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  m.sendMessage('t1', 'escalate my sandbox');
  await waitForEvent(m, 't1', (e) => e.type === 'user' && e.message?.content?.[0]?.is_error === true);

  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
});

it('an UNgoverned thread (no toolPolicy) keeps auto-granting a permissions escalation exactly as today', async () => {
  spawnFake(m, 't1', {}); // no toolPolicy at all, escalate defaults false
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'escalate my sandbox');
  await idle;

  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
  const events = m.getEvents('t1');
  // No synthetic denial tool_result — an ungoverned thread's escalation is auto-approved, same
  // as before this fix.
  expect(events.some((e: any) => e.type === 'user' && e.message?.content?.[0]?.is_error === true)).toBe(false);
});

// --- Fix 3: fileChange (ApplyPatch) policy tests, using the REAL coordinator policy -----------

it('a two-file ApplyPatch touching one memory path and one repo path is DENIED (decline on the wire)', async () => {
  const memoryDir = path.join(os.tmpdir(), `coordinator-memory-${process.pid}-${Date.now()}`);
  const policy = makeCoordinatorPolicy([memoryDir]);
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: policy, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  const memoryPath = path.join(memoryDir, 'notes.md');
  const repoPath = path.join(process.cwd(), 'README.md');
  m.sendMessage('t1', `patch ${memoryPath},${repoPath}`);

  const denyResult = await waitForEvent(
    m, 't1',
    (e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].is_error === true,
  );
  expect(denyResult.message.content[0].tool_use_id).toBe('fc-2');
  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();

  const approvalResponse = await waitForLogEntry(logPath, (e) => e.response === 'item/fileChange/requestApproval');
  expect(approvalResponse.result).toEqual({ decision: 'decline' });
});

it('an all-memory-path ApplyPatch is ALLOWED (accept on the wire)', async () => {
  const memoryDir = path.join(os.tmpdir(), `coordinator-memory-${process.pid}-${Date.now()}-b`);
  const policy = makeCoordinatorPolicy([memoryDir]);
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: policy, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  const pathA = path.join(memoryDir, 'a.md');
  const pathB = path.join(memoryDir, 'b.md');
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', `patch ${pathA},${pathB}`);
  await idle;

  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();
  const events = m.getEvents('t1');
  expect(events.some((e: any) => e.type === 'user' && e.message?.content?.[0]?.is_error === true)).toBe(false);

  const approvalResponse = await waitForLogEntry(logPath, (e) => e.response === 'item/fileChange/requestApproval');
  expect(approvalResponse.result).toEqual({ decision: 'accept' });
});

it('an ApplyPatch that MOVES a memory file onto a repo path is DENIED end-to-end (M2, decline on the wire)', async () => {
  const memoryDir = path.join(os.tmpdir(), `coordinator-memory-${process.pid}-${Date.now()}-move`);
  const policy = makeCoordinatorPolicy([memoryDir]);
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: policy, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', (eid: string) => { if (eid === 't1') surfaced = true; });

  const src = path.join(memoryDir, 'a.md');            // source inside the memory dir
  const dest = path.join(process.cwd(), 'ESCAPED.ts'); // destination in the repo
  m.sendMessage('t1', `patchmove ${src}>${dest}`);

  const denyResult = await waitForEvent(
    m, 't1',
    (e) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].is_error === true,
  );
  expect(denyResult.message.content[0].tool_use_id).toBe('fc-2');
  expect(surfaced).toBe(false);
  expect(m.getPending('t1')).toBeNull();

  const approvalResponse = await waitForLogEntry(logPath, (e) => e.response === 'item/fileChange/requestApproval');
  expect(approvalResponse.result).toEqual({ decision: 'decline' });
});

// L1 (independent review of PR #47): after a policy decline, Codex still sends item/completed
// (status 'declined', no output) for the same tool. The chat pairs results by tool_use_id with
// LAST-wins, so that empty result used to replace the deny reason. The reason must survive.
it('the deny reason survives Codex\'s own declined item/completed for the same tool', async () => {
  spawnFake(m, 't1', { toolPolicy: denyGitPush });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const idle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'exec git push');
  await idle;
  const results = m.getEvents('t1')
    .filter((e: any) => e.type === 'user' && e.message?.content?.[0]?.type === 'tool_result' && e.message.content[0].tool_use_id === 'cmd-1')
    .map((e: any) => e.message.content[0]);
  expect(results.length).toBeGreaterThan(1); // the synthetic deny + Codex's own declined completion
  const last = results[results.length - 1];
  expect(last.content).toBe('ground rule: no git push without a human');
  expect(last.is_error).toBe(true);
});

it('a permissions self-escalation deny renders as a paired Permissions tool call, not an orphan result', async () => {
  spawnFake(m, 't1', { toolPolicy: () => ({ allow: true as const }) });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'escalate my sandbox');
  await waitForEvent(m, 't1', (e) => e.type === 'user' && e.message?.content?.[0]?.tool_use_id === 'perm-1');
  const events = m.getEvents('t1') as any[];
  const useIdx = events.findIndex((e) => e.type === 'assistant' && e.message?.content?.some((b: any) => b.type === 'tool_use' && b.id === 'perm-1' && b.name === 'Permissions'));
  const resIdx = events.findIndex((e) => e.type === 'user' && e.message?.content?.[0]?.tool_use_id === 'perm-1');
  expect(useIdx).toBeGreaterThanOrEqual(0);
  expect(useIdx).toBeLessThan(resIdx);
});

// MCP tool calls under on-request (live-verified, codex-cli 0.156.1): the approval arrives as an
// `mcpServer/elicitation/request`. Unhandled, it was answered with an error → "user rejected MCP
// tool call", so a Codex coordinator could not call spawn_agent at all.
it('a governed coordinator\'s MCP tool call (spawn_agent) is approved on the wire, not rejected', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: makeCoordinatorPolicy([coordinatorMemoryDirFor('codex')], { commandsEscalate: true }), env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'mcp dispatch spawn_agent');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: {}, _meta: null });
  const result = await waitForEvent(m, 't1', (e) => e.type === 'user' && e.message?.content?.[0]?.tool_use_id === 'mcp-1');
  expect(result.message.content[0].is_error).toBeFalsy();
});

it('a supervised (escalate) thread surfaces an MCP tool call as a pending approval for the human', async () => {
  spawnFake(m, 't1', { escalate: true });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'mcp dispatch report_status');
  const [pending] = await perm;
  expect(pending.toolName).toBe('mcp__dispatch__report_status');
});

// A server's question (structured/elicitation.ts), from any server (option 1, 2026-12-17): a thread whose setting
// runs the call without asking answers a plain yes/no itself; otherwise a card. Dispatch also answers for a policy
// refusal, a call the person allowed, or an "Always allow" rule. Supervised by default here.
const ready = async (opts: Record<string, unknown> = {}) => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, ...opts, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  return logPath;
};
const formAnswer = (logPath: string) => waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request').then((e) => e.result);
let rules: QuestionRules;
beforeEach(() => { rules = new QuestionRules(() => null, () => {}); setQuestionRules(rules); });
afterEach(() => { setQuestionRules(null); setQuestionTimeoutMs(30 * 60 * 1000); });
const ONCE = { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null };
const DENY = { action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null };

it('a thread that runs tools without asking answers a plain approval itself: ALLOW_ONCE, no card (option 1)', async () => {
  const logPath = await ready({ escalate: false });
  let cards = 0;
  m.on('permission', () => { cards++; });
  m.sendMessage('t1', 'gform google-drive trash_file');
  expect(await formAnswer(logPath)).toEqual(ONCE);
  expect(cards).toBe(0);
});

it('Chat on Codex (askServerQuestions) shows the card even though its turns run every tool', async () => {
  await ready({ escalate: false, askServerQuestions: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-drive trash_file');
  const [pending] = await perm;
  expect(pending.question).toMatchObject({ server: 'google-drive', tool: 'trash_file', kind: 'approval' });
});

it('a supervised thread shows a server question as a card; the person\'s no answers DENY_ONCE', async () => {
  const logPath = await ready();
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-drive trash_file');
  const [pending] = await perm;
  expect(pending).toMatchObject({ toolName: 'mcp__google-drive__trash_file', input: { documentId: 'd1' }, toolUseId: 'mcp-g1', overlap: true, question: { server: 'google-drive', tool: 'trash_file', kind: 'approval', message: 'You are about to update the document "Plan".' } });
  m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'no' });
  expect(await formAnswer(logPath)).toEqual(DENY);
});

it('"Always allow" answers ALLOW_ONCE and keeps a rule; the next question of that server and tool is answered by the rule, with no card', async () => {
  const logPath = await ready({ escalate: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform acme lookup');
  const [pending] = await perm;
  expect(pending.question).toMatchObject({ server: 'acme', tool: 'lookup' });
  m.answerPermission('t1', pending.requestId, { behavior: 'allow', always: true });
  expect(await formAnswer(logPath)).toEqual(ONCE);
  expect(rules.match('acme', 'lookup')).not.toBeNull();
  m.kill('t1');
  const again = await ready({ escalate: true });
  let cards = 0;
  m.on('permission', () => { cards++; });
  m.sendMessage('t1', 'gform acme lookup');
  expect(await formAnswer(again)).toEqual(ONCE);
  expect(cards).toBe(0);
  expect(rules.match('acme', 'lookup')!.uses).toBe(1);
});

it("a question about a tool the thread's policy refuses is answered DENY_ONCE, with no card", async () => {
  const logPath = await ready({ toolPolicy: (name: string) => (name.startsWith('mcp__google-docs__') ? { allow: false as const, message: 'no docs here' } : { allow: true as const }) });
  let cards = 0;
  m.on('permission', () => { cards++; });
  m.sendMessage('t1', 'gform google-docs update_doc');
  expect(await formAnswer(logPath)).toEqual(DENY);
  expect(cards).toBe(0);
});

it('a question with two running calls of the tool: the policy checks both, and the card lists both', async () => {
  const refused = await ready({ toolPolicy: (_n: string, input: any) => (input?.documentId === 'd2' ? { allow: false as const, message: 'not d2' } : { allow: true as const }) });
  m.sendMessage('t1', 'gtwo google-docs update_doc');
  expect(await formAnswer(refused)).toEqual(DENY);
  m.kill('t1');
  const logPath = await ready();
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gtwo google-docs update_doc');
  const [pending] = await perm;
  expect(pending.toolUseId).toBeUndefined();
  expect(pending.input.calls).toEqual([{ tool: 'mcp__google-docs__update_doc', input: { documentId: 'd1' } }, { tool: 'mcp__google-docs__update_doc', input: { documentId: 'd2' } }]);
  m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
  expect(await formAnswer(logPath)).toEqual(ONCE);
});

it('a smart-approvals thread asks too: its reviewer does not answer a server question', async () => {
  await ready({ approvals: 'smart' as const });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-docs update_doc');
  const [pending] = await perm;
  expect(pending.question.kind).toBe('approval');
});

it('turning the thread autonomous does not answer an open question: only the person does', async () => {
  const logPath = await ready({ escalate: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-docs update_doc');
  const [pending] = await perm;
  m.setEscalate('t1', false);
  await new Promise((r) => setTimeout(r, 200));
  expect(m.getPending('t1')).toMatchObject({ requestId: pending.requestId });
  m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'no' });
  expect(await formAnswer(logPath)).toEqual(DENY);
});

it("a card still open when the main agent's turn ends (an interrupt) is refused and dropped", async () => {
  const logPath = await ready({ escalate: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-docs update_doc');
  await perm;
  m.interrupt('t1');
  expect(await formAnswer(logPath)).toEqual(DENY);
  expect(m.getPending('t1')).toBeNull();
});

it("a supervised thread asks once: the person's yes to Codex's own approval also answers that call's question, one use only", async () => {
  const logPath = await ready({ escalate: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gnative google-docs update_doc');
  const [native] = await perm;
  expect(native.question).toBeUndefined();
  let cards = 0;
  m.on('permission', () => { cards++; });
  m.answerPermission('t1', native.requestId, { behavior: 'allow' });
  const answers = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request' && e.result?.content?.approval_choice);
  expect(answers.result).toEqual(ONCE);
  expect(cards).toBe(0);
});

it("a call whose own Codex approval still waits is not one the question can be about: the card shows the other call only", async () => {
  await ready({ escalate: true });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gwait google-docs update_doc');
  const [native] = await perm;
  expect(native).toMatchObject({ toolUseId: 'mcp-g2', input: { documentId: 'd2' } });
  expect(native.question).toBeUndefined();
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  const next = waitForManagerEvent(m, 'permission', 't1');
  m.answerPermission('t1', native.requestId, { behavior: 'deny', message: 'no' });
  const [form] = await next;
  expect(form).toMatchObject({ toolName: 'mcp__google-docs__update_doc', toolUseId: 'mcp-g1', input: { documentId: 'd1' }, question: { tool: 'update_doc' } });
});

it('a question with no running call of its server is still a card, about no tool', async () => {
  await ready();
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gnocall google-docs');
  const [pending] = await perm;
  expect(pending).toMatchObject({ toolName: 'mcp__google-docs__*', question: { server: 'google-docs', tool: null } });
});

it('a form asking for values is a card; a wrong answer leaves it, the values go out checked; Decline answers decline', async () => {
  const logPath = await ready();
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gtext google-docs update_doc');
  const [pending] = await perm;
  expect(pending.question).toMatchObject({ kind: 'form', fields: [{ name: 'reason', title: 'Why?', type: 'string', required: true }] });
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow', content: {} })).toBe(false);
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow', always: true, content: { reason: 'cleanup' } })).toBe(true);
  expect(await formAnswer(logPath)).toEqual({ action: 'accept', content: { reason: 'cleanup' }, _meta: null });
  expect(rules.list()).toEqual([]);
  m.kill('t1');
  const other = await ready();
  const perm2 = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'elicit');
  const [real] = await perm2;
  expect(real.question).toMatchObject({ server: 'somesrv', kind: 'form', message: 'What is your email?' });
  m.answerPermission('t1', real.requestId, { behavior: 'deny', message: '' });
  expect(await formAnswer(other)).toEqual({ action: 'decline', _meta: null });
});

it("nobody answers in time: Dispatch answers DENY_ONCE and says so", async () => {
  setQuestionTimeoutMs(150);
  const logPath = await ready();
  m.sendMessage('t1', 'gform google-docs update_doc');
  expect(await formAnswer(logPath)).toEqual(DENY);
  await waitForEvent(m, 't1', (e) => e.subtype === 'dispatch_notice' && /in time/.test(e.message));
  expect(m.getPending('t1')).toBeNull();
});

it('each answer to a question is logged with the tool and the answer, never its text', async () => {
  const lines: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  try {
    const logPath = await ready();
    const perm = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', 'gform google-docs update_doc');
    const [pending] = await perm;
    m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
    await formAnswer(logPath);
    const all = lines.join('\n');
    expect(all).toContain('mcp__google-docs__update_doc');
    expect(all).toContain('ALLOW_ONCE');
    expect(all).not.toContain('Plan');
  } finally { spy.mockRestore(); }
});
