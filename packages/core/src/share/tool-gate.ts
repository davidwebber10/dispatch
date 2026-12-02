// The tool gate of a viewer turn (spec "Tool gate"). One in-memory map: while a shared viewer's
// prompt runs in a thread, a tool outside the share's allowlist is denied. The same decision serves
// the PreToolUse HTTP hook (CLI and Pretty Claude threads) and the Pretty `can_use_tool` path.

/** The modal's checkbox groups and the tool names each one allows. */
export const TOOL_GROUPS = {
  read: ['Read', 'Grep', 'Glob', 'LS'],
  web: ['WebSearch', 'WebFetch'],
  edit: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'],
  run: ['Bash', 'BashOutput', 'KillShell'],
  mcp: ['mcp__*'],
} as const;

/** The groups on by default: Read files and Web. */
export const DEFAULT_SHARE_TOOLS: string[] = [...TOOL_GROUPS.read, ...TOOL_GROUPS.web];

/** True when `name` is in `tools`. An entry that ends with `*` matches by prefix (`mcp__*`). */
export function toolAllowed(tools: readonly string[], name: string): boolean {
  for (const t of tools) {
    if (t.endsWith('*') ? name.startsWith(t.slice(0, -1)) : t === name) return true;
  }
  return false;
}

export interface ViewerTurn { tools: string[]; name: string }

/** `viewerTurn(terminalId) → { tools, name } | null`: set at delivery, cleared at the thread's next idle. */
export class ViewerTurns {
  private readonly map = new Map<string, ViewerTurn>();
  get(terminalId: string): ViewerTurn | null { return this.map.get(terminalId) ?? null; }
  set(terminalId: string, turn: ViewerTurn): void { this.map.set(terminalId, { tools: [...turn.tools], name: turn.name }); }
  clear(terminalId: string): void { this.map.delete(terminalId); }
  has(terminalId: string): boolean { return this.map.has(terminalId); }
}

export interface DenyOutput {
  hookSpecificOutput: { hookEventName: 'PreToolUse'; permissionDecision: 'deny'; permissionDecisionReason: string };
}

/** The reason the model reads when a tool is denied in a viewer turn. */
export function denyReason(name: string, tools: readonly string[]): string {
  return `The owner shared this thread with ${name}, who sent this message. The owner allows only: ${tools.length ? tools.join(', ') : 'no tools'}.`;
}

/** The body of the hook answer that denies the call (Claude Code reads a 2xx JSON body as the hook output). */
export function denyOutput(name: string, tools: readonly string[]): DenyOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denyReason(name, tools) } };
}

/**
 * The gate's answer to one hook payload: the deny JSON when the terminal is in a viewer turn and the
 * tool is not allowed; null otherwise (the route then keeps its 204).
 */
export function gateDecision(turns: ViewerTurns, terminalId: string, payload: unknown): DenyOutput | null {
  const p = (payload && typeof payload === 'object' ? payload : {}) as { hook_event_name?: unknown; tool_name?: unknown };
  if (p.hook_event_name !== 'PreToolUse') return null;
  const turn = turns.get(terminalId);
  if (!turn) return null;
  const tool = typeof p.tool_name === 'string' ? p.tool_name : '';
  if (tool && toolAllowed(turn.tools, tool)) return null;
  return denyOutput(turn.name, turn.tools);
}
