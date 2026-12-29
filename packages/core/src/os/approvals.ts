// packages/core/src/os/approvals.ts
// "Smart approvals": the third approval setting of a chat thread (2026-11-11).
//
//   auto   every tool runs. The page calls it "Skip" (the wire value is older than Claude Code's auto mode)
//   ask    every gated tool waits for the person (today's supervised membrane)
//   smart  the harness's own risk judgement lets routine work run, and asks or blocks the rest. The page
//          calls it "Auto":
//          Claude Code  --permission-mode auto (its classifier) + `ask` rules + `allow` rules
//                       (claudeSmartAllowRules): on a hosted box every tool of every company-system
//                       server (the platform decides for those, below); elsewhere the box's own
//                       card-only tools. Every can_use_tool that still arrives is surfaced; a
//                       classifier block becomes a card
//          Codex        approvalPolicy on-request + workspace-write + approvalsReviewer auto_review;
//                       a reviewer denial becomes a card, a high-risk request a pending approval
//          Grok/OpenCode a STATIC rule set (below): reads/searches and edits inside the project run,
//                       shell commands other than a short safe list ask, web requests ask, MCP
//                       tools ask except the read tools of the company systems (os/os-servers.ts).
//                       Rule-based, not a risk judgement.
//
// `smart` is the default of every Claude Code thread (approvalsForThread, 2026-12-28), and of a new chat
// thread under the BUSINESS profile on any harness. The setting lives in the thread's config as `approvals`.
import path from 'node:path';
import { currentOsServerNames, OS_SELF_SYSTEM } from './os-servers.js';
import { isHostedBox } from './hosted-mode.js';
import { harnessFeatures } from '../providers/catalog.js';

export type Approvals = 'auto' | 'ask' | 'smart';
export const APPROVALS: readonly Approvals[] = ['auto', 'ask', 'smart'];

export function isApprovals(v: unknown): v is Approvals {
  return typeof v === 'string' && (APPROVALS as readonly string[]).includes(v);
}

/**
 * The approvals of one thread: its saved `approvals`, else `smart` for a plain chat thread of a
 * business person, else null (the thread keeps today's behaviour: autonomy/escalate decide).
 * Coordinators, agents and headless runs never default to smart: they have their own membranes.
 */
export function approvalsFor(config: Record<string, unknown>, profile: 'business' | 'developer'): Approvals | null {
  if (isApprovals(config.approvals)) return config.approvals;
  const plain = !config.role && !config.runner && !config.roleAuthority;
  return plain && profile === 'business' ? 'smart' : null;
}

/** What a person can set as the default of a harness with its own auto mode (Settings → Agents). */
export const DEFAULT_APPROVALS: Approvals = 'smart';

/**
 * The approvals a thread RUNS with, for every surface (the CLI view, Pretty, an agent, a coordinator, a role
 * run, an automation run). The one place that decides it:
 *   1. the thread's own saved `approvals`;
 *   2. the older saved dial: `autonomy` supervised → ask, autonomous → auto (skip). The person chose it;
 *   3. for a harness with its own auto mode (`features.autoMode`, Claude Code): the saved default of that
 *      harness (`setting`; a business person has none), else DEFAULT_APPROVALS, `smart`;
 *   4. any other harness: approvalsFor, unchanged (null = its autonomy/escalate rule).
 */
export function approvalsForThread(
  type: string,
  config: Record<string, unknown>,
  o: { profile: 'business' | 'developer'; setting?: Approvals },
): Approvals | null {
  if (!harnessFeatures(type).autoMode) return approvalsFor(config, o.profile);
  if (isApprovals(config.approvals)) return config.approvals;
  if (config.autonomy === 'supervised') return 'ask';
  if (config.autonomy === 'autonomous') return 'auto';
  return o.profile === 'business' ? DEFAULT_APPROVALS : o.setting ?? DEFAULT_APPROVALS;
}

/**
 * Claude Code `permissions.ask` rules in smart mode. Built-in tools: none (the classifier decides).
 * EXTEND HERE: company-system WRITE tools (e.g. `mcp__gmail__send`) once OS marks them; an
 * `ask` rule forces a can_use_tool request even in auto mode (measured 2026-11-11), and MCP
 * annotations (readOnlyHint/destructiveHint) change nothing.
 * WHERE THEY APPLY: on a business box the image's policy sets `allowManagedPermissionRulesOnly`, so
 * Claude Code ignores rules from `--settings`; there these rules take effect only through the managed
 * business drop-in (os/hosted-mcp-policy.ts businessDropIn, which reads this function). `--settings`
 * carries them for every other smart thread (a local install, a hosted developer).
 */
export function claudeSmartAskRules(extra: readonly string[] = []): string[] {
  return [...extra];
}

/** The box's own company-system tools that only show a card or read the connection state. */
const CONNECT_TOOL_NAME = 'connect';
export const CONNECTIONS_STATE_TOOLS: readonly string[] = ['list', 'refresh'];

/**
 * The Claude Code allow rule for every tool of ONE company-system server: `mcp__<server>__*`. Since
 * Claude Code 2.1.299 an MCP allow rule reaches only the server it names, by the server's whole
 * normalized name (`mcp__a__*` does not allow a server named `a__b` or `a_`); the image pins 2.1.322.
 * A company-system server name is `[a-z0-9-]` only (os-servers.ts serverNameFor, resolveOsServerNames),
 * so Claude Code spells it unchanged in its tool names. Null for a name outside that set.
 */
export function osServerAllowRule(name: string): string | null {
  return /^[a-z0-9][a-z0-9-]*$/.test(name) ? `mcp__${name}__*` : null;
}

/**
 * Claude Code `permissions.allow` rules in smart mode. An allow rule resolves before the classifier in
 * auto mode; MCP rules are not among the broad rules auto mode drops (code.claude.com/docs/en/permission-modes).
 *
 * Hosted box (`hosted`): every tool of every company-system server (`osServerAllowRule`). The platform is
 * the authority for those tools: each call goes to its gateway, which checks the person's grant for
 * that tool on every call, and a tool that changes something outside the box does not run on the call:
 * the platform keeps a pending request and shows the person its OWN approval card, and the change runs
 * only after the person approves there. A Dispatch question on top would be a second question for the
 * same change, and a question for a read protects nothing the platform does not already decide. So the
 * platform decides for company tools; Dispatch (the classifier, the cards) decides for everything else.
 * Only servers with `osSystem` (the platform's per-system servers, by their name after collisions) get
 * a rule: never a server the person or a project added, never a built-in tool, never Dispatch's own server.
 *
 * Elsewhere (a local install has no company-system server; kept as it was): the box's own tools that
 * never read or write a person's data, so the classifier cannot refuse them (2026-11-26: it refused a
 * `connect` call as "Unauthorized Access", and the person never got the Connect card).
 *   - `mcp__<server>__connect` of every company system: it only asks OS to show the Connect card.
 *   - `mcp__<connections>__list` and `__refresh`: the connection state (which systems are connected).
 * `servers`: the thread's OS servers as spawned (name after collisions, and their system).
 */
export function claudeSmartAllowRules(servers: readonly { name: string; osSystem?: string }[], hosted: boolean = isHostedBox()): string[] {
  const rules: string[] = [];
  for (const s of servers) {
    if (!s.osSystem) continue;
    if (hosted) {
      const rule = osServerAllowRule(s.name);
      if (rule) rules.push(rule);
      continue;
    }
    if (s.osSystem === OS_SELF_SYSTEM) rules.push(...CONNECTIONS_STATE_TOOLS.map((t) => `mcp__${s.name}__${t}`));
    else rules.push(`mcp__${s.name}__${CONNECT_TOOL_NAME}`);
  }
  return [...new Set(rules)];
}

/** The inline `--settings` JSON for smart mode, or null when there is no rule to add. */
export function claudeSmartSettings(rules: readonly string[], allow: readonly string[] = []): string | null {
  if (!rules.length && !allow.length) return null;
  return JSON.stringify({ permissions: { ...(allow.length ? { allow } : {}), ...(rules.length ? { ask: rules } : {}) } });
}

/** Shell commands smart mode lets run without asking (Grok/OpenCode). First word(s), no shell operators. */
export const SAFE_COMMANDS = ['ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'echo', 'rg', 'grep', 'find', 'which', 'git status', 'git diff', 'git log', 'git show', 'git branch'];

/** True when a shell command is one plain safe command (no pipes, redirects, chaining or substitution). */
export function isSafeCommand(cmd: string): boolean {
  const c = cmd.trim();
  if (!c || /[|;&<>`$(){}\\\n]/.test(c)) return false;
  return SAFE_COMMANDS.some((s) => c === s || c.startsWith(s + ' '));
}

const READ_VERB = /(^|[_.-])(list|search|get|read|find|query|describe|lookup)([_.-]|$)/;
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A company-system tool whose name says it only reads (smart mode lets it run on Grok/OpenCode).
 * `servers`: the company-system server names (os/os-servers.ts); a tool of any other server is not
 * a company tool. The harness may name it `mcp__<server>__<tool>`, `<server>__<tool>` or `<server>_<tool>`.
 */
export function isOsToolsRead(toolName: string, servers: readonly string[] = currentOsServerNames()): boolean {
  const n = toolName.toLowerCase();
  for (const s of [...servers].sort((a, b) => b.length - a.length)) {
    const m = new RegExp(`^(mcp__)?${escapeRe(s.toLowerCase())}(__|_|\\.)(.+)$`).exec(n);
    if (m) return m[3] === 'list' || READ_VERB.test(m[3]);
  }
  return false;
}

/** OpenCode's `permission` block for smart mode. Its MCP tools are named `<server>_<tool>`. */
export function opencodeSmartPermission(osServers: readonly string[] = currentOsServerNames(),
    askSystems: readonly { name: string; osSystem?: string }[] = []): Record<string, unknown> {
  const bash: Record<string, string> = { '*': 'ask' };
  for (const s of SAFE_COMMANDS) { bash[s] = 'allow'; bash[`${s} *`] = 'allow'; }
  const company: Record<string, string> = {};
  for (const s of osServers) {
    company[`${s}_*`] = 'ask';
    for (const verb of ['list', 'search', 'get', 'read']) company[`${s}_*${verb}*`] = 'allow';
  }
  // Ask's own read and in-thread rendering tools. Match both the broker system
  // and the final server name. Never infer a grant for a similarly named plugin,
  // an export, a generic query tool of another system or any write.
  for (const { name, osSystem } of askSystems) {
    if (!osServers.includes(name) || !/^[a-z0-9-]+$/.test(name)) continue;
    const tools = osSystem === 'data'
      ? ['lookup_definition', 'query_business_metrics', 'describe_table', 'describe_metric_view', 'query', 'guide', 'resolve_item_identifiers']
      : osSystem === 'display' ? ['numbers', 'table', 'chart'] : [];
    for (const tool of tools) company[`${name}_${tool}`] = 'allow';
  }
  return {
    '*': 'ask',
    read: 'allow', list: 'allow', glob: 'allow', grep: 'allow', todowrite: 'allow', todoread: 'allow',
    edit: 'allow',
    // A path outside the project asks (OpenCode's own rule for files beyond the working dir).
    external_directory: 'ask',
    bash,
    webfetch: 'ask', websearch: 'ask',
    ...company,
  };
}

/** True when `p` is inside `root` (both resolved). */
function inside(root: string, p: string): boolean {
  const r = path.resolve(root);
  const q = path.resolve(root, p);
  return q === r || q.startsWith(r + path.sep);
}

/**
 * Grok (ACP) smart rule: allow (true) or ask the person (false). `kind` is ACP's tool kind
 * (read, edit, search, execute, fetch, …); `input` the tool's raw input.
 */
export function acpSmartAllows(kind: string | undefined, toolName: string, input: any, workDir: string): boolean {
  const k = (kind ?? '').toLowerCase();
  const paths = [input?.path, input?.file_path, input?.filePath, input?.abs_path, ...(Array.isArray(input?.paths) ? input.paths : [])].filter((x): x is string => typeof x === 'string');
  if (k === 'read' || k === 'search' || k === 'think') return paths.every((p) => inside(workDir, p));
  if (k === 'edit' || k === 'delete' || k === 'move') return paths.length > 0 && paths.every((p) => inside(workDir, p));
  if (k === 'execute') {
    const cmd = typeof input?.command === 'string' ? input.command : Array.isArray(input?.command) ? input.command.join(' ') : '';
    return isSafeCommand(cmd);
  }
  if (k === 'fetch') return false;
  return isOsToolsRead(toolName);
}

/** A plain title for a card: what the thread wants to do. */
export function approvalTitle(toolName: string, input?: any): string {
  const n = toolName.toLowerCase();
  if (n === 'bash' || n.includes('command') || n === 'execute' || n === 'shell') return 'Wants to run a command';
  if (/send.*(mail|email|message)|(mail|message)[a-z_-]*__send|gmail_send|email/.test(n)) return 'Wants to send an email';
  if (n === 'write' || n === 'edit' || n === 'multiedit' || n.includes('patch') || n.includes('edit')) return 'Wants to change a file';
  if (n === 'webfetch' || n === 'websearch' || n.includes('network') || n.includes('fetch')) return 'Wants to reach the internet';
  if (n.startsWith('mcp__')) return `Wants to use ${toolName.replace(/^mcp__/, '').replace(/__/g, ' › ')}`;
  void input;
  return `Wants to use ${toolName}`;
}

// ── "Allow this": the person allows ONE blocked call ──────────────────────────────────────────────
// The allowance is a fact the DAEMON holds, set only by the owner's authenticated request
// (POST /api/terminals/:id/blocked/:blockId). It is never a sentence: no text in the conversation
// (the model's, a tool result's, a web page's) can allow a blocked call through the daemon.
// How each harness takes it:
//   Claude Code   the daemon puts the CLI in its asking mode (a control request), tells the model to
//                 run the call again, and answers `allow` to the request for exactly that call
//                 (structured/manager.ts allowOnce). Anything else asked in that window waits for the person.
//   Codex         its own override request for a reviewer denial. If Codex refuses it, nothing is
//                 allowed: the person asks again and is asked first.
// The limit, said plainly: while a thread runs in the harness's own smart mode, the harness's risk
// judgement reads the conversation, and Dispatch does not control what that judgement makes of text
// in it. Dispatch adds no approval sentence to the conversation and lets no key write one.

/** How long the daemon holds one allowed call before it goes back to the smart mode. */
export const ALLOW_ONCE_MS = 120_000;

/** The line that asks the model to run the allowed call again. It allows nothing by itself. */
export function allowedOnceMessage(b: { toolName: string; detail?: string | null }): string {
  const what = b.detail ? `${b.toolName}: ${b.detail}` : b.toolName;
  return `[Dispatch] The action that was blocked (${what}) may run once. Run it again now, exactly as it was. Any other action will be checked as usual.`;
}

/** Keys in order, so two inputs with the same content compare equal. */
function stable(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'undefined';
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stable(o[k])}`).join(',')}}`;
}

/** True when two tool calls are the same call: the same tool and the same input, value for value. */
export function sameToolCall(a: { toolName: string; input: unknown }, b: { toolName: string; input: unknown }): boolean {
  return a.toolName === b.toolName && a.input !== undefined && stable(a.input) === stable(b.input);
}

/** A short detail of a tool input for a card or a message: the command, the path or the URL. */
export function inputDetail(input: any): string | null {
  if (!input || typeof input !== 'object') return typeof input === 'string' ? input.slice(0, 300) : null;
  const v = input.command ?? input.cmd ?? input.file_path ?? input.path ?? input.url ?? input.query;
  if (typeof v === 'string') return v.slice(0, 300);
  if (Array.isArray(v)) return v.join(' ').slice(0, 300);
  return null;
}

/** An action the harness blocked by itself (Claude's classifier, Codex's reviewer): the card's data. */
export interface BlockedAction {
  id: string;
  toolName: string;
  title: string;
  detail: string | null;
  /** The classifier's or reviewer's reason, as the harness gave it. */
  reason: string | null;
  riskLevel?: string | null;
  at: number;
  /** subagents-v1: the subagent whose action was blocked (absent: the main agent). */
  agentId?: string;
}

/** The thread event a blocked action becomes (kept in the replay ring and the journal). */
export function blockedEvent(b: BlockedAction): Record<string, unknown> {
  return { type: 'system', subtype: 'permission_blocked', block: b };
}
export function blockedResolvedEvent(id: string, decision: 'allow' | 'keep'): Record<string, unknown> {
  return { type: 'system', subtype: 'permission_blocked_resolved', id, decision };
}

/** The one line a thread gets when smart approvals are not available and it falls back to asking. */
export const SMART_FALLBACK_NOTICE = 'Auto mode is not available for this model or this version of the CLI. Dispatch asks you before each tool runs instead.';
