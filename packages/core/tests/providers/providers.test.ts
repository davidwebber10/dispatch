import { describe, it, expect } from 'vitest';
import { claudeCodeProvider } from '../../src/providers/claude-code.js';
import { codexProvider } from '../../src/providers/codex.js';
import { getProvider } from '../../src/providers/registry.js';

describe('claude-code provider', () => {
  it('builds new command without prompt', () => {
    const cmd = claudeCodeProvider.buildNewCommand({ workDir: '/tmp' });
    expect(cmd.command).toBe('claude');
    expect(cmd.args).toEqual(['--permission-mode', 'auto']);
  });

  it('builds new command with prompt', () => {
    const cmd = claudeCodeProvider.buildNewCommand({ workDir: '/tmp', prompt: 'fix bug' });
    expect(cmd.command).toBe('claude');
    expect(cmd.args).toEqual(['--permission-mode', 'auto', 'fix bug']);
  });

  it('builds resume command', () => {
    const cmd = claudeCodeProvider.buildResumeCommand({ externalSessionId: 'abc', workDir: '/tmp' });
    expect(cmd.command).toBe('claude');
    expect(cmd.args).toEqual(['--permission-mode', 'auto', '-r', 'abc']);
  });

  it('pins the model with --model when one is chosen (new + resume)', () => {
    const neu = claudeCodeProvider.buildNewCommand({ workDir: '/tmp', model: 'opus' });
    const i = neu.args.indexOf('--model');
    expect(i).toBeGreaterThan(-1);
    expect(neu.args[i + 1]).toBe('opus');

    const res = claudeCodeProvider.buildResumeCommand({ externalSessionId: 'abc', workDir: '/tmp', model: 'fable' });
    const j = res.args.indexOf('--model');
    expect(j).toBeGreaterThan(-1);
    expect(res.args[j + 1]).toBe('fable');
  });

  it('omits --model when no model is chosen', () => {
    expect(claudeCodeProvider.buildNewCommand({ workDir: '/tmp' }).args).not.toContain('--model');
    expect(claudeCodeProvider.buildResumeCommand({ externalSessionId: 'abc', workDir: '/tmp' }).args).not.toContain('--model');
  });

  it('appends the secrets system prompt when one is injected (new + resume)', () => {
    const neu = claudeCodeProvider.buildNewCommand({ workDir: '/tmp', secretsMcp: { systemPrompt: 'Use Doppler for secrets' } });
    const i = neu.args.indexOf('--append-system-prompt');
    expect(i).toBeGreaterThan(-1);
    expect(neu.args[i + 1]).toBe('Use Doppler for secrets');

    const res = claudeCodeProvider.buildResumeCommand({ externalSessionId: 'abc', workDir: '/tmp', secretsMcp: { systemPrompt: 'Use Doppler' } });
    expect(res.args).toContain('--append-system-prompt');
  });

  it('omits --append-system-prompt when no secrets system prompt is set', () => {
    expect(claudeCodeProvider.buildNewCommand({ workDir: '/tmp', secretsMcp: {} }).args).not.toContain('--append-system-prompt');
  });

  it('builds an autonomous runner command (headless --print with the prompt)', () => {
    const cmd = claudeCodeProvider.buildRunnerCommand({ workDir: '/tmp', prompt: 'fix bug' });
    expect(cmd.command).toBe('claude');
    // Runs headlessly and exits on completion, skipping permission prompts.
    expect(cmd.args).toContain('--print');
    expect(cmd.args).toEqual(expect.arrayContaining(['--permission-mode', 'auto']));
    // Prompt is passed as a launch arg (and is the final positional).
    expect(cmd.args[cmd.args.length - 1]).toBe('fix bug');
  });

  it('has hooks status strategy', () => {
    expect(claudeCodeProvider.statusStrategy).toBe('hooks');
  });

  it('builds a status-hooks settings object targeting the events route', () => {
    const plan = claudeCodeProvider.buildStatusHooks!({ serverUrl: 'http://localhost:3456', terminalId: 'term-1', codexHelperPath: '/x' });
    const hooks = (plan!.claudeSettings as any).hooks;
    expect(hooks.SessionStart).toBeDefined();
    expect(hooks.Stop).toBeDefined();
    // A failed turn fires StopFailure instead of Stop; it must reach the events route too.
    expect(hooks.StopFailure).toBeDefined();
    expect(JSON.stringify(hooks.StopFailure)).toContain('http://localhost:3456/api/events/claude/term-1');
    expect(JSON.stringify(hooks)).toContain('http://localhost:3456/api/events/claude/term-1');
  });

  it('adds the key header and the env allow-list to the HTTP hooks only when the thread has a key', () => {
    const keyed = claudeCodeProvider.buildStatusHooks!({ serverUrl: 'http://127.0.0.1:3456', terminalId: 'term-1', codexHelperPath: '/x', keyed: true });
    const hooks = (keyed!.claudeSettings as any).hooks;
    for (const groups of Object.values(hooks) as any[]) {
      for (const g of groups) {
        for (const h of g.hooks) {
          expect(h.headers).toEqual({ Authorization: 'Bearer ${DISPATCH_AUTH}' });
          expect(h.allowedEnvVars).toEqual(['DISPATCH_AUTH']);
        }
      }
    }
    // the settings file holds a reference, never a key
    expect(JSON.stringify(keyed!.claudeSettings)).not.toMatch(/dtk_/);
    const plain = claudeCodeProvider.buildStatusHooks!({ serverUrl: 'http://127.0.0.1:3456', terminalId: 'term-1', codexHelperPath: '/x' });
    expect(JSON.stringify(plain!.claudeSettings)).not.toContain('headers');
    expect(JSON.stringify(plain!.claudeSettings)).not.toContain('allowedEnvVars');
  });

  it('adds the share gate as a PreToolUse COMMAND hook for every tool when given (it fails closed)', () => {
    const cmd = "/bin/sh '/d/share-gate/gate-hook.sh' '/d/share-gate/term-1.turn' 'http://127.0.0.1:3456/api/events/claude/term-1?gate=1'";
    const plan = claudeCodeProvider.buildStatusHooks!({ serverUrl: 'http://127.0.0.1:3456', terminalId: 'term-1', codexHelperPath: '/x', keyed: true, gateCommand: cmd });
    const pre = (plan!.claudeSettings as any).hooks.PreToolUse;
    expect(pre).toContainEqual({ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 10 }] });
    expect(pre.find((g: any) => g.hooks[0].type === 'http')).toBeDefined(); // the status hook stays
    const none = claudeCodeProvider.buildStatusHooks!({ serverUrl: 'http://127.0.0.1:3456', terminalId: 'term-1', codexHelperPath: '/x' });
    expect(JSON.stringify(none)).not.toContain('"command"');
    const structured = claudeCodeProvider.buildStructuredCommand!({ workDir: '/tmp', gateHook: { command: cmd } });
    const settings = JSON.parse(structured.args[structured.args.indexOf('--settings') + 1]);
    expect(settings.hooks.PreToolUse).toContainEqual({ matcher: '*', hooks: [{ type: 'command', command: cmd, timeout: 10 }] });
  });

  it('injects --settings when status hooks are provided', () => {
    const cmd = claudeCodeProvider.buildNewCommand({ workDir: '/tmp', statusHooks: { claudeSettingsPath: '/tmp/h.json' } });
    expect(cmd.args).toContain('--settings');
    expect(cmd.args[cmd.args.indexOf('--settings') + 1]).toBe('/tmp/h.json');
  });
});

describe('codex provider', () => {
  // M3: every Codex Pretty thread shares ONE `codex app-server`, and its argv belongs to whichever
  // thread spawned it first. So the argv must carry NO per-thread identity — the per-thread MCP
  // servers (dispatch identity, secrets) ride each thread's own thread/start `config` instead
  // (see SessionService.spawnStructured / CodexStructuredSessionManager.startThread).
  it('buildStructuredCommand starts an identity-free app-server: no MCP or developer_instructions args', () => {
    const cmd = codexProvider.buildStructuredCommand!({
      workDir: '/tmp',
      secretsMcp: {
        claudeConfigPath: null,
        codexArgs: ['-c', 'mcp_servers.dispatch.env.DISPATCH_TERMINAL="t1"', '-c', 'developer_instructions="note"'],
        systemPrompt: 'note',
      },
    });
    expect(cmd).toEqual({ command: 'codex', args: ['app-server', '-c', 'thread_unload_delay_secs=10'] });
  });

  it('builds new command with full permissions (the analogue of Claude --dangerously-skip-permissions)', () => {
    const cmd = codexProvider.buildNewCommand({ workDir: '/tmp' });
    expect(cmd.command).toBe('codex');
    // Regression: an interactive/PTY Codex thread must launch fully autonomous. Without this
    // flag it starts with Codex's default approval policy + sandbox and stalls on prompts.
    expect(cmd.args[0]).toBe('--dangerously-bypass-approvals-and-sandbox');
    expect(cmd.args).toContain('--no-alt-screen');
  });

  it('builds resume command with full permissions, flag before the subcommand', () => {
    const cmd = codexProvider.buildResumeCommand({ externalSessionId: 'xyz', workDir: '/tmp' });
    expect(cmd.command).toBe('codex');
    // The global bypass flag precedes the `resume` subcommand (same as the -c overrides).
    expect(cmd.args).toEqual(['--dangerously-bypass-approvals-and-sandbox', '--no-alt-screen', 'resume', 'xyz']);
  });

  it('pins the model with --model, before the resume subcommand', () => {
    const neu = codexProvider.buildNewCommand({ workDir: '/tmp', model: 'gpt-5.6-sol' });
    const i = neu.args.indexOf('--model');
    expect(i).toBeGreaterThan(-1);
    expect(neu.args[i + 1]).toBe('gpt-5.6-sol');

    // The model flag is a global override → it must precede the `resume` subcommand.
    const res = codexProvider.buildResumeCommand({ externalSessionId: 'xyz', workDir: '/tmp', model: 'gpt-5.6-luna' });
    const j = res.args.indexOf('--model');
    const r = res.args.indexOf('resume');
    expect(j).toBeGreaterThan(-1);
    expect(res.args[j + 1]).toBe('gpt-5.6-luna');
    expect(j).toBeLessThan(r);
  });

  it('omits --model when no model is chosen', () => {
    expect(codexProvider.buildNewCommand({ workDir: '/tmp' }).args).not.toContain('--model');
    expect(codexProvider.buildResumeCommand({ externalSessionId: 'xyz', workDir: '/tmp' }).args).not.toContain('--model');
  });

  it('builds an autonomous runner command (codex exec with the prompt)', () => {
    const cmd = codexProvider.buildRunnerCommand({ workDir: '/tmp', prompt: 'fix bug' });
    expect(cmd.command).toBe('codex');
    // `codex exec` runs non-interactively and exits on completion.
    expect(cmd.args[0]).toBe('exec');
    expect(cmd.args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(cmd.args[cmd.args.length - 1]).toBe('fix bug');
  });

  it('has pty-timing status strategy', () => {
    expect(codexProvider.statusStrategy).toBe('pty-timing');
  });

  it('builds notify -c args and injects them before the subcommand', () => {
    const plan = codexProvider.buildStatusHooks!({ serverUrl: 'http://localhost:3456', terminalId: 'cx-1', codexHelperPath: '/opt/codex-notify.mjs' });
    expect(plan!.codexArgs![0]).toBe('-c');
    expect(plan!.codexArgs![1]).toContain('notify=');
    expect(plan!.codexArgs![1]).toContain('http://localhost:3456/api/events/codex/cx-1');

    const cmd = codexProvider.buildResumeCommand({ externalSessionId: 'xyz', workDir: '/tmp', statusHooks: { codexNotifyArgs: plan!.codexArgs } });
    // The full-permissions flag leads; the -c overrides still precede the `resume` subcommand.
    expect(cmd.args[0]).toBe('--dangerously-bypass-approvals-and-sandbox');
    const c = cmd.args.indexOf('-c');
    const r = cmd.args.indexOf('resume');
    expect(c).toBeGreaterThan(-1);
    expect(c).toBeLessThan(r);
    expect(cmd.args[cmd.args.length - 2]).toBe('resume');
    expect(cmd.args[cmd.args.length - 1]).toBe('xyz');
  });
});

describe('registry', () => {
  it('finds claude-code', () => {
    expect(getProvider('claude-code')).toBe(claudeCodeProvider);
  });

  it('finds codex', () => {
    expect(getProvider('codex')).toBe(codexProvider);
  });

  it('throws for unknown provider', () => {
    expect(() => getProvider('unknown' as any)).toThrow();
  });
});
