import { claudeAutoMode } from '../providers/claude-permissions.js';

/**
 * The one `claude -p` command line builder for Endless Chat turns AND compactions. Both use the
 * same system prompt and fixed-context switches. Turns load the user's own tools; compactions
 * are isolated from them (COMPACTION_ISOLATION_ARGS). The prompt cache is per model, so a
 * compaction shares a prefix only with other compactions, never with a turn. The switches come
 * from the Task 1 probe (docs/superpowers/plans/2026-10-13-endless-chat-probe-results.md,
 * "Chosen set").
 */
export const TURN_MODEL = 'opus';
export const SUMMARY_MODEL = 'haiku';
/** Controller ruling: 'high' (median 5,940 ms in probe 1b), not the slower 'max'. */
export const SUMMARY_EFFORT = 'high';

export const FIXED_CONTEXT_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_ORG_MEMORY: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
};

/**
 * How many stdio MCP servers a turn connects at once. The CLI's default is 3 (remote servers: 20), so a turn
 * with the user's ~20 stdio servers (most of them `npx mcp-remote`) connected them in serial rounds of 3.
 * Read by the CLI as MCP_SERVER_CONNECTION_BATCH_SIZE (probe 2026-11-28).
 */
export const TURN_MCP_BATCH_SIZE = 20;

/** The env of a turn: the fixed context plus the wider MCP connection batch. Compactions load the memory server only. */
export const TURN_ENV: Record<string, string> = { ...FIXED_CONTEXT_ENV, MCP_SERVER_CONNECTION_BATCH_SIZE: String(TURN_MCP_BATCH_SIZE) };

/** Compactions also hide skills: they never use them, and Haiku has its own cache anyway. */
export const COMPACTION_ENV: Record<string, string> = { ...FIXED_CONTEXT_ENV, CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: '1' };

const FIXED_SETTINGS = { autoMemoryEnabled: false, includeGitInstructions: false, disableAllHooks: true };
export const FIXED_CONTEXT_SETTINGS = JSON.stringify(FIXED_SETTINGS);
/**
 * The shapes of a kill by name or pattern (structured/broad-kill-guard.ts decides; these only bring the call to it):
 * `pkill`/`killall` anywhere, a `kill` whose target is a variable, a substitution or `xargs`, and `kill -1` / `kill 0`.
 */
export const KILL_ASK_RULES = ['Bash(pkill *)', 'Bash(killall *)', 'Bash(*pkill *)', 'Bash(*killall *)', 'Bash(*kill *$*)', 'Bash(*kill *`*)', 'Bash(*xargs*kill*)', 'Bash(*kill * -1)', 'Bash(*kill -1)', 'Bash(*kill * 0)', 'Bash(*kill 0)'];

/**
 * The permission rules of a Chat TURN, on top of Claude Code's auto mode (2026-12-28). Chat's work is its memory
 * server (it reads, starts and messages threads with it), so those tools run with no judgement and no prompt. A kill by
 * name always comes to the daemon as a request, where the autonomous rule refuses it (shared/autonomous-rule.ts):
 * Chat turns every hook off, so the policy hook of a thread cannot do that here.
 */
export const TURN_PERMISSIONS = { allow: ['mcp__memory__*'], ask: KILL_ASK_RULES };
export const TURN_CONTEXT_SETTINGS = JSON.stringify({ ...FIXED_SETTINGS, permissions: TURN_PERMISSIONS });
/**
 * Fast mode (owner, 2026-11-28: a Chat setting, Off by default). `fastMode: true` in `--settings` makes the CLI send
 * `speed: "fast"`: about 2.5x the output speed for about 2x the price, billed to the usage credits even on a plan. Only a
 * Chat turn gets it, never a compaction (endlessClaudeArgs) and never a thread (threads do not use this builder). When the
 * credits run out or a rate limit hits, the CLI falls back to standard speed on its own; the turn goes on.
 */
export const FAST_CONTEXT_SETTINGS = JSON.stringify({ ...FIXED_SETTINGS, permissions: TURN_PERMISSIONS, fastMode: true });

/**
 * The Claude models with fast mode (research 2026-11-28): Opus 5.5 and Fable 5.2, by id or by their tier alias (the
 * CLI's `opus` and `fable` name those versions). Any other model gets no flag.
 */
export function claudeFastModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m === 'opus' || m === 'fable' || /^claude-(opus-5-5|fable-5-2)(\b|$)/.test(m);
}

/**
 * The built-in tools a turn started by a thread report does not get (security review SEC-07). A thread's
 * report is text that a hostile web page or pull request may have shaped, and it must not be able to act
 * through Chat: no shell (Bash and its helpers), no file writes (a write to a shell startup file or a hook
 * is a shell later), no web fetch (a way to send data out), and no tool that reaches other sessions or the
 * cloud (SendMessage, ListAgents, RemoteTrigger, Workflow). Owner decision: the Dispatch thread, memory and
 * ledger tools stay (zoom, read, message and spawn threads), and so do file reads and answering the user.
 * Monitor runs a shell command, so it is cut too. TaskOutput and TaskStop are the current names of the
 * shell helpers; BashOutput and KillShell are the names older CLIs use. A name the CLI does not know does nothing.
 */
export const REPORT_TURN_DISALLOWED_TOOLS: readonly string[] = [
  'Bash', 'Monitor', 'TaskOutput', 'TaskStop', 'BashOutput', 'KillShell',
  'Write', 'Edit', 'NotebookEdit', 'WebFetch',
  'SendMessage', 'ListAgents', 'RemoteTrigger', 'Workflow',
];

/** Last on the command line: `--disallowedTools` takes a list and must not swallow other flags. */
export function fixedContextArgs(extraDisallowed: readonly string[] = []): string[] {
  return ['--no-session-persistence', '--disallowedTools', 'AskUserQuestion', ...extraDisallowed];
}
export const FIXED_CONTEXT_ARGS: readonly string[] = fixedContextArgs();

/**
 * User decision (2026-10-13, option B): TURNS load the user's own MCP servers, claude.ai
 * connectors, plugins and skills, so these isolation switches apply to COMPACTIONS ONLY.
 * The prompt cache is per model, so compactions share a prefix only with other compactions.
 * Cost: adding, removing or (re)authenticating a user server changes the turn tool list and
 * misses the cache once.
 */
export const COMPACTION_ISOLATION_ARGS: readonly string[] = [
  '--setting-sources', 'project',
  '--strict-mcp-config',
  '--disable-slash-commands',
];

/**
 * `reportTurn`: the turn answers a thread report. It has no shell tool and no MCP server but the
 * Dispatch memory server (`--strict-mcp-config` drops the user's own servers and the claude.ai
 * connectors). A turn the user started never sets it. Settings, plugins and skills stay as they are.
 * `fast`: the Chat fast mode setting (FAST_CONTEXT_SETTINGS), applied to a turn on a fast model only.
 */
export function endlessClaudeArgs(o: { model: string; effort?: string; systemPrompt: string; mcpConfigPath: string; userTools: boolean; reportTurn?: boolean; fast?: boolean }): string[] {
  // A compaction (no user tools) is never fast, a report turn (a reply to a thread report) is never fast
  // (owner 2026-11-28: only the owner's own Chat turns), and a model with no fast mode gets no flag.
  const fast = !!o.fast && o.userTools && !o.reportTurn && claudeFastModel(o.model);
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // A turn runs in Claude Code's auto mode, like every thread (providers/claude-permissions.ts). A compaction uses
    // no tool: it keeps `default`, and each request it makes is refused.
    '--permission-mode', o.userTools ? claudeAutoMode() : 'default',
    '--permission-prompt-tool', 'stdio',
    '--model', o.model,
    ...(o.effort ? ['--effort', o.effort] : []),
    '--system-prompt', o.systemPrompt,
    '--mcp-config', o.mcpConfigPath,
    '--settings', !o.userTools ? FIXED_CONTEXT_SETTINGS : fast ? FAST_CONTEXT_SETTINGS : TURN_CONTEXT_SETTINGS,
    ...(o.userTools ? [] : COMPACTION_ISOLATION_ARGS),
    ...(o.reportTurn && o.userTools ? ['--strict-mcp-config'] : []),
    ...fixedContextArgs(o.reportTurn ? REPORT_TURN_DISALLOWED_TOOLS : []),
  ];
}

/**
 * The read-only lookup of voice mode (endless/lookup.ts). Like a compaction it is isolated from the
 * owner's settings, plugins and MCP servers, so no allow rule of those can let a tool run unasked:
 * every MCP call asks for permission, and the lookup's tool policy answers it. `--tools ""` removes
 * every built-in tool: no shell, no file tool, no web tool.
 */
export function lookupClaudeArgs(o: { model: string; systemPrompt: string; mcpConfigPath: string }): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'default',
    '--permission-prompt-tool', 'stdio',
    '--model', o.model,
    '--system-prompt', o.systemPrompt,
    '--mcp-config', o.mcpConfigPath,
    '--settings', FIXED_CONTEXT_SETTINGS,
    ...COMPACTION_ISOLATION_ARGS,
    '--tools', '',
    ...fixedContextArgs(),
  ];
}
