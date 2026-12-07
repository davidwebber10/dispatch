// The tool gate of a viewer turn (spec "Tool gate", hardened by the security review of 2026-12-01).
//
// While a shared viewer's prompt runs in a thread, a tool outside the share's allowlist is denied, and
// an allowed tool must also pass the input rules (gate-rules.ts). The same decision serves the
// PreToolUse command hook (CLI and Pretty Claude threads, gate-hook.ts) and the Pretty `can_use_tool` path.
//
// The allowlist holds tool names, plus one whole-server entry per MCP server: `mcp__<server>__*` (the web's
// form) or `mcp__<server>`. No other wildcard.
import { READ_TOOLS, EDIT_TOOLS, fileToolDenied, fetchDenied, fetchDeniedStatic, insideReal, type FetchContext } from './gate-rules.js';
import type { ApprovalMode } from './pipeline.js';

/** The modal's checkbox groups and the tool names each one allows. */
export const TOOL_GROUPS = {
  /** "Read project files": with the path rules. */
  read: [...READ_TOOLS] as string[],
  /** "Web search". */
  search: ['WebSearch'],
  /** "Fetch web pages": public hosts only. */
  fetch: ['WebFetch'],
  /** "Edit project files": full control of this Mac, so 'ask' only. */
  edit: [...EDIT_TOOLS] as string[],
  /** "Run commands": full control of this Mac, so 'ask' only. */
  run: ['Bash', 'BashOutput', 'KillShell', 'KillBash'],
} as const;

/** Talk only: no tool is on by default. */
export const DEFAULT_SHARE_TOOLS: string[] = [];

/** The tools that give a viewer full control of this computer: allowed only when the owner approves each prompt. */
export const FULL_CONTROL_TOOLS: readonly string[] = [...TOOL_GROUPS.edit, ...TOOL_GROUPS.run];

const KNOWN_TOOLS = new Set<string>([...TOOL_GROUPS.read, ...TOOL_GROUPS.search, ...TOOL_GROUPS.fetch, ...TOOL_GROUPS.edit, ...TOOL_GROUPS.run]);

/** MCP servers a viewer may never use: the daemon's own tools and anything that holds secrets. */
const FORBIDDEN_SERVER_RE = /^(dispatch|doppler)$|secret|vault|keychain|1password|bitwarden|credential|password/i;
/** MCP tools a viewer may never use, whatever server serves them. */
const FORBIDDEN_MCP_TOOL_RE = /secret|credential|password|token/i;
const SERVER_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/** The server and tool of an MCP tool name (`mcp__<server>__<tool>`), or null. */
export function mcpParts(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  const i = rest.indexOf('__');
  if (i <= 0) return null;
  return { server: rest.slice(0, i), tool: rest.slice(i + 2) };
}

/** The whole-server grant of one MCP server: `mcp__<server>` or the web's `mcp__<server>__*`; null for anything else. */
export function mcpServerOf(entry: string): string | null {
  if (!entry.startsWith('mcp__')) return null;
  const rest = entry.slice(5);
  const server = rest.endsWith('__*') ? rest.slice(0, -3) : rest;
  if (!SERVER_RE.test(server) || server.includes('__')) return null;
  return server;
}

/**
 * True for a tool a share may hold only when the owner approves every message (approval "ask"):
 * Edit and Run (full control of this Mac), every MCP server (security review 2, M6: a browser or mail
 * server is full control too), and WebFetch (M8: a name can resolve to a local address after the check).
 */
export function needsAsk(tool: string): boolean {
  return FULL_CONTROL_TOOLS.includes(tool) || tool === 'WebFetch' || tool.startsWith('mcp__');
}

/**
 * Why `tools` is not a valid allowlist for a share with this approval mode, or null. `mcpServers`: the MCP
 * servers the thread was started with; when given, an entry for any other server is refused.
 */
export function toolsProblem(tools: unknown, approval: ApprovalMode, mcpServers?: readonly string[] | null): string | null {
  if (!Array.isArray(tools) || tools.length > 64) return 'tools must be a list of at most 64 tool names.';
  for (const t of tools) {
    if (typeof t !== 'string' || !t) return 'tools must be a list of tool names.';
    if (t.startsWith('mcp__')) {
      const server = mcpServerOf(t);
      if (!server) return `"${t}": name one whole MCP server as mcp__<server>__*; no other wildcard, and no single MCP tool.`;
      if (FORBIDDEN_SERVER_RE.test(server)) return `"${t}": viewers may never use this MCP server.`;
      if (mcpServers && !mcpServers.includes(server)) return `"${t}": the MCP server "${server}" is not one this thread was started with.`;
      if (approval !== 'ask') return `"${t}": an MCP server can act for you anywhere it reaches: it needs approval "ask" (the owner approves every message).`;
      continue;
    }
    if (t.includes('*')) return `"${t}": wildcards are not allowed; name each tool, or each MCP server as mcp__<server>__*.`;
    if (!KNOWN_TOOLS.has(t)) return `"${t}": viewers may not use this tool.`;
    if (FULL_CONTROL_TOOLS.includes(t) && approval !== 'ask') return `"${t}" gives full control of this Mac: it needs approval "ask" (the owner approves every message).`;
    if (needsAsk(t) && approval !== 'ask') return `"${t}" can reach this Mac's network: it needs approval "ask" (the owner approves every message).`;
  }
  return null;
}

/** True when `name` is allowed by `tools`: an exact tool name, or an MCP tool of a listed whole server. */
export function toolAllowed(tools: readonly string[], name: string): boolean {
  const mcp = mcpParts(name);
  if (mcp) {
    if (FORBIDDEN_SERVER_RE.test(mcp.server) || FORBIDDEN_MCP_TOOL_RE.test(mcp.tool)) return false;
    return tools.includes(`mcp__${mcp.server}`) || tools.includes(`mcp__${mcp.server}__*`);
  }
  return tools.includes(name) && KNOWN_TOOLS.has(name);
}

/**
 * One viewer turn, as the gate sees it:
 *   pending — delivered, not started yet (CLI: before the UserPromptSubmit that carries its nonce);
 *   open    — the viewer's turn runs: the allowlist and the input rules apply;
 *   done    — the turn ended (its result, or Stop): every tool is denied until the next message starts a turn
 *             (security review 2, M2: another Stop hook or a background task can make the model go on);
 *             the next viewer prompt may replace it;
 *   closed  — the turn was cut short (the owner stopped it, the daemon restarted during it, or a usage-limit
 *             resume comes after it): every tool is denied until the owner's own next message.
 */
export type TurnPhase = 'pending' | 'open' | 'done' | 'closed';
export interface ViewerTurn { shareId: string; nonce: string; name: string; tools: string[]; phase: TurnPhase; cwd: string | null }

export interface DenyOutput {
  hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
}

/** The reason the model reads when a tool is denied by the allowlist. */
export function denyReason(name: string, tools: readonly string[]): string {
  return `The owner shared this thread with ${name}, who sent this message. The owner allows only: ${tools.length ? tools.join(', ') : 'no tools'}.`;
}

/** The body of the hook answer that denies the call. */
export function denyOutput(reason: string): DenyOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

export interface GateContext {
  fetch: FetchContext;
  home?: string;
  /**
   * The session's working directory from the PreToolUse payload (security review 2, M4). An earlier turn may
   * have run `cd`: the call is denied when it is outside the turn's folder, and a relative path resolves
   * against it. Absent on the Pretty `can_use_tool` path (the hook before it has checked it).
   */
  sessionCwd?: string;
}

/**
 * Why a viewer turn may not run this tool call, without DNS (the Pretty `can_use_tool` path, which must
 * answer at once; the PreToolUse hook before it has already run the full check). Never throws.
 */
export function toolDeniedSync(turn: ViewerTurn, toolName: string, input: unknown, ctx: GateContext): string | null {
  try {
    if (turn.phase === 'pending') return `A message from ${turn.name}, a shared viewer, has not started yet; no tool may run.`;
    if (turn.phase === 'closed') return 'A shared viewer\'s turn was stopped. No tool may run until the owner sends the next message.';
    if (turn.phase === 'done') return `The turn of ${turn.name}, a shared viewer, has ended. No tool may run until the next message.`;
    if (!toolName || !toolAllowed(turn.tools, toolName)) return denyReason(turn.name, turn.tools);
    // Share tabs (Fable review, item 7): a viewer may not make the thread drop project files into the Inbox,
    // which a share's Inbox tab would then show to every viewer.
    if (inboxFileDrop(toolName, input)) return `A shared viewer's turn may not send project files to the Inbox; pass the text instead. (${turn.name} is a shared viewer.)`;
    if (ctx.sessionCwd !== undefined && (!turn.cwd || !insideReal(turn.cwd, ctx.sessionCwd))) {
      return `The session now runs outside the thread's working directory, so no tool may run for ${turn.name}, a shared viewer.`;
    }
    const fileDeny = fileToolDenied(toolName, input, { cwd: turn.cwd, home: ctx.home, ...(ctx.sessionCwd !== undefined ? { base: ctx.sessionCwd } : {}) });
    if (fileDeny) return `${fileDeny} (${turn.name} is a shared viewer.)`;
    if (toolName === 'WebFetch') {
      const st = fetchDeniedStatic(urlOf(input), ctx.fetch);
      if ('deny' in st) return `${st.deny} (${turn.name} is a shared viewer.)`;
    }
    return null;
  } catch {
    return 'The share gate could not check this call, so it is denied.';
  }
}

/** The Inbox `preview` tool with files in `paths` (the plugin's MCP server is `plugin-previews`). */
function inboxFileDrop(toolName: string, input: unknown): boolean {
  const mcp = mcpParts(toolName);
  if (!mcp || mcp.server !== 'plugin-previews' || mcp.tool !== 'preview') return false;
  const paths = input && typeof input === 'object' ? (input as { paths?: unknown }).paths : undefined;
  return Array.isArray(paths) ? paths.length > 0 : paths !== undefined && paths !== null;
}

const urlOf = (input: unknown): unknown => (input && typeof input === 'object' ? (input as { url?: unknown }).url : undefined);

/** Why a viewer turn may not run this tool call, or null when it may (the PreToolUse hook). Never throws. */
export async function toolDenied(turn: ViewerTurn, toolName: string, input: unknown, ctx: GateContext): Promise<string | null> {
  const sync = toolDeniedSync(turn, toolName, input, ctx);
  if (sync || toolName !== 'WebFetch') return sync;
  try {
    const d = await fetchDenied(urlOf(input), ctx.fetch);
    return d ? `${d} (${turn.name} is a shared viewer.)` : null;
  } catch {
    return 'The share gate could not check this call, so it is denied.';
  }
}
