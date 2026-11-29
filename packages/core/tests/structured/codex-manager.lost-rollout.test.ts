// packages/core/tests/structured/codex-manager.lost-rollout.test.ts
//
// thread/resume can answer "no rollout found": the daemon runs Codex under a different folder
// (CODEX_HOME) than the one the thread was made in. The thread must say so in plain words, naming
// that folder. A coordinator offers a fresh thread with its persona, started by the person's next
// message, instead of sticking at `error` with "Codex thread is not connected".
import { it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { CodexStructuredSessionManager, isNoRollout, lostRolloutMessage } from '../../src/structured/codex-manager.js';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { StatusService } from '../../src/status/service.js';
import { subscribeHarnessEvents } from '../../src/runtime/adapter.js';

const fake = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fake-codex-app-server.mjs');
const FOLDER = '/mnt/c/Users/someone/.codex';

let m: CodexStructuredSessionManager;
let logPath: string;
beforeEach(() => {
  m = new CodexStructuredSessionManager();
  logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-lost-rollout-')), 'requests.jsonl');
});
afterEach(() => { m.killAll(); });

const spawnLost = (id: string, opts: any = {}) => m.spawn(id, {
  command: process.execPath,
  args: [fake],
  workDir: process.cwd(),
  resumeId: 'thread-gone-1',
  env: { CODEX_FAKE_RESUME_NO_ROLLOUT: '1', CODEX_HOME: FOLDER, CODEX_FAKE_LOG: logPath },
  ...opts,
});

function logged(method: string): any[] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.method === method);
}

function waitFor(event: string, id: string, timeoutMs = 8000): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { m.off(event as any, on); reject(new Error(`timeout waiting for '${event}'`)); }, timeoutMs);
    const on = (eid: string, ...rest: any[]) => { if (eid === id) { clearTimeout(t); m.off(event as any, on); resolve(rest); } };
    m.on(event as any, on);
  });
}

it('recognizes the codex-cli answer', () => {
  expect(isNoRollout(new Error('no rollout found for thread id 01a1f43e'))).toBe(true);
  expect(isNoRollout(new Error('app-server exited'))).toBe(false);
});

it('a plain thread fails with a message naming the Codex folder in use', async () => {
  const failed = waitFor('failed', 't1');
  spawnLost('t1');
  await failed;
  const err: any = m.getEvents('t1').find((e: any) => e.type === 'system' && e.subtype === 'spawn_error');
  expect(err.message).toBe(lostRolloutMessage(FOLDER, false));
  expect(err.message).toContain(FOLDER);
  expect(err.message).not.toMatch(/Error:/);
});

it('a coordinator waits for the person with an offer, not an error', async () => {
  let failed = false;
  m.on('failed', (id: string) => { if (id === 'c1') failed = true; });
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  const [detail] = await help;
  expect(detail.ask).toContain(FOLDER);
  expect(detail.ask).toMatch(/starts a fresh Codex thread/);
  expect(detail.ask).toMatch(/To keep the old conversation, set the right Codex folder and restart Dispatch/);
  expect(failed).toBe(false);
  const notice: any = m.getEvents('c1').find((e: any) => e.type === 'system' && e.subtype === 'dispatch_notice');
  expect(notice.message).toBe(lostRolloutMessage(FOLDER, true));
});

it("the person's message starts a fresh thread with the persona and replaces the lost id", async () => {
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  await help;
  const session = waitFor('session', 'c1');
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'hello again', 'user');
  const [threadId, replaced] = await session;
  await idle;
  expect(threadId).toBe('thread-fake-1');
  expect(replaced).toEqual({ replaces: 'thread-gone-1' });
  expect(m.getSessionId('c1')).toBe('thread-fake-1');
  const starts = logged('thread/start');
  expect(starts).toHaveLength(1);
  expect(starts[0].params.developerInstructions).toBe('PERSONA');
  expect(logged('turn/start')[0].params.threadId).toBe('thread-fake-1');
});

it("a peer's or the daemon's message is held, with no second alert, and goes to the fresh thread with the person's answer", async () => {
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  await help;
  let failed = false; let helps = 0;
  m.on('failed', (id: string) => { if (id === 'c1') failed = true; });
  m.on('needs-help', (id: string) => { if (id === 'c1') helps++; });
  m.sendMessage('c1', 'WORKER REPORT');
  m.sendMessage('c1', 'PEER NOTE');
  await new Promise((r) => setTimeout(r, 300));
  expect(failed).toBe(false);
  expect(helps).toBe(0);
  expect(logged('thread/start')).toHaveLength(0);
  expect(m.getEvents('c1').some((e: any) => e.type === 'result' && e.is_error)).toBe(false);
  const held = m.getEvents('c1').filter((e: any) => e.type === 'system' && /^Held until/.test(e.message ?? ''));
  expect(held).toHaveLength(1);
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'start over', 'user');
  await idle;
  const text = JSON.stringify(logged('turn/start')[0].params.input);
  expect(text).toContain('WORKER REPORT');
  expect(text).toContain('PEER NOTE');
  expect(text).toContain('start over');
});

it("a plain thread's message repeats the lost-rollout message, not 'not connected'", async () => {
  const failed = waitFor('failed', 't1');
  spawnLost('t1');
  await failed;
  const again = waitFor('failed', 't1');
  m.sendMessage('t1', 'hello', 'user');
  await again;
  expect(logged('thread/start')).toHaveLength(0);
  const result: any = m.getEvents('t1').find((e: any) => e.type === 'result' && e.is_error);
  expect(result.result).toBe(lostRolloutMessage(FOLDER, false));
});

const count = (event: string, id: string): (() => number) => {
  let n = 0;
  m.on(event as any, (eid: string) => { if (eid === id) n++; });
  return () => n;
};

it('N37 A: the message that woke the coordinator only shows the offer; the next one starts the fresh thread', async () => {
  const helps = count('needs-help', 'c1');
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  m.sendMessage('c1', 'wake up', 'user'); // queued before the resume fails
  await help;
  await new Promise((r) => setTimeout(r, 300));
  expect(logged('thread/start')).toHaveLength(0);
  expect(logged('turn/start')).toHaveLength(0);
  expect(helps()).toBe(1);
  const offers = m.getEvents('c1').filter((e: any) => (e.type === 'system' && e.subtype === 'dispatch_notice' && e.level === 'warning') || (e.type === 'result' && e.is_error));
  expect(offers).toHaveLength(1);
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'yes, start over', 'user');
  await idle;
  expect(logged('thread/start')).toHaveLength(1);
  expect(JSON.stringify(logged('turn/start')[0].params.input)).toContain('yes, start over');
  expect(JSON.stringify(logged('turn/start')[0].params.input)).not.toContain('wake up');
});

it("the daemon's continue prompt at boot neither doubles the offer nor the needs-help", async () => {
  const helps = count('needs-help', 'c1');
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  m.sendMessage('c1', 'Dispatch restarted. Continue.'); // the boot continue prompt, no source
  await help;
  await new Promise((r) => setTimeout(r, 300));
  expect(helps()).toBe(1);
  expect(m.getEvents('c1').filter((e: any) => e.type === 'result' && e.is_error)).toHaveLength(0);
  expect(m.getEvents('c1').filter((e: any) => e.type === 'system' && e.level === 'warning')).toHaveLength(1);
});

it('a thread that never ran a turn starts fresh silently with its persona', async () => {
  let failed = false; let helped = false;
  m.on('failed', (id: string) => { if (id === 'c1') failed = true; });
  m.on('needs-help', (id: string) => { if (id === 'c1') helped = true; });
  const session = waitFor('session', 'c1');
  spawnLost('c1', { coordinator: true, neverRan: true, systemPrompt: 'PERSONA' });
  const [threadId, detail] = await session;
  expect(threadId).toBe('thread-fake-1');
  expect(detail).toEqual({ replaces: 'thread-gone-1' });
  expect(logged('thread/start')[0].params.developerInstructions).toBe('PERSONA');
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'first message', 'user');
  await idle;
  expect(failed).toBe(false);
  expect(helped).toBe(false);
  const said = JSON.stringify(m.getEvents('c1'));
  expect(said).not.toContain(FOLDER);
  expect(said).not.toContain('fresh Codex thread');
});

it('crash, recovery resume, then a lost rollout: the fresh thread still replaces the stored id', async () => {
  const marker = path.join(path.dirname(logPath), 'lost');
  const pid = m.spawn('c1', {
    command: process.execPath, args: [fake], workDir: process.cwd(), coordinator: true, systemPrompt: 'PERSONA',
    env: { CODEX_HOME: FOLDER, CODEX_FAKE_LOG: logPath, CODEX_FAKE_NO_ROLLOUT_AFTER: marker },
  });
  const first = await waitFor('session', 'c1');
  expect(first[0]).toBe('thread-fake-1');
  fs.writeFileSync(marker, '1');
  const help = waitFor('needs-help', 'c1');
  process.kill(pid, 'SIGKILL');
  await help;
  // A second crash while the coordinator waits: its process number still moves to the new server.
  const restarted = waitFor('process-restarted', 'c1');
  const secondPid = (m as any).conn.pid as number;
  process.kill(secondPid, 'SIGKILL');
  const [newPid] = await restarted;
  expect(newPid).not.toBe(secondPid);
  await new Promise((r) => setTimeout(r, 300));
  const session = waitFor('session', 'c1');
  m.sendMessage('c1', 'start over', 'user');
  const [threadId, detail] = await session;
  expect(threadId).toBe('thread-fake-2');
  expect(detail).toEqual({ replaces: 'thread-fake-1' });
  expect(m.getSessionId('c1')).toBe('thread-fake-2');
});

it('a refused fresh start keeps the offer standing, and the next message retries', async () => {
  const marker = path.join(path.dirname(logPath), 'start-failed');
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA', env: { CODEX_FAKE_RESUME_NO_ROLLOUT: '1', CODEX_HOME: FOLDER, CODEX_FAKE_LOG: logPath, CODEX_FAKE_START_FAIL_ONCE: marker } });
  await help;
  let failed = false;
  m.on('failed', (id: string) => { if (id === 'c1') failed = true; });
  const again = waitFor('needs-help', 'c1');
  m.sendMessage('c1', 'start over', 'user');
  await again;
  expect(failed).toBe(false);
  expect(logged('thread/start')).toHaveLength(1);
  const session = waitFor('session', 'c1');
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'start over, again', 'user');
  const [threadId, detail] = await session;
  await idle;
  expect(threadId).toBe('thread-fake-1');
  expect(detail).toEqual({ replaces: 'thread-gone-1' });
  expect(logged('thread/start')).toHaveLength(2);
});

it('the fresh start re-applies the sandbox and approval policy with the persona', async () => {
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA', sandbox: 'read-only', approvalPolicy: 'untrusted' });
  await help;
  const resume = logged('thread/resume')[0].params;
  expect(resume).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'untrusted' });
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'start over', 'user');
  await idle;
  expect(logged('thread/start')[0].params).toMatchObject({ developerInstructions: 'PERSONA', sandbox: 'read-only', approvalPolicy: 'untrusted' });
});

it('the status shows the coordinator waiting for the person (needs_input)', async () => {
  const db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 'p', provider: 'codex', name: 'P', workingDir: '/tmp' });
  terminalsDb.create(db, { id: 'c1', sessionId: 'p', type: 'codex', label: 'C' });
  const status = new StatusService(db, { broadcast: () => {} });
  const dispose = subscribeHarnessEvents(m, () => 'codex', (event) => { status.accept(event, () => {}); });
  try {
    const help = waitFor('needs-help', 'c1');
    spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
    await help;
    expect(terminalsDb.getById(db, 'c1')!.status).toBe('needs_input');
  } finally { dispose(); db.close(); }
});

it('a message that woke a thread that never ran goes to its fresh thread', async () => {
  const idle = waitFor('idle', 'c1');
  spawnLost('c1', { coordinator: true, neverRan: true, systemPrompt: 'PERSONA' });
  m.sendMessage('c1', 'wake up', 'user'); // queued before the resume fails
  await idle;
  expect(logged('thread/start')).toHaveLength(1);
  expect(logged('turn/start')[0].params.threadId).toBe('thread-fake-1');
  expect(JSON.stringify(logged('turn/start')[0].params.input)).toContain('wake up');
});

it('N37: a thread that ran a turn after a silent replacement gets the offer on a later lost rollout', async () => {
  const marker = path.join(path.dirname(logPath), 'lost');
  fs.writeFileSync(marker, '1'); // the stored rollout is gone from the start
  const first = waitFor('session', 'c1');
  const pid = m.spawn('c1', {
    command: process.execPath, args: [fake], workDir: process.cwd(), coordinator: true, systemPrompt: 'PERSONA',
    resumeId: 'thread-gone-1', neverRan: true,
    env: { CODEX_HOME: FOLDER, CODEX_FAKE_LOG: logPath, CODEX_FAKE_NO_ROLLOUT_AFTER: marker },
  });
  // 1. the never-ran thread is replaced silently
  const [replacedId, detail] = await first;
  expect(replacedId).toBe('thread-fake-2');
  expect(detail).toEqual({ replaces: 'thread-gone-1' });
  // 2. a turn completes
  const idle = waitFor('idle', 'c1');
  m.sendMessage('c1', 'first real message', 'user');
  await idle;
  // 3. the app-server crashes and the resume succeeds
  fs.rmSync(marker);
  const restarted = waitFor('process-restarted', 'c1');
  process.kill(pid, 'SIGKILL');
  await restarted;
  await new Promise((r) => setTimeout(r, 300));
  expect(logged('thread/resume').length).toBeGreaterThan(0);
  // 4. the rollout is lost and the app-server crashes again
  fs.writeFileSync(marker, '1');
  const help = waitFor('needs-help', 'c1');
  const startsBefore = logged('thread/start').length;
  process.kill((m as any).conn.pid as number, 'SIGKILL');
  // 5. the thread has history: it must get the owner offer, not a silent replacement
  const [offer] = await help;
  expect(offer.ask).toContain(FOLDER);
  expect(logged('thread/start')).toHaveLength(startsBefore);
});
