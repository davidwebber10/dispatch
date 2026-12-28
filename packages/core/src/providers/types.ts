import type { ProviderTelemetry } from './telemetry.js';
import type { Approvals } from '../os/approvals.js';
/**
 * Optional per-spawn injection that wires the Doppler secrets MCP server into the
 * launched CLI so agents can add/retrieve secrets. `claudeConfigPath` is the path to
 * a generated `--mcp-config` file; `codexArgs` are `-c` overrides registering the
 * server; `systemPrompt` is a standing instruction telling the agent to use Doppler
 * for secrets (appended to Claude's system prompt). All are no-ops when Doppler is
 * not connected.
 */
export interface SecretsMcpInjection {
  claudeConfigPath?: string | null;
  codexArgs?: string[];
  systemPrompt?: string | null;
  /** Codex STRUCTURED only: the same MCP servers as per-thread thread/start `config` entries
   *  (see composeInjection) — the shared app-server's argv cannot carry per-thread identity. */
  codexThreadConfig?: Record<string, unknown>;
}

/**
 * Inputs a provider needs to wire a spawned CLI to phone home with lifecycle
 * events. The terminal id is the URL segment events POST to:
 * `${serverUrl}/api/events/<provider>/<terminalId>`.
 */
export interface StatusHooksContext {
  serverUrl: string;
  terminalId: string;
  /**
   * The thread has a key in its environment (DISPATCH_AUTH). Claude's HTTP hooks then send it as
   * an `Authorization` header that names the variable: the settings file holds a reference, never
   * the key.
   */
  keyed?: boolean;
  /** Absolute path to the Codex notify helper script (POSTs the notify payload). */
  codexHelperPath: string;
  /** Claude: the share tool gate's PreToolUse COMMAND hook line (share/gate-hook.ts). */
  gateCommand?: string;
  /** Absolute path to the Grok hook helper script (POSTs the hook payload from stdin). */
  grokHelperPath?: string;
}

/**
 * Provider-shaped plan for status hooks. Claude returns a settings OBJECT (the
 * caller serializes + writes it and passes the path via `--settings`); Codex
 * returns the extra `-c notify=[...]` args. Exactly one field is populated.
 */
export interface StatusHooksPlan {
  claudeSettings?: Record<string, unknown>;
  codexArgs?: string[];
  /**
   * Grok reads hooks from a plugin directory rather than a settings file or argv, and the
   * SAME directory also carries its MCP servers — so the plan hands back the hooks JSON and
   * the caller merges it into the one plugin dir it writes for the spawn.
   */
  grokHooks?: { eventsUrl: string; helperPath: string };
}

/** Resolved injection passed into the build* commands (after IO is done). */
export interface StatusHooksInjection {
  /** Path passed to `claude --settings <path>`. */
  claudeSettingsPath?: string;
  /** Extra `-c notify=[...]` args spliced before the codex subcommand. */
  codexNotifyArgs?: string[];
  /** Per-thread GROK_HOME, exported into the spawn env. Holds this thread's plugin. */
  grokHomeDir?: string;
  /** The thread has the share tool gate: its system prompt says what shared-viewer text is (share review 2, H3). */
  shareGate?: boolean;
}

/**
 * Dispatch's own rules in a thread that runs in the CLI's auto mode (structured/manager.ts policyVerdict): the
 * CLI then asks for few tools, so the rules ride on a PreToolUse hook, whose deny no mode can pass.
 *   - `command`: every tool of a coordinator or a role run asks the daemon, and any answer but a yes is a deny;
 *   - `url`: a shell command of any other thread asks the daemon for the broad-kill rule. A daemon that does
 *     not answer does not stop the tool (the rule guards against a mistake; the classifier still judges).
 */
export type PolicyHook = { command: string } | HookTarget;

/** An HTTP hook of the daemon. `keyed`: the thread has a key in its environment to send with it. */
export interface HookTarget { url: string; keyed: boolean }

export interface SessionProvider {
  name: string;
  displayName: string;
  telemetry: ProviderTelemetry;
  structured: { protocol: 'claude-json' | 'codex-rpc' | 'agy-json'; disabledBy?: string }
    | { protocol: 'acp'; dialect: 'grok' | 'opencode'; disabledBy?: string };
  /**
   * False when a thread of this harness cannot have its key bound to that thread alone
   * (privsep/key-binding.ts): another thread of the box could then act as it. The person's turns of such
   * a thread go to the host as `user-unbound`, never `user` (sessions/turn-source.ts). Absent: bound.
   */
  keyBound?: boolean;
  statusStrategy?: 'hooks' | 'pty-timing';
  /**
   * True when this CLI lets the caller NAME the session up front, rather than making us
   * discover the id it chose after the fact.
   *
   * The discover path (`captureSessionId`) is inherently lossy: it polls the filesystem,
   * it can miss, and Claude's version needs an ambiguity heuristic for when two sessions
   * are born in the same window. A provider that accepts an id has none of those problems,
   * so the caller generates one, passes it to `buildNewCommand` as `sessionId`, and stores
   * it as soon as the process is alive.
   */
  assignsSessionId?: boolean;
  buildNewCommand(args: { workDir: string; prompt?: string; secretsMcp?: SecretsMcpInjection; statusHooks?: StatusHooksInjection; model?: string; effort?: string; sessionId?: string; /** What the thread may do without asking (os/approvals.ts). Read by a harness with `features.autoMode`; the others ignore it. */ approvals?: Approvals }): { command: string; args: string[] };
  buildResumeCommand(args: { externalSessionId: string; workDir: string; secretsMcp?: SecretsMcpInjection; statusHooks?: StatusHooksInjection; model?: string; effort?: string; approvals?: Approvals }): { command: string; args: string[] };
  /**
   * Build the command to BRANCH (fork) an existing conversation: resume the
   * source session but fork it into a NEW session id, leaving the original
   * untouched. Undefined for providers that don't support forking. `sessionId` is the
   * fork's own id, passed only to providers that assign theirs (`assignsSessionId`).
   */
  buildBranchCommand?(args: { sourceSessionId: string; workDir: string; secretsMcp?: SecretsMcpInjection; statusHooks?: StatusHooksInjection; model?: string; sessionId?: string; approvals?: Approvals }): { command: string; args: string[] };
  /**
   * Build the command for an autonomous "runner" launch: the provider is run
   * headlessly with the prompt so it executes the agentic loop to completion
   * and the process EXITS when done (a clean completion signal), rather than
   * dropping into an interactive REPL. Used by scheduled/triggered agent runs.
   * `envDefaults`: variables for this launch alone, each used only when nothing else sets it.
   * `approvalHook`: where a permission request of the run goes, and waits for the person's answer (a run has
   * no prompt of its own; sessions/held-approvals.ts).
   */
  buildRunnerCommand(args: { workDir: string; prompt: string; secretsMcp?: SecretsMcpInjection; approvals?: Approvals; approvalHook?: HookTarget }): { command: string; args: string[]; envDefaults?: Record<string, string> };
  /** Shape the provider-specific status-hooks plan, or undefined to opt out. */
  buildStatusHooks?(ctx: StatusHooksContext): StatusHooksPlan | undefined;
  /**
   * After a fresh session has been spawned, attempt to discover the external
   * session ID the provider assigned. Polls until the deadline is reached.
   * Returns null if the ID could not be determined.
   */
  captureSessionId?(args: { workDir: string; spawnTime: number; deadlineMs: number }): Promise<string | null>;
  /**
   * Build the command for a structured session transport using stream-json control
   * protocol. Returns the command with stream-json flags and optional MCP injection.
   * Permissions come from the session manager's auto-allow loop, not flags.
   * `appendSystemPrompt` injects an additional `--append-system-prompt <text>` (e.g.
   * a coordinator/typed-agent persona) on top of any secrets system prompt.
   * `resumeSessionId` appends `-r <id>` to resume an existing claude conversation
   * (used to revive a structured thread after a daemon restart) while keeping all
   * the structured stream-json flags + persona + MCP wiring.
   * `model` pins the CLI model for this thread (e.g. a per-agent-type tier) via
   * `--model <alias>`; omitted flag means the CLI's default model.
   * `grokPluginDir` (Grok only) is the per-thread plugin directory carrying the MCP
   * servers, passed as `--plugin-dir` on the `grok agent` subcommand — the TRUSTED plugin
   * scope. The same plugin under GROK_HOME loads untrusted, which leaves its MCP tools
   * visible but uncallable (verified live).
   * `autoMemoryDirectory` (Claude only) points the session's auto memory at that folder via
   * `--settings {"autoMemoryDirectory": …}`: the overseer's own memory folder (overseer
   * memory scope spec 2026-10-07, Unit 1). Omitted → the CLI's per-project memory folder.
   * `antigravityDir` (Antigravity only) is the per-thread folder with the system prompt and the MCP
   * servers, passed as `--add-dir` (providers/antigravity-home.ts).
   */
  buildStructuredCommand?(args: { workDir: string; secretsMcp?: SecretsMcpInjection; appendSystemPrompt?: string; resumeSessionId?: string; model?: string; effort?: string; grokPluginDir?: string; antigravityDir?: string; disallowedTools?: string[]; autoMemoryDirectory?: string; smartApprovals?: { settings: string | null }; gateHook?: { command: string }; policyHook?: PolicyHook }): { command: string; args: string[] };
}
