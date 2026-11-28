/**
 * Chat on Codex (owner, 2026-11-28: Codex is an option for Chat, Claude stays the default).
 *
 * A Chat turn on Codex is one ephemeral thread on Chat's own `codex app-server` (its own manager,
 * so its frames never reach the thread listeners). The thread gets the Dispatch memory server and,
 * for a turn the user starts, every server a thread gets from Dispatch. Compactions stay on Claude
 * Haiku: this file has nothing to do with them.
 *
 * SEC-07 on Codex: a turn that a thread report starts must have no shell, no file writes, no web
 * and no connectors. Codex has no `--disallowedTools`, so the turn is locked four ways, each enough
 * for its own part (live-verified on codex-cli 0.170.0, see the probe note in the commit):
 *  1. sandbox `read-only` and approval `untrusted`: no write, no network from anything that runs;
 *  2. the thread config turns the shell, web search, apps (connectors), plugins, the browser and
 *     computer use off (REPORT_TURN_CODEX_CONFIG);
 *  3. every MCP server but `memory` is off, checked after the start (StructuredSpawnOpts.onlyMcpServers);
 *  4. a tool policy declines every approval that is not a memory tool (reportTurnToolPolicy).
 */
import type { McpServerSpec } from '../mcp/injection.js';
import type { StructuredSpawnOpts } from '../structured/manager.js';
import type { ChatMcpServer } from './service.js';
import { CODEX_THREAD_UNLOAD_DELAY_SECS } from '../providers/codex.js';
import { CODEX_FAST_TIER } from '../structured/codex-fast.js';
import { autonomousRule } from '../structured/shared/autonomous-rule.js';

export type ChatHarness = 'claude' | 'codex';
export const CHAT_HARNESSES: readonly ChatHarness[] = ['claude', 'codex'];
export const DEFAULT_CHAT_HARNESS: ChatHarness = 'claude';

/** The memory server's name in every Chat tools file: the one server a report turn keeps. */
export const MEMORY_SERVER = 'memory';

/**
 * The thread config of a Codex report turn: the tools that act or reach out are off. A feature name
 * this Codex does not know is ignored by it, so the list may name features of older and newer CLIs.
 */
export const REPORT_TURN_CODEX_CONFIG: Readonly<Record<string, unknown>> = {
  web_search: 'disabled',
  'features.shell_tool': false,
  'features.unified_exec': false,
  'features.apps': false,
  'features.plugins': false,
  'features.browser_use': false,
  'features.browser_use_external': false,
  'features.in_app_browser': false,
  'features.computer_use': false,
  'features.image_generation': false,
  'features.code_mode_host': false,
  'features.hooks': false,
  'features.goals': false,
  'features.tool_suggest': false,
};

/** The command of Chat's own app-server (the same argv as a Pretty thread's, providers/codex.ts). */
export const CODEX_TURN_COMMAND = { command: 'codex', args: ['app-server', '-c', `thread_unload_delay_secs=${CODEX_THREAD_UNLOAD_DELAY_SECS}`] };

/** Said to the model on a Codex report turn: what it has, in Codex's own words. */
export const CODEX_REPORT_TURN_NOTE =
  'This turn was started by a thread report, not by the user. It runs in a read-only sandbox with no shell, ' +
  'no file writes, no web search, no apps or connectors and no MCP servers but the Dispatch memory server. ' +
  'If the report needs more, tell the user what you need in your reply and end the turn: the next message ' +
  'from the user runs it.';

/** A tool name is a memory tool (the Codex manager names an MCP call `mcp__<server>__<tool>`). */
const isMemoryTool = (name: string): boolean => name.startsWith(`mcp__${MEMORY_SERVER}__`);

/** The tool policy of a Codex report turn: only a memory tool is approved; every other approval is declined. */
export function reportTurnToolPolicy(toolName: string): { allow: true } | { allow: false; message: string } {
  if (isMemoryTool(toolName)) return { allow: true };
  return { allow: false, message: 'This Chat turn was started by a thread report: it has the memory tools only. Ask the user in your reply.' };
}

/**
 * The MCP servers of a Codex Chat turn as thread config (dotted keys, which merge with the user's
 * config.toml). The memory server first; then, for a turn the user starts, each Dispatch server. The
 * app-server env is shared, so the turn's key goes in each entry as a literal (the config travels
 * over a pipe, never argv), as composeInjection does for a Pretty thread.
 */
export function codexServersConfig(memory: ChatMcpServer, specs: McpServerSpec[], key: string | null): Record<string, unknown> {
  const withKey = (env: Record<string, string> | undefined, auth: boolean): Record<string, string> | undefined => {
    const out: Record<string, string> = { ...(env ?? {}) };
    if (auth) { if (key) out.DISPATCH_AUTH = key; else delete out.DISPATCH_AUTH; }
    return Object.keys(out).length ? out : undefined;
  };
  const memEnv = withKey(memory.env, memory.env?.DISPATCH_AUTH !== undefined);
  const out: Record<string, unknown> = { [`mcp_servers.${MEMORY_SERVER}`]: { command: memory.command, args: memory.args, ...(memEnv ? { env: memEnv } : {}) } };
  for (const s of specs) {
    const k = `mcp_servers.${s?.name}`;
    if (!s?.name || s.name === MEMORY_SERVER || k in out) continue;
    if (s.http && s.authEnv) {
      out[k] = key ? { url: s.http.url, http_headers: { Authorization: `Bearer ${key}` } } : { url: s.http.url };
      continue;
    }
    const env = s.authEnv ? withKey(s.env, true) : s.env;
    out[k] = { command: s.command, args: s.args, ...(s.envVars?.length && !s.authEnv ? { env_vars: s.envVars } : env ? { env } : {}) };
  }
  return out;
}

/**
 * The spawn options of one Codex Chat turn. `reportTurn`: the SEC-07 lock (see the file comment).
 * A turn the user starts gets the manager's sandbox, the user's own servers and apps, and the
 * Dispatch servers.
 *
 * `fast`: the Chat fast mode setting asks for Codex's fast service tier (`priority`) on a user turn: it uses the
 * plan's limits faster and costs nothing extra. A report turn runs at normal speed. A refused tier falls back to
 * standard speed (codex-manager.ts withTier).
 *
 * Permissions (owner, 2026-11-28: "Just make it same as Claude"). A Chat user turn on Codex gets
 * exactly the rule a Claude Chat user turn gets: the autonomous rule (structured/shared/autonomous-rule.ts)
 * as its tool policy, with escalate off. So the Codex manager declines what the rule denies (a broad
 * kill) and approves the rest (shell, writes, network, every MCP tool), as the Claude manager does for
 * a Claude Chat turn. Codex's own question (requestUserInput) always goes to the person path, and
 * TurnRunner declines it, as it declines AskUserQuestion. The reviewer is pinned to the user (a policy
 * does that), so a config.toml auto-reviewer never answers in Dispatch's place. One Codex-only gap:
 * a request to widen its own permissions is always declined for a thread with a policy; Claude has no
 * such request. A report turn keeps its own memory-only policy (SEC-07).
 */
export function codexTurnSpawn(o: {
  workDir: string;
  model?: string;
  effort?: string;
  systemPrompt: string;
  memory: ChatMcpServer;
  specs: McpServerSpec[];
  key: string | null;
  reportTurn: boolean;
  fast?: boolean;
}): StructuredSpawnOpts {
  const servers = codexServersConfig(o.memory, o.reportTurn ? [] : o.specs, o.key);
  return {
    ...CODEX_TURN_COMMAND,
    workDir: o.workDir,
    env: {},
    ephemeral: true,
    systemPrompt: o.systemPrompt,
    ...(o.model ? { model: o.model } : {}),
    ...(o.effort ? { effort: o.effort } : {}),
    // A report turn runs at normal speed (owner 2026-11-28): only the owner's own Chat turns ask for the fast tier.
    ...(o.fast && !o.reportTurn ? { serviceTier: CODEX_FAST_TIER } : {}),
    threadConfig: o.reportTurn ? { ...REPORT_TURN_CODEX_CONFIG, ...servers } : servers,
    ...(o.reportTurn
      ? { sandbox: 'read-only' as const, approvalPolicy: 'untrusted' as const, onlyMcpServers: [MEMORY_SERVER], toolPolicy: (name: string) => reportTurnToolPolicy(name) }
      : { approvalPolicy: 'on-request' as const, approvalsReviewer: 'user' as const, toolPolicy: (name: string, input: unknown) => autonomousRule(name, input) }),
  };
}
