// packages/core/src/os/os-servers.ts
// One MCP server per company system (2026-11-11, replaces the single company-tools server).
//
// OS serves every company tool at ONE gateway endpoint, each tool named `<system>_<action>` with a
// `system` field (`acumatica_get_customer`, system `acumatica`; OS's own `os_list_connections`,
// system `os`). A thread sees each system as its OWN server instead:
//
//   gateway tool              thread server     thread tool      Claude Code name
//   acumatica_get_customer    acumatica         get_customer     mcp__acumatica__get_customer
//   google_drive_search       google-drive      search           mcp__google-drive__search
//   os_list_connections       connections       list             mcp__connections__list
//
// The mapping back to the gateway name happens in the box (os/tools-proxy.ts, the per-system loopback
// route), so the gateway needs no change: the route sends `x-dispatch-systems: <system>` and the real
// tool name. A server the person added under the same name keeps it; the OS one becomes `os-<name>`.
//
// Pure functions only: no I/O here.
import type { McpServerSpec } from '../mcp/injection.js';

/**
 * Claude Code's own limit for ONE tool call of a company-system server (the per-server `timeout` of its
 * MCP config, in ms). Without it, Claude Code ends a call to an HTTP server after 60 s (its per-request
 * timer: the greatest of 60 s, the server's tool timeout and MCP_TIMEOUT, which Dispatch sets to 30 s),
 * before the box's own wait for OS (tools-proxy.ts OS_TOOL_CALL_TIMEOUT_MS, 110 s) can end the call
 * with its plain answer. 120 s: longer than the box's wait, so the box always answers first.
 * Codex needs nothing: its default per-tool timeout is 300 s (codex-rs 0.167.0, DEFAULT_TOOL_TIMEOUT).
 */
export const OS_HARNESS_TOOL_TIMEOUT_MS = 120_000;

/** OS's own system (the connections tool). */
export const OS_SELF_SYSTEM = 'os';
/** The server name of OS's own system. */
export const CONNECTIONS_SERVER = 'connections';

/** Gateway names that do not follow `<system>_<action>` well, by system: real name -> thread name. */
const ALIASES: Record<string, Record<string, string>> = {
  [OS_SELF_SYSTEM]: { os_list_connections: 'list' },
};

/** A system id OS may send: letters, digits, `_`, `-`, `.`. Anything else gets no server. */
export function isSystemId(s: unknown): s is string {
  return typeof s === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(s);
}

/** The server name of a system before collisions: `os` -> `connections`, `google_drive` -> `google-drive`. */
export function serverNameFor(system: string): string {
  if (system === OS_SELF_SYSTEM) return CONNECTIONS_SERVER;
  return system.toLowerCase().replace(/[_.]/g, '-');
}

/**
 * The system of one gateway tool: its `system` field (top level, `_meta` or `annotations`), else the
 * longest known system id that prefixes the name, else the name's first segment.
 */
export function toolSystem(tool: unknown, known: readonly string[] = []): string | null {
  const o = (tool && typeof tool === 'object' ? tool : {}) as Record<string, any>;
  for (const v of [o.system, o._meta?.system, o.annotations?.system]) if (isSystemId(v)) return v;
  const name = typeof o.name === 'string' ? o.name : '';
  const hit = [...known].filter((k) => name.startsWith(k + '_')).sort((a, b) => b.length - a.length)[0];
  if (hit) return hit;
  return /^([a-z0-9]+)_/i.exec(name)?.[1] ?? null;
}

/** The thread's name of a gateway tool: the system prefix dropped (`acumatica_get_customer` -> `get_customer`). */
export function localToolName(system: string, realName: string): string {
  const alias = ALIASES[system]?.[realName];
  if (alias) return alias;
  return realName.startsWith(system + '_') && realName.length > system.length + 1 ? realName.slice(system.length + 1) : realName;
}

/**
 * The gateway's name of a thread tool. `known`: the real names OS listed for this system (the
 * catalog); without a match the prefix is put back.
 */
export function realToolName(system: string, local: string, known: readonly string[] = []): string {
  for (const real of known) if (localToolName(system, real) === local) return real;
  const alias = Object.entries(ALIASES[system] ?? {}).find(([, l]) => l === local)?.[0];
  if (alias) return alias;
  return local.startsWith(system + '_') ? local : `${system}_${local}`;
}

/** A gateway tool definition renamed for a thread (everything else as OS wrote it). */
export function renameTool<T extends Record<string, unknown>>(system: string, tool: T): T {
  const name = typeof tool.name === 'string' ? tool.name : '';
  return { ...tool, name: localToolName(system, name) };
}

export interface OsServerSpecInput {
  /** The daemon's loopback address (DISPATCH_API, base path included). */
  daemonApi: string;
  /** The systems that get a server, in order. */
  systems: readonly string[];
  /** The stdio bridge script (a harness that cannot take a loopback HTTP entry runs it). */
  bridgePath: string;
}

/** The loopback route of one system's server. */
export function systemRoute(daemonApi: string, system: string): string {
  return `${daemonApi.replace(/\/+$/, '')}/api/os/mcp/${encodeURIComponent(system)}`;
}

/**
 * One spec per system. Each carries BOTH ways to reach it: `http` (a loopback HTTP entry with the
 * thread key as `Authorization: Bearer ${DISPATCH_AUTH}`, no extra process) and the stdio bridge
 * (command/args, for a harness that cannot send the key in an HTTP header without a literal).
 * mcp/injection.ts picks per harness. `authEnv`: the key is a reference, never a literal in a file.
 */
export function osServerSpecs(input: OsServerSpecInput): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  const seen = new Set<string>();
  for (const system of input.systems) {
    if (!isSystemId(system) || seen.has(system)) continue;
    seen.add(system);
    out.push({
      name: serverNameFor(system),
      command: 'node',
      args: [input.bridgePath],
      env: { DISPATCH_API: input.daemonApi, DISPATCH_OS_SYSTEM: system },
      authEnv: true,
      http: { url: systemRoute(input.daemonApi, system) },
      osSystem: system,
    });
  }
  return out;
}

/**
 * Name collisions. A server that is not an OS system (the person's own, an integration, a plugin,
 * Dispatch's own) keeps its name; an OS server with the same name becomes `os-<name>`. `taken`: more
 * names in use outside `specs` (the person's own Claude config, the names reserved on this box). Names
 * compare without letter case, so no other server's name differs from an OS server's only in case: a
 * hosted box allows every tool of an OS server by its name (os/approvals.ts osServerAllowRule).
 * Returns a new list.
 */
export function resolveOsServerNames(specs: readonly McpServerSpec[], taken: Iterable<string> = []): McpServerSpec[] {
  const used = new Set<string>([...taken].map((n) => n.toLowerCase()));
  for (const s of specs) if (!s.osSystem) used.add(s.name.toLowerCase());
  const out: McpServerSpec[] = [];
  for (const s of specs) {
    if (!s.osSystem) { out.push(s); continue; }
    let name = s.name;
    if (used.has(name.toLowerCase())) name = `os-${s.name}`;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = `os-${s.name}-${i}`;
    used.add(name.toLowerCase());
    out.push(name === s.name ? s : { ...s, name });
  }
  return out;
}

// ── Names that only a server that is NOT a company system may have, on this box ──
// A hosted box allows every tool of a company-system server by the server's name (os/approvals.ts).
// The business allow rules live in ONE file for the whole box (os/hosted-mcp-policy.ts), so a name must
// not be a company-system server in one thread and another server (Dispatch's own, a plugin's, the
// platform's own) in another. Every non-OS server name a spawn has is kept here for the daemon's life:
// a company-system server never takes one (it becomes `os-<name>`), and an allow rule that names one is
// dropped from the box's file.
const nonOsNames = new Set<string>();
/** Keep the names of the non-OS servers among `specs` (lower case). */
export function reserveNonOsServerNames(specs: readonly McpServerSpec[]): void {
  for (const s of specs) if (!s.osSystem) nonOsNames.add(s.name.toLowerCase());
}
/** Every non-OS server name seen on this box since the daemon started (lower case). */
export function reservedNonOsServerNames(): readonly string[] { return [...nonOsNames]; }
/** Tests only. */
export function resetReservedNonOsServerNames(): void { nonOsNames.clear(); }

/** The names of the OS servers in a spec list (what smart approvals treat as company tools). */
export function osServerNames(specs: readonly McpServerSpec[]): string[] {
  return specs.filter((s) => s.osSystem).map((s) => s.name);
}

/** The one line a thread reads about its company systems (OS's own prompt may still name an older layout). */
export function osServersNote(specs: readonly McpServerSpec[], platformName: string): string | null {
  const os = specs.filter((s) => s.osSystem);
  if (os.length === 0) return null;
  const systems = os.filter((s) => s.osSystem !== OS_SELF_SYSTEM).map((s) => s.name);
  const conn = os.find((s) => s.osSystem === OS_SELF_SYSTEM)?.name;
  const parts: string[] = [];
  if (systems.length) {
    parts.push(`Company systems from ${platformName} are MCP servers of their own: ${systems.join(', ')}.`);
    parts.push('A system the person has not connected yet has one tool, `connect`. When a request needs that system, call its `connect` tool '
      + '(the person gets a Connect card) instead of saying that you cannot do it, and follow what its result says.');
  }
  if (conn) parts.push(`The \`list\` tool of the \`${conn}\` server shows which company systems are connected.`);
  parts.push('If a system is not set up in this workspace (it has no server here, or its result says it cannot be connected), '
    + 'say in plain words that the system is not set up yet and that an administrator must set it up, and offer what you can do instead, '
    + 'for example a file in their Inbox. Never send the person to the settings of an AI vendor or its connectors.');
  return parts.join(' ');
}

// ── The gateway's instructions ─────────────────────────────────────────────────
// OS's `initialize` answer carries `instructions` (how to use the data tools, the display markers).
// With one server per system they ride ONE server: `data` when the person has it, else `connections`.
// A harness that cuts or drops that text gets it in its system prompt (PROMPT_INSTRUCTIONS_HARNESSES below).
// The text names tools the gateway's way (`data_guide`, `display_chart`); a thread sees them as the
// `guide` tool of the `data` server, so each gateway name the catalog knows is written `<server>.<tool>`.

/** The built-in system that carries the instructions when present (2026-11-11 gateway). */
export const INSTRUCTIONS_SYSTEM = 'data';

/** The system whose server carries the gateway's instructions, among the systems a thread gets. */
export function instructionsHome(systems: readonly string[]): string | null {
  if (systems.includes(INSTRUCTIONS_SYSTEM)) return INSTRUCTIONS_SYSTEM;
  if (systems.includes(OS_SELF_SYSTEM)) return OS_SELF_SYSTEM;
  return systems[0] ?? null;
}

/**
 * The gateway text with every known gateway tool name written as the thread sees it. `tools`: per
 * system, the real names (the catalog); `serverOf`: the server name a system has in this thread.
 */
export function rewriteInstructions(text: string, tools: ReadonlyMap<string, readonly string[]> | Record<string, readonly string[]>, serverOf: (system: string) => string = serverNameFor): string {
  const entries = tools instanceof Map ? [...tools.entries()] : Object.entries(tools);
  const pairs: Array<[string, string]> = [];
  for (const [system, reals] of entries) for (const real of reals) pairs.push([real, `${serverOf(system)}.${localToolName(system, real)}`]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text.replace(/<server>_<tool>/g, '<server>.<tool>');
  if (pairs.length === 0) return out;
  const re = new RegExp(`(?<![A-Za-z0-9_.])(${pairs.map(([r]) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![A-Za-z0-9_])`, 'g');
  const map = new Map(pairs);
  out = out.replace(re, (m) => map.get(m) ?? m);
  return out;
}

/** What the box last learned from the gateway: its instructions and its tool names per system. */
let gateway: { instructions: string | null; tools: Map<string, string[]> } = { instructions: null, tools: new Map() };
export function setGatewayInfo(info: { instructions: string | null; tools: Map<string, string[]> }): void { gateway = info; }
export function gatewayInfo(): { instructions: string | null; tools: Map<string, string[]> } { return gateway; }

/**
 * Harnesses that do not put an MCP server's `instructions` WHOLE into the model's context, so the box adds
 * the text to their system prompt instead. Measured by capturing the model request (a stub model, a
 * server with 20,000 numbered characters of instructions):
 *  - Claude Code 2.1.322 (the image's version) and 2.1.353, 2026-12-21: the text is cut at 4,096
 *    characters and ends with `… [truncated]`, over stdio and over HTTP. A tool's description is cut at
 *    the same length. A 60,000-character `--append-system-prompt-file` arrives whole. The cap is in
 *    2.1.322 too, so the 2026-11-11 measurement (the text is sent) missed it.
 *  - Codex 0.167 and 0.179: the 20,000 characters arrive whole. Codex keeps the server copy.
 *  - OpenCode 1.19, Grok and Antigravity were not measured, so they get the prompt copy and keep the
 *    server copy (a copy too many costs tokens; a copy too few loses the rules).
 */
export const PROMPT_INSTRUCTIONS_HARNESSES: readonly string[] = ['claude-code', 'opencode', 'grok', 'antigravity'];

/** Of those, the harnesses measured to cut the server copy: with the whole text in the prompt, their server carries one line. */
export const CUT_INSTRUCTIONS_HARNESSES: readonly string[] = ['claude-code'];

// Threads whose last spawn put the whole gateway text into the prompt and whose harness cuts the server
// copy. A spawn that had no text yet (the gateway's first answer was not in) is not here, so that
// thread still gets the server copy: a cut text, not none.
const promptOnlyThreads = new Set<string>();
/** A spawn records it: `inPrompt` is what `finalizeOsServers` answered for this thread. */
export function setInstructionsInPrompt(terminalId: string, harness: string, inPrompt: boolean): void {
  if (inPrompt && CUT_INSTRUCTIONS_HARNESSES.includes(harness)) promptOnlyThreads.add(terminalId);
  else promptOnlyThreads.delete(terminalId);
}
/** True: this thread has the gateway text in its prompt, and its server answers `initialize` with one line. */
export function instructionsInPromptOnly(terminalId: string): boolean { return promptOnlyThreads.has(terminalId); }

// ── Which servers smart approvals count as company tools ───────────────────────
// The names change per thread (collisions) and per person (systems), so the spawner sets them here
// and the static rules (os/approvals.ts) read them.
let currentOsServers: readonly string[] = [];
export function setCurrentOsServerNames(names: readonly string[]): void {
  const merged = new Set([...currentOsServers, ...names]);
  currentOsServers = [...merged];
}
export function currentOsServerNames(): readonly string[] { return currentOsServers; }
/** Tests only. */
export function resetCurrentOsServerNames(): void { currentOsServers = []; }
