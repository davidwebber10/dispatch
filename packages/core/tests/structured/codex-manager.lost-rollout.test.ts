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
import { CodexStructuredSessionManager, isNoRollout, lostRolloutMessage } from '../../src/structured/codex-manager.js';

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
  expect(detail.ask).toMatch(/start a fresh Codex thread/);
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

it("a peer's or the daemon's message does not start a fresh thread", async () => {
  const help = waitFor('needs-help', 'c1');
  spawnLost('c1', { coordinator: true, systemPrompt: 'PERSONA' });
  await help;
  let failed = false;
  m.on('failed', (id: string) => { if (id === 'c1') failed = true; });
  const again = waitFor('needs-help', 'c1');
  m.sendMessage('c1', 'continue');
  await again;
  expect(failed).toBe(false);
  expect(logged('thread/start')).toHaveLength(0);
  const result: any = m.getEvents('c1').find((e: any) => e.type === 'result' && e.is_error);
  expect(result.result).toContain(FOLDER);
  expect(result.result).not.toContain('not connected');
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
