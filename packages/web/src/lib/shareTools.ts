/**
 * The tool choices of a shared thread (spec 2026-12-01, changed by the security review): the
 * checkboxes of the Share dialog and of Settings > Sharing, and the tool names each one puts in a
 * share's `tools`. A viewer turn may use only the tools in that list; every other tool is blocked.
 */
export type ShareToolGroupKey = 'read' | 'websearch' | 'webfetch' | 'edit' | 'run';

export interface ShareToolGroup {
  key: ShareToolGroupKey; label: string; tools: string[];
  /** One line under the label. */
  hint?: string;
  /** Full control of this Mac: allowed only when every viewer message waits for the owner ("Ask me every time"). */
  danger?: boolean;
}

/**
 * The tool groups of a viewer turn (security review, 2026-12-01). None is on by default: a viewer can
 * talk, and the agent answers with no tools. Edit and Run are full control of this Mac, so the
 * daemon takes them only with the "Ask me every time" policy (400 otherwise).
 */
export const SHARE_TOOL_GROUPS: readonly ShareToolGroup[] = [
  { key: 'read', label: 'Read project files', tools: ['Read', 'Grep', 'Glob', 'LS'], hint: "Only inside the thread's folder. Secrets files are always blocked." },
  { key: 'websearch', label: 'Web search', tools: ['WebSearch'] },
  { key: 'webfetch', label: 'Fetch web pages', tools: ['WebFetch'], hint: 'Local network and this Mac are blocked.' },
  { key: 'edit', label: 'Edit project files', tools: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'], danger: true },
  { key: 'run', label: 'Run commands', tools: ['Bash', 'BashOutput', 'KillShell'], danger: true },
];

export const DANGER_LABEL = 'Full control of this Mac';
export const DANGER_NEEDS_ASK = 'Needs Ask me every time';
/** The default: no tools. */
export const DEFAULT_SHARE_TOOLS: string[] = [];

/** The tool names of the picked groups, in the table's order. */
export function toolsForGroups(groups: readonly ShareToolGroupKey[]): string[] {
  const on = new Set(groups);
  return SHARE_TOOL_GROUPS.filter((g) => on.has(g.key)).flatMap((g) => g.tools);
}

/** The groups a `tools` list holds: a group counts when every one of its names is in the list. */
export function groupsForTools(tools: readonly string[]): ShareToolGroupKey[] {
  const have = new Set(tools);
  return SHARE_TOOL_GROUPS.filter((g) => g.tools.every((t) => have.has(t))).map((g) => g.key);
}

/** The entry of one MCP server in `tools`: its tools only (a prefix of that server, never every MCP tool). */
export const mcpServerTool = (server: string): string => `mcp__${server}__*`;
/** The MCP servers a `tools` list allows. */
export function mcpServersIn(tools: readonly string[]): string[] {
  return tools.map((t) => /^mcp__(.+)__\*$/.exec(t)?.[1]).filter((x): x is string => !!x);
}
/** The servers a viewer may never be offered: Dispatch itself, secrets (Doppler) and the Inbox secret tools. */
export function offerableMcpServer(name: string): boolean {
  return !/dispatch|doppler|secret|inbox|previews/i.test(name);
}

/** Add or take away one group's tools. */
export function withGroup(tools: readonly string[], key: ShareToolGroupKey, on: boolean): string[] {
  const g = SHARE_TOOL_GROUPS.find((x) => x.key === key)!;
  const rest = tools.filter((t) => !g.tools.includes(t));
  return on ? orderTools([...rest, ...g.tools]) : rest;
}
/** Take away the full-control groups (the policy is no longer "Ask me every time"). */
export function withoutDanger(tools: readonly string[]): string[] {
  const danger = new Set(SHARE_TOOL_GROUPS.filter((g) => g.danger).flatMap((g) => g.tools));
  return tools.filter((t) => !danger.has(t));
}
/** The table's order first, then the MCP servers. */
function orderTools(tools: string[]): string[] {
  const order = SHARE_TOOL_GROUPS.flatMap((g) => g.tools);
  const known = order.filter((t) => tools.includes(t));
  return [...known, ...tools.filter((t) => !order.includes(t))];
}

/** The labels of a `tools` list, for a one-line summary ("Read project files, Web search"). */
export function toolsSummary(tools: readonly string[]): string {
  const labels = [
    ...SHARE_TOOL_GROUPS.filter((g) => groupsForTools(tools).includes(g.key)).map((g) => g.label),
    ...mcpServersIn(tools).map((s) => `MCP ${s}`),
  ];
  return labels.length ? labels.join(', ') : 'No tools';
}

/** The duration choices, in minutes. `null` is Forever. The default is 2 hours. */
export const SHARE_DURATIONS: readonly { minutes: number | null; label: string }[] = [
  { minutes: 30, label: '30 min' },
  { minutes: 60, label: '1 hour' },
  { minutes: 120, label: '2 hours' },
  { minutes: 480, label: '8 hours' },
  { minutes: 1440, label: '24 hours' },
  { minutes: 10080, label: '7 days' },
  { minutes: null, label: 'Forever' },
];
export const DEFAULT_SHARE_MINUTES = 120;

/** The Select value of a duration (Select takes strings). */
export const durationValue = (minutes: number | null): string => (minutes === null ? 'forever' : String(minutes));
export const durationFromValue = (v: string): number | null => (v === 'forever' ? null : Number(v));

export const FOREVER_WARNING = 'Anyone with the link and PIN can join until you stop sharing.';
export const INTERACT_NEEDS_END = 'Interact shares need an end time';
export const HISTORY_HINT = 'Earlier messages can hold secrets or file contents.';
export const INTERACT_NEEDS_CLAUDE = 'Interact needs a Claude thread';

/** The PIN alphabet (owner request 2026-12-01): letters and digits with no look-alikes (no I, L, O, 0, 1). */
export const SHARE_PIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** A share PIN as people read it: the raw 8 characters as XXXX-XXXX. Any other length shows as it is. */
export function formatSharePin(pin: string): string {
  const raw = pin.replace(/[^0-9a-z]/gi, '').toUpperCase();
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : pin;
}
/** The two lines of "Copy link and PIN". */
export const shareLinkAndPin = (url: string, pin: string): string => `${url}\nPIN: ${formatSharePin(pin)}`;
export const PIN_HINT = 'Send the PIN separately from the link for more safety.';

/** Time left until `expiresAt`, in words: "1 h 05 min left", "4 min left", "Less than a minute left". */
export function timeLeft(expiresAt: number | null, now: number): string {
  if (expiresAt === null) return 'No end time';
  const ms = expiresAt - now;
  if (ms <= 0) return 'Ended';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) return 'Less than a minute left';
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days} d ${hours} h left`;
  if (hours > 0) return `${hours} h ${String(mins).padStart(2, '0')} min left`;
  return `${mins} min left`;
}
