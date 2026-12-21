import type { Creator } from '../lib/creator';

export type TerminalType = 'claude-code' | 'codex' | 'grok' | 'opencode' | 'antigravity' | 'shell' | 'browser' | 'notes' | 'file';
export type SessionStatus = 'working' | 'waiting' | 'needs_input' | 'done';
// The backend genuinely persists AND broadcasts 'scheduled' (a wake-scheduler tool ended the
// turn — see structured/manager.ts's WAKE_TOOLS) and 'queued' (accepted but not yet launched —
// createQueuedTerminal) alongside the original four. `terminals.status` is a free-form TEXT
// column with no CHECK constraint, so these round-trip fine; this type just used to lag reality.
export type TerminalStatus = 'working' | 'waiting' | 'needs_input' | 'error' | 'scheduled' | 'queued';

export interface Session {
  id: string;
  provider: 'claude-code' | 'codex';
  name: string;
  notes: string;
  status: SessionStatus;
  workingDir: string;
  tags: string[];
  pid: number | null;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  archivedAt: string | null;
}

export interface Terminal {
  id: string;
  sessionId: string;
  type: TerminalType;
  label: string;
  /** Set by the daemon since v2.2.0. Absent on older daemons — treat as 'user'. */
  labelSource?: 'user' | 'default' | 'auto';
  pid: number | null;
  externalId: string | null;
  workingDir: string | null;
  status: TerminalStatus;
  createdAt: string;
  lastActivityAt?: string;
  config: Record<string, unknown>;
  archivedAt: string | null;
  sortOrder: number;
  /** Who started the thread from outside the box (core sessions/thread-origin.ts): a host's automation run, or a host that shows it as its own assistant. Null or absent: a normal thread. */
  origin?:
    | { kind: 'automation'; id: string; runId: string; hostName?: string; assistantName?: string }
    | { kind: 'host'; hostName: string; assistantName: string }
    | null;
}

/**
 * How the last turn ended, stamped by the daemon on turn-end — declared via the
 * `report_status` tool, or inferred by the turn-end question heuristic when nothing was
 * declared (see docs/superpowers/specs/2026-07-20-thread-board-design.md, Phase 1). Rides in
 * `Terminal.config.lastOutcome`; absent entirely on a terminal that has never finished a turn —
 * that absence is itself meaningful (no evidence of finishing), not a default to paper over.
 * Parse it through `readLastOutcome` (components/board/boardColumn.ts) rather than casting
 * `t.config.lastOutcome` inline.
 *
 * `declaredState`/`blocker` were added by core commits 61b7730/dee6a4a and are both optional so
 * an old row (written before they existed) simply lacks them:
 *   declaredState?: 'done' | 'blocked' — WHICH state the agent declared for a non-needs-help
 *                              turn. Absent when undeclared (inferred: true) or when this was a
 *                              needs-help outcome. An absent declaredState must be treated as
 *                              "not blocked" — the safe default that covers every pre-existing
 *                              row, not an error to paper over.
 *   blocker?: string          — the agent's own text for what it's waiting on, present only
 *                              alongside `declaredState === 'blocked'`, and only when the agent
 *                              supplied text (an empty blocker omits the key entirely).
 */
export interface TerminalLastOutcome {
  summary: string;
  needsHelp: boolean;
  inferred: boolean;
  declaredState?: 'done' | 'blocked';
  blocker?: string;
  at: string;
}

/**
 * Board-only state: whether the human has acknowledged a finished thread, and any manual
 * correction of its derived column. Rides in `Terminal.config.boardState`; absent on every
 * terminal the board hasn't touched yet (or that predates it), which must behave as "not
 * acknowledged, no override" — never as an error. `override` deliberately excludes 'working':
 * the other three are judgements the human may make, but working is an observed fact (see the
 * spec's "Manual override" section). Real activity clears an active override server-side
 * (status/service.ts's `apply`), so the client only ever needs to honour whatever is on the row.
 * Parse it through `readBoardState` (components/board/boardColumn.ts) rather than casting
 * `t.config.boardState` inline.
 */
export interface TerminalBoardState {
  acknowledgedAt?: string;
  override?: 'needs_help' | 'complete' | 'resting' | null;
}

export interface Provider { name: string; displayName: string; }

export interface FileEntry { name: string; isDirectory: boolean; path: string; size?: number | null; }

export interface GitChangedFile { path: string; status: string }
export interface GitStatus { branch: string | null; files: GitChangedFile[] }

export interface AuthRequest {
  id: string;
  url: string;
  source: string;
  terminalId: string | null;
  cwd: string | null;
  status: 'pending' | 'opened' | 'callback_forwarded' | 'completed' | 'error';
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** One release's human-readable notes, as written in docs/releases/vX.Y.Z.md. */
export interface ReleaseNote {
  /** The git tag, e.g. `v2.11.0`. */
  version: string;
  url: string;
  publishedAt: string;
  /** Markdown. */
  notes: string;
  /** The GitHub account that published the release. Absent when unknown. */
  author?: string;
  authorAvatarUrl?: string;
}

export interface UpdateState {
  available: boolean;
  version: string | null;
  url: string | null;
  publishedAt: string | null;
  currentVersion: string;
  /** Notes for every version between the running one and the newest, newest first. */
  notes?: ReleaseNote[];
  /** The note for the version running right now, for "what's new" in Settings. */
  currentNotes?: string | null;
  /**
   * Set when this copy runs a version HIGHER than the newest published release (stuck on an unreleased
   * version): the release it can switch back to. Absent or null otherwise; never set on a hosted box.
   */
  ahead?: { version: string; url: string | null; publishedAt: string | null } | null;
  /** Why the last check could not tell (GitHub or origin unreadable, no release on main); null after a good check. */
  checkError?: string | null;
}

export interface SessionStats {
  found: boolean;
  model?: string;
  totalTokens?: number;
  estimatedCostUSD?: number | null;
  messageCount?: number;
}

export interface InboxUpload { ok: true; path: string; absolutePath: string; }

export type ScheduleKind = 'one-shot' | 'recurring';
export type AgentRunStatus = 'queued' | 'starting' | 'working' | 'needs_input' | 'idle' | 'succeeded' | 'failed' | 'cancelled';

export interface AgentSchedule {
  id: string;
  projectId: string;
  name: string;
  provider: 'claude-code' | 'codex';
  workingDir: string;
  prompt: string;
  scheduleKind: ScheduleKind;
  runAt: string | null;
  recurrenceRule: string | null;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  defaultTerminalLabel: string | null;
  /** Who created it; null for a schedule from before the record existed. */
  createdBy?: Creator | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRun {
  id: string;
  scheduleId: string;
  projectId: string;
  terminalId: string | null;
  provider: 'claude-code' | 'codex';
  promptSnapshot: string;
  status: AgentRunStatus;
  startedAt: string | null;
  completedAt: string | null;
  error: string | null;
  externalSessionId: string | null;
  lastOpenedAt: string | null;
  unreadSince: string | null;
  costUsd: number | null;
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  model: string | null;
  numTurns: number | null;
  resultText: string | null;
  transcriptPath: string | null;
  exitCode: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface TodoItem {
  content: string;
  status: string; // 'pending' | 'in_progress' | 'completed'
  activeForm?: string;
}

export type RunStepKind =
  | 'init' | 'assistant-text' | 'thinking' | 'tool-use' | 'tool-result' | 'todos' | 'usage' | 'result';

/** A single item in a run's activity stream (mirrors core RunStep). */
export interface RunStep {
  kind: RunStepKind;
  title: string;
  detail?: string;
  todos?: TodoItem[];
  status?: 'ok' | 'error';
  timeline: boolean;
  ts?: string;
}

export interface ConvItem {
  // 'notice' — a system-injected event that is structurally a `user` turn but is not the
  // human speaking (today: Claude Code's background-task completions, see
  // lib/taskNotification.ts). Rendered as a muted inline row inside the assistant's column,
  // never as a right-aligned user bubble. `text` holds the human-readable summary only.
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool-result' | 'result' | 'system' | 'image' | 'notice';
  text?: string;
  // image (kind 'image') — a rendered picture in the timeline. `imageUrl` is either an
  // inline data-URI (base64 source) or an http(s)/byte-route URL (path/file source).
  imageUrl?: string;
  imageAlt?: string;
  imageMime?: string;
  // An image with no `imageUrl`: the daemon's message journal could not keep its bytes (it was
  // over the image bound). The timeline shows this text in the place of the picture.
  imageNote?: string;
  // True when this image rode in on the HUMAN's own `user` turn (an attachment they sent),
  // vs. an agent/tool-emitted or coordinator-posted picture. Lets a surface (e.g. the
  // Overseer stream) attribute it to "You" instead of the assistant. Undefined ⇒ not-user.
  imageFromUser?: boolean;
  // Who actually sent this turn (kind 'user' only): the human directly, or the coordinator
  // acting on their behalf (spawn_agent / message_agent). Undefined ⇒ untagged/legacy —
  // render exactly like 'user' (mirrors the imageFromUser default-false-like fallback).
  // 'viewer': a person the owner shared the thread with sent it (share a thread live, 2026-12-01);
  // `viewerName` is their name, from the echo's `meta.viewerName`.
  source?: 'user' | 'coordinator' | 'viewer';
  viewerName?: string;
  toolName?: string;
  toolTitle?: string;
  toolDetail?: string;
  toolId?: string;    // tool_use id, for pairing tool ↔ tool-result across interleaving
  // The per-block key a streamed block was first rendered under (`s-<turn>-<index>`), kept when
  // its `uuid` is upgraded to the message's real uuid. Per-block UI state (an open thought) keys
  // off it, so the upgrade — which changes `uuid` for every block of the message at once — does
  // not reset what the reader opened (2026-11-06).
  blockKey?: string;
  isError?: boolean;
  // kind 'system' only: which daemon line it is. 'model' — the Pretty model switcher changed the
  // model; `text` holds the new model id (rendered with its friendly name).
  // 'voice' (4.18) — one line of a voice talk with this thread (the daemon's system/voice event):
  // `voiceWho` says who, `text` holds the words (for 'tool', the tool's name), `isError` a tool that failed.
  systemKind?: 'model' | 'voice';
  voiceWho?: 'owner' | 'voice' | 'tool';
  ts?: string;
  uuid?: string;
  // The sequence of the item in the daemon's message journal (W3-D): the item's identity in the thread.
  // Two items with the same `seq` are the same item. Absent on an item from before the journal (a
  // transcript page), on a block that still streams and on a line this client added itself.
  seq?: number;
  line?: number;      // source JSONL line index (enables jump-to from search)
  toolInput?: string; // tool call's raw arguments (for the Input tab)
  toolFile?: string;  // file path argument (for output-language inference)
  // result (stream-json `result` event) — the turn's outcome footer
  costUsd?: number;
  turns?: number;
  durationMs?: number;
  tokensIn?: number;
  tokensOut?: number;
  model?: string;
  level?: 'info' | 'error'; // for 'system' markers
  // kind 'user' only (W2-I): a bubble this client added when the owner pressed Send, before the
  // daemon's echo. `localId` names the send (every text block of one send shares it); the echo with
  // the same text replaces the item and both fields go. `sendState`: 'sending' while the POST is
  // open, 'failed' when it was refused (the bubble then offers Retry), absent once it was accepted.
  localId?: string;
  sendState?: 'sending' | 'failed';
}

export interface Conversation {
  items: ConvItem[];
  cursor: number;      // total line count (bottom edge for polling)
  startLine: number;   // top edge of the returned window
  hasMore: boolean;    // older lines exist above the window
  unsupported?: boolean;
}

/** One AskUserQuestion prompt inside a pending escalation. */
export interface PermissionQuestion {
  question: string;
  header?: string;
  options?: Array<string | { label?: string; name?: string; description?: string }>;
  multiSelect?: boolean;
}

/**
 * The gated tool / question a structured AGENT thread is blocked on (the membrane).
 * `questions` is present for AskUserQuestion; otherwise it's a plain gated tool whose
 * arguments live in `input`.
 */
export interface PendingPermission {
  requestId: string;
  toolName: string;
  input?: Record<string, unknown>;
  toolUseId?: string;
  questions?: PermissionQuestion[];
  /** A question an MCP server asks during a tool call (core structured/elicitation.ts). */
  question?: ServerQuestion;
}

/** One field of a server's form (core structured/elicitation.ts QuestionField). */
export interface QuestionField {
  name: string;
  title?: string;
  description?: string;
  type: 'string' | 'number' | 'integer' | 'boolean';
  required: boolean;
  choices?: { value: string; label: string }[];
  default?: string | number | boolean;
  format?: string;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
}

/**
 * A question an MCP server asks (MCP elicitation). `server` and `tool` come from Dispatch, not from the
 * server's message. `message` is the server's own text: untrusted, shown as plain text only.
 */
export interface ServerQuestion {
  server: string;
  tool: string | null;
  kind: 'approval' | 'confirm' | 'form';
  message: string;
  fields?: QuestionField[];
  /** When Dispatch answers no by itself (epoch ms). */
  expiresAt: number;
}

/** A server's question in Chat (core endless/turn-runner.ts ChatQuestion). */
export interface ChatQuestion { requestId: string; toolName: string; input?: Record<string, unknown>; question: ServerQuestion }

/** An "Always allow" rule for one server and tool (core structured/question-rules.ts). */
export interface QuestionRule { id: string; server: string; tool: string | null; createdAt: number; uses: number; lastUsedAt?: number }

export interface SearchMatch {
  line: number;        // source JSONL line index (jump target)
  kind: string;
  snippet: string;
}

export interface CreateScheduleInput {
  projectId: string;
  name: string;
  provider: 'claude-code' | 'codex';
  workingDir: string;
  prompt: string;
  scheduleKind: ScheduleKind;
  runAt: string | null;
  recurrenceRule: string | null;
  timezone: string;
  enabled: boolean;
  nextRunAt: string | null;
  defaultTerminalLabel: string | null;
}

// Cross-project agent overview (GET /api/agents/overview) — mirrors core.
export interface AgentOverviewAgent {
  scheduleId: string;
  name: string;
  provider: string;
  enabled: boolean;
  nextRunAt: string | null;
  spendUsd: number;
  runCount: number;
  lastRunAt: string | null;
  running: boolean;
  // 2026-11-28, for the Automations list's filters. Absent from a daemon before it.
  scheduleKind?: ScheduleKind;
  recurrenceRule?: string | null;
  consecutiveFailures?: number;
  createdAt?: string;
  lastRunStatus?: AgentRunStatus | null;
  lastRunModel?: string | null;
}
export interface AgentOverviewProject {
  projectId: string;
  projectName: string | null;
  spendUsd: number;
  runningCount: number;
  agents: AgentOverviewAgent[];
}
export interface AgentOverview {
  totalSpendUsd: number;
  totalRuns: number;
  runningCount: number;
  agentCount: number;
  projects: AgentOverviewProject[];
}

// Recent Claude Code sessions (resume picker) — mirrors core /api/sessions/:id/cc-recent.
export interface CcRecentSession { id: string; mtime: number; preview: string; messageCount: number; truncated: boolean; }
export interface CodexRecentSession { id: string; mtime: number; preview: string; messageCount: number; truncated: boolean; }

// Setup / onboarding — mirrors core /api/setup.
export type ProviderName = 'claude' | 'codex' | 'grok' | 'opencode' | 'agy';
export interface ProviderStatus {
  name: ProviderName; installed: boolean; version?: string; signedIn: boolean | 'unknown';
  /** Claude only: the answer of the machine's own login. `signedIn` is the default Claude account's. Absent on an older daemon. */
  machineSignedIn?: boolean | 'unknown';
}
/** GET /api/setup/install/:provider: what an install is doing now (core setup/install.ts). */
export interface InstallProgress { state: 'idle' | 'installing' | 'installed' | 'failed'; step: string | null; percent: number | null; version: string | null; error: string | null }
/** A sign-in that Dispatch drives for the app (core auth/agy-login.ts). */
export interface CliSignInSession { id: string; status: 'starting' | 'awaiting_code' | 'exchanging' | 'complete' | 'error'; url: string | null; error: string | null }
/** Result of POST /api/setup/install/:provider — the re-detected truth, not the exit code. */
export interface InstallResult { ok: boolean; output: string; status: ProviderStatus; loginCommand: string; }
export interface TailscaleStatus { installed: boolean; running: boolean; dnsName?: string; url?: string; }
export interface SetupState { firstRun: boolean; providers: ProviderStatus[]; tailscale: TailscaleStatus; secrets: { connected: boolean }; }

// Harness settings — mirrors core /api/settings/harnesses. The opencode KEY itself never
// crosses this wire: `opencodeKey` carries the Doppler secret NAME and a presence boolean.
/** One entry of the OpenCode picker list: an OpenCode-namespaced OpenRouter id plus its label. */
export interface OpencodeModel { label: string; model: string }
/** Claude's working words (core settings/harness-settings.ts SpinnerVerbs): 'replace' shows only these, 'append' adds them. */
export interface SpinnerVerbs { mode: 'append' | 'replace'; verbs: string[] }
/** One of your own named word sets (core SpinnerSet). */
export interface SpinnerSet { name: string; words: string[] }
export interface HarnessSettingsEntry { defaultModel?: string; defaultMode?: 'cli' | 'pretty'; keySecret?: string; models?: OpencodeModel[]; skipAgentSummaries?: boolean; autoArchiveMs?: number; spinnerVerbs?: SpinnerVerbs; spinnerSets?: SpinnerSet[] }
export interface HarnessSettingsResponse {
  settings: Partial<Record<string, HarnessSettingsEntry>>;
  opencodeKey: { secret: string; present: boolean };
  /** The EFFECTIVE OpenCode picker list: the user's, else the daemon's curated defaults. */
  opencodeModels: OpencodeModel[];
  /** The Codex models the installed CLI offers (its model cache, else the built-in list). Absent on an older daemon. */
  codexModels?: OpencodeModel[];
  /** The model Codex's config runs for "Default", or null when it names none. Absent on an older daemon. */
  codexDefaultModel?: { model: string; label: string } | null;
  /** Per-harness model lists reported by installed CLIs (`features.models === 'cli'`), keyed by harness type. Absent on an older daemon. */
  cliModels?: Partial<Record<string, OpencodeModel[]>>;
  /** Per-harness CLI-configured default model (`features.models === 'cli'`), keyed by harness type. Absent on an older daemon. */
  cliDefaultModels?: Partial<Record<string, { model: string; label: string } | null>>;
  overseerWorkers?: { byType: Record<string, { harness?: string; model?: string }> };
}
/** A row of OpenRouter's catalog, as served by GET /api/settings/harnesses/opencode/catalog. */
export interface OpencodeCatalogEntry {
  id: string; label: string; name: string; contextLength: number | null; created: number; alias: boolean; aliasTarget?: string;
  /** False when no endpoint accepts a tool list: the thread runs chat-only (no shell, files, or peer tools). */
  tools?: boolean;
}

// Secrets (Doppler) — mirrors core /api/secrets.
/** Which threads get DOPPLER_TOKEN in their environment: every thread, or only a thread the owner turned on (config.secretsEnv). */
export type DopplerTokenScope = 'all' | 'opted-in';
/** `tokenScope` is absent from a daemon older than v4.5.0; that reads as 'all'. */
export interface DopplerStatus { connected: boolean; project: string | null; config: string | null; enabled: boolean; readOnly: boolean; tokenScope?: DopplerTokenScope }
export interface DopplerSecret { name: string }
export interface DopplerProject { id: string; slug: string; name: string }
export interface DopplerConfig { name: string; environment: string }

/** `authState` 'unknown' = the sign-in check gave no answer (e.g. timed out). Older daemons send only `authed`. */
export interface ToolStatus { name: string; description: string; kind: 'binary' | 'npm' | 'script'; installed: boolean; version?: string; authed: boolean; authState?: 'ok' | 'needed' | 'unknown'; docs?: string }
/** GET /api/tools. `checkedAt` is when the CLI auth checks last ran (null until the first run). */
export interface ToolsResponse { tools: ToolStatus[]; checkedAt: string | null }

/** A remote integration's sign-in settings (core integrations/remote-auth.ts). The client secret is only ever a ${NAME} reference. */
export interface IntegrationAuth { oauth?: boolean; clientId?: string; clientSecret?: string; scopes?: string; callbackPort?: number; hiddenTools?: string[] }
/** The owner's view of a remote integration's shared copy (core integrations/shared-proxy.ts). */
export interface IntegrationStatus {
  state: 'idle' | 'starting' | 'connected' | 'needs_sign_in' | 'signing_in' | 'error';
  message?: string; since?: string; lastStart?: { at: string; ok: boolean };
  signedInAt?: string; tokenExpiresAt?: string; tools?: number; warning?: string;
}
/** What a new or turned-on integration did for the threads that already run (core integrations/live-servers.ts). */
export interface IntegrationLiveReport {
  /** Threads that got its tools while they run. */
  updated: { id: string; label: string; type: string }[];
  /** Threads that get its tools after a restart. `busy`: a turn runs now. */
  needRestart: { id: string; label: string; type: string; busy: boolean }[];
}
export interface Integration { id: string; name: string; type: 'stdio' | 'remote'; command: string | null; args: string[]; url: string | null; headers: Record<string, string>; env: Record<string, string>; enabled: boolean; createdAt: string; updatedAt: string; createdBy?: Creator | null; auth?: IntegrationAuth | null; status?: IntegrationStatus; live?: IntegrationLiveReport }
export type AddIntegrationInput =
  | { type: 'remote'; name: string; url: string; headers?: Record<string, string>; env?: Record<string, string>; auth?: IntegrationAuth | null }
  | { type: 'stdio'; name: string; command: string; args?: string[]; env?: Record<string, string> };
export interface IntegrationsExport { version: 1; integrations: Omit<Integration, 'id' | 'createdAt' | 'updatedAt' | 'createdBy' | 'status'>[] }

// Analytics (usage, throughput, personal stats) — mirrors core packages/core/src/analytics/queries.ts
// and packages/core/src/routes/analytics.ts.
/**
 * What made a turn. `thread`: a turn of a thread. `scheduled`: a run of a schedule. `chat`: Chat's own
 * turn or memory summary. `voice`: a voice session. `assist`: a plugin model call.
 */
export type AnalyticsSurface = 'thread' | 'scheduled' | 'chat' | 'memory' | 'voice' | 'assist';
/**
 * `surface`: which turns summary, series and top read. Absent: the turns of threads only (`thread`
 * and `scheduled`). `'all'`: every surface. A surface name: that surface only. The daemon refuses
 * any other value with 400.
 */
export interface AnalyticsRange { from?: string; to?: string; projectId?: string; provider?: string; surface?: AnalyticsSurface | 'all' }
/**
 * `cost`: the blended dollars (the rule of `AnalyticsSummary.costUsd`). `workSeconds`: the sum of the
 * turn durations, each one capped at 6 hours. `toolCalls`: the number of tool calls.
 */
export type AnalyticsMetric = 'tokens' | 'outputTokens' | 'turns' | 'duration' | 'cost' | 'workSeconds' | 'toolCalls';
export type AnalyticsGroupBy = 'model' | 'provider' | 'project' | 'outcome' | 'surface' | 'none';
/** `tool`: the number of tool calls by tool name. `surface`: the tokens by surface. */
export type AnalyticsDimension = 'project' | 'thread' | 'model' | 'tool' | 'surface';
/** The figures of one surface in a range. `costUsd` is the blended dollars. */
export interface AnalyticsSurfaceTotals { turns: number; tokens: number; costUsd: number }

export interface AnalyticsSummary {
  /** Closed turns of the surfaces of the request: thread turns when it names no surface. */
  turns: number;
  /** Threads only: a Chat, voice or assist row has no thread. */
  threads: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  /**
   * Turns that closed without a single usage-bearing frame ever being seen.
   *
   * This is NOT the same as a turn that used zero tokens. A Codex turn can settle
   * through its error path without ever emitting a usage frame, and a PTY thread emits
   * no frames at all. Those turns really did consume tokens; we simply never got a
   * count. Never render this as a measured zero — show it separately, e.g. "N turns
   * reported no usage".
   */
  unreportedTurns: number;
  /**
   * The blended dollars: for each turn and model, the dollars the harness reported when it
   * reported them, and the list-price estimate when it did not. Absent from an older daemon.
   */
  costUsd?: number;
  /** The part of `costUsd` that is a list-price estimate. */
  costEstimatedUsd?: number;
  /** Estimated API list-price value only; provider-reported dollars are separate. */
  apiValueUsd: number;
  reportedCostUsd?: number | null;
  coverage?: { reported: number; partial: number; missing: number; unsupported: number };
  pricingVersion?: string;
  /** True when usage or list-price coverage is incomplete. */
  valueIsPartial: boolean;
  /** Compactions of the context of a thread. Absent from an older daemon. */
  compactions?: number;
  /** Turns that ran in fast mode; a turn whose speed is not known is not counted. Absent from an older daemon. */
  fastTurns?: number;
  /** Agent work: the sum of the turn lengths, each one capped at 6 hours, in seconds. Absent from an older daemon. */
  workSeconds?: number;
  /** The number of tool calls of the turns. Absent from an older daemon. */
  toolCalls?: number;
  /**
   * The view across the surfaces: each surface that has a turn in the range, whatever `surface` the
   * request names. With no surface, the `thread` and `scheduled` parts add up to `turns`, `totalTokens`
   * and `costUsd`; with `'all'`, all the parts do. Absent from an older daemon.
   */
  bySurface?: Partial<Record<AnalyticsSurface, AnalyticsSurfaceTotals>>;
  /**
   * The blended dollars of EVERY surface of the range (threads, runs of a schedule, Chat, voice,
   * plugin assist), whatever `surface` the request names: the `bySurface` parts add up to its
   * `costUsd`. The Cost tile of the Usage view shows it, as the Cost tile of the Overview does.
   * `costIsPartial`: a part of the usage has no cost figure. Absent from an older daemon.
   */
  everySurface?: { costUsd: number; costEstimatedUsd: number; reportedCostUsd: number; costIsPartial: boolean };
}

export interface AnalyticsPoint { day: string; key: string; value: number }
export interface AnalyticsTopRow { key: string; label: string; value: number }

export interface AnalyticsRecords {
  totalTokens: number;
  totalTurns: number;
  busiestDay: string | null;
  busiestDayTokens: number;
  topModel: string | null;
  activeDays: number;
  longestTurnSeconds: number;
}

/** When analytics recording began. Live recording only — the history importer is gone. */
export interface AnalyticsTracking {
  trackingStartedAt: string;
  /** The IANA zone of the daemon (4.17.0): the zone of the days of every Analytics payload. Absent: an older daemon. */
  timeZone?: string;
  /**
   * The one-time correction of turns that counted a resumed Claude thread more than one time.
   * `none`: nothing to correct. Absent from a daemon older than the correction.
   */
  repair?: {
    state: 'none' | 'done' | 'failed';
    ranAt?: string; turns?: number; outputTokensRemoved?: number; costUsdRemoved?: number; error?: string;
  };
}

// Control Plane analytics. The payload type lives in core, in a file with no imports, so the
// daemon and the client share one definition.
export type {
  AgentSeriesKey, ControlPlaneAnalytics, ControlPlaneMissionRow, ControlPlaneProjectRow,
  ControlPlaneSummary, ControlPlaneTypeRow, MissionStatus,
} from '../../../core/src/analytics/control-plane-types';

// Overview analytics (GET /api/analytics/overview). The payload type lives in core, in a file with
// no imports, as above.
export type {
  OverviewAnalytics, OverviewHeadline, OverviewInsight, OverviewInsightId, OverviewRange, OverviewRecords,
  OverviewTiles, OverviewVersusKey, OverviewVersusRow,
} from '../../../core/src/analytics/overview-types';

// The pinned card (pinned card spec 2026-10-08): the decision ledger of one project, as the daemon
// computes it. The payload type lives in core, in a file with no imports, as above.
export type {
  CardItem, CardKind, CardOption, CardOrigin, CardSource, CardSourceKind, CardStatus, LedgerCard, LedgerSource,
} from '../../../core/src/overseer/ledger-card-types';

// Endless Chat (spec 2026-10-13). `media` holds image file names served by /api/endless/media/:name.
export type EndlessKind = 'user' | 'unii' | 'tool' | 'echo' | 'work' | 'note';
/** `isError`: a tool result (`echo`) that failed. Absent: it worked (or a daemon before 4.16.0). */
export interface EndlessMessage { i: number; kind: EndlessKind; text: string; size: number; project: string | null; projectName: string | null; ref: string | null; media: string[]; createdAt: number; isError?: boolean }
export interface EndlessPage { messages: EndlessMessage[]; hasMore: boolean; hasMoreAfter: boolean }
export type EndlessTurnStatus = 'idle' | 'waiting' | 'running' | 'failed' | 'interrupted';
/** Chat's one model and effort. null = the default; `defaultModel` is what null runs. */
/** `accountId`: the Claude account that Chat is pinned to; null follows the default account. Absent on an older daemon. */
/** Chat's settings. `harness`: who runs the turns (absent on an older daemon: Claude); `model` and `effort` are that harness's own. */
export interface ChatSettings {
  harness?: 'claude' | 'codex'; harnesses?: ('claude' | 'codex')[]; model: string | null; effort: string | null; defaultModel: string; accountId?: string | null;
  /** Fast mode (Settings > Chat, Off by default). Absent: a daemon from before the setting. */
  fast?: boolean;
  /** Whether the model in use has fast mode (Claude: Opus 5.5 and Fable 5.2 only; Codex: every model). */
  fastAvailable?: boolean;
  /** Why fast mode is not available (only when `fastAvailable` is false). */
  fastReason?: string;
}
export interface EndlessState { turn: { status: EndlessTurnStatus; error: string | null }; total: number; compactor: { unbuilt: number; merges: number; running: number }; signedOut?: EndlessSignedOutEntry[]; /** A server's question waiting in Chat (absent on an older daemon). */ question?: ChatQuestion | null }
/** An account signed out for Chat: its own turn failed on it, or threads that Chat started stopped (core endless/signed-out.ts). */
export interface EndlessSignedOutEntry {
  provider: 'claude' | 'codex';
  accountId: string;
  /** False after a sign-in: the pill then offers to restart the stopped threads. */
  signedOut: boolean;
  at: number;
  reason: string;
  chat: boolean;
  threads: { id: string; label: string; sessionId: string }[];
}
export interface EndlessSearchHit { i: number; kind: EndlessKind; project: string | null; projectName: string | null; createdAt: number; snippet: string }
export interface EndlessViewLine { name: string; l: number; i: number; text: string | null }
export interface EndlessView { lines: EndlessViewLine[]; bytes: number; rendered: string }
export interface EndlessProject { id: string; name: string; folder: string; live: number; needsYou: number; openItems: number; lastReport: string | null; messages: number }
export type EndlessPaneState = 'working' | 'needs_you' | 'queued' | 'error' | 'done' | 'idle';
export interface EndlessPaneThread { id: string; project: string; label: string; harness: string; state: EndlessPaneState; startedBy: 'chat' | 'overseer' | 'thread' | 'role' | 'user'; via: string | null; startedAt: string; lastActivityAt: string | null; question: string | null; /** A chat thread, not a terminal one. Absent on an older daemon. */ structured?: boolean; /** The model the thread runs (live, else the saved choice); null = the CLI's default. Absent on an older daemon. */ model?: string | null }
export interface EndlessProjectsResponse { projects: EndlessProject[]; threads: EndlessPaneThread[]; truncated: boolean }
export interface EndlessImage { media_type: string; data: string }
/** A document attached to a Chat message (PDF, TXT, MD, CSV, JSON): saved by the daemon, named by path for the model. */
export interface EndlessFile { name: string; media_type: string; data: string }
/** What a Chat send says about itself. `purpose: 'memory'`: a question from "Ask your memory"; its usage has its own label. */
export interface EndlessSendOptions { purpose?: 'memory' }
/** GET /api/endless/doc: one copy of a spec or plan doc (core docs/resolve.ts DocCopy). `worktree` is the base name the chip shows; `worktreeRel` names the worktree. */
export interface EndlessDocCopy { project: string; path: string; absPath: string | null; source: 'main' | 'worktree' | 'branch'; worktree: string | null; worktreeRel: string | null; branch: string | null; remote: boolean; vsMain: 'same' | 'changed' | 'not_on_main' | 'unknown'; modifiedAt: string; status: string | null; note: string | null; markdown: string }
/** GET /api/endless/docs: one in-progress doc of a project (core docs/list.ts DocRow). */
export interface EndlessDocRow { path: string; name: string; status: string | null; source: 'worktree' | 'branch'; worktree: string | null; worktreeRel: string | null; branch: string | null; vsMain: 'changed' | 'not_on_main'; modifiedAt: string; copies: number; writer: { id: string; label: string } | null }
/** GET /api/update/progress — the updater's status file plus its output tail (core update/progress.ts). */
export type UpdateStepName = 'pull' | 'install' | 'build' | 'tools' | 'restart' | 'rollover';
export interface UpdateProgress {
  state: 'idle' | 'running' | 'restarting' | 'failed' | 'done';
  step: UpdateStepName | null;
  steps: UpdateStepName[];
  skipped: UpdateStepName[];
  startedAt: string | null;
  stepStartedAt: string | null;
  error: string | null;
  version: string | null;
  finishedAt: string | null;
  log: string[];
  /** The daemon's plain label for each step (core update/progress.ts STEP_LABELS). Absent on an older daemon. */
  stepLabels?: Record<string, string>;
}
/** GET/POST /api/claude-auth — the daemon's headless Claude login (`claude setup-token`). */
/** The device-code sign-in of an added Codex account (core auth/codex-login.ts); `idle` when none runs. */
export interface CodexLoginSession { accountId: string; status: 'idle' | 'starting' | 'awaiting_user' | 'complete' | 'error'; url: string | null; code: string | null; error: string | null; createdAt: string | null }
export interface ClaudeLoginSession {
  id: string; status: 'starting' | 'awaiting_code' | 'exchanging' | 'complete' | 'error'; url: string | null; error: string | null; createdAt: string;
  /** The account that got the sign-in, once it is complete. Not the default: the card asks before the default changes. */
  account?: { id: string; label: string; isDefault: boolean };
  /** For the generic card: where the sign-in will land. `new`: a new Dispatch login, which has no claude.ai connectors. */
  landsIn?: { kind: 'new' | 'existing'; label: string };
}
/** One usage-limit window; `usedPercent` is null when the provider gave a reset time but no figure. */
/** The daemon's run-out estimate for a window (core limits/forecast.ts): the recent pace projected to 100%. */
export interface LimitForecast { runsOutAt: number | null; lastsUntilReset: boolean; basisHours: number }
export interface LimitWindow { usedPercent: number | null; resetsAt: number | null; forecast?: LimitForecast }
/** GET /api/usage-limits — the account's limit figures for a thread's provider, plus its pause. */
export interface ThreadUsageLimits {
  provider: string;
  supported: boolean;
  /** `windows` is keyed by the provider's limit type (`five_hour`, `seven_day`, `seven_day_overage_included`, ...). */
  snapshot: { asOf: number; plan?: string; windows: Record<string, LimitWindow> } | null;
  paused: { kind: 'session' | 'weekly' | 'usage'; resetsAt: number | null; capped: boolean } | null;
}

/** One provider in the usage gauge (#127): the current account's windows, percents as integers. */
/** Banked limit resets the account can spend (Codex's reset credits). */
export interface ResetCredit { id: string; expiresAt: number | null; title: string | null }
/** Soonest-expiring first; `available` can exceed the list (the backend caps it). */
export interface ResetCredits { available: number; nextExpiresAt: number | null; credits?: ResetCredit[] }
export interface UsageSummaryProvider {
  provider: string; plan?: string; asOf: number; windows: Record<string, LimitWindow>; resetCredits?: ResetCredits;
  /** The Dispatch account (multi-account spec 2026-11-06): `cli` for the CLI's own login. An older daemon sends none. */
  accountId?: string;
  /** The account's name, for the card and the ring. */
  label?: string;
  /** Extra usage this month in minor units (cents): spent, and the monthly cap when there is one (Claude). */
  spend?: { usedMinor: number; limitMinor: number | null; currency: string };
  /** A prepaid credit balance in the tool's own units (Codex). */
  creditBalance?: { balance: number; unlimited: boolean };
  /** Each model group with its own figure (Antigravity, 2026-12-08); `seven_day` is the group with the most used. An older daemon sends none. */
  groups?: UsageGroup[];
  /** The tool's default account (owner decision N42 B): the chip follows it. Its entry has no windows while it has no figures. An older daemon sends none. */
  isDefault?: boolean;
}
/** One model group of a tool that reports its limits by group (Antigravity): its window name (`weekly`), percent used, reset (ms or null). */
export interface UsageGroup { name: string; window: string; usedPercent: number; resetsAt: number | null }
/** Threads of one provider stopped on a limit, for the paused banner. */
export interface UsagePausedGroup {
  provider: string;
  /** The account the paused threads ran on (plan 2026-12-21). Null: no account (reddens no ring). Missing from an older daemon: the whole provider is paused. */
  accountId?: string | null;
  /** The account's name, as the summary names it. Null with no account. */
  label?: string | null;
  /** session | weekly | fable | opus | sonnet | usage */
  kind: string;
  earliestResetsAt: number | null;
  /** Paused and capped together; Chat's own park counts as one. */
  threads: number;
  capped: number;
  chat: boolean;
  firstTerminalId: string;
  firstSessionId: string | null;
  /** The earliest pause start. */
  episodeStartedAt: number;
  /** The newest pause start: this device's dismiss holds until a pause newer than it. Missing from an older daemon. */
  latestStartedAt?: number;
  /** When the limit stops holding the group back (latest reset; null while a reset was never read and the limit has not cleared, so the chip stays red). The chip is red only before it. Missing from an older daemon. */
  activeUntil?: number | null;
}
/** GET /api/usage-limits/summary and the `usage-limits` broadcast carry the same body. */
export interface UsageSummary {
  /** When the daemon built it (ms). Orders summaries only from a 3.12 to 3.17 daemon, which sends no `epoch`. Missing from an older daemon. */
  at?: number;
  /** The daemon instance that built it. A new one means the daemon restarted. Missing from an older daemon. */
  epoch?: string;
  /** Rises on every summary within one epoch. The store keeps the newest, so a slow GET never undoes a newer event. Missing from an older daemon. */
  rev?: number;
  warnPercent: number;
  /** The daemon-wide push switch. Missing from an older daemon. */
  pushOnWarn?: boolean;
  providers: UsageSummaryProvider[];
  paused: UsagePausedGroup[];
}
/** GET/PUT /api/settings/usage-limits: daemon-wide, every device sees the same values. */
export interface UsageLimitSettings { warnPercent: number; pushOnWarn: boolean; /** "Show message text in notifications" (4.22.0). Default true. */ notificationText: boolean; /** Any device gets an alert when Chat replies to a thread report. Absent in an older daemon's answer: on, and it cannot be changed. */ chatReportAlerts?: boolean }

/** The APNs key of the iPhone app (`GET /api/push/apns`): its ids only, never the key. */
export interface ApnsKeyInfo { configured: boolean; keyId?: string; teamId?: string; bundleId?: string }
/** "Send a test" (`POST /api/push/apns/test`): how many devices got it, and Apple's reason for each failure. */
export interface ApnsTestResult { sent: number; failed: { deviceId: string; reason: string }[] }


/** Accounts per harness (multi-account spec 2026-11-06). `cli` is the CLI's own login on the daemon's computer. */
export type { AccountProvider } from '../lib/accountProviders';
import type { AccountProvider } from '../lib/accountProviders';
/**
 * What a Claude account's sign-in can do for the usage figures (W1-H): `sign-in-needed` (a new sign-in
 * repairs it), `not-available` (it runs threads but may not read usage), `rate-limited` (the last
 * figures stay), `ok`. `lastOkAt`: when the usage read last worked (ms), or null.
 */
export type UsageAccessState = 'ok' | 'sign-in-needed' | 'not-available' | 'rate-limited';
export interface Account { id: string; label: string; email?: string; plan?: string; isCli: boolean; /** `saved`: a sign-in that Dispatch keeps; it has no claude.ai connectors. Absent on an older daemon. */ kind?: 'cli' | 'saved' | 'folder'; addedAt: string | null; signedIn?: boolean; threadCount?: number; usageAccess?: { state: UsageAccessState; lastOkAt: number | null } }
/** A thread pinned to an account (the delete notice lists them). */
export interface AccountThread { id: string; label: string; sessionId: string }
/**
 * Every account of each provider. `grok` and `agy` (spec 2026-12-08) are absent from an older daemon:
 * every control then shows nothing for them. `defaults` of an older daemon has only `claude` and `codex`.
 */
export interface AccountsView {
  claude: Account[]; codex: Account[]; grok?: Account[]; agy?: Account[];
  /** The default account of each provider. An older daemon sends `claude` and `codex` only. */
  defaults: Record<'claude' | 'codex', string> & Partial<Record<AccountProvider, string>>;
  /** A local daemon that can sign a Claude account in with a folder of its own, which keeps its claude.ai connectors (spec 2026-11-24). */
  claudeFullSignIn?: boolean;
  /** The providers that offer "Add account…". Absent from an older daemon: Claude and Codex. */
  addable?: AccountProvider[];
  /** The thread types whose Pretty threads run on the CLI login only. Absent from an older daemon: the harness table says. */
  prettyOnCliLogin?: string[];
}

/** Plugins (docs/superpowers/specs/2026-11-07-plugins-design.md): one row of GET /api/plugins. */
export interface PluginInstall { marketplace: string; version: string; sha256: string; installedAt: string; commit?: string }
export interface WorkerStats {
  state: 'running' | 'backoff' | 'stopped' | 'crashed';
  pid: number | null;
  restarts: number;
  startedAt: string | null;
  lastExit: { code: number | null; signal: string | null; at: string } | null;
  socket: string | null;
  queued: number;
}

/** Marketplaces, catalog, updates and skills (plugins slice 6; spec sections 7 and 8). */
export interface Marketplace { url: string; slug: string; name: string | null; description: string | null; trusted: boolean; addedAt: string; lastPulledAt: string | null; error: string | null }
export interface CatalogEntry { marketplace: string; kind: 'plugin' | 'skill'; id: string; name: string; version: string; description: string | null; dispatch?: string; sdk?: number; changelog: string | null; installed?: { version: string } }
export interface PluginUpdate { id: string; name: string; marketplace: string; from: string; to: string; changelog: string | null }
export interface MarketVersion { version: string; commit: string; date: string }
export interface SkillRow { id: string; name: string; version: string; description: string | null; harnesses: string[] | null; projects?: string[] | null; folder: string; install: { marketplace: string; version: string; commit: string; installedAt: string } | null; enabled: boolean; enabledHere?: boolean; text: string; error?: string }

export interface PluginRow {
  id: string;
  name: string;
  version: string;
  description?: string;
  author?: string;
  dispatch?: string;
  sdk?: number;
  web?: string;
  contributes?: { views?: { id: string; label: string; icon?: string }[]; settings?: { id: string; label: string }[]; menus?: { thread?: string[]; project?: string[] }; slots?: string[]; tools?: string[] };
  permissions?: string[];
  enabled: boolean;
  /** The newest mtime in the folder: the bundle's cache-busting version. */
  stamp: number;
  /** Set when the folder is not a loadable plugin. */
  error?: string;
  /** The marketplace install record; null for a local plugin. */
  install: PluginInstall | null;
  /** True while the plugin holds a live key (enabled and not broken). */
  keyed?: boolean;
  /** Served from the Dispatch checkout: updates with Dispatch, cannot be removed. */
  bundled?: boolean;
  /** A local folder with this id hides a bundled plugin of the same id. */
  shadowsBundled?: boolean;
  hooks?: { runs: number; failures: number; dropped: number };
  /** Model calls in the last `days` days (coach spec section 4.5); `costUsd` sums the known costs. */
  assist?: { calls: number; failed?: number; inputTokens: number; outputTokens: number; costUsd?: number; days?: number };
  /** The worker the manifest declares, and its live state while a supervisor runs (plugins slice 5). */
  worker?: { command: string; args: string[]; env: Record<string, string>; jobs: { id: string; cron: string }[] };
  workerStats?: WorkerStats;
  /** An installed plugin's update state (spec 7.2). */
  update?: { to: string; changelog: string | null };
  pinned?: string;
  autoUpdate?: boolean;
  marketplaceGone?: boolean;
}

/** A plugin's stored document (spec section 5); `writer` is set when a thread key wrote it. */
export interface PluginDocWriter { terminalId: string; sessionId: string; label: string | null }
export interface PluginDocMeta { key: string; writer: PluginDocWriter | null; updatedAt: string; bytes: number }
export interface PluginDoc extends PluginDocMeta { value: unknown }

/**
 * GET /api/terminals/:id/diagnostics (W2-G): what the daemon recorded about a thread and why the
 * thread is in its state. The fields after `events` are absent on a daemon older than W2-G.
 * Metadata only: no message body, no question text.
 */
export interface ThreadDiagnostics {
  lifecycle: Record<string, unknown> | null;
  captureFailure: { event_type: string; observed_at: string; occurrences: number; reason: string } | null;
  /** Newest first, at most 200. */
  events: { event_type: string; generation: string | null; turn_id: string | null; observed_at: string; status: string | null; disposition: string }[];
  status?: 'queued' | 'starting' | 'working' | 'needs_input' | 'idle' | 'done' | 'error' | 'scheduled';
  transport?: 'structured' | 'pty';
  turnOpen?: boolean | null;
  /** Null when the daemon could not read the process state. */
  process?: { alive: boolean; transport: 'structured' | 'pty' } | null;
  stall?: { stalledSince: string; lastFrameAt: string | null } | null;
  park?: { state: 'parked' | 'woken' | 'capped'; provider: string; kind: string; resetsAt: number | null; wakeAt: number; attempts: number; parkedAt: number; movedAt?: number } | null;
  pendingQuestion?: { source: 'live' | 'saved'; toolName: string | null; question: boolean; createdAt: string | null } | null;
  /** The last 20 rows of the delivery outbox to and from the thread. `direction` is seen from this thread. */
  deliveries?: { id: number; direction: 'to' | 'from'; peerId: string | null; peerLabel: string | null; kind: string; state: 'pending' | 'delivered' | 'dropped'; attempts: number; lastError: string | null; createdAt: string | null; deliveredAt: string | null }[];
  explanation?: { rule: string; headline: string; since: string | null; reasons: string[]; nextSteps: { label: string; action: 'reset-status' | 'restart' | 'open-usage' | 'none' }[] } | null;
}

/**
 * The status of one thread as the daemon last committed it (W3-C, one status authority): the
 * `system/status` frame of the structured socket and the answer of GET /api/terminals/:id/status.
 * `(generation, sequence)` orders the snapshots; a lower one than the last one seen is ignored.
 */
export interface StatusSnapshot {
  status: 'queued' | 'starting' | 'working' | 'needs_input' | 'idle' | 'done' | 'error' | 'scheduled';
  /** True while a turn is in flight. The chat shows "Working" from this. */
  turnOpen: boolean;
  generation: number;
  sequence: number;
  at: string;
  activity: string | null;
}

/**
 * One finished item of a thread in the daemon's message journal (W3-D). `payload` is the
 * Claude-shaped event of the item: the client folds it the way it folds a socket event.
 * `seq` is the journal sequence (per thread, never a repeat). It is not the status sequence.
 */
export interface JournalItem {
  seq: number;
  /** `context`: a user-role item the harness wrote by itself (its payload has `isMeta: true`): never the person's message. */
  kind: 'user' | 'assistant' | 'tool' | 'result' | 'notice' | 'context';
  at: string;
  payload: unknown;
  truncated?: true;
}

/** GET /api/terminals/:id/journal. `firstSeq`: the oldest sequence the journal has; older history is the transcript route's. */
/**
 * One subagent of a thread (core structured/shared/subagents.ts SubagentInfo, capability `subagents-v1`).
 * The same shape for every harness: a view reads `can` and the list's `support`, never `harness`.
 */
export interface ThreadSubagent {
  id: string;
  parentId: string | null;
  harness: string;
  title: string;
  kind?: string;
  prompt?: string;
  model?: string;
  state: 'starting' | 'working' | 'needs_input' | 'failed' | 'stopped' | 'done' | 'lost';
  /** Epoch ms. */
  startedAt?: number;
  endedAt?: number;
  tokens?: number;
  steps?: number;
  result?: string;
  error?: string;
  /** What a view may offer for it now (the harness adapter's flags). Absent on an older daemon: nothing. */
  can?: { stop: boolean; message: boolean };
}
/** GET /api/terminals/:id/agents. `support` is absent on an older daemon. */
export interface ThreadSubagentList {
  agents: ThreadSubagent[];
  live: boolean;
  running: number;
  support?: { subagents: boolean; stop: boolean; message: 'via-parent' | false };
}
/** GET /api/terminals/:id/agents/:agentId/journal: its journal items, or its harness history when the journal has none. */
export interface ThreadSubagentJournal extends JournalPage { agent: ThreadSubagent; history?: unknown[] }

export interface JournalPage {
  items: JournalItem[];
  firstSeq: number;
  lastSeq: number;
  hasMore: boolean;
}

/**
 * The first frame of a structured socket that replays from the journal (`?journal=1`).
 * `reset: true`: the newest window, it replaces the view. `reset: false`: the items after the
 * cursor the client sent (`?after=seq`); the view stays and they are added.
 */
export interface JournalFrame extends JournalPage {
  type: 'journal';
  reset: boolean;
  after: number | null;
}

// ── Diff review and thread worktrees (W3-G) ─────────────────────────────────────────────────────────────
export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'untracked' | 'renamed';
export interface DiffFile {
  path: string;
  status: DiffFileStatus;
  additions: number;
  deletions: number;
  /** Unified diff text, from the first `@@` on. Absent for a binary file or when the patch was left out. */
  patch?: string;
  oldPath?: string;
  /** The whole change is in the git index (Approve was used). */
  staged: boolean;
  binary?: boolean;
  patchCut?: boolean;
  patchOmitted?: 'large' | 'secret' | 'directory';
}
export interface ThreadDiff {
  files: DiffFile[];
  truncated: boolean;
  /** Other live threads use this directory: the changes can come from more than one thread. */
  shared: boolean;
  repo: boolean;
  branch: string | null;
  workDir: string;
}
export interface DiscardResult {
  /** `backup` is a git object id: `git cat-file -p <id>` prints the content from before the discard. */
  discarded: { path: string; backup?: string }[];
  errors: { path: string; error: string }[];
}
export interface ThreadWorktree { path: string; branch: string }
export interface ThreadWorktreeState extends ThreadWorktree { dirty: boolean; inUse: boolean }

// Usage analytics (GET /api/analytics/usage). The payload type lives in core, in a file with no
// imports, so the daemon and the client share one definition.
export type {
  UsageCostRow, UsageCoverageRow, UsageOutcomes, UsageTurnLength, UsageView,
} from '../../../core/src/analytics/usage-view-types';

// Threads analytics (GET /api/analytics/threads and /api/analytics/threads/:terminalId). The payload
// types live in core, in a file with no imports, as the Overview types do.
export type {
  ThreadAnalytics, ThreadMark, ThreadMarkOutcome, ThreadRow, ThreadsAnalytics, ThreadsSort, ThreadsTiles,
} from '../../../core/src/analytics/threads-types';
// ── Memory (docs/superpowers/specs/2026-11-17-memory-design.md) ─────────────────────────────────────
/** 'you' or 'project:<session id>'. */
export type MemoryScopeKey = string;
export interface MemoryScopeInfo { scope: MemoryScopeKey; label: string; projectId: string | null; pages: number; newNotes: number; remembered: boolean; archived: boolean }
export interface MemoryPageSummary {
  id: number; scope: MemoryScopeKey; slug: string; description: string; pinned: boolean; status: 'active' | 'retired' | 'deleted';
  createdAt: string; updatedAt: string; updatedBy: 'user' | 'import'; verifiedAt: string | null; readCount: number; lastReadAt: string | null; sha: string; bytes: number;
}
export type MemoryPage = Omit<MemoryPageSummary, 'bytes'> & { body: string };
export interface MemoryNote {
  id: number; scope: MemoryScopeKey; text: string; aboutSlug: string | null; origin: 'thread' | 'user' | 'analyzer' | 'import';
  terminalId: string | null; harness: string | null; askedByUser: boolean; externalContext: boolean; sourceRef: string | null;
  createdAt: string; status: 'new' | 'used' | 'deleted';
  /** The log events the note rests on. */
  cites?: { thread: string; from: number; to: number }[];
}
export interface MemoryVersion { id: number; pageId: number; body: string; description: string; status: string; op: string; actor: string; at: string }
export interface MemorySearchHit { kind: 'page' | 'note' | 'entry'; id: number; scope: MemoryScopeKey; slug: string | null; snippet: string; source: string }
/** One event of a project's event log (memory decision 9): words, a tool call, or a tool result. `ord` is its number in the thread. */
export type MemoryLogKind = 'user' | 'assistant' | 'tool_call' | 'tool_result';
export interface MemoryLogHit {
  project: string; seq: number; thread: string; threadName: string; ord: number; kind: MemoryLogKind; tool: string | null; at: string | null; snippet: string;
  /** The project's name (memory redesign, 2026-12-10: every hit carries it). */
  projectName: string;
}
/** GET /api/memory/log/projects: one project that has a log (the Memory browser). */
export interface MemoryLogProject {
  id: string; name: string; threads: number; events: number; since: string | null; last: string | null; remembered: boolean;
  /** The size readout: bytes on disk (Chat: the bytes of its text, kept once in Chat's own table), the oldest event, the share of the text that is tool results (0..1). */
  bytes: number; oldest: string | null; toolResultShare: number;
  /** Chat's own conversation, which memory reads in place (the Chat scope). It has no log file of its own to forget. */
  chat?: true;
}
/** One thread of a log: a snapshot, so the name stays when the thread is deleted. */
export interface MemoryLogThread {
  id: string; name: string; harness: string; createdAt: string | null; firstAt: string | null; lastAt: string | null; events: number;
  /** A subagent's thread: the thread that ran it and the id of the tool call that started it. */
  parent?: { thread: string; call: string | null };
}
/** One event of the log, verbatim (core memory/event-log.ts LogEvent). */
export interface MemoryLogEvent {
  seq: number; thread: string; ord: number; kind: MemoryLogKind; tool: string | null; callId: string | null; error: boolean; cut: number; text: string; ref: string | null; at: string | null;
  /** A tool call that started a subagent: the log thread (same project) that holds the subagent's turns. */
  subagent?: string;
}
export interface MemoryLogRead { project: { id: string; name: string }; thread: MemoryLogThread; events: MemoryLogEvent[]; truncated: boolean; next: number | null; last: number }
export interface MemorySettings {
  enabled: boolean; paused: boolean; blockChars: number; projectsOff: string[]; providers?: Record<string, boolean>; available: boolean;
  /** In-page Ask (2026-12-10): the Claude account it runs on (null: the default Claude account) and its model (null: the default, 'sonnet'). An older daemon sends neither. */
  askAccountId?: string | null;
  askModel?: string | null;
}
/** GET /api/memory/log/recent: one stored thread of any project (or Chat), newest first. */
export type MemoryRecentThread = MemoryLogThread & { project: { id: string; name: string; chat?: boolean } };
/** GET /api/memory/retrievals: one call of a memory read tool by a thread, and what it got. */
export interface MemoryRetrieval {
  id: number; at: string; tool: string; query: string | null; resultCount: number;
  thread: { terminalId: string | null; name: string | null; projectId: string | null; projectName: string | null };
  refs: Array<{ project: string; projectName: string | null; thread: string; threadName: string | null; from: number; to: number }>;
}
export interface MemoryRetrievals { items: MemoryRetrieval[]; week: { lookups: number; threads: number; empty: number } }
/** POST /api/memory/ask: one numbered source of the answer; the answer cites it as `[n]`. */
export interface MemoryAskSource { n: number; project: string; projectName: string; thread: string; threadName: string; from: number; to: number; quote: string }
export interface MemoryAskResult { answer: string; sources: MemoryAskSource[]; model: string; accountId: string | null; ms: number }
export interface MemoryAskBody { q: string; project?: string | null; thread?: { project: string; thread: string } | null }
export type MemoryProviderId = 'dispatch' | 'claude' | 'codex' | 'grok' | 'opencode';
export interface MemoryProviderInfo {
  id: MemoryProviderId; label: string; reading: boolean; entries: number;
  status: { native: boolean; state: 'on' | 'off' | 'not-supported' | 'not-installed'; location: string | null };
  capabilities: { scopes: ('you' | 'project')[]; write: 'none' | 'memory' | 'instructions'; delete: boolean; loadedByHarness: boolean };
}
/** A harness memory entry, mirrored by Dispatch (the harness file is the truth). */
export interface MemoryEntry { id: number; provider: string; scope: MemoryScopeKey; rel: string; sha: string; mtimeMs: number; title: string; description: string; text: string; writable: boolean; syncedAt: string }
