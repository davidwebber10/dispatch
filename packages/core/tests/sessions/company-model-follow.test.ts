// A Claude Code thread on a company model follows the platform when its process STARTS AGAIN (a box
// restart, a wake, any later start): it runs the first granted company Claude model of its family, in
// the platform's order (os/company-model.ts currentCompanyClaude). The saved config and the env change
// together, before the process starts, because the relay accepts only the model the config names.
// A live process, a new thread, a personal thread, a Codex thread and a local install do not change.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SessionService } from '../../src/sessions/service.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { listChats } from '../../src/routes/chats.js';
import { clearTranscriptPathCache } from '../../src/sessions/transcript-path.js';
import { encodeClaudeProjectDir } from '../../src/platform/encode.js';
import { parseModelAccess, setCompanyModelSource, type ModelAccess } from '../../src/os/company-model.js';
import { setCompanyLoginGate, type CompanyLoginDecision } from '../../src/os/company-login-gate.js';
import { setProfileSource, fallbackProfile } from '../../src/os/profile.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

const OLD = 'claude-opus-5-5';
const NEW = 'claude-opus-5-6';
const HARNESS = { [NEW]: 'claude-code', [OLD]: 'claude-code', 'claude-sonnet-5-6': 'claude-code', 'gpt-6.1-sol': 'codex' };
const grants = (models: string[]): ModelAccess => parseModelAccess({
  models, default: models[0] ?? null, subscriptionsAllowed: false, subscriptions: { claude: false, codex: false },
  harnesses: ['claude-code', 'codex'], seatFirst: false, modelHarness: HARNESS,
})!;
const PINNED = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'];

interface Start { id: string; command: string; args: string[]; env: Record<string, string>; model?: string; resumeId?: string }
class FakePty extends EventEmitter {
  starts: Start[] = [];
  live = new Set<string>();
  isAlive(id: string) { return this.live.has(id); }
  kill(id: string) { this.live.delete(id); }
  spawn(id: string, command: string, args: string[], _d: string, env: Record<string, string> = {}) { this.starts.push({ id, command, args, env }); this.live.add(id); return 100; }
  setDefaultEnv() {}
}
class FakeStructured extends EventEmitter {
  starts: Start[] = [];
  live = new Set<string>();
  setDefaultEnv() {}
  isAlive(id: string) { return this.live.has(id); }
  spawn(id: string, o: { command: string; args: string[]; env?: Record<string, string>; model?: string; resumeId?: string }) {
    this.starts.push({ id, command: o.command, args: o.args, env: o.env ?? {}, model: o.model, resumeId: o.resumeId });
    this.live.add(id);
    return 200;
  }
  kill(id: string) { this.live.delete(id); }
  takeUnanswered() { return []; }
  sendMessage() {}
  getPending() { return null; }
  getEvents() { return []; }
  getEventsTail() { return []; }
}

let sandbox: string; let proj: string;
let db: Database.Database; let pty: FakePty; let claude: FakeStructured; let svc: SessionService;
let access: ModelAccess | null;
let changed: string[];
const saved = { base: process.env.OS_BASE_URL, token: process.env.OS_BOX_TOKEN };

const config = (id: string): Record<string, any> => JSON.parse(terminalsDb.getById(db, id)!.config || '{}');
const thread = (id: string, cfg: Record<string, unknown>, opts: { type?: string; externalId?: string | null } = {}) => terminalsDb.create(db, {
  id, sessionId: 's1', type: opts.type ?? 'claude-code', label: `label of ${id}`, workingDir: proj,
  ...(opts.externalId === null ? {} : { externalId: opts.externalId ?? `conv-${id}` }), config: cfg,
});
const company = (model: string, more: Record<string, unknown> = {}) => ({ transport: 'structured', modelSource: 'company', model, ...more });
/** A transcript of the conversation on disk, whose last turn ran on `model`. */
const transcript = (conversation: string, model: string) => {
  const dir = path.join(sandbox, 'home', '.claude', 'projects', encodeClaudeProjectDir(proj, 'darwin'));
  fs.mkdirSync(dir, { recursive: true });
  const turn = { type: 'assistant', isSidechain: false, requestedModel: model, effort: 'high', timestamp: new Date().toISOString(), message: { role: 'assistant', model, content: [{ type: 'text', text: 'hi' }] } };
  fs.writeFileSync(path.join(dir, `${conversation}.jsonl`), `${JSON.stringify(turn)}\n`);
};

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'company-follow-'));
  proj = path.join(sandbox, 'proj');
  fs.mkdirSync(proj);
  fs.mkdirSync(path.join(sandbox, 'home'));
  vi.stubEnv('HOME', path.join(sandbox, 'home'));
  clearTranscriptPathCache();
  delete process.env.OS_BASE_URL; delete process.env.OS_BOX_TOKEN; // not a hosted box: no login gate
  db = new Database(':memory:'); initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: proj });
  pty = new FakePty(); claude = new FakeStructured();
  svc = new SessionService(db, pty as never, path.join(sandbox, 'mcp.json'));
  svc.setStructuredManager(claude as unknown as IStructuredManager);
  svc.setStructuredCommandOverride({ command: 'true', args: [] });
  svc.setKeyRegistry(new KeyRegistry(), { keyDir: path.join(sandbox, 'keys') });
  svc.setDaemonApi('http://127.0.0.1:1');
  changed = [];
  svc.setTerminalChangedListener((sessionId) => changed.push(sessionId));
  setProfileSource(() => 'developer');
  access = grants(['gpt-6.1-sol', NEW, OLD]);
  setCompanyModelSource({ access: () => access, proxy: () => null, personalClaudeSignedIn: async () => false });
});
afterEach(() => {
  setCompanyModelSource(null);
  setCompanyLoginGate(null);
  setProfileSource(() => fallbackProfile(process.env));
  if (saved.base === undefined) delete process.env.OS_BASE_URL; else process.env.OS_BASE_URL = saved.base;
  if (saved.token === undefined) delete process.env.OS_BOX_TOKEN; else process.env.OS_BOX_TOKEN = saved.token;
  vi.unstubAllEnvs();
  clearTranscriptPathCache();
  db.close();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('a company thread whose process starts again', () => {
  it('runs the platform\'s first model of its family: env, model and saved config together; the rest is kept', () => {
    thread('t1', company(OLD, { effort: 'high', pinned: true }));
    expect(svc.ensureStructuredAlive('t1')).toBe(true);
    expect(claude.starts).toHaveLength(1);
    const start = claude.starts[0];
    expect(start.model).toBe(NEW);
    for (const name of PINNED) expect(start.env[name]).toBe(NEW);
    // The same conversation: the history is kept.
    expect(start.resumeId).toBe('conv-t1');
    expect(start.args).toEqual(expect.arrayContaining(['-r', 'conv-t1']));
    expect(config('t1')).toEqual(company(NEW, { effort: 'high', pinned: true }));
    const row = terminalsDb.getById(db, 't1')!;
    expect(row.label).toBe('label of t1');
    expect(row.external_id).toBe('conv-t1');
    // What the page and a host read.
    expect(svc.activeModel('t1')).toBe(NEW);
    expect(listChats(db).find((c) => c.id === 't1')).toMatchObject({ model: NEW, modelSource: 'company' });
    expect(changed).toContain('s1');
  });

  it('the real command names the new model, and a second start before any turn keeps it', () => {
    svc.setStructuredCommandOverride(undefined as never);
    transcript('conv-t1', OLD);
    thread('t1', company(OLD));
    expect(svc.ensureStructuredAlive('t1')).toBe(true);
    const args = claude.starts[0].args;
    expect(args[args.indexOf('--model') + 1]).toBe(NEW);
    expect(args[args.indexOf('-r') + 1]).toBe('conv-t1');
    // The transcript still shows the model before the move: it must not be adopted back.
    claude.kill('t1');
    expect(svc.ensureStructuredAlive('t1')).toBe(true);
    expect(claude.starts[1].model).toBe(NEW);
    expect(claude.starts[1].env.ANTHROPIC_MODEL).toBe(NEW);
    expect(config('t1').model).toBe(NEW);
  });

  it('a platform that puts the older model first moves the thread back the same way', () => {
    access = grants([OLD, NEW]);
    thread('t1', company(NEW));
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[0].model).toBe(OLD);
    expect(claude.starts[0].env.ANTHROPIC_MODEL).toBe(OLD);
    expect(config('t1').model).toBe(OLD);
  });

  it('a model that is no longer granted moves to the granted one', () => {
    access = grants([NEW]);
    thread('t1', company(OLD));
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[0].model).toBe(NEW);
    expect(config('t1').model).toBe(NEW);
  });

  it('a CLI (PTY) thread moves too', () => {
    thread('t1', { modelSource: 'company', model: OLD });
    svc.relaunchTerminal('t1');
    expect(pty.starts).toHaveLength(1);
    const { args, env } = pty.starts[0];
    expect(args[args.indexOf('--model') + 1]).toBe(NEW);
    for (const name of PINNED) expect(env[name]).toBe(NEW);
    expect(args).toContain('conv-t1');
    expect(config('t1')).toMatchObject({ modelSource: 'company', model: NEW });
  });
});

describe('no move', () => {
  it('a live process keeps its model; the move comes at its next start', () => {
    access = grants([OLD]);
    thread('t1', company(OLD));
    svc.ensureStructuredAlive('t1');
    access = grants([NEW, OLD]);
    // A view opens, a message arrives: the process runs, so nothing changes under it.
    expect(svc.ensureStructuredAlive('t1')).toBe(true);
    expect(claude.starts).toHaveLength(1);
    expect(config('t1').model).toBe(OLD);
    claude.kill('t1');
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[1].model).toBe(NEW);
    expect(config('t1').model).toBe(NEW);
  });

  it('the platform has not answered, grants no model of the family, or the thread is on the first one', () => {
    access = null;
    thread('t1', company(OLD));
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[0].model).toBe(OLD);
    expect(config('t1')).toEqual(company(OLD));

    access = grants(['gpt-6.1-sol', 'claude-sonnet-5-6']);
    thread('t2', company(OLD));
    svc.ensureStructuredAlive('t2');
    expect(claude.starts[1].model).toBe(OLD);
    expect(config('t2')).toEqual(company(OLD));

    access = grants([NEW, OLD]);
    thread('t3', company(NEW));
    svc.ensureStructuredAlive('t3');
    expect(claude.starts[2].model).toBe(NEW);
    expect(config('t3')).toEqual(company(NEW));
    expect(changed).toEqual([]);
  });

  it('a new thread starts on the model it was created with', () => {
    thread('t1', company(OLD), { externalId: null });
    svc.ensureStructuredAlive('t1');
    expect(claude.starts[0].model).toBe(OLD);
    expect(claude.starts[0].env.ANTHROPIC_MODEL).toBe(OLD);
    expect(config('t1').model).toBe(OLD);
  });

  it('a thread on the person\'s own login and a Codex thread do not change', () => {
    thread('t1', { transport: 'structured', modelSource: 'subscription', model: OLD });
    thread('t2', { transport: 'structured', model: OLD });
    svc.ensureStructuredAlive('t1');
    svc.ensureStructuredAlive('t2');
    expect(claude.starts.map((s) => s.model)).toEqual([OLD, OLD]);
    expect(claude.starts[0].env.ANTHROPIC_MODEL).toBeUndefined();
    expect(config('t1').model).toBe(OLD);
    expect(config('t2').model).toBe(OLD);

    thread('t3', { model: 'gpt-6.1-sol', modelSource: 'company' }, { type: 'codex' });
    svc.relaunchTerminal('t3');
    expect(pty.starts).toHaveLength(1);
    expect(config('t3')).toEqual({ model: 'gpt-6.1-sol', modelSource: 'company' });
  });
});

describe('a box restart: the thread resumes before the platform has answered', () => {
  it('waits for the login decision, then starts on the model the answer puts first', async () => {
    process.env.OS_BASE_URL = 'https://os.example'; process.env.OS_BOX_TOKEN = 'test-box-token';
    let decision: CompanyLoginDecision = { state: 'waiting' };
    const listeners = new Set<() => void>();
    setCompanyLoginGate({ decision: () => decision, onChange: (fn) => { listeners.add(fn); return () => { listeners.delete(fn); }; } });
    access = null;
    thread('t1', company(OLD));
    // The first message after the restart: no process yet, and no change yet.
    expect(svc.ensureStructuredAlive('t1')).toBe(false);
    expect(claude.starts).toEqual([]);
    expect(config('t1').model).toBe(OLD);
    // The platform answers: it grants the company model (the forced login is lifted) and names the order.
    access = grants(['gpt-6.1-sol', NEW, OLD]);
    decision = { state: 'ready' };
    for (const fn of [...listeners]) fn();
    await Promise.resolve(); await Promise.resolve();
    expect(claude.starts).toHaveLength(1);
    expect(claude.starts[0].model).toBe(NEW);
    expect(claude.starts[0].env.ANTHROPIC_MODEL).toBe(NEW);
    expect(config('t1').model).toBe(NEW);
  });
});
