import { describe, it, expect } from 'vitest';
import { endlessClaudeArgs, claudeFastModel, FAST_CONTEXT_SETTINGS, FIXED_CONTEXT_SETTINGS, TURN_CONTEXT_SETTINGS, TURN_PERMISSIONS, KILL_ASK_RULES, TURN_MODEL, SUMMARY_MODEL, SUMMARY_EFFORT, FIXED_CONTEXT_ARGS, FIXED_CONTEXT_ENV, COMPACTION_ENV, COMPACTION_ISOLATION_ARGS, REPORT_TURN_DISALLOWED_TOOLS, TURN_ENV, TURN_MCP_BATCH_SIZE } from '../../src/endless/claude-args.js';

const withoutModel = (args: string[]) => {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    if (args[k] === '--model' || args[k] === '--effort') { k++; continue; }
    out.push(args[k]);
  }
  return out;
};

describe('endlessClaudeArgs', () => {
  const turn = endlessClaudeArgs({ model: TURN_MODEL, systemPrompt: 'SYS', mcpConfigPath: '/c/memory.mcp.json', userTools: true });
  const compaction = endlessClaudeArgs({ model: SUMMARY_MODEL, effort: SUMMARY_EFFORT, systemPrompt: 'SYS', mcpConfigPath: '/c/memory.mcp.json', userTools: false });

  it('turns keep the user MCP servers and skills; compactions are isolated', () => {
    expect(COMPACTION_ISOLATION_ARGS.length).toBeGreaterThan(0);
    for (const a of COMPACTION_ISOLATION_ARGS.filter(x => x.startsWith('--'))) {
      expect(turn).not.toContain(a);
      expect(compaction).toContain(a);
    }
  });
  it("a turn runs in Claude Code's auto mode, with the memory tools allowed and a kill by name sent to the daemon; a compaction does not", () => {
    expect(turn[turn.indexOf('--permission-mode') + 1]).toBe('auto');
    expect(turn[turn.indexOf('--settings') + 1]).toBe(TURN_CONTEXT_SETTINGS);
    expect(JSON.parse(TURN_CONTEXT_SETTINGS)).toEqual({ ...JSON.parse(FIXED_CONTEXT_SETTINGS), permissions: { allow: ['mcp__memory__*'], ask: KILL_ASK_RULES } });
    expect(compaction[compaction.indexOf('--permission-mode') + 1]).toBe('default');
    expect(compaction[compaction.indexOf('--settings') + 1]).toBe(FIXED_CONTEXT_SETTINGS);
  });
  it('apart from isolation, permissions, model and effort, turns and compactions match (same system prompt)', () => {
    const strip = (args: string[]) => withoutModel(args).filter((x, k, all) =>
      !COMPACTION_ISOLATION_ARGS.includes(x) && !['--setting-sources', '--permission-mode', '--settings'].includes(all[k - 1]));
    expect(strip(turn)).toEqual(strip(compaction));
  });
  it('replaces the system prompt and never resumes', () => {
    expect(turn[turn.indexOf('--system-prompt') + 1]).toBe('SYS');
    expect(turn).not.toContain('--append-system-prompt');
    expect(turn).not.toContain('-r');
    expect(turn).toContain('--mcp-config');
  });
  it('uses opus for turns and haiku for summaries', () => {
    expect(turn[turn.indexOf('--model') + 1]).toBe('opus');
    expect(compaction[compaction.indexOf('--model') + 1]).toBe('haiku');
  });
  it('compaction env is the fixed env plus bundled skills off', () => {
    expect(COMPACTION_ENV).toEqual({ ...FIXED_CONTEXT_ENV, CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1' });
    expect(FIXED_CONTEXT_ENV).not.toHaveProperty('CLAUDE_CODE_DISABLE_BUNDLED_SKILLS');
  });
  it('turn env is the fixed env plus the MCP connection batch of 20; compactions keep the CLI default', () => {
    expect(TURN_MCP_BATCH_SIZE).toBe(20);
    expect(TURN_ENV).toEqual({ ...FIXED_CONTEXT_ENV, MCP_SERVER_CONNECTION_BATCH_SIZE: '20' });
    expect(FIXED_CONTEXT_ENV).not.toHaveProperty('MCP_SERVER_CONNECTION_BATCH_SIZE');
    expect(COMPACTION_ENV).not.toHaveProperty('MCP_SERVER_CONNECTION_BATCH_SIZE');
  });
  it('uses high effort for summaries', () => {
    expect(SUMMARY_EFFORT).toBe('high');
  });
  it('ends with the fixed-context switches', () => {
    expect(turn.slice(-FIXED_CONTEXT_ARGS.length)).toEqual([...FIXED_CONTEXT_ARGS]);
  });

  describe('a turn that a thread report started', () => {
    const report = endlessClaudeArgs({ model: TURN_MODEL, systemPrompt: 'SYS', mcpConfigPath: '/c/memory.mcp.json', userTools: true, reportTurn: true });
    const disallowed = (args: string[]) => {
      const out: string[] = [];
      for (let k = args.indexOf('--disallowedTools') + 1; k > 0 && k < args.length && !args[k].startsWith('--'); k++) out.push(args[k]);
      return out;
    };

    it('has no shell, no file write, no web fetch, and no tool that reaches other sessions or the cloud', () => {
      expect(REPORT_TURN_DISALLOWED_TOOLS).toEqual([
        'Bash', 'Monitor', 'TaskOutput', 'TaskStop', 'BashOutput', 'KillShell',
        'Write', 'Edit', 'NotebookEdit', 'WebFetch',
        'SendMessage', 'ListAgents', 'RemoteTrigger', 'Workflow',
      ]);
      for (const t of REPORT_TURN_DISALLOWED_TOOLS) expect(disallowed(report)).toContain(t);
    });
    it('keeps the Dispatch thread, memory and ledger tools, file reads, and the rest', () => {
      const cut = disallowed(report);
      for (const keep of ['Read', 'Grep', 'Glob', 'Task', 'Agent', 'Skill', 'ToolSearch', 'ScheduleWakeup', 'zoom', 'date', 'list_threads', 'read_thread', 'read_agent', 'spawn_agent', 'message_thread', 'ledger_list', 'ledger_add']) {
        expect(cut).not.toContain(keep);
      }
      expect(cut.some((t) => t.startsWith('mcp__'))).toBe(false); // the Dispatch memory server is never named in the cut
    });
    it('loads only the Dispatch memory MCP server: no user server, no connector', () => {
      expect(report).toContain('--strict-mcp-config');
      expect(report[report.indexOf('--mcp-config') + 1]).toBe('/c/memory.mcp.json');
      expect(turn).not.toContain('--strict-mcp-config');
    });
    it('a user-started turn keeps the shell and the connectors', () => {
      for (const t of REPORT_TURN_DISALLOWED_TOOLS) expect(disallowed(turn)).not.toContain(t);
      expect(disallowed(turn)).toEqual(['AskUserQuestion']);
    });
    it('keeps the user settings, plugins and skills, and adds no permission prompt', () => {
      expect(report).not.toContain('--setting-sources');
      expect(report).not.toContain('--disable-slash-commands');
      expect(report[report.indexOf('--permission-mode') + 1]).toBe('auto'); // like every Chat turn (2026-12-28)
      expect(report).not.toContain('--allowedTools');
      expect(report).not.toContain('--tools');
    });
    it('still ends with the fixed-context switches, and keeps AskUserQuestion off', () => {
      expect(disallowed(report)).toContain('AskUserQuestion');
      expect(report[report.length - 1]).not.toMatch(/^--/);
    });
  });
});

describe('Chat fast mode (fastMode in --settings)', () => {
  const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]);
  const base = { systemPrompt: 'SYS', mcpConfigPath: '/c/memory.mcp.json' };
  it('a turn with fast on gets fastMode: true, with the fixed settings kept', () => {
    const args = endlessClaudeArgs({ ...base, model: TURN_MODEL, userTools: true, fast: true });
    expect(settingsOf(args)).toEqual({ ...JSON.parse(FIXED_CONTEXT_SETTINGS), permissions: TURN_PERMISSIONS, fastMode: true });
    expect(args[args.indexOf('--settings') + 1]).toBe(FAST_CONTEXT_SETTINGS);
  });
  it('a turn with fast off, or not given, has no fastMode', () => {
    for (const fast of [false, undefined]) {
      expect(settingsOf(endlessClaudeArgs({ ...base, model: TURN_MODEL, userTools: true, fast }))).not.toHaveProperty('fastMode');
    }
  });
  it('a report turn never gets fastMode, even when asked (owner 2026-11-28)', () => {
    const args = endlessClaudeArgs({ ...base, model: TURN_MODEL, userTools: true, reportTurn: true, fast: true });
    expect(settingsOf(args)).not.toHaveProperty('fastMode');
  });
  it('a compaction never gets fastMode, even when asked', () => {
    const args = endlessClaudeArgs({ ...base, model: SUMMARY_MODEL, effort: SUMMARY_EFFORT, userTools: false, fast: true });
    expect(settingsOf(args)).not.toHaveProperty('fastMode');
    expect(args[args.indexOf('--settings') + 1]).toBe(FIXED_CONTEXT_SETTINGS);
  });
  it('a model with no fast mode gets no flag', () => {
    for (const model of ['sonnet', 'haiku', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5', 'claude-opus-4-8']) {
      expect(settingsOf(endlessClaudeArgs({ ...base, model, userTools: true, fast: true })), model).not.toHaveProperty('fastMode');
    }
  });
  it('fast models: Opus 5.5 and Fable 5.2, by alias or id', () => {
    for (const m of ['opus', 'fable', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-opus-5-5[1m]']) expect(claudeFastModel(m), m).toBe(true);
    for (const m of ['sonnet', 'haiku', 'claude-opus-5', 'claude-opus-5-50', 'claude-fable-5', 'claude-sonnet-5-5']) expect(claudeFastModel(m), m).toBe(false);
  });
});
