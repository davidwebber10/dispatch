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
  /** Full control of this Mac: a tick sets "Ask me every time" (every viewer message waits for the owner). */
  danger?: boolean;
}

/**
 * The tool groups of a viewer turn (security review, 2026-12-01). None is on by default: a viewer can
 * talk, and the agent answers with no tools. Fetch web pages, Edit, Run and every MCP server are full
 * control of this Mac (second review, M6/M8), so the daemon takes them only with the "Ask me every
 * time" policy (400 otherwise).
 */
export const SHARE_TOOL_GROUPS: readonly ShareToolGroup[] = [
  { key: 'read', label: 'Read project files', tools: ['Read', 'Grep', 'Glob', 'LS'], hint: "Look at files in this thread's folder. Secrets files stay blocked." },
  { key: 'websearch', label: 'Web search', tools: ['WebSearch'], hint: 'Search the web and read the results.' },
  { key: 'webfetch', label: 'Fetch web pages', tools: ['WebFetch'], hint: 'Open a web page by its address. It cannot reach this Mac or your network.', danger: true },
  { key: 'edit', label: 'Edit project files', tools: ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'], hint: "Change or add files in this thread's folder.", danger: true },
  { key: 'run', label: 'Run commands', tools: ['Bash', 'BashOutput', 'KillShell'], hint: 'Run terminal commands on this Mac.', danger: true },
];

export const DANGER_LABEL = 'Full control of this Mac';
/** Under the policy while a full-control tool is ticked (the other choices are off). */
export const APPROVAL_LOCKED = 'A full-control tool is on, so every message waits for you.';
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
const DANGER_TOOLS = new Set(SHARE_TOOL_GROUPS.filter((g) => g.danger).flatMap((g) => g.tools));
const isDanger = (t: string) => DANGER_TOOLS.has(t) || t.startsWith('mcp__');
/** A full-control tool is in the list (Fetch web pages, Edit, Run, any MCP server): the policy must be "Ask me every time". */
export function needsAsk(tools: readonly string[]): boolean {
  return tools.some(isDanger);
}
/** Take away the full-control tools (an older share or default with another policy). */
export function withoutDanger(tools: readonly string[]): string[] {
  return tools.filter((t) => !isDanger(t));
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

export const FOREVER_WARNING = 'Anyone with the link can watch until you end the link.';
export const INTERACT_NEEDS_END = 'Interact shares need an end time';
export const HISTORY_HINT = 'Earlier messages can hold secrets or file contents.';
/** The off state of "Include earlier messages" (second review, M9): a CLI thread can redraw old screen text. */
/** The Hide secrets switch (owner decision 2026-12-01): one help line in the modal and in Settings. */
export const HIDE_SECRETS_HINT = 'Hides secret values Dispatch knows (Doppler, Inbox secrets) from viewers.';
/** The Allow images switch: what it lets in, and why Always allow turns it off (Fable review H1, M3). */
export const IMAGES_HINT = 'Viewers can attach one png or jpeg to a message. An image always waits for you, and all viewers see it.';
export const IMAGES_NEED_REVIEW = 'Images need Ask me or AI filter: an image always waits for you.';
export const HISTORY_OFF_HINT = `Off: viewers see only what happens after sharing starts. A CLI thread can still draw earlier screen text again when its window changes size. ${HISTORY_HINT}`;
/** The Interact section (second review, H3): history off does not hide history from the agent, and a viewer's words stay. */
export const INTERACT_WARNING = 'Viewers can ask the thread about its whole history, also with earlier messages off. What they write stays in the thread.';
export const INTERACT_NEEDS_CLAUDE = 'Interact needs a Claude thread';

/** The PIN alphabet (owner request 2026-12-01): letters and digits with no look-alikes (no I, L, O, 0, 1). */
export const SHARE_PIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
/** A share PIN as people read it: the raw 8 characters as XXXX-XXXX. Any other length shows as it is. */
export function formatSharePin(pin: string): string {
  const raw = pin.replace(/[^0-9a-z]/gi, '').toUpperCase();
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : pin;
}
/**
 * "Copy link with PIN" (owner request 2026-12-02): one URL that opens the thread with no PIN step. The PIN goes
 * only in the fragment (`#pin=`), which a browser never sends to a server, so the relay, its logs and a
 * Referer never see it. Other fragment parts (the hosted relay key `k=`) stay; an old `pin=` is replaced.
 */
export function shareLinkWithPin(url: string, pin: string): string {
  if (!url) return '';
  const at = url.indexOf('#');
  const base = at < 0 ? url : url.slice(0, at);
  const parts = at < 0 ? [] : url.slice(at + 1).split('&').filter((p) => p && !p.startsWith('pin='));
  const raw = pin.replace(/[^0-9a-z]/gi, '').toUpperCase();
  return `${base}#${[...parts, `pin=${raw}`].join('&')}`;
}
/** The line under "Copy link with PIN" (Fable review M2): what a person with the copied URL can do. */
export const PIN_HINT: Record<'view' | 'interact', string> = {
  view: 'Anyone with this link can watch the thread.',
  interact: 'Anyone with this link can join and send messages to the thread.',
};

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
