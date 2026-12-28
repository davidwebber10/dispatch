// Claude Code's auto mode is the default of every thread Dispatch starts (owner, 2026-12-28), on each surface:
// the CLI view, Pretty, an agent, a coordinator, a role run, a branch, a resume and an automation run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SessionService } from '../../src/sessions/service.js';
import { PTYManager } from '../../src/pty/manager.js';
import { StructuredSessionManager } from '../../src/structured/manager.js';
import { updateHarnessSettings } from '../../src/settings/harness-settings.js';
import { setProfileSource, fallbackProfile } from '../../src/os/profile.js';

class CapPty extends PTYManager {
  calls: string[][] = [];
  override spawn(_id: string, _c: string, args: string[]): number { this.calls.push(args); return 1; }
  override isAlive(): boolean { return false; }
  override kill(): void {}
  override killAll(): void {}
}
class CapClaude extends StructuredSessionManager {
  calls: any[] = [];
  pending: any = null;
  override isAlive(): boolean { return false; }
  override spawn(_id: string, opts: any): number { this.calls.push(opts); return 9; }
  override kill(): void {}
  override getPending(): any { return this.pending; }
}
let dir: string; let db: Database.Database; let svc: SessionService; let pty: CapPty; let claude: CapClaude;
const SKIP = '--dangerously-skip-permissions';
const modeOf = (args: string[]) => (args.includes(SKIP) ? 'skip' : args[args.indexOf('--permission-mode') + 1]);
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]);
beforeEach(() => {
  setProfileSource(() => 'developer');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-mode-'));
  db = new Database(':memory:'); initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 't', workingDir: dir });
  pty = new CapPty(); claude = new CapClaude();
  svc = new SessionService(db, pty, path.join(dir, 'mcp.json'));
  svc.registerStructuredManager('claude-code', claude);
  svc.setStatusContext({ serverUrl: 'http://127.0.0.1:9', hooksDir: path.join(dir, 'hooks'), codexHelperPath: '/x', shareGate: { script: '/gate.sh', dir: path.join(dir, 'gate'), ready: { mark() {}, expect() {} } } });
});
afterEach(() => { setProfileSource(() => fallbackProfile(process.env)); vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });
const pretty = (config: Record<string, unknown> = {}) => { svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { transport: 'structured', ...config }); return claude.calls.at(-1); };

describe('every surface starts in auto mode', () => {
  it('the CLI view, new and resumed; also with the old skip flag of the row', () => {
    svc.createTerminal('s1', 'claude-code', 'A', true);
    svc.createTerminal('s1', 'claude-code', 'B', false, undefined, 'ext-1');
    expect(pty.calls.map(modeOf)).toEqual(['auto', 'auto']);
    expect(pty.calls[1]).toContain('-r');
  });
  it('an automation run, whose requests are held for the person', () => {
    svc.createRunnerTerminal('s1', 'claude-code', 'Nightly', undefined, 'go');
    expect(modeOf(pty.calls[0])).toBe('auto');
    expect(settingsOf(pty.calls[0]).hooks.PermissionRequest[0].hooks[0].url).toMatch(/\/api\/events\/claude\/[^/?]+\?approve=1$/);
  });
  it('Pretty and an agent: every request that arrives goes to the person, and the shell is checked for a kill by name', () => {
    for (const config of [{}, { role: 'agent', agentType: 'implementer' }]) {
      const o = pretty(config);
      expect(modeOf(o.args)).toBe('auto');
      expect(o.approvals).toBe('smart');
      expect(settingsOf(o.args).hooks.PreToolUse.at(-1)).toMatchObject({ matcher: 'Bash', hooks: [{ type: 'http', url: expect.stringMatching(/\?policy=1$/) }] });
    }
  });
  it('a coordinator and a role run: auto mode, with their whole policy in a hook that fails closed', () => {
    for (const config of [{ role: 'coordinator' }, { role: 'agent', roleRun: 'nightly', roleAuthority: 'stage' }]) {
      const o = pretty(config);
      expect(modeOf(o.args), JSON.stringify(config)).toBe('auto');
      const hook = settingsOf(o.args).hooks.PreToolUse.at(-1);
      expect(hook.matcher === undefined || hook.matcher === '*').toBe(true);
      expect(hook.hooks[0].type).toBe('command');
      expect(hook.hooks[0].command).toContain('policy=1');
      expect(o.toolPolicy('Bash', { command: 'git push origin main' }).allow).toBe(false);
    }
  });
  it('the hook is there in every mode, so a live switch to Auto keeps the rules; a settings file cannot turn it off', () => {
    for (const approvals of ['auto', 'ask', 'smart']) {
      const run = pretty({ role: 'agent', roleRun: 'nightly', roleAuthority: 'stage', approvals });
      expect(run.policyHooked, approvals).toBe(true);
      expect(settingsOf(run.args)).toMatchObject({ disableAllHooks: false });
      expect(settingsOf(run.args).hooks.PreToolUse.at(-1).hooks[0].command).toContain('policy=1');
      const plain = pretty({ approvals });
      expect(settingsOf(plain.args).hooks.PreToolUse.at(-1).hooks[0].url).toMatch(/policy=1$/);
      expect(settingsOf(plain.args)).not.toHaveProperty('disableAllHooks'); // the person's own choice stands
    }
    svc.createRunnerTerminal('s1', 'claude-code', 'Nightly', undefined, 'go');
    expect(settingsOf(pty.calls.at(-1)!).disableAllHooks).toBe(false);
  });
  it('with no hook to carry the policy, a coordinator stays in the asking mode: the daemon sees every tool', () => {
    svc.setStatusContext({ serverUrl: 'http://127.0.0.1:9', hooksDir: path.join(dir, 'hooks'), codexHelperPath: '/x' });
    const o = pretty({ role: 'coordinator' });
    expect(modeOf(o.args)).toBe('default');
    expect(o.approvals).toBeUndefined();
    expect(o.toolPolicy('Bash', { command: 'git push origin main' }).allow).toBe(false);
  });
});

describe('a saved choice is kept', () => {
  it('of the thread: skip and ask', () => {
    svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { approvals: 'auto' });
    svc.createTerminal('s1', 'claude-code', 'B', false, undefined, undefined, { approvals: 'ask' });
    svc.createTerminal('s1', 'claude-code', 'C', false, undefined, undefined, { autonomy: 'autonomous' });
    expect(pty.calls.map(modeOf)).toEqual(['skip', 'default', 'skip']);
  });
  it('of Settings: skip for each thread, agent and run with no choice of its own', () => {
    updateHarnessSettings(db, { 'claude-code': { defaultApprovals: 'auto' } });
    svc.createTerminal('s1', 'claude-code', 'A');
    svc.createRunnerTerminal('s1', 'claude-code', 'Nightly', undefined, 'go');
    svc.createTerminal('s1', 'claude-code', 'B', false, undefined, undefined, { approvals: 'smart' });
    expect(pty.calls.map(modeOf)).toEqual(['skip', 'skip', 'auto']);
  });
});

describe('the autonomy dial', () => {
  it('replaces an older saved approvals choice, so the next start does what the dial says', () => {
    const t = svc.createTerminal('s1', 'claude-code', 'A', false, undefined, undefined, { approvals: 'smart' });
    svc.setAutonomy(t.id, 'autonomous');
    const config = JSON.parse(terminalsDb.getById(db, t.id)!.config!);
    expect(config.autonomy).toBe('autonomous');
    expect(config.approvals ?? null).toBeNull();
    const x = svc.createTerminal('s1', 'codex', 'B', false, undefined, undefined, { approvals: 'smart' });
    svc.setAutonomy(x.id, 'autonomous');
    expect(JSON.parse(terminalsDb.getById(db, x.id)!.config!).approvals).toBe('smart'); // other harnesses: as before
  });
});

describe('an agent that waits for an approval', () => {
  function worker(config: Record<string, unknown> = {}) {
    terminalsDb.create(db, { id: 'coord', sessionId: 's1', type: 'claude-code', label: 'Control Plane', config: { role: 'coordinator' } });
    terminalsDb.create(db, { id: 'w', sessionId: 's1', type: 'claude-code', label: 'Worker', config: { role: 'agent', transport: 'structured', ...config } });
    vi.spyOn(svc, 'ensureStructuredAlive').mockReturnValue(true);
    return vi.spyOn(svc, 'sendStructuredMessage').mockImplementation(() => {});
  }
  it('its coordinator hears it, cannot answer it, and the call is marked as data', () => {
    const sent = worker();
    claude.pending = { requestId: 'r', toolName: 'Bash', input: { command: 'npm publish' } };
    svc.noteAgentNeedsApproval('w');
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toBe('coord');
    const text = String(sent.mock.calls[0][1]);
    expect(text).toContain("waits for the owner's approval");
    expect(text).toContain('You cannot answer it.');
    expect(text).toMatch(/UNTRUSTED[\s\S]*Bash: npm publish[\s\S]*END UNTRUSTED/);
  });
  it('a question has its own notice, and a role run tells no coordinator', () => {
    const sent = worker({ roleRun: 'nightly', roleAuthority: 'stage' });
    claude.pending = { requestId: 'r', toolName: 'Bash', input: {} };
    svc.noteAgentNeedsApproval('w');
    claude.pending = { requestId: 'r', toolName: 'AskUserQuestion', input: {}, questions: [{ question: 'x' }] };
    svc.noteAgentNeedsApproval('w');
    expect(sent).not.toHaveBeenCalled();
  });
});
