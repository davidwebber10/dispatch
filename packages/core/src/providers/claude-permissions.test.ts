import { afterEach, describe, expect, test } from 'vitest';
import { claudeAutoMode, claudePermissionArgs, dispatchToolAllowRules } from './claude-permissions.js';
import { APPROVAL_HOLD_S, claudeCodeProvider as claude } from './claude-code.js';
import { resetClaudeVersionForTests, warmClaudeVersion } from './claude-prompt-file.js';

afterEach(() => resetClaudeVersionForTests());
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]);
const SKIP = '--dangerously-skip-permissions';

describe('the permission flags of Claude Code, from one approvals value', () => {
  test('auto mode is the default; ask and skip are the saved choices', () => {
    expect(claudePermissionArgs()).toEqual(['--permission-mode', 'auto']);
    expect(claudePermissionArgs('smart')).toEqual(['--permission-mode', 'auto']);
    expect(claudePermissionArgs('ask')).toEqual(['--permission-mode', 'default']);
    expect(claudePermissionArgs('auto')).toEqual([SKIP]);
  });
  test('a CLI that is too old for auto mode asks instead; it never skips', async () => {
    await warmClaudeVersion(async () => '2.1.110 (Claude Code)');
    expect(claudeAutoMode()).toBe('default');
    expect(claudePermissionArgs()).toEqual(['--permission-mode', 'default']);
    await warmClaudeVersion(async () => '2.1.111 (Claude Code)');
    expect(claudeAutoMode()).toBe('auto');
  });
  test('a version that cannot be read counts as new enough, and a failed read keeps the last one', async () => {
    await warmClaudeVersion(async () => { throw new Error('no claude'); });
    expect(claudeAutoMode()).toBe('auto');
    await warmClaudeVersion(async () => '1.0.9');
    await warmClaudeVersion(async () => { throw new Error('busy'); });
    expect(claudeAutoMode()).toBe('default');
  });
  test('new, resume, branch and run all take the thread\'s choice', () => {
    for (const [approvals, want] of [[undefined, 'auto'], ['smart', 'auto'], ['ask', 'default']] as const) {
      const all = [
        claude.buildNewCommand({ workDir: '/w', approvals }).args,
        claude.buildResumeCommand({ workDir: '/w', externalSessionId: 's', approvals }).args,
        claude.buildBranchCommand!({ workDir: '/w', sourceSessionId: 's', approvals } as never).args,
        claude.buildRunnerCommand!({ workDir: '/w', prompt: 'go', approvals }).args,
      ];
      for (const args of all) { expect(args[args.indexOf('--permission-mode') + 1]).toBe(want); expect(args).not.toContain(SKIP); }
    }
    for (const args of [claude.buildNewCommand({ workDir: '/w', approvals: 'auto' }).args, claude.buildRunnerCommand!({ workDir: '/w', prompt: 'go', approvals: 'auto' }).args]) {
      expect(args).toContain(SKIP);
      expect(args).not.toContain('--permission-mode');
    }
  });
});

describe('the allow rules for the Dispatch tools', () => {
  test('a coordinator has them all; another thread has the ones that read or report only', () => {
    expect(dispatchToolAllowRules({ role: 'coordinator' })).toEqual(['mcp__dispatch__*']);
    const rules = dispatchToolAllowRules({ role: 'agent' });
    expect(rules).toEqual(expect.arrayContaining(['mcp__dispatch__report_status', 'mcp__dispatch__list_threads', 'mcp__dispatch__read_thread']));
    expect(rules.filter((r) => /spawn|start_agent|message|answer|archive|complete|queue|\*/.test(r))).toEqual([]);
  });
});

describe('the hooks of a run and of a Pretty thread', () => {
  test('a run in auto mode holds a permission request on the daemon for up to a week', () => {
    const s = settingsOf(claude.buildRunnerCommand!({ workDir: '/w', prompt: 'go', approvalHook: { url: 'http://d/api/events/claude/t1?approve=1', keyed: true } }).args);
    expect(s.hooks.PermissionRequest).toEqual([{ matcher: '*', hooks: [{ type: 'http', url: 'http://d/api/events/claude/t1?approve=1', headers: { Authorization: 'Bearer ${DISPATCH_AUTH}' }, allowedEnvVars: ['DISPATCH_AUTH'], timeout: APPROVAL_HOLD_S }] }]);
    expect(APPROVAL_HOLD_S).toBe(604_800);
  });
  test('a run that skips has neither the hook nor rules', () => {
    expect(claude.buildRunnerCommand!({ workDir: '/w', prompt: 'go', approvals: 'auto', approvalHook: { url: 'http://d', keyed: false } }).args).not.toContain('--settings');
  });
  test('the policy hook sits next to the share gate, and changes neither it nor the rules', () => {
    const s = settingsOf(claude.buildStructuredCommand!({ workDir: '/w', smartApprovals: { settings: JSON.stringify({ permissions: { allow: ['x'] } }) }, gateHook: { command: 'gate' }, policyHook: { command: 'policy' } }).args);
    expect(s.permissions.allow).toEqual(['x']);
    expect(s.hooks.PreToolUse).toHaveLength(2);
    expect(JSON.stringify(s.hooks.PreToolUse[0])).toContain('gate');
    expect(s.hooks.PreToolUse[1]).toMatchObject({ hooks: [{ type: 'command', command: 'policy' }] });
  });
  test('a thread with no policy of its own gets the HTTP form, for the shell only', () => {
    const s = settingsOf(claude.buildStructuredCommand!({ workDir: '/w', smartApprovals: { settings: null }, policyHook: { url: 'http://d?policy=1', keyed: false } }).args);
    expect(s.hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [{ type: 'http', url: 'http://d?policy=1', timeout: 5 }] }]);
  });
});
