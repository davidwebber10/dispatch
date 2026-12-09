// A company-model Claude thread on a hosted box waits for the company login decision instead of starting
// into a forced login (os/company-login-gate.ts): it starts when the decision permits the company model,
// fails with Dispatch's own sentence when the wait runs out, and a thread that does not use the company
// model never waits. A local install is unchanged.
import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { SessionService } from '../../src/sessions/service.js';
import { PTYManager } from '../../src/pty/manager.js';
import { StructuredSessionManager } from '../../src/structured/manager.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { setProfileSource, fallbackProfile } from '../../src/os/profile.js';
import { COMPANY_LOGIN_WAIT_MS, COMPANY_NOT_READY, setCompanyLoginGate, type CompanyLoginDecision } from '../../src/os/company-login-gate.js';

class NoPty extends PTYManager {
  override spawn(): number { return 1; }
  override isAlive(): boolean { return false; }
  override kill(): void {}
  override killAll(): void {}
}
class CapturingClaude extends StructuredSessionManager {
  spawned: string[] = [];
  sent: Array<{ id: string; content: unknown }> = [];
  override isAlive(id: string): boolean { return this.spawned.includes(id); }
  override spawn(id: string): number { this.spawned.push(id); return 9; }
  override sendMessage(id: string, content: string): void { this.sent.push({ id, content }); }
  override kill(): void {}
}

let sandbox: string; let svc: SessionService; let claude: CapturingClaude;
let decision: CompanyLoginDecision; const listeners = new Set<() => void>();
const marks: string[] = [];
const decide = (d: CompanyLoginDecision) => { decision = d; for (const fn of [...listeners]) fn(); };
const saved = { base: process.env.OS_BASE_URL, token: process.env.OS_BOX_TOKEN };
const hosted = (on: boolean) => {
  if (on) { process.env.OS_BASE_URL = 'https://os.example'; process.env.OS_BOX_TOKEN = 'test-box-token'; }
  else { delete process.env.OS_BASE_URL; delete process.env.OS_BOX_TOKEN; }
};
const COMPANY = { transport: 'structured', modelSource: 'company', model: 'claude-company-x' };

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'company-wait-'));
  fs.mkdirSync(path.join(sandbox, 'proj'));
  const db = new Database(':memory:'); initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(sandbox, 'proj') });
  svc = new SessionService(db, new NoPty(), path.join(sandbox, 'mcp.json'));
  svc.setKeyRegistry(new KeyRegistry(), { keyDir: path.join(sandbox, 'keys') });
  svc.setDaemonApi('http://127.0.0.1:1');
  claude = new CapturingClaude();
  svc.registerStructuredManager('claude-code', claude);
  setProfileSource(() => 'developer');
  decision = { state: 'waiting' };
  listeners.clear();
  marks.length = 0;
  setCompanyLoginGate({
    decision: () => decision,
    onChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    markStarting: (id) => marks.push(`starting:${id}`),
    markFailed: (id) => marks.push(`failed:${id}`),
  });
  hosted(true);
});
afterEach(() => {
  vi.useRealTimers();
  setCompanyLoginGate(null);
  setProfileSource(() => fallbackProfile(process.env));
  if (saved.base === undefined) delete process.env.OS_BASE_URL; else process.env.OS_BASE_URL = saved.base;
  if (saved.token === undefined) delete process.env.OS_BOX_TOKEN; else process.env.OS_BOX_TOKEN = saved.token;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

it('a company thread waits while the decision is unknown, then starts and gets the message sent meanwhile', async () => {
  const t = svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, COMPANY);
  expect(claude.spawned).toEqual([]);
  expect(marks).toEqual([`starting:${t.id}`]);
  // A message and a second start while it waits: no error, no process.
  expect(() => svc.sendStructuredMessage(t.id, 'hello')).not.toThrow();
  expect(svc.ensureStructuredAlive(t.id)).toBe(false);
  expect(claude.spawned).toEqual([]);
  decide({ state: 'ready' });
  await Promise.resolve(); await Promise.resolve();
  expect(claude.spawned).toEqual([t.id]);
  expect(claude.sent).toEqual([{ id: t.id, content: 'hello' }]);
});

it('the wait that runs out fails the thread with Dispatch\'s sentence, never the harness text; nothing starts', async () => {
  vi.useFakeTimers();
  const t = svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, COMPANY);
  const events: unknown[] = [];
  claude.on('event', (id: string, ev: unknown) => { if (id === t.id) events.push(ev); });
  await vi.advanceTimersByTimeAsync(COMPANY_LOGIN_WAIT_MS - 1);
  expect(events).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(claude.spawned).toEqual([]);
  expect(events).toEqual([{ type: 'result', is_error: true, subtype: 'start_failed', result: COMPANY_NOT_READY }]);
  expect(marks).toContain(`failed:${t.id}`);
  // The next send while still unknown starts a new wait; once refused it says why at once.
  decide({ state: 'refused', reason: 'POLYWOOD OS does not give you a company Claude model right now.' });
  expect(() => svc.sendStructuredMessage(t.id, 'again')).toThrow(/does not give you a company Claude model/);
  expect(claude.spawned).toEqual([]);
});

it('a known refusal fails at once with its reason', () => {
  decide({ state: 'refused', reason: COMPANY_NOT_READY });
  expect(() => svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, COMPANY)).toThrow(COMPANY_NOT_READY);
  expect(claude.spawned).toEqual([]);
});

it('a thread that does not use the company model never waits', () => {
  const t = svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured' });
  expect(claude.spawned).toEqual([t.id]);
  expect(marks).toEqual([]);
});

it('a local install (not hosted) is unchanged: a company thread starts at once', () => {
  hosted(false);
  const t = svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, COMPANY);
  expect(claude.spawned).toEqual([t.id]);
  expect(marks).toEqual([]);
});
