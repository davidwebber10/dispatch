/**
 * The tool groups of a shared thread (spec 2026-12-01, "Tool groups"): the checkboxes of the Share
 * dialog and of Settings > Sharing, and the tool names each one puts in a share's `tools`. A viewer
 * turn may use only the tools in that list; every other tool (Agent, Task, Skill, …) is blocked.
 */
export type ShareToolGroupKey = 'read' | 'web' | 'edit' | 'run' | 'mcp';

export interface ShareToolGroup { key: ShareToolGroupKey; label: string; tools: string[]; defaultOn: boolean }

export const SHARE_TOOL_GROUPS: readonly ShareToolGroup[] = [
  { key: 'read', label: 'Read files', tools: ['Read', 'Grep', 'Glob', 'LS'], defaultOn: true },
  { key: 'web', label: 'Web', tools: ['WebSearch', 'WebFetch'], defaultOn: true },
  { key: 'edit', label: 'Edit files', tools: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'], defaultOn: false },
  { key: 'run', label: 'Run commands', tools: ['Bash', 'BashOutput', 'KillShell'], defaultOn: false },
  // A prefix: the daemon matches every tool whose name starts with `mcp__`.
  { key: 'mcp', label: 'MCP tools', tools: ['mcp__*'], defaultOn: false },
];

export const DEFAULT_SHARE_GROUPS: ShareToolGroupKey[] = SHARE_TOOL_GROUPS.filter((g) => g.defaultOn).map((g) => g.key);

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

/** The group labels of a `tools` list, for a one-line summary ("Read files, Web"). */
export function toolsSummary(tools: readonly string[]): string {
  const labels = SHARE_TOOL_GROUPS.filter((g) => groupsForTools(tools).includes(g.key)).map((g) => g.label);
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
export const INTERACT_NEEDS_CLAUDE = 'Interact needs a Claude thread';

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
