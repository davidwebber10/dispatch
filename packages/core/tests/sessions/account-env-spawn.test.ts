import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { SessionService } from '../../src/sessions/service.js';
import { PTYManager } from '../../src/pty/manager.js';
import { AccountsStore } from '../../src/auth/accounts.js';
import type { IStructuredManager } from '../../src/structured/manager.js';

// Plan 2026-12-08 Tasks 9 and 13: the environment of a thread on an added Grok or Antigravity
// account, on both starts (the PTY and the structured manager). A real AccountsStore in a temp
// folder; HOME is a fake folder, so no step reads or links the owner's real ~/.grok.

class CapturingPty extends PTYManager {
  calls: { id: string; command: string; args: string[]; env?: Record<string, string> }[] = [];
  private pid = 100;
  override spawn(id: string, command: string, args: string[], _wd: string, env?: Record<string, string>): number {
    this.calls.push({ id, command, args, env });
    return this.pid++;
  }
  override write(): void {}
  override resize(): void {}
  override kill(): void {}
  override getBuffer(): string { return ''; }
  override isAlive(): boolean { return false; }
  override killAll(): void {}
}

/** A structured manager that records the start and runs nothing. */
class CapturingManager {
  calls: { terminalId: string; command: string; args: string[]; env?: Record<string, string> }[] = [];
  isAlive(): boolean { return false; }
  spawn(terminalId: string, opts: { command: string; args: string[]; env?: Record<string, string> }): number {
    this.calls.push({ terminalId, command: opts.command, args: opts.args, env: opts.env });
    return 999;
  }
  kill(): void {}
  on(): this { return this; }
  off(): this { return this; }
  emit(): boolean { return false; }
  setDefaultEnv(): void {}
}

const structuredCfg = { transport: 'structured' };

let sandbox: string;
let fakeHome: string;
let realHomeEnv: string | undefined;
let pty: CapturingPty;
let svc: SessionService;
let accounts: AccountsStore;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-env-spawn-'));
  fakeHome = path.join(sandbox, 'home');
  fs.mkdirSync(path.join(fakeHome, '.grok'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.grok', 'config.toml'), 'x = 1\n');
  fs.writeFileSync(path.join(fakeHome, '.zshrc'), 'z');
  realHomeEnv = process.env.HOME;
  process.env.HOME = fakeHome; // os.homedir() reads it: the per-thread Grok home links the FAKE ~/.grok
  const root = path.join(sandbox, 'root');
  fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
  const db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: path.join(root, 'proj') });
  pty = new CapturingPty();
  svc = new SessionService(db, pty, path.join(root, 'mcp.json'));
  svc.setStatusContext({ serverUrl: 'http://127.0.0.1:41999', hooksDir: path.join(root, 'hooks'), codexHelperPath: '/x/codex-notify.mjs', grokHelperPath: '/x/grok-hook.mjs' });
  accounts = new AccountsStore(path.join(sandbox, 'data'), fakeHome);
  // As build.ts wires it: the account home is built first, then the environment is read.
  svc.setAccountEnv((type, config) => accounts.threadEnv(type, config));
});

afterEach(() => {
  if (realHomeEnv === undefined) delete process.env.HOME; else process.env.HOME = realHomeEnv;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('Grok accounts (plan Task 9)', () => {
  it('Grok Pretty: the agent process gets GROK_AUTH_PATH of the account', () => {
    const m = new CapturingManager();
    svc.registerStructuredManager('grok', m as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    const g = accounts.addFolderAccount('grok', 'Second');
    svc.createTerminal('s1', 'grok', 'G', false, undefined, undefined, { ...structuredCfg, accountId: g.id });
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].env!.GROK_AUTH_PATH).toBe(path.join(g.dir, 'auth.json'));
  });

  it('Grok CLI: the PTY gets GROK_AUTH_PATH of the account and its per-thread GROK_HOME', () => {
    const g = accounts.addFolderAccount('grok', 'Second');
    svc.createTerminal('s1', 'grok', 'G', false, undefined, undefined, { accountId: g.id });
    expect(pty.calls).toHaveLength(1);
    const env = pty.calls[0].env!;
    expect(env.GROK_AUTH_PATH).toBe(path.join(g.dir, 'auth.json'));
    expect(env.GROK_HOME).toBeTruthy();
    expect(env.GROK_HOME!.startsWith(path.join(sandbox, 'root', 'hooks'))).toBe(true);
    // The per-thread home still links the (fake) real Grok home: config and sessions are shared.
    expect(fs.readlinkSync(path.join(env.GROK_HOME!, 'config.toml'))).toBe(path.join(fakeHome, '.grok', 'config.toml'));
  });

  it('a Grok thread with no account gets no GROK_AUTH_PATH', () => {
    const m = new CapturingManager();
    svc.registerStructuredManager('grok', m as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    accounts.addFolderAccount('grok', 'Second'); // an account exists, but it is not the default
    svc.createTerminal('s1', 'grok', 'G', false, undefined, undefined, structuredCfg);
    svc.createTerminal('s1', 'grok', 'G2', false, undefined, undefined, { accountId: 'cli' });
    const envs = [...m.calls, ...pty.calls].map((c) => c.env!);
    expect(envs).toHaveLength(2);
    for (const env of envs) expect(env.GROK_AUTH_PATH).toBeUndefined();
  });

  it('the Grok sign-in thread of an account runs `grok login` with GROK_AUTH_PATH of that account', () => {
    const g = accounts.addFolderAccount('grok', 'Second');
    svc.createTerminal('s1', 'shell', 'Sign in — Grok (Second)', false, undefined, undefined, { signIn: 'grok', accountId: g.id });
    expect(pty.calls).toHaveLength(1);
    expect(pty.calls[0].env!.GROK_AUTH_PATH).toBe(path.join(g.dir, 'auth.json'));
  });
});

describe('Antigravity accounts (plan Task 13)', () => {
  it('Antigravity: the agy process gets HOME of the account, and the account home is built before the start', () => {
    const m = new CapturingManager();
    svc.registerStructuredManager('antigravity', m as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    const g = accounts.addFolderAccount('agy', 'Second');
    expect(fs.readdirSync(g.dir)).toEqual([]);
    svc.createTerminal('s1', 'antigravity', 'A', false, undefined, undefined, { ...structuredCfg, accountId: g.id });
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].env!.HOME).toBe(g.dir);
    expect(fs.readlinkSync(path.join(g.dir, '.zshrc'))).toBe(path.join(fakeHome, '.zshrc'));
    expect(fs.lstatSync(path.join(g.dir, '.gemini')).isDirectory()).toBe(true);
  });

  it('an Antigravity thread on the CLI login keeps the daemon HOME', () => {
    const m = new CapturingManager();
    svc.registerStructuredManager('antigravity', m as unknown as IStructuredManager);
    svc.setStructuredCommandOverride({ command: 'true', args: [] });
    accounts.addFolderAccount('agy', 'Second');
    svc.createTerminal('s1', 'antigravity', 'A', false, undefined, undefined, structuredCfg);
    expect(m.calls[0].env!.HOME).toBeUndefined();
  });

  it('the Antigravity sign-in thread of an account runs with HOME of that account, built first', () => {
    const g = accounts.addFolderAccount('agy', 'Second');
    svc.createTerminal('s1', 'shell', 'Sign in — Antigravity (Second)', false, undefined, undefined, { signIn: 'agy', accountId: g.id });
    expect(pty.calls[0].env!.HOME).toBe(g.dir);
    expect(fs.lstatSync(path.join(g.dir, '.zshrc')).isSymbolicLink()).toBe(true);
  });
});
