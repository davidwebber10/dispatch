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
import { setGoogleRowCheck } from './elicitation.js';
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

// A Google row's own approval form (2026-12-03), whatever its wording: answered by the thread's rule
// for the running call, with the form's own values, never an "always" one.
it('a Google form for a running call on a thread that runs tools without asking is answered ALLOW_ONCE', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gform google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
});

it('a Google form on a supervised thread is a card for the call; the person\'s no answers DENY_ONCE', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-drive trash_file');
  const [pending] = await perm;
  expect(pending).toMatchObject({ toolName: 'mcp__google-drive__trash_file', input: { documentId: 'd1' }, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
  m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'no' });
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
});

it('a Google form for a tool the thread\'s policy refuses is answered DENY_ONCE', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: (name: string) => (name.startsWith('mcp__google-docs__') ? { allow: false as const, message: 'no docs here' } : { allow: true as const }), env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gform google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
});

// The company's own Google Workspace server (integrations/google-rows.ts): the same rules, when the daemon's
// check says the row is the company's. A lookalike keeps the rule for any other server: declined.
it("the company Google server's form follows the Google rules in a Codex thread; a lookalike is declined", async () => {
  const server = 'example-suite';
  const run = async (opts: Record<string, unknown>, text: string) => {
    m.kill('t1');
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { ...opts, env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    const cards: any[] = [];
    const on = (_id: string, p: any) => { cards.push(p); m.answerPermission('t1', p.requestId, { behavior: 'allow' }); };
    m.on('permission', on);
    m.sendMessage('t1', text);
    const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
    m.off('permission', on);
    return { cards, result: resp.result };
  };
  const once = { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null };
  try {
    setGoogleRowCheck((name, thread) => name === server && thread === 't1');
    expect(await run({}, `gform ${server} drive_trash_file`)).toEqual({ cards: [], result: once });
    const asks = await run({ escalate: true }, `gform ${server} drive_trash_file`);
    expect(asks.result).toEqual(once);
    expect(asks.cards).toEqual([expect.objectContaining({ toolName: `mcp__${server}__drive_trash_file`, elicitation: expect.objectContaining({ allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' }) })]);
    expect(await run({}, `gtwo ${server} drive_trash_file`)).toEqual({ cards: [], result: once });
    const two = await run({ escalate: true }, `gtwo ${server} drive_trash_file`);
    expect(two.result).toEqual(once);
    expect(two.cards).toEqual([expect.objectContaining({ overlap: true, input: { calls: [expect.anything(), expect.anything()] } })]);
    setGoogleRowCheck(() => false);
    expect(await run({}, `gform ${server} drive_trash_file`)).toEqual({ cards: [], result: { action: 'decline', content: null, _meta: null } });
  } finally { setGoogleRowCheck(null); }
});

it('a Google form with two running calls of the tool: the policy checks both, so a refused document refuses the form', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { toolPolicy: (_n: string, input: any) => (input?.documentId === 'd2' ? { allow: false as const, message: 'not d2' } : { allow: true as const }), env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gtwo google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
});

// Owner decision 2026-12-16: the thread would approve each of the open calls by itself, so a card adds no protection.
it('Google forms with two open calls in a thread that runs tools without asking: each is answered ALLOW_ONCE, no card, and the log says that several calls were open', async () => {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  try {
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    let surfaced = false;
    m.on('permission', () => { surfaced = true; });
    m.sendMessage('t1', 'gboth google-docs update_doc'); // two calls, one form each
    const answers = () => readFakeLog(logPath).filter((e: any) => e.response === 'mcpServer/elicitation/request');
    const until = Date.now() + 5000;
    while (answers().length < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const once = { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null };
    expect(answers().map((e: any) => e.result)).toEqual([once, once]);
    expect(surfaced).toBe(false);
    expect(logs.some((l) => l.includes('mcp__google-docs__update_doc (form, 1 field (string choice of 4, required)): answered ALLOW_ONCE (2 calls of the server are open; the thread runs tools without asking)'))).toBe(true);
    for (const l of logs) { expect(l).not.toContain('Plan'); expect(l).not.toContain('this file'); expect(l).not.toContain('ALWAYS'); }
  } finally { spy.mockRestore(); }
});

it('a Google form with two open calls in a thread that asks or has smart approvals: the person picks on one card that lists both', async () => {
  for (const opts of [{ escalate: true }, { approvals: 'smart' as const }]) {
    m.kill('t1');
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { ...opts, env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    const perm = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', 'gtwo google-docs update_doc');
    const [pending] = await perm;
    expect(pending).toMatchObject({ toolName: 'mcp__google-docs__update_doc', overlap: true, elicitation: { allow: 'ALLOW_ONCE', deny: 'DENY_ONCE' } });
    expect(pending.toolUseId).toBeUndefined();
    expect(pending.input.calls).toEqual([{ tool: 'mcp__google-docs__update_doc', input: { documentId: 'd1' } }, { tool: 'mcp__google-docs__update_doc', input: { documentId: 'd2' } }]);
    m.answerPermission('t1', pending.requestId, { behavior: 'allow' });
    const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
    expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
  }
});

it('an overlap card stays when the thread turns autonomous: only the person answers it', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gtwo google-docs update_doc');
  const [pending] = await perm;
  m.setEscalate('t1', false);
  await new Promise((r) => setTimeout(r, 200));
  expect(m.getPending('t1')).toMatchObject({ requestId: pending.requestId, overlap: true });
  m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'no' });
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
});

it('an overlap card that waits behind another card stays too when the thread turns autonomous', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gboth google-docs update_doc');
  const [first] = await perm;
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  m.setEscalate('t1', false);
  expect(m.hasWaitingPermission('t1')).toBe(true);
  const next = waitForManagerEvent(m, 'permission', 't1');
  m.answerPermission('t1', first.requestId, { behavior: 'allow' });
  const [second] = await next;
  expect(second).toMatchObject({ overlap: true });
  expect(second.requestId).not.toBe(first.requestId);
  m.answerPermission('t1', second.requestId, { behavior: 'deny', message: 'no' });
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request' && e.result?.content?.approval_choice === 'DENY_ONCE');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
});

// The autonomy dial clears only the "ask first" flag; the smart setting stays on (both reviews of #235).
it('a smart-approvals thread keeps the overlap card after its autonomy is set to autonomous', async () => {
  spawnFake(m, 't1', { approvals: 'smart', env: { CODEX_FAKE_LOG: makeFakeLogPath() } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.setEscalate('t1', false);
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gtwo google-docs update_doc');
  const [pending] = await perm;
  expect(pending).toMatchObject({ overlap: true });
});

it("a form card still open when the main agent's turn ends (an interrupt) is refused and dropped, never left in front of the next request", async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gform google-docs update_doc');
  await perm;
  m.interrupt('t1');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
  expect(m.getPending('t1')).toBeNull();
});

it('a form from a server that is not Google keeps the #208 rule on Codex too: a title that asks to allow the tool is an approval', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'tform acme lookup');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
});

it('a non-Google form with two different calls of its tool keeps #208 on Codex: refused in a thread that asks, allowed in one that does not, never an overlap card', async () => {
  for (const [opts, answer] of [[{ escalate: true }, 'DENY_ONCE'], [{}, 'ALLOW_ONCE']] as const) {
    m.kill('t1');
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { ...opts, env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    let surfaced = false;
    m.on('permission', () => { surfaced = true; });
    m.sendMessage('t1', 'ttwo acme lookup');
    const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
    expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: answer }, _meta: null });
    expect(surfaced).toBe(false);
  }
});

it("a call whose own Codex approval still waits is not open: the other call's Google form gets its single-call card, not an overlap card", async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gwait google-docs update_doc');
  const [native] = await perm;
  expect(native).toMatchObject({ toolUseId: 'mcp-g2', input: { documentId: 'd2' } });
  expect(native.elicitation).toBeUndefined();
  // The form for A is decided while B's card still waits: wait until it is queued behind that card.
  const until = Date.now() + 3000;
  while (!m.hasWaitingPermission('t1') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  expect(m.hasWaitingPermission('t1')).toBe(true);
  const next = waitForManagerEvent(m, 'permission', 't1');
  m.answerPermission('t1', native.requestId, { behavior: 'deny', message: 'no' });
  const [form] = await next;
  expect(form).toMatchObject({ toolName: 'mcp__google-docs__update_doc', toolUseId: 'mcp-g1', input: { documentId: 'd1' }, elicitation: { allow: 'ALLOW_ONCE' } });
  expect(form.overlap).toBeUndefined();
});

it('the Google wording from a server that is not Google is declined with a notice on Codex, as on Claude', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gform acme lookup');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'decline', content: null, _meta: null });
  const notice = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'dispatch_notice' && String(e.message).includes('acme'));
  expect(notice.message).toContain('declined');
});

it('each answer to a Google form is logged with the tool, the structure and the answer, never the form text', async () => {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  try {
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    m.sendMessage('t1', 'gform google-docs update_doc');
    await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
    const line = logs.find((l) => l.includes('approval form')) ?? '';
    expect(line).toContain('mcp__google-docs__update_doc (form, 1 field (string choice of 4, required)): answered ALLOW_ONCE (the thread runs tools without asking)');
    for (const l of logs) { expect(l).not.toContain('Plan'); expect(l).not.toContain('this file'); }
  } finally { spy.mockRestore(); }
});

it("a supervised thread asks once: the person's yes to Codex's own approval also answers that call's Google form, one use only", async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let cards = 0;
  m.on('permission', () => { cards++; });
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gnative google-docs update_doc');
  const [first] = await perm;
  expect(first.elicitation).toBeUndefined();
  m.answerPermission('t1', first.requestId, { behavior: 'allow' });
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request' && e.result?.content?.approval_choice);
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
  expect(cards).toBe(1);
});

it('a smart-approvals Codex thread answers a Google form ALLOW_ONCE: its reviewer already let the call run', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { approvals: 'smart', env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  let surfaced = false;
  m.on('permission', () => { surfaced = true; });
  m.sendMessage('t1', 'gform google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
  expect(surfaced).toBe(false);
});

it('a Google approval form with no running call is answered DENY_ONCE, with no "cannot answer" notice', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gnocall google-docs');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'DENY_ONCE' }, _meta: null });
  expect((m.getEvents('t1') as any[]).some((e) => e.subtype === 'dispatch_notice' && String(e.message).includes('google-docs'))).toBe(false);
});

it("a yes to Codex's own approval is not saved for another call: a later Google form for the other document still asks the person", async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const perm = waitForManagerEvent(m, 'permission', 't1');
  m.sendMessage('t1', 'gnative2 google-docs update_doc');
  const [first] = await perm;
  const second = waitForManagerEvent(m, 'permission', 't1');
  m.answerPermission('t1', first.requestId, { behavior: 'allow' });
  const [card] = await second;
  expect(card).toMatchObject({ toolUseId: 'mcp-g2', input: { documentId: 'd2' }, elicitation: { allow: 'ALLOW_ONCE' } });
});

it('a Google form whose turnId is null is about the turn that runs now', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gnull google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
});

it('a pending Google card answered by the switch to autonomous is logged with its answer', async () => {
  const logs: string[] = [];
  const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
  try {
    const logPath = makeFakeLogPath();
    spawnFake(m, 't1', { escalate: true, env: { CODEX_FAKE_LOG: logPath } });
    await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
    const perm = waitForManagerEvent(m, 'permission', 't1');
    m.sendMessage('t1', 'gform google-docs update_doc');
    await perm;
    m.setEscalate('t1', false);
    const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
    expect(resp.result).toEqual({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: null });
    expect(logs.some((l) => l.includes('mcp__google-docs__update_doc: answered ALLOW_ONCE (the thread now runs tools without asking)'))).toBe(true);
  } finally { spy.mockRestore(); }
});

it('a Google free-text form is declined at once, with a notice in the thread', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'gtext google-docs update_doc');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'decline', content: null, _meta: null });
  const notice = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'dispatch_notice' && String(e.message).includes('google-docs'));
  expect(notice.message).toContain('declined');
  expect(notice.message).not.toContain('Plan');
  expect(notice.message).not.toContain('Why?');
});

it('a REAL elicitation (not a tool approval) is declined at once with a notice: Dispatch cannot fill in a form', async () => {
  const logPath = makeFakeLogPath();
  spawnFake(m, 't1', { env: { CODEX_FAKE_LOG: logPath } });
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  m.sendMessage('t1', 'elicit');
  const resp = await waitForLogEntry(logPath, (e) => e.response === 'mcpServer/elicitation/request');
  expect(resp.result).toEqual({ action: 'decline', content: null, _meta: null });
  const notice = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'dispatch_notice' && String(e.message).includes('somesrv'));
  expect(notice.message).not.toContain('email');
});
