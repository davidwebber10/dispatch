// packages/core/tests/structured/manager.test.ts
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StructuredSessionManager } from '../../src/structured/manager.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-claude.mjs');
const spawnFake = (m: StructuredSessionManager, id: string) =>
  m.spawn(id, { command: process.execPath, args: [fake], workDir: process.cwd() });

function waitForEvent(m: StructuredSessionManager, id: string, pred: (e: any) => boolean, timeoutMs = 8000): Promise<any> {
  return new Promise((resolve, reject) => {
    // Check the already-buffered ring first: an event can fire before this listener
    // attaches (the child emits its init line almost immediately after spawn), so a
    // pure live-listener would miss it and hang.
    const buffered = m.getEvents(id).find(pred);
    if (buffered) { resolve(buffered); return; }
    const t = setTimeout(() => { m.off('event', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (eid: string, e: any) => { if (eid === id && pred(e)) { clearTimeout(t); m.off('event', on); resolve(e); } };
    m.on('event', on);
  });
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('waitFor timeout');
}

function waitForPermission(m: StructuredSessionManager, id: string, timeoutMs = 3000): Promise<any> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off('permission', on); reject(new Error('timeout')); }, timeoutMs);
    const on = (eid: string, p: any) => { if (eid === id) { clearTimeout(t); m.off('permission', on); resolve(p); } };
    m.on('permission', on);
  });
}

/** Waits for the manager's own (terminalId, ...rest) emit — 'scheduled'/'idle' — for `id`. */
function waitForManagerEvent(m: StructuredSessionManager, event: string, id: string, timeoutMs = 3000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off(event, on); reject(new Error(`timeout waiting for '${event}'`)); }, timeoutMs);
    const on = (eid: string, ...rest: any[]) => { if (eid === id) { clearTimeout(t); m.off(event, on); resolve(rest); } };
    m.on(event, on);
  });
}

const spawnFakeEscalate = (m: StructuredSessionManager, id: string) =>
  m.spawn(id, { command: process.execPath, args: [fake], workDir: process.cwd(), escalate: true });

let m: StructuredSessionManager;
beforeEach(() => { m = new StructuredSessionManager(); });
afterEach(() => { m.kill('t1'); m.kill('t2'); });

it('spawns, emits parsed events, and buffers them', async () => {
  spawnFake(m, 't1');
  const init = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  expect(init.apiKeySource).toBe('none');
  expect(m.isAlive('t1')).toBe(true);
  expect(m.getEvents('t1').some((e: any) => e.type === 'system')).toBe(true);
});

it('sendMessage writes a user turn and assistant events come back', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.sendMessage('t1', 'hello');
  const a = await waitForEvent(m, 't1', (e) => e.type === 'assistant');
  expect(JSON.stringify(a)).toContain('echo:hello');
});

it("emits 'message-source' with the tagged source once the turn's result lands (durable-persist trigger)", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const sourceP = waitForManagerEvent(m, 'message-source', 't1');
  m.sendMessage('t1', 'hello', 'coordinator');
  const [source] = await sourceP;
  expect(source).toBe('coordinator');
});

it("emits 'message-source' for a tagged send even when the turn ends via the needs-help path, not just idle", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const sourceP = waitForManagerEvent(m, 'message-source', 't1');
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  m.sendMessage('t1', 'I rewired the rail. Does that look right to you?', 'coordinator');
  const [source] = await sourceP;
  expect(source).toBe('coordinator');
  await needsHelpP; // confirms this turn actually took the needs-help branch, not idle
});

it("does NOT emit 'message-source' for an untagged send", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  let emitted = false;
  const on = (eid: string) => { if (eid === 't1') emitted = true; };
  m.on('message-source', on);
  m.sendMessage('t1', 'hello'); // no source
  await waitForEvent(m, 't1', (e) => e.type === 'result');
  await new Promise((r) => setTimeout(r, 50)); // give a stray emit a chance to land
  m.off('message-source', on);
  expect(emitted).toBe(false);
});

it("a later untagged send does not leak a PRIOR turn's source onto the next result", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const firstSourceP = waitForManagerEvent(m, 'message-source', 't1');
  m.sendMessage('t1', 'hello', 'coordinator');
  await firstSourceP;

  const resultsBefore = m.getEvents('t1').filter((e: any) => e.type === 'result').length;
  let emitted = false;
  const on = (eid: string) => { if (eid === 't1') emitted = true; };
  m.on('message-source', on);
  m.sendMessage('t1', 'a plain follow-up'); // untagged — must clear the pending tag
  await waitFor(() => m.getEvents('t1').filter((e: any) => e.type === 'result').length > resultsBefore);
  await new Promise((r) => setTimeout(r, 50)); // give a stray emit a chance to land after the 2nd result
  m.off('message-source', on);
  expect(emitted).toBe(false);
});

it('sendMessage buffers + emits a synthetic user event for reconnect replay (P0a)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  // The synthetic user echo is emitted synchronously from sendMessage.
  const echoed = waitForEvent(m, 't1', (e) => e.type === 'user' && Array.isArray(e.message?.content) && e.message.content[0]?.text === 'hello');
  m.sendMessage('t1', 'hello');
  await echoed;
  // …and it lives in the ring so a fresh ws connection replays it.
  const buffered = m.getEvents('t1').find((e: any) => e.type === 'user' && e.message?.content?.[0]?.text === 'hello');
  expect(buffered).toBeTruthy();
});

it('auto-allows can_use_tool control_requests (parity)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  const result = await waitForEvent(m, 't1', (e) => e.type === 'user' && JSON.stringify(e).includes('WROTE'));
  expect(JSON.stringify(result)).toContain('WROTE'); // allowed, not DENIED
});

it('escalate=true surfaces a gated tool (pending + permission emit) instead of auto-allowing', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  const pending = await pendingP;
  expect(pending).toMatchObject({ requestId: 'req-1', toolName: 'Write', toolUseId: 'tu-1' });
  expect(m.getPending('t1')).toMatchObject({ requestId: 'req-1', toolName: 'Write' });
  // No auto-allow: the fake only emits its WROTE/DENIED tool_result AFTER a
  // control_response, so within a short window we must NOT see one.
  let sawResult = false;
  const on = (eid: string, e: any) => { if (eid === 't1' && /WROTE|DENIED/.test(JSON.stringify(e))) sawResult = true; };
  m.on('event', on);
  await new Promise((r) => setTimeout(r, 150));
  m.off('event', on);
  expect(sawResult).toBe(false);
});

it('answerPermission allow writes the control_response with updatedInput (answers map) and clears pending', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_QUESTION');
  const pending = await pendingP;
  expect(pending.questions?.[0]?.question).toBe('Pick one'); // AskUserQuestion shape
  const resolved = waitForEvent(m, 't1', (e) => e.type === 'user' && JSON.stringify(e).includes('WROTE'));
  const ok = m.answerPermission('t1', pending.requestId, {
    behavior: 'allow',
    updatedInput: { questions: pending.questions, answers: { 'Pick one': 'A' } },
  });
  expect(ok).toBe(true);
  const ev = await resolved;
  const tr = ev.message.content[0];
  expect(tr.updatedInput.answers).toEqual({ 'Pick one': 'A' });
  expect(tr.updatedInput.questions[0].question).toBe('Pick one');
  expect(m.getPending('t1')).toBeNull(); // cleared after answering
});

it('answerPermission deny writes a deny control_response with a message', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  const pending = await pendingP;
  const resolved = waitForEvent(m, 't1', (e) => e.type === 'user' && JSON.stringify(e).includes('DENIED'));
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'nope' })).toBe(true);
  const ev = await resolved;
  expect(ev.message.content[0].message).toBe('nope');
  expect(m.getPending('t1')).toBeNull();
});

it('answerPermission returns false when nothing is pending', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  expect(m.answerPermission('t1', 'whatever', { behavior: 'allow' })).toBe(false);
});

it('escalate defaults to false: still auto-allows (parity)', async () => {
  spawnFake(m, 't1'); // no escalate flag
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  let emitted = false;
  m.on('permission', () => { emitted = true; });
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  const result = await waitForEvent(m, 't1', (e) => e.type === 'user' && JSON.stringify(e).includes('WROTE'));
  expect(JSON.stringify(result)).toContain('WROTE'); // auto-allowed
  expect(emitted).toBe(false); // no escalation
  expect(m.getPending('t1')).toBeNull();
});

it('setEscalate(false) auto-allows a currently-pending request and future ones (autonomy dial)', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  // A gated tool is surfaced (supervised) and blocks on the membrane.
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  await pendingP;
  expect(m.getPending('t1')).toBeTruthy();

  // Flip to autonomous: the in-flight request resolves with allow immediately.
  const wrote = waitForEvent(m, 't1', (e) => e.type === 'user' && JSON.stringify(e).includes('WROTE'));
  expect(m.setEscalate('t1', false)).toBe(true);
  await wrote;
  expect(m.getPending('t1')).toBeNull();

  // Future gated tools auto-allow too — never go pending.
  const before = m.getEvents('t1').length;
  let escalated = false;
  const onPerm = () => { escalated = true; };
  m.on('permission', onPerm);
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  await waitFor(() => m.getEvents('t1').slice(before).some((e: any) => JSON.stringify(e).includes('WROTE')));
  m.off('permission', onPerm);
  expect(escalated).toBe(false);
  expect(m.getPending('t1')).toBeNull();
});

it('interrupt sends the interrupt control frame on stdin (graceful — process stays alive)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const echoed = waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'control_request_received');
  expect(m.interrupt('t1')).toBe(true);
  const ev = await echoed;
  expect(ev.request.subtype).toBe('interrupt'); // {type:'control_request', request:{subtype:'interrupt'}}
  expect(typeof ev.request_id).toBe('string');
  expect(m.isAlive('t1')).toBe(true); // NOT killed
});

/** Records the order of the manager emits that matter to a pending's lifecycle. */
function recordEmits(m: StructuredSessionManager, id: string, names: string[]): string[] {
  const seen: string[] = [];
  for (const name of names) m.on(name, (eid: string) => { if (eid === id) seen.push(name); });
  return seen;
}

it("answerPermission emits 'resolved' then 'permission-cleared', and never a null 'permission'", async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_PERMISSION');
  const pending = await pendingP;
  const seen = recordEmits(m, 't1', ['permission', 'resolved', 'permission-cleared']);
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'allow' })).toBe(true);
  expect(seen).toEqual(['resolved', 'permission-cleared']);
});

it('a deny with a message on a question comes back as the is_error tool_result with that text', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_QUESTION');
  const pending = await pendingP;
  const tr = waitForEvent(m, 't1', (e) => e.type === 'user' && e.message?.content?.[0]?.tool_use_id === 'tu-2');
  expect(m.answerPermission('t1', pending.requestId, { behavior: 'deny', message: 'They replied: neither' })).toBe(true);
  const block = (await tr).message.content[0];
  expect(block).toMatchObject({ type: 'tool_result', is_error: true, content: 'They replied: neither' });
});

it('interrupt while a question is pending: the CLI cancel clears it, before the turn ends', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_QUESTION');
  await pendingP;
  const seen = recordEmits(m, 't1', ['permission', 'resolved', 'permission-cleared', 'idle', 'needs-help', 'failed']);
  const settled = waitForManagerEvent(m, 'failed', 't1');
  expect(m.interrupt('t1')).toBe(true);
  await settled;
  expect(m.getPending('t1')).toBeNull();
  // The real CLI ends an interrupted turn with an is_error result, which the manager reports as 'failed'.
  // Cleared once, by the cancel. The result backstop finds nothing left to clear.
  expect(seen).toEqual(['resolved', 'permission-cleared', 'failed']);
  expect(m.getEvents('t1').filter((e: any) => e.type === 'control_cancel_request')).toHaveLength(1);
  // No deny was written for the question: the fake would echo it as a DENIED tool_result.
  expect(JSON.stringify(m.getEvents('t1'))).not.toContain('DENIED');
});

it('a control_cancel_request for another request id leaves the pending alone', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const pendingP = waitForPermission(m, 't1');
  m.sendMessage('t1', 'TRIGGER_QUESTION');
  await pendingP;
  m.sendMessage('t1', 'TRIGGER_STRAY_CANCEL');
  await waitForEvent(m, 't1', (e) => e.type === 'control_cancel_request');
  expect(m.getPending('t1')).toMatchObject({ requestId: 'req-2' });
});

it('a result with a stale pending clears it before the idle/needs-help emit', async () => {
  spawnFakeEscalate(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const seen = recordEmits(m, 't1', ['permission', 'resolved', 'permission-cleared', 'idle', 'needs-help']);
  const settled = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'TRIGGER_STALE_QUESTION');
  await settled;
  expect(m.getPending('t1')).toBeNull();
  expect(seen).toEqual(['permission', 'resolved', 'permission-cleared', 'idle']);
});

it('interrupt / setEscalate return false when there is no live session', () => {
  expect(m.interrupt('nope')).toBe(false);
  expect(m.setEscalate('nope', false)).toBe(false);
});

it('setDefaultEnv: env vars reach child process', async () => {
  m.setDefaultEnv({ DISPATCH_TEST_ENV: 'xyz' });
  spawnFake(m, 't1');
  const init = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  expect(init.testEnv).toBe('xyz');
});

it('killAll: terminates all active sessions', async () => {
  spawnFake(m, 't1');
  spawnFake(m, 't2');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  await waitForEvent(m, 't2', (e) => e.type === 'system' && e.subtype === 'init');
  m.killAll();
  expect(m.isAlive('t1')).toBe(false);
  expect(m.isAlive('t2')).toBe(false);
});

it("captures the init session_id: emits 'session' and exposes getSessionId", async () => {
  const sessionP = new Promise<string>((resolve) => m.once('session', (_id: string, sid: string) => resolve(sid)));
  spawnFake(m, 't1');
  const sid = await sessionP;
  expect(sid).toBe('sess-fake'); // from fake-claude's init event
  expect(m.getSessionId('t1')).toBe('sess-fake');
});

it('seedEvents: prior history is pushed into the ring and replays via getEvents', async () => {
  const history = [
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'old prompt' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'old reply' }] } },
  ];
  m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), seedEvents: history });
  // The seeded history is at the FRONT of the ring, before any live init event.
  const ev = m.getEvents('t1');
  expect(ev[0]).toMatchObject({ type: 'user' });
  expect(JSON.stringify(ev[0])).toContain('old prompt');
  expect(JSON.stringify(ev[1])).toContain('old reply');
  // …and live events still land after the backfill.
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  expect(m.getEvents('t1').some((e: any) => e.type === 'system')).toBe(true);
});

it('getEventsTail returns only the last N ring events, preserving order', async () => {
  const history = Array.from({ length: 50 }, (_, i) => ({ type: 'user', message: { content: [{ type: 'text', text: `msg-${i}` }] } }));
  m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), seedEvents: history });

  const tail = m.getEventsTail('t1', 10);
  expect(tail).toHaveLength(10);
  expect(JSON.stringify(tail[0])).toContain('msg-40');
  expect(JSON.stringify(tail[9])).toContain('msg-49');

  // Full history matches getEvents() when n exceeds the ring size.
  expect(m.getEventsTail('t1', 10_000)).toEqual(m.getEvents('t1'));
});

it("emits 'scheduled' (not 'idle') when the turn's last tool call was ScheduleWakeup, carrying its `reason` as the activity", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const scheduledP = waitForManagerEvent(m, 'scheduled', 't1');
  let sawIdle = false;
  const onIdle = (eid: string) => { if (eid === 't1') sawIdle = true; };
  m.on('idle', onIdle);
  m.sendMessage('t1', 'TRIGGER_SCHEDULE');
  const [activity] = await scheduledP;
  expect(activity).toContain('watching CI run');
  m.off('idle', onIdle);
  expect(sawIdle).toBe(false); // the agent hasn't finished — must not settle as idle
});

it("emits 'scheduled' for CronCreate too, falling back to its cron expression (no `reason` field on that tool)", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const scheduledP = waitForManagerEvent(m, 'scheduled', 't1');
  m.sendMessage('t1', 'TRIGGER_CRON');
  const [activity] = await scheduledP;
  expect(activity).toContain('*/5 * * * *');
});

it("still emits 'idle' (not 'scheduled') for an ordinary turn with no tool calls", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawScheduled = false;
  const onScheduled = (eid: string) => { if (eid === 't1') sawScheduled = true; };
  m.on('scheduled', onScheduled);
  m.sendMessage('t1', 'hello');
  await idleP;
  m.off('scheduled', onScheduled);
  expect(sawScheduled).toBe(false);
});

it('resets the wake-tool memo after each turn: ScheduleWakeup then a plain turn ends the SECOND one on idle, not a stale scheduled', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const firstScheduled = waitForManagerEvent(m, 'scheduled', 't1');
  m.sendMessage('t1', 'TRIGGER_SCHEDULE');
  await firstScheduled;
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'hello'); // a fresh turn with no tool call — must NOT reuse the prior memo
  await idleP;
});

// --- declared status (report_status) + the undeclared question-heuristic backstop --------
//
// noteDeclaredStatus stores a per-turn declaration that is consumed ONCE at the `result`
// boundary (same lifecycle as the wake-tool memo above); with nothing declared, the `result`
// handler falls back to looksLikeQuestion on the closing assistant text.

it("undeclared: a turn whose closing text reads as a question emits 'needs-help' (inferred), not 'idle'", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  let sawIdle = false;
  const onIdle = (eid: string) => { if (eid === 't1') sawIdle = true; };
  m.on('idle', onIdle);
  m.sendMessage('t1', 'I rewired the rail. Does that look right to you?');
  const [detail] = await needsHelpP;
  m.off('idle', onIdle);
  expect(sawIdle).toBe(false);
  expect(detail.inferred).toBe(true);
  expect(detail.ask).toContain('Does that look right to you?'); // fake echoes 'echo:' + text
  expect(detail.summary).toBe(detail.ask); // undeclared: ask and summary are the same closing text
});

it("undeclared: a turn whose closing text reads as a completion report emits 'idle', not 'needs-help'", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawNeedsHelp = false;
  const onNeedsHelp = (eid: string) => { if (eid === 't1') sawNeedsHelp = true; };
  m.on('needs-help', onNeedsHelp);
  m.sendMessage('t1', 'Merged to main. 6 commits, all green.');
  await idleP;
  m.off('needs-help', onNeedsHelp);
  expect(sawNeedsHelp).toBe(false);
});

it("undeclared idle carries detail.declared === false — the heuristic-said-no branch never claims a declaration", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'Merged to main. 6 commits, all green.');
  const [detail] = await idleP;
  expect(detail).toEqual({ declared: false });
});

it("declared needs_you: noteDeclaredStatus wins over the text heuristic and emits 'needs-help' (not inferred)", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'blocked on a decision', ask: 'Which provider?' });
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  // Closing text reads as a plain completion report — the DECLARATION must still win.
  m.sendMessage('t1', 'All done here.');
  const [detail] = await needsHelpP;
  expect(detail).toEqual({ ask: 'Which provider?', summary: 'blocked on a decision', inferred: false });
});

it('declared needs_you with no `ask` falls back to the summary', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'need a decision' });
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  m.sendMessage('t1', 'hello');
  const [detail] = await needsHelpP;
  expect(detail.ask).toBe('need a decision');
  expect(detail.summary).toBe('need a decision');
});

it("declared done: noteDeclaredStatus wins over the text heuristic and emits 'idle', even when the closing text reads as a question", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'done', summary: 'shipped it' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawNeedsHelp = false;
  const onNeedsHelp = (eid: string) => { if (eid === 't1') sawNeedsHelp = true; };
  m.on('needs-help', onNeedsHelp);
  m.sendMessage('t1', 'Does that look right to you?'); // would infer needs-help if undeclared
  await idleP;
  m.off('needs-help', onNeedsHelp);
  expect(sawNeedsHelp).toBe(false);
});

it("declared blocked: falls through to 'idle', NOT 'needs-help' — a thread waiting on another agent still proceeds without the human", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'blocked', summary: 'waiting on Agent B', blocker: 'Agent B' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  let sawNeedsHelp = false;
  const onNeedsHelp = (eid: string) => { if (eid === 't1') sawNeedsHelp = true; };
  m.on('needs-help', onNeedsHelp);
  m.sendMessage('t1', 'hello');
  const [detail] = await idleP;
  m.off('needs-help', onNeedsHelp);
  expect(sawNeedsHelp).toBe(false);
  // The information that used to be destroyed at this exact event boundary: `idle` alone
  // can't tell a blocked thread apart from a finished one, so `state`/`blocker` carry it
  // through for noteTurnOutcome to persist (see manager.ts's IStructuredManager doc comment).
  expect(detail).toEqual({ declared: true, state: 'blocked', blocker: 'Agent B' });
});

it("declared blocked with no `blocker` text omits the key entirely, rather than persisting an empty one", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'blocked', summary: 'waiting on something' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'hello');
  const [detail] = await idleP;
  expect(detail).toEqual({ declared: true, state: 'blocked' });
});

it("declared idle (done or blocked) carries detail.declared === true — distinguishable from the undeclared branch's { declared: false }", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'done', summary: 'shipped it' });
  const idleP = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'All done here.');
  const [detail] = await idleP;
  // `state: 'done'` distinguishes this from the 'blocked' case above — both settle idle with
  // declared: true, but only 'blocked' means the thread is queued behind something.
  expect(detail).toEqual({ declared: true, state: 'done' });
});

it('a wake-tool call takes precedence over a non-needs_you declaration in the SAME turn: emits scheduled, not idle', async () => {
  // A pending timer is an observable fact; a 'done'/'blocked' declaration is only a claim
  // that can contradict it (e.g. the agent calls ScheduleWakeup AND declares done in the
  // same turn) — the fact must win, since the thread isn't actually finished.
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'done', summary: 'done for now' });
  const scheduledP = waitForManagerEvent(m, 'scheduled', 't1');
  let sawIdle = false;
  const onIdle = (eid: string) => { if (eid === 't1') sawIdle = true; };
  m.on('idle', onIdle);
  m.sendMessage('t1', 'TRIGGER_SCHEDULE'); // last tool call this turn is ScheduleWakeup
  await scheduledP;
  m.off('idle', onIdle);
  expect(sawIdle).toBe(false);
});

it('declared needs_you still wins over a wake-tool call in the SAME turn: emits needs-help, not scheduled', async () => {
  // The one case where a declaration still beats the wake-scheduler fact: a question
  // blocks the thread on the human regardless of any pending timer.
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'needs_you', summary: 'need a decision', ask: 'Which one?' });
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  let sawScheduled = false;
  const onScheduled = (eid: string) => { if (eid === 't1') sawScheduled = true; };
  m.on('scheduled', onScheduled);
  m.sendMessage('t1', 'TRIGGER_SCHEDULE'); // last tool call this turn is ScheduleWakeup
  const [detail] = await needsHelpP;
  m.off('scheduled', onScheduled);
  expect(sawScheduled).toBe(false);
  expect(detail).toEqual({ ask: 'Which one?', summary: 'need a decision', inferred: false });
});

it('a declaration is consumed ONCE: the turn after a declared one falls back to the heuristic again', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.noteDeclaredStatus('t1', { state: 'done', summary: 'first turn done' });
  const firstIdle = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'Does this look right?'); // declared 'done' wins this turn
  await firstIdle;

  // Second turn: no fresh declaration — the stale one must NOT be reused. Closing text
  // reads as a question, so this settles via the heuristic as needs-help.
  const needsHelpP = waitForManagerEvent(m, 'needs-help', 't1');
  m.sendMessage('t1', 'Should I proceed?');
  const [detail] = await needsHelpP;
  expect(detail.inferred).toBe(true);
});

it('noteDeclaredStatus on an unknown/dead terminal id is a silent no-op', () => {
  expect(() => m.noteDeclaredStatus('does-not-exist', { state: 'done', summary: 'x' })).not.toThrow();
});

it('re-spawn: old child exit does not evict the replacement session (Fix 1 regression)', async () => {
  // First spawn — wait for init so the child is running
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');

  // Re-spawn the same id: kill() is called inside spawn(), then a new child is inserted
  spawnFake(m, 't1');

  // Give the OLD child's 'exit' event time to fire (it was killed, so it exits quickly)
  await new Promise((r) => setTimeout(r, 200));

  // The new (replacement) session must still be alive — the stale exit handler must
  // not have deleted it from the map
  expect(m.isAlive('t1')).toBe(true);
});

it('delivers the result frame before settling the turn', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const order: string[] = [];
  m.on('event', (_id, ev) => { if (ev.type === 'result') order.push('result'); });
  m.on('idle', () => order.push('idle'));
  const settled = waitForManagerEvent(m, 'idle', 't1');
  m.sendMessage('t1', 'hello');
  await settled;
  expect(order).toEqual(['result', 'idle']);
});

it('kill emits one exit and the old child cannot settle a replacement', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const exits: string[] = [];
  m.on('exit', (id) => exits.push(id));
  m.kill('t1');
  expect(exits).toEqual(['t1']);
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  expect(m.isAlive('t1')).toBe(true);
  expect(exits).toEqual(['t1']);
});

// #76: a resume whose transcript is gone. Claude's only reason is in errors[] and on stderr, so
// the manager names the lost id (the service stops reviving it) and the exit carries a stderr tail.
it('a resume whose conversation is gone: conversation-lost with the id, and the exit carries the stderr tail', async () => {
  const m = new StructuredSessionManager();
  const lost = waitForManagerEvent(m, 'conversation-lost', 'tLost');
  const exited = waitForManagerEvent(m, 'exit', 'tLost');
  m.spawn('tLost', { command: process.execPath, args: [fake, '-r', 'gone-session'], workDir: process.cwd() });
  expect(await lost).toEqual(['gone-session']);
  const [code, detail] = await exited;
  expect(code).toBe(1);
  expect(detail).toContain('No conversation found with session ID: gone-session');
});

// A server that did not connect is named in the thread, once.
it('names an MCP server that failed to connect, once, whether or not the hosted check is on', async () => {
  const m = new StructuredSessionManager();
  const notices = (): any[] => m.getEvents('tF').filter((e: any) => e.subtype === 'dispatch_notice');
  m.spawn('tF', { command: process.execPath, args: [fake], workDir: process.cwd() });
  await waitForEvent(m, 'tF', (e) => e.type === 'system' && e.subtype === 'init');
  const frame = JSON.stringify({ mcp_servers: [{ name: 'dispatch', status: 'connected' }, { name: 'monarch', status: 'failed' }] });
  m.sendMessage('tF', `TRIGGER_INIT:${frame}`);
  await waitForEvent(m, 'tF', () => notices().length === 1);
  expect(notices()[0].message).toContain('monarch');
  expect(notices()[0].message).not.toContain('dispatch,');
  m.sendMessage('tF', `TRIGGER_INIT:${frame}`);
  await waitForEvent(m, 'tF', () => m.getEvents('tF').filter((x: any) => x.type === 'result').length >= 2);
  await new Promise((r) => setTimeout(r, 30));
  expect(notices()).toHaveLength(1);
});

// thread.mcp.failed: one machine-readable event per failed server, live and in the ring, once per server.
it('emits a thread.mcp.failed event per failed server: server, reason, duration; once', async () => {
  const m = new StructuredSessionManager();
  const live: any[] = [];
  m.on('event', (id: string, e: any) => { if (id === 'tE' && e?.subtype === 'mcp_failed') live.push(e); });
  const failedEvents = (): any[] => m.getEvents('tE').filter((e: any) => e.subtype === 'mcp_failed');
  m.spawn('tE', { command: process.execPath, args: [fake], workDir: process.cwd() });
  await waitForEvent(m, 'tE', (e) => e.type === 'system' && e.subtype === 'init');
  const frame = JSON.stringify({ mcp_servers: [
    { name: 'dispatch', status: 'connected' },
    { name: 'slow', status: 'failed', error: 'Connection to MCP server "slow" timed out after 30000ms' },
    { name: 'broken', status: 'failed' },
    { name: 'login', status: 'needs-auth' },
  ] });
  m.sendMessage('tE', `TRIGGER_INIT:${frame}`);
  await waitForEvent(m, 'tE', () => failedEvents().length === 3);
  const byName = Object.fromEntries(failedEvents().map((e) => [e.server, e]));
  expect(byName.slow).toMatchObject({ type: 'system', event: 'thread.mcp.failed', harness: 'claude-code', reason: 'timeout', status: 'failed', timeoutMs: 30_000 });
  expect(byName.broken).toMatchObject({ reason: 'error', status: 'failed' });
  expect(byName.login).toMatchObject({ reason: 'error', status: 'needs-auth' });
  for (const e of failedEvents()) { expect(typeof e.durationMs).toBe('number'); expect(e.durationMs).toBeGreaterThanOrEqual(0); }
  expect(byName.dispatch).toBeUndefined();
  expect(live.map((e) => e.server).sort()).toEqual(['broken', 'login', 'slow']);
  m.sendMessage('tE', `TRIGGER_INIT:${frame}`);
  await waitForEvent(m, 'tE', () => m.getEvents('tE').filter((x: any) => x.type === 'result').length >= 2);
  await new Promise((r) => setTimeout(r, 30));
  expect(failedEvents()).toHaveLength(3);
});

// A refused resume never answered the message sent to it. The manager hands that message back, once,
// so the daemon can send it to a new conversation instead of dropping it.
it('a refused resume hands back the message it never answered, once', async () => {
  const m = new StructuredSessionManager();
  const lost = waitForManagerEvent(m, 'conversation-lost', 'tTake');
  m.spawn('tTake', { command: process.execPath, args: [fake, '-r', 'gone-session'], workDir: process.cwd() });
  m.sendMessage('tTake', 'hello again', 'user');
  await lost;
  expect(m.takeUnanswered('tTake')).toEqual([{ content: 'hello again', source: 'user' }]);
  expect(m.takeUnanswered('tTake')).toEqual([]);
});

// Review finding: Node can fire the child's 'exit' before its stdout is drained. Claude's error
// frame must still be read when it lands after 'exit', or the doomed resume repeats (#76).
it('reads a lost-conversation frame that lands after the process exited', async () => {
  const m = new StructuredSessionManager();
  const lost = waitForManagerEvent(m, 'conversation-lost', 'tLate');
  const exited = waitForManagerEvent(m, 'exit', 'tLate');
  m.spawn('tLate', { command: process.execPath, args: [fake, '-r', 'gone-late'], workDir: process.cwd() });
  expect(await lost).toEqual(['gone-late']);
  const [code, detail] = await exited;
  expect(code).toBe(1);
  expect(detail).toContain('No conversation found with session ID: gone-late');
});

// Review round 2: while the manager waits for a dead CLI's streams to drain, the session is not
// alive (a send must start a new process, not vanish into a closed stdin), and a kill() in that
// window emits 'exit' once, with the real code.
it('a CLI that exited but is still draining is not alive', async () => {
  const m = new StructuredSessionManager();
  let exitAt = 0;
  m.on('exit', (id: string) => { if (id === 'tDrain') exitAt = Date.now(); });
  m.spawn('tDrain', { command: process.execPath, args: [fake, '-r', 'gone-late'], workDir: process.cwd() });
  await waitFor(() => !m.isAlive('tDrain'), 3000);
  const deadAt = Date.now();
  await waitFor(() => exitAt > 0, 3000);
  expect(deadAt).toBeLessThan(exitAt);
});

it('kill() while a dead CLI drains emits exit once, with its real code', async () => {
  const m = new StructuredSessionManager();
  const exits: number[] = [];
  m.on('exit', (id: string, code: number) => { if (id === 'tKill') exits.push(code); });
  m.spawn('tKill', { command: process.execPath, args: [fake, '-r', 'gone-late'], workDir: process.cwd() });
  await waitFor(() => !m.isAlive('tKill'), 3000);
  m.kill('tKill');
  await new Promise((r) => setTimeout(r, 1500));
  expect(exits).toEqual([1]);
});

it('kill() while only stdout drains (stderr already closed) still emits exit once', async () => {
  const m = new StructuredSessionManager();
  const exits: number[] = [];
  m.on('exit', (id: string, code: number) => { if (id === 'tOut') exits.push(code); });
  m.spawn('tOut', { command: process.execPath, args: [fake, '-r', 'gone-late-out'], workDir: process.cwd() });
  await waitFor(() => !m.isAlive('tOut'), 3000);
  m.kill('tOut');
  await new Promise((r) => setTimeout(r, 1500));
  expect(exits).toEqual([1]);
});

// 2026-10-12: an agent's `pkill -f until` stopped 14 agent threads. Every thread refuses a kill by
// name or pattern, even an ungoverned, auto-allowing one, and tells the model to kill by PID.
it('denies a kill by name or pattern on any thread, with the kill-by-PID advice', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.sendMessage('t1', 'TRIGGER_BASH:pkill -f until');
  const ev = await waitForEvent(m, 't1', (e) => e.type === 'user' && /WROTE|DENIED/.test(JSON.stringify(e)));
  expect(ev.message.content[0].content).toBe('DENIED');
  expect(ev.message.content[0].message).toMatch(/by PID/);
});

it('still auto-allows a kill by PID', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.sendMessage('t1', 'TRIGGER_BASH:kill 12345');
  const ev = await waitForEvent(m, 't1', (e) => e.type === 'user' && /WROTE|DENIED/.test(JSON.stringify(e)));
  expect(ev.message.content[0].content).toBe('WROTE');
});

it("emits 'busy' for a turn the CLI starts itself, so its end settles (thread reports reached Chat once)", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const order: string[] = [];
  m.on('busy', (id: string) => { if (id === 't1') order.push('busy'); });
  m.on('idle', (id: string) => { if (id === 't1') order.push('idle'); });
  m.sendMessage('t1', 'TRIGGER_SELF_TURN');
  await waitFor(() => order.length >= 4, 3000);
  expect(order).toEqual(['busy', 'idle', 'busy', 'idle']);
});

it("does not open a turn for sub-agent frames or a trailing stream stop after a result", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const order: string[] = [];
  m.on('busy', (id: string) => { if (id === 't1') order.push('busy'); });
  m.on('idle', (id: string) => { if (id === 't1') order.push('idle'); });
  m.sendMessage('t1', 'TRIGGER_STRAY_FRAMES');
  await waitForEvent(m, 't1', (e) => e.type === 'stream_event' && e.event?.type === 'content_block_stop');
  expect(order).toEqual(['busy', 'idle']);
});

it("opens a turn for a streamed message_start the CLI sends itself", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const order: string[] = [];
  m.on('busy', (id: string) => { if (id === 't1') order.push('busy'); });
  m.sendMessage('t1', 'TRIGGER_STREAM_SELF_TURN');
  await waitFor(() => order.length >= 2, 3000);
  expect(order).toEqual(['busy', 'busy']);
});

it("compact() streams system frames only and opens no turn", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  const order: string[] = [];
  m.on('busy', (id: string) => { if (id === 't1') order.push('busy'); });
  m.compact('t1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.compact_result === 'success');
  expect(order).toEqual([]);
});

it('a key a failing child writes to stderr never reaches the log or the exit event', async () => {
  const key = `dtk_${'Z'.repeat(43)}`;
  const m = new StructuredSessionManager();
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
  try {
    const exited = new Promise<any[]>((resolve) => m.on('exit', (...a: any[]) => resolve(a)));
    m.spawn('keyed', {
      command: process.execPath,
      args: ['-e', 'process.stderr.write("boom " + process.env.DISPATCH_AUTH + "\\n"); process.exit(1)'],
      workDir: process.cwd(),
      env: { DISPATCH_AUTH: key },
    });
    const [, code, detail] = await exited;
    expect(code).toBe(1);
    expect(String(detail)).toContain('boom');
    expect(String(detail)).not.toContain(key);
    expect(logged.join('\n')).toContain('boom');
    expect(logged.join('\n')).not.toContain(key);
  } finally {
    spy.mockRestore();
    m.killAll();
  }
});

it('a key split across two stderr writes never reaches the log or the exit event', async () => {
  const key = `dtk_${'W'.repeat(43)}`;
  const m = new StructuredSessionManager();
  const logged: string[] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
  try {
    const exited = new Promise<any[]>((resolve) => m.on('exit', (...a: any[]) => resolve(a)));
    const script = 'const k = process.env.DISPATCH_AUTH; process.stderr.write("boom " + k.slice(0, 24));'
      + ' setTimeout(() => { process.stderr.write(k.slice(24) + "\\n"); process.exit(1); }, 150)';
    m.spawn('split', { command: process.execPath, args: ['-e', script], workDir: process.cwd(), env: { DISPATCH_AUTH: key } });
    const [, code, detail] = await exited;
    expect(code).toBe(1);
    expect(String(detail)).toContain('boom');
    expect(String(detail)).not.toContain(key);
    expect(String(detail)).not.toContain('W'.repeat(20));
    expect(logged.join('\n')).not.toContain('W'.repeat(20));
  } finally {
    spy.mockRestore();
    m.killAll();
  }
});

it('a key in a spawn error never reaches the event ring', async () => {
  const key = `dtk_${'Y'.repeat(43)}`;
  const m = new StructuredSessionManager();
  try {
    m.spawn('keyed2', { command: `/nonexistent/${key}`, args: [], workDir: process.cwd() });
    const e = await waitForEvent(m, 'keyed2', (x) => x.subtype === 'spawn_error');
    expect(JSON.stringify(e)).not.toContain(key);
  } finally { m.killAll(); }
});

// --- usage limits (limits/detect.ts): a pause, never a failure ---

it("a usage-limit stop emits 'usage-limit' (kind, structured reset) and 'scheduled', never 'failed'", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const failed = vi.fn();
  m.on('failed', failed);
  const limitP = waitForManagerEvent(m, 'usage-limit', 't1');
  const scheduledP = waitForManagerEvent(m, 'scheduled', 't1');
  m.sendMessage('t1', 'TRIGGER_LIMIT:five_hour:1792818600');
  const [limit] = await limitP;
  expect(limit).toMatchObject({ kind: 'session', resetsAt: 1792818600 * 1000 });
  const [activity] = await scheduledP;
  expect(activity).toMatch(/^Paused: session limit/);
  await new Promise((r) => setTimeout(r, 100));
  expect(failed).not.toHaveBeenCalled();
});

it('a weekly limit is kind weekly', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const limitP = waitForManagerEvent(m, 'usage-limit', 't1');
  m.sendMessage('t1', 'TRIGGER_LIMIT:seven_day:1793000000');
  expect((await limitP)[0]).toMatchObject({ kind: 'weekly', resetsAt: 1793000000 * 1000 });
});

it('a limit with only the words (no structured reset) is read from the text', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const limitP = waitForManagerEvent(m, 'usage-limit', 't1');
  m.sendMessage('t1', 'TRIGGER_LIMIT_TEXT');
  const [limit] = await limitP;
  expect(limit.kind).toBe('session');
  expect(limit.resetsAt).toBeGreaterThan(Date.now() - 1000);
});

it('an ordinary error result is still failed, not a limit', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const limit = vi.fn();
  m.on('usage-limit', limit);
  const failedP = waitForManagerEvent(m, 'failed', 't1');
  m.sendMessage('t1', 'TRIGGER_ERROR_PLAIN');
  await failedP;
  expect(limit).not.toHaveBeenCalled();
});

it("a rate_limit_event is emitted as 'rate-limit' with its info, and is not a pause", async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const usageLimit = vi.fn();
  m.on('usage-limit', usageLimit);
  const p = waitForManagerEvent(m, 'rate-limit', 't1');
  m.sendMessage('t1', 'TRIGGER_RATE_EVENT');
  const [info] = await p;
  expect(info).toMatchObject({ rateLimitType: 'five_hour', utilization: 0.62 });
  await new Promise((r) => setTimeout(r, 100));
  expect(usageLimit).not.toHaveBeenCalled();
});

it('the rate-limit and usage-limit events carry the account the process was spawned on (plan 2026-12-21, 2.3)', async () => {
  m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), accountId: 'u1' });
  spawnFake(m, 't2'); // no account: the events say null, never a guess
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  await waitForEvent(m, 't2', (e) => e.type === 'system' && e.subtype === 'init');
  const rate1 = waitForManagerEvent(m, 'rate-limit', 't1');
  const rate2 = waitForManagerEvent(m, 'rate-limit', 't2');
  m.sendMessage('t1', 'TRIGGER_RATE_EVENT');
  m.sendMessage('t2', 'TRIGGER_RATE_EVENT');
  expect((await rate1)[1]).toBe('u1');
  expect((await rate2)[1]).toBeNull();
  const limit1 = waitForManagerEvent(m, 'usage-limit', 't1');
  m.sendMessage('t1', 'TRIGGER_LIMIT:five_hour:1792818600');
  expect((await limit1)[1]).toBe('u1');
});

it('a rate_limit_event below any warning level still carries unifiedWindows (CLI 2.1.316, #127)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const p = waitForManagerEvent(m, 'rate-limit', 't1');
  m.sendMessage('t1', 'TRIGGER_RATE_EVENT:0.46:0.21');
  const [info] = await p;
  expect(info).toMatchObject({ status: 'allowed', utilization: 0.46, unifiedWindows: { five_hour: { utilization: 0.46 }, seven_day: { utilization: 0.21 } } });
});

// W1-D (stall watchdog): the time of the last frame the CLI sent.
it('lastFrameAt moves when a frame arrives', async () => {
  expect(m.lastFrameAt('t1')).toBeUndefined(); // no session
  const before = Date.now();
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'init');
  const first = m.lastFrameAt('t1')!;
  expect(first).toBeGreaterThanOrEqual(before);
  await new Promise((r) => setTimeout(r, 15));
  expect(m.lastFrameAt('t1')).toBe(first); // no frame, no move
  m.sendMessage('t1', 'hello');
  await waitForEvent(m, 't1', (e) => e.type === 'assistant');
  expect(m.lastFrameAt('t1')!).toBeGreaterThan(first);
  m.kill('t1');
  expect(m.lastFrameAt('t1')).toBeUndefined();
});

// Hosted MCP rule (os/hosted-mcp-policy.ts): the first init frame's servers are logged, and a server
// Dispatch did not pass gives a warning line and a notice in the thread.
it('mcpExpected: the init frame servers are logged; an unexpected one warns in the log and in the thread', async () => {
  const { setBoxLogForTest } = await import('../../src/os/box-log.js');
  const lines: any[] = [];
  setBoxLogForTest({ sink: (l) => lines.push(JSON.parse(l)), enabled: true });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const servers = [{ name: 'dispatch', status: 'connected' }, { name: 'acumatica', status: 'connected' }, { name: 'claude.ai Gmail', status: 'pending' }];
    m.spawn('t1', { command: process.execPath, args: [fake], workDir: process.cwd(), env: { FAKE_MCP_SERVERS: JSON.stringify(servers) }, mcpExpected: ['dispatch', 'acumatica'] });
    const notice = await waitForEvent(m, 't1', (e) => e.type === 'system' && e.subtype === 'dispatch_notice');
    expect(notice).toMatchObject({ level: 'warning' });
    expect(notice.message).toContain('claude.ai Gmail');
    expect(lines.find((l) => l.event === 'thread.mcp')).toMatchObject({ level: 'info', thread: 't1', servers: ['dispatch', 'acumatica', 'claude.ai Gmail'], unexpected: ['claude.ai Gmail'] });
    expect(lines.find((l) => l.event === 'thread.mcp.unexpected')).toMatchObject({ level: 'warn', unexpected: ['claude.ai Gmail'] });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('WARNING thread t1'))).toBe(true);
    // Only the expected servers: one info line, no warning, no notice.
    lines.length = 0;
    m.spawn('t2', { command: process.execPath, args: [fake], workDir: process.cwd(), env: { FAKE_MCP_SERVERS: JSON.stringify(servers.slice(0, 2)) }, mcpExpected: ['dispatch', 'acumatica'] });
    await waitForEvent(m, 't2', (e) => e.type === 'system' && e.subtype === 'init');
    await new Promise((r) => setTimeout(r, 50));
    expect(lines.map((l) => l.event).filter((e) => e !== 'thread.model')).toEqual(['thread.mcp']);
    // The first init frame also names the model the CLI runs (no model was asked for: it matches).
    expect(lines.find((l) => l.event === 'thread.model')).toMatchObject({ thread: 't2', harness: 'claude-code', requested: null, match: true });
    expect(m.getEvents('t2').some((e: any) => e.subtype === 'dispatch_notice')).toBe(false);
    // An Artifact tool in the init frame's tools is reported the same way (it publishes outside the platform).
    m.kill('t2');
    lines.length = 0;
    m.spawn('t2', { command: process.execPath, args: [fake], workDir: process.cwd(), env: { FAKE_MCP_SERVERS: JSON.stringify(servers.slice(0, 2)), FAKE_TOOLS: JSON.stringify(['Bash', 'Artifact', 'ArtifactData']) }, mcpExpected: ['dispatch', 'acumatica'] });
    const n2 = await waitForEvent(m, 't2', (e) => e.type === 'system' && e.subtype === 'dispatch_notice');
    expect(n2.message).toContain('Artifact, ArtifactData');
    expect(lines.find((l) => l.event === 'thread.mcp.unexpected')).toMatchObject({ level: 'warn', tools: ['Artifact', 'ArtifactData'] });
  } finally {
    warn.mockRestore();
    setBoxLogForTest();
  }
});

it('mcpExpected: every init frame is checked; a later connector, a connector tool and a frame with no server list warn once each', async () => {
  const { setBoxLogForTest } = await import('../../src/os/box-log.js');
  const lines: any[] = [];
  setBoxLogForTest({ sink: (l) => lines.push(JSON.parse(l)), enabled: true });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const notices = (): any[] => m.getEvents('t3').filter((e: any) => e.subtype === 'dispatch_notice');
  try {
    const ok = [{ name: 'dispatch', status: 'connected' }];
    m.spawn('t3', { command: process.execPath, args: [fake], workDir: process.cwd(), env: { FAKE_MCP_SERVERS: JSON.stringify(ok), FAKE_TOOLS: JSON.stringify(['Bash', 'mcp__dispatch__read_thread']) }, mcpExpected: ['dispatch'] });
    await waitForEvent(m, 't3', (e) => e.type === 'system' && e.subtype === 'init');
    await new Promise((r) => setTimeout(r, 50));
    expect(notices()).toHaveLength(0);
    // A later init frame (the next turn) with a connector's tool but no such server in the list.
    m.sendMessage('t3', `TRIGGER_INIT:${JSON.stringify({ mcp_servers: ok, tools: ['Bash', 'mcp__claude_ai_Gmail__send_message'] })}`);
    await waitForEvent(m, 't3', (e) => e.subtype === 'dispatch_notice');
    expect(notices()[0].message).toContain('mcp__claude_ai_Gmail__send_message');
    expect(lines.find((l) => l.event === 'thread.mcp.unexpected')).toMatchObject({ thread: 't3', tools: ['mcp__claude_ai_Gmail__send_message'] });
    // The same frame again: no second warning.
    m.sendMessage('t3', `TRIGGER_INIT:${JSON.stringify({ mcp_servers: ok, tools: ['mcp__claude_ai_Gmail__send_message'] })}`);
    await waitForEvent(m, 't3', (e) => e.type === 'result' && m.getEvents('t3').filter((x: any) => x.type === 'result').length >= 2);
    await new Promise((r) => setTimeout(r, 30));
    expect(notices()).toHaveLength(1);
    // A server that loads after the first frame.
    m.sendMessage('t3', `TRIGGER_INIT:${JSON.stringify({ mcp_servers: [...ok, { name: 'late', status: 'connected' }] })}`);
    await waitForEvent(m, 't3', () => notices().length === 2);
    expect(notices()[1].message).toContain('late');
    // A frame with no server list.
    m.sendMessage('t3', `TRIGGER_INIT:${JSON.stringify({ tools: ['Bash'] })}`);
    await waitForEvent(m, 't3', () => notices().length === 3);
    expect(notices()[2].message).toMatch(/did not report which tools/);
    expect(lines.some((l) => l.event === 'thread.mcp.unexpected' && l.reason === 'no server list in the init frame')).toBe(true);
  } finally {
    warn.mockRestore();
    setBoxLogForTest();
    m.kill('t3');
  }
});

// A resumed CLI reports its whole session lifetime in the first result. The mark lets the
// usage normalizer treat that frame as a baseline (analytics/normalize.ts). A NEW conversation
// starts at zero: its first result is a true figure and gets no mark.
it('marks the first result frame of a resumed CLI process as firstResult, and no frame of a new one', async () => {
  const results: any[] = [];
  m.on('event', (id, ev) => { if (id === 't1' && ev.type === 'result') results.push(ev); });
  const turn = async () => { const settled = waitForManagerEvent(m, 'idle', 't1'); m.sendMessage('t1', 'hello'); await settled; };
  spawnFake(m, 't1'); // a new conversation
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  await turn(); await turn();
  expect(results.map((r) => r.telemetry?.firstResult === true)).toEqual([false, false]);
  expect(results[0].telemetry.counterScope).toBe(results[1].telemetry.counterScope);
  m.spawn('t1', { command: process.execPath, args: [fake, '-r', 'sess-fake'], workDir: process.cwd() }); // a restart that resumes
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  await turn(); await turn();
  expect(results).toHaveLength(4);
  expect(results.slice(2).map((r) => r.telemetry?.firstResult === true)).toEqual([true, false]);
  expect(results[2].telemetry.counterScope).not.toBe(results[0].telemetry.counterScope);
});

it('inFlight counts the messages in the CLI that no result has answered yet (share review 2, H1)', async () => {
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  expect(m.inFlight('t1')).toBe(0);
  m.sendMessage('t1', 'one');
  m.sendMessage('t1', 'two');
  expect(m.inFlight('t1')).toBe(2);
  await waitFor(() => m.inFlight('t1') === 0);
  expect(m.inFlight('nobody')).toBe(0);
});

it('inputNote puts a daemon note before the message on the wire only (share review 2, H3)', async () => {
  const notes: (string | undefined)[] = [];
  (m as any).inputNote = (_id: string, source?: string) => { notes.push(source); return source === 'user' ? 'NOTE-1' : null; };
  spawnFake(m, 't1');
  await waitForEvent(m, 't1', (e) => e.type === 'system');
  m.sendMessage('t1', 'hello', 'user');
  const a = await waitForEvent(m, 't1', (e) => e.type === 'assistant');
  expect(JSON.stringify(a)).toContain('NOTE-1');
  const echo = m.getEvents('t1').find((e: any) => e.type === 'user');
  expect(JSON.stringify(echo)).not.toContain('NOTE-1');
  expect(notes).toEqual(['user']);
});
