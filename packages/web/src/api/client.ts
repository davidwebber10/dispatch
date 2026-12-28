import { isBoxDownAnswer, leaveFor, noteBoxDown, routerConflictTarget } from '../lib/boxRestart';
import type { harnessCapabilities } from '../../../core/src/providers/capabilities';
import { apiPath, BASE } from '../lib/basePath';
import type { AccountsView, AccountThread, AccountProvider, ClaudeLoginSession as ClaudeLoginSessionT, CodexLoginSession, PluginRow, PluginDoc, PluginDocMeta, WorkerStats, Marketplace, CatalogEntry, PluginUpdate, MarketVersion, SkillRow, QuestionRule } from './types';
import { reloadForSignIn } from '../lib/signInReload';
import type { Session, Terminal, Provider, FileEntry, GitStatus, AuthRequest, SessionStats, InboxUpload, AgentSchedule, AgentRun, CreateScheduleInput, RunStep, AgentOverview, DopplerStatus, DopplerTokenScope, DopplerSecret, DopplerProject, DopplerConfig, Conversation, SearchMatch, SetupState, ProviderStatus, TailscaleStatus, HarnessSettingsResponse, CcRecentSession, CodexRecentSession, Integration, AddIntegrationInput, IntegrationsExport, IntegrationAuth, IntegrationStatus, ToolsResponse, PendingPermission, UpdateState, ProviderName, InstallResult, InstallProgress, CliSignInSession, AnalyticsRange, AnalyticsMetric, AnalyticsGroupBy, AnalyticsDimension, AnalyticsSummary, AnalyticsPoint, AnalyticsTopRow, AnalyticsRecords, AnalyticsTracking, ControlPlaneAnalytics, OverviewAnalytics, OpencodeModel, OpencodeCatalogEntry, LedgerCard, LedgerSource } from './types';
import type { SpinnerVerbs, SpinnerSet, ChatSettings, ThreadDiagnostics } from './types';
import type { ThreadDiff, DiscardResult, ThreadWorktree, ThreadWorktreeState } from './types';
import { accountDisplayLabel } from '../lib/hostCopy';
import type { MemoryScopeInfo, MemoryPageSummary, MemoryPage, MemoryNote, MemoryVersion, MemorySearchHit, MemoryLogHit, MemoryLogProject, MemoryLogThread, MemoryLogRead, MemorySettings, MemoryRecentThread, MemoryRetrievals, MemoryAskBody, MemoryAskResult, MemoryProviderInfo, MemoryEntry } from './types';
import type { EndlessPage, EndlessState, EndlessSignedOutEntry, EndlessSearchHit, EndlessView, EndlessProject, EndlessProjectsResponse, EndlessImage, EndlessFile, EndlessSendOptions, EndlessDocCopy, EndlessDocRow, ClaudeLoginSession, UpdateProgress, ThreadUsageLimits, UsageSummary, UsageLimitSettings, ApnsKeyInfo, ApnsTestResult } from './types';
import { ACCOUNT_PROVIDERS } from '../lib/accountProviders';

/**
 * A content block for a structured `user` turn (mirrors the daemon's wire shape). A
 * turn is still allowed to be a plain string everywhere; a block array additionally
 * lets it carry a REAL image (base64 inline, so the model SEES it) alongside text.
 */
export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

export interface ResumeAdvice {
  ageMinutes: number;
  contextTokens: number;
  shouldPrompt: boolean;
}

/** A failed API call. `status` lets a caller tell "that is gone" (404) from a real failure. */
export interface DeviceInfo {
  id: string;
  name: string;
  /** code or QR code, the access token, or 'earlier': signed in before the device list existed. */
  signedInVia: 'code' | 'token' | 'earlier';
  createdAt: number;
  lastSeenAt: number;
  lastAddress: string | null;
  addressKind: 'direct' | 'local' | 'gateway' | 'forwarded' | null;
  /** The browser asking is this device. */
  current: boolean;
}
export interface DeviceList {
  devices: DeviceInfo[];
  /** Null when this browser is not a listed device (it is on the computer itself, or on the owner's Tailscale). */
  currentDeviceId: string | null;
  /** True until the owner ends sign-ins made before the device list existed. */
  legacyOpen: boolean;
}

export interface PushSubscriptionInfo {
  deviceId: string;
  /** Browser and system, from the user agent when it subscribed. */
  label: string;
  /** The push service host only (for example web.push.apple.com), never the full address. */
  host: string;
  createdAt: string;
  lastSentAt: string | null;
}

/** Settings > Devices & access > Tailscale: off, https through `tailscale serve` only, or every tailnet address. */
export type TailscaleMode = 'off' | 'serve' | 'direct';
export interface TailscaleAccessState {
  mode: TailscaleMode; mayWiden: boolean; running: boolean;
  /** tailscaled uses userspace networking: a tailnet peer reaches Dispatch over loopback. Absent on an older daemon. */
  userspace?: boolean;
  /** Allowed hosts that are this computer's tailnet names: they let in every switch position. */
  allowedTailnetHosts?: string[];
}

export class ApiError extends Error {
  /**
   * `code`: the server's machine-readable `{ code }`, when its answer had one. `serverMessage`: the server's
   * `{ message }` for a person, when its answer had one.
   */
  constructor(message: string, readonly status: number, readonly code?: string, readonly serverMessage?: string) { super(message); }
}

export interface DictationSettings { provider?: string; model?: string; secretName?: string; /** Missing means on. */ cleanFillers?: boolean; saved: boolean }
export interface CoordinatorSettings { name?: string; saved: boolean }
/** Tool calls in the Pretty views: the Settings default (missing = hidden) and each thread's own choice. */
export type ToolCallsMode = 'hidden' | 'shown';
export interface ToolCallSettings { default?: ToolCallsMode; threads?: Record<string, ToolCallsMode>; saved: boolean }

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiPath(path), {
    method: init?.method ?? 'GET',
    headers: init?.body || init?.headers ? { ...(init?.body ? { 'Content-Type': 'application/json' } : {}), ...(init?.headers as Record<string, string> | undefined) } : undefined,
    body: init?.body,
    // Only a caller that passes a signal gets one (the Tailscale switch's time limit); every other call is unchanged.
    ...(init?.signal ? { signal: init.signal } : {}),
  });
  // A hosted box restarting: the router's 503/redirect/launcher page is not data and not an error
  // to show. Quietly reconnect (lib/boxRestart.ts); the caller gets a 503 it can treat as "later".
  // Only under a base path (a hosted box): a local daemon at the origin root keeps its old behaviour.
  // The router's 409 (the box needs an update, or it moved to a new address): never data. Leave once.
  const conflict = BASE && res.status === 409 ? await routerConflictTarget(res) : null;
  if (conflict) {
    leaveFor(conflict);
    throw new ApiError(`${init?.method ?? 'GET'} ${path}: Reconnecting…`, 503);
  }
  if (BASE && (!res.ok || res.redirected || /text\/html/i.test(res.headers?.get?.('content-type') ?? '')) && await isBoxDownAnswer(res)) {
    noteBoxDown();
    throw new ApiError(`${init?.method ?? 'GET'} ${path}: Reconnecting…`, 503);
  }
  if (!res.ok) {
    // Carry the server's { error } text when there is one: a bare "failed: 404" cannot tell
    // a deleted file from a directory or a refused path.
    let detail = '';
    let code: string | undefined;
    let serverMessage: string | undefined;
    try {
      const b = await res.json();
      if (typeof b?.error === 'string') detail = b.error;
      if (typeof b?.code === 'string') code = b.code;
      if (typeof b?.message === 'string') serverMessage = b.message;
    } catch { /* not JSON */ }
    if (res.status === 401 && detail === 'auth_required') reloadForSignIn();
    throw new ApiError(`${init?.method ?? 'GET'} ${path} failed: ${res.status}${detail ? ` — ${detail}` : ''}`, res.status, code, serverMessage);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** The one request helper, for a view that loads on demand and keeps its own calls (voice mode: api/voice.ts). */
export { req as apiRequest };

const body = (data: unknown) => JSON.stringify(data);

/** A flag of the daemon's stall watchdog: a working thread that sent no output since `stalledSince` (epoch ms). */
export interface StallState { terminalId: string; stalledSince: number; lastFrameAt: number | null }

/** A UUID for an `Idempotency-Key`. `crypto.randomUUID` does not exist on a plain-http origin, so there is a fallback. */
function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * POST a message with an `Idempotency-Key` (a UUID for this send). When the network fails before an
 * answer arrives, the request is sent once more with the SAME key: if the daemon did get the first
 * copy, it answers `{ duplicate: true }` and delivers nothing again. An answer from the daemon,
 * also an error answer, is final: only a network error is tried again.
 */
async function postOnce(path: string, payload: unknown): Promise<void> {
  const init: RequestInit = { method: 'POST', body: body(payload), headers: { 'Idempotency-Key': newIdempotencyKey() } };
  try {
    await req<unknown>(path, init);
  } catch (err) {
    if (err instanceof ApiError) throw err;
    await req<unknown>(path, init);
  }
}

export interface PluginImportResult { docs: number; files: number; settings: boolean }
/** A plugin's model call (coach spec section 7.1): the harness and the model are optional. */
export type PluginAssistHarness = 'claude' | 'codex' | 'openrouter';
export interface PluginAssistRequest {
  system?: string;
  messages: { role: 'user' | 'assistant'; content: string }[];
  maxTokens?: number;
  /** One harness only (no fallback); `auto` = the account with the most room; absent = Claude, then OpenRouter. */
  harness?: PluginAssistHarness | 'auto';
  /** A model id for that harness (no spaces, at most 120 characters). */
  model?: string;
  /** The account a CLI harness signs in as (Settings → Accounts). */
  accountId?: string;
}
export interface PluginAssistShare { usedPercent: number; pluginPercent: number; pluginTokens: number; accountTokens: number; resetsAt: string | null }
export interface PluginAssistUsage {
  calls: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  byModel: { model: string; harness: string; calls: number; inputTokens: number; outputTokens: number }[];
}
export interface PluginAssistResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheCreateTokens?: number };
  ms: number;
  model: string;
  harness?: PluginAssistHarness;
  accountId?: string | null;
  costUsd?: number | null;
}

/** A picked file's text. FileReader, not File.text(): older Safari and jsdom do not have the latter. */
export function readFileText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result ?? ''));
    r.onerror = () => reject(r.error ?? new Error('Could not read the file.'));
    r.readAsText(file);
  });
}

/** Save a blob as a file through a temporary link. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * A catalog harness plus what this daemon can actually do with it — the daemon's
 * `GET /api/setup/harnesses` shape, taken straight from `core/src/providers/capabilities.ts`
 * (type-only, so it can never drift from the server). `coordinator` marks a harness that may run
 * as the Overseer COORDINATOR itself, not just a worker — today only `claude-code` and `codex`.
 */
export type HarnessCapability = ReturnType<typeof harnessCapabilities>[number];

type QueryParams =
  | AnalyticsRange
  | (AnalyticsRange & { metric: AnalyticsMetric; groupBy: AnalyticsGroupBy })
  | (AnalyticsRange & { dimension: AnalyticsDimension });

/** Build a query string from defined values only — an absent filter must not become "undefined". */
const qs = (o: QueryParams): string => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

/** A saved Endless Chat image (`EndlessMessage.media` holds file names). */
export const endlessMediaUrl = (name: string): string => apiPath(`/api/endless/media/${encodeURIComponent(name)}`);
/** Settings > Inbox (GET/PUT /api/settings/inbox). Off by default; the period is 30 days until changed. */
export interface InboxSettings { autoDelete: { enabled: boolean; days: number; includeUnread: boolean }; periods: number[] }

export const api = {
  // Endless Chat (spec 2026-10-13).
  endlessMessages: (p: { before?: number; around?: number; limit?: number; project?: string | null } = {}) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) if (v !== undefined && v !== null && v !== '') q.set(k, String(v));
    const s = q.toString();
    return req<EndlessPage>(`/api/endless/messages${s ? `?${s}` : ''}`);
  },
  endlessSend: (text: string, project: string | null, images: EndlessImage[] = [], files: EndlessFile[] = [], opts: EndlessSendOptions = {}) =>
    req<{ ok: true }>('/api/endless/send', { method: 'POST', body: body({ text, project, images, files, ...(opts.purpose ? { purpose: opts.purpose } : {}) }) }),
  endlessRetry: () => req<{ ok: true }>('/api/endless/retry', { method: 'POST' }),
  endlessStop: () => req<{ ok: true }>('/api/endless/stop', { method: 'POST' }),
  claudeAuthStatus: () => req<{ authenticated: boolean; session: ClaudeLoginSession | null; method?: 'claude-auth-login'; account?: { email: string | null; plan: string | null; orgName: string | null } | null }>('/api/claude-auth'),
  claudeLoginStart: () => req<ClaudeLoginSession>('/api/claude-auth/login', { method: 'POST' }),
  /** End the sign-in that waits for a code (the person chose another way). */
  claudeLoginCancel: () => req<void>('/api/claude-auth/login/cancel', { method: 'POST' }),
  /** `id`: the attempt the screen shows, so a code from a stale screen reaches no other sign-in. */
  claudeLoginCode: (code: string, id?: string) => req<ClaudeLoginSession>('/api/claude-auth/login/code', { method: 'POST', body: body({ code, ...(id ? { id } : {}) }) }),
  endlessState: () => req<EndlessState>('/api/endless/state'),
  /** Answer a server's question in Chat (core routes/endless.ts). 404: the question is gone, or the values do not fit the form. */
  endlessAnswerQuestion: (payload: { requestId: string; decision: 'allow' | 'deny'; always?: boolean; content?: Record<string, unknown> }) =>
    req<void>('/api/endless/question', { method: 'POST', body: body(payload) }),
  /** The "Always allow" rules of server questions (Settings). */
  serverQuestionRules: () => req<{ rules: QuestionRule[] }>('/api/settings/server-questions'),
  removeServerQuestionRule: (id: string) => req<void>(`/api/settings/server-questions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** Chat's sign-in pill: a sign-in flow of the page finished for this account. */
  endlessSignedOutSignedIn: (provider: 'claude' | 'codex', accountId: string) =>
    req<{ signedOut: EndlessSignedOutEntry[] }>('/api/endless/signed-out/signed-in', { method: 'POST', body: body({ provider, accountId }) }),
  /** Chat's sign-in pill: the X (until the next failure). */
  endlessSignedOutDismiss: (provider: 'claude' | 'codex', accountId: string) =>
    req<{ signedOut: EndlessSignedOutEntry[] }>('/api/endless/signed-out/dismiss', { method: 'POST', body: body({ provider, accountId }) }),
  endlessSearch: (q: string, project: string | null) =>
    req<{ results: EndlessSearchHit[] }>(`/api/endless/search?q=${encodeURIComponent(q)}${project ? `&project=${encodeURIComponent(project)}` : ''}`),
  endlessView: () => req<EndlessView>('/api/endless/view'),
  endlessProjects: () => req<EndlessProjectsResponse | EndlessProject[]>('/api/endless/projects'),
  endlessInstructions: () => req<{ text: string }>('/api/endless/instructions'),
  /** One doc copy. Throws `GET … failed: 403` (outside the project), `404` (not found), `413` (over 2 MB), `400` (unknown project). */
  endlessDoc: (project: string, path: string, branch: string | null, worktree?: string | null) => {
    const q = new URLSearchParams({ project, path });
    if (branch) q.set('branch', branch);
    if (worktree) q.set('worktree', worktree);
    return req<EndlessDocCopy>(`/api/endless/doc?${q.toString()}`);
  },
  endlessDocs: (project: string) => req<{ rows: EndlessDocRow[]; total: number }>(`/api/endless/docs?project=${encodeURIComponent(project)}`),
  endlessDocCounts: (projects: string[]) =>
    req<{ counts: Record<string, number> }>(`/api/endless/docs/counts?projects=${projects.map(encodeURIComponent).join(',')}`),
  setEndlessInstructions: (text: string) => req<{ ok: true }>('/api/endless/instructions', { method: 'PUT', body: body({ text }) }),
  listServers: () => req<{ label: string; origin: string }[]>('/api/servers'),
  addServer: (label: string, origin: string) => req<{ label: string; origin: string }[]>('/api/servers', { method: 'POST', body: body({ label, origin }) }),
  removeServer: (origin: string) => req<{ label: string; origin: string }[]>(`/api/servers?origin=${encodeURIComponent(origin)}`, { method: 'DELETE' }),
  listSessions: () => req<Session[]>('/api/sessions'),
  getSession: (id: string) => req<Session>(`/api/sessions/${id}`),
  // workingDir is optional for a hosted workspace: the daemon makes ~/projects/<name> (the hosted branch).
  createSession: (input: { provider: string; name?: string; workingDir?: string; prompt?: string }) =>
    req<Session>('/api/sessions', { method: 'POST', body: body(input) }),
  updateSession: (id: string, fields: { name?: string; notes?: string }) =>
    req<Session>(`/api/sessions/${id}`, { method: 'PATCH', body: body(fields) }),
  archiveSession: (id: string) => req<void>(`/api/sessions/${id}`, { method: 'DELETE' }),
  reorderSessions: (order: string[]) => req<void>('/api/sessions/reorder', { method: 'POST', body: body({ order }) }),

  listTerminals: (sessionId: string) => req<Terminal[]>(`/api/sessions/${sessionId}/terminals`),
  listArchivedTerminals: (sessionId: string) => req<Terminal[]>(`/api/sessions/${sessionId}/terminals/archived`),
  /** The project's pinned decision card (read-only; loading it is never a recap). */
  getLedgerCard: (sessionId: string) => req<LedgerCard>(`/api/sessions/${sessionId}/ledger/card`),
  /** The plan section a ledger item comes from, its file's outline, or only its path (read-only). `heading`: a click in the outline. */
  getLedgerSource: (sessionId: string, seq: number, heading: string | undefined) =>
    req<LedgerSource>(`/api/sessions/${sessionId}/ledger/N${seq}/source${heading ? `?heading=${encodeURIComponent(heading)}` : ''}`),
  createTerminal: (sessionId: string, input: { type: string; label?: string; workingDir?: string; externalId?: string; config?: Record<string, unknown>; handoffFrom?: string }) =>
    req<Terminal>(`/api/sessions/${sessionId}/terminals`, { method: 'POST', body: body(input) }),
  recentCcSessions: (sessionId: string) => req<CcRecentSession[]>(`/api/sessions/${sessionId}/cc-recent`),
  recentCodexSessions: (sessionId: string) => req<CodexRecentSession[]>(`/api/sessions/${sessionId}/codex-recent`),
  branchTerminal: (terminalId: string) => req<Terminal>(`/api/terminals/${terminalId}/branch`, { method: 'POST' }),
  /** "Hand off to": a new thread on another harness, seeded with a budgeted replay of this one's history. */
  handoffTerminal: (terminalId: string, type: string) =>
    req<Terminal & { handoff?: { included: number; omitted: number; estTokens: number } }>(`/api/terminals/${terminalId}/handoff`, { method: 'POST', body: body({ type }) }),
  getTerminal: (id: string) => req<Terminal>(`/api/terminals/${id}`),
  getUsageLimits: (terminalId: string) => req<ThreadUsageLimits>(`/api/usage-limits?terminalId=${encodeURIComponent(terminalId)}`),
  getUsageSummary: () => req<UsageSummary>('/api/usage-limits/summary'),
  /** The Refresh button (2026-11-09): the daemon reads every account now and answers the new summary. With a harness (a terminal type), only that harness's accounts. */
  refreshUsage: (harness?: string) => req<UsageSummary & { partial?: boolean }>('/api/usage-limits/refresh', { method: 'POST', ...(harness ? { body: body({ harness }) } : {}) }),
  getUsageLimitSettings: () => req<UsageLimitSettings>('/api/settings/usage-limits'),
  setUsageLimitSettings: (patch: Partial<UsageLimitSettings>) => req<UsageLimitSettings>('/api/settings/usage-limits', { method: 'PUT', body: body(patch) }),
  getConversation: (id: string, params: { since?: number; before?: number; beforeUuid?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.since != null) q.set('since', String(params.since));
    if (params.before != null) q.set('before', String(params.before));
    if (params.beforeUuid != null) q.set('beforeUuid', params.beforeUuid);
    if (params.limit != null) q.set('limit', String(params.limit));
    const qs = q.toString();
    return req<Conversation>(`/api/terminals/${id}/conversation${qs ? `?${qs}` : ''}`);
  },
  searchConversation: (id: string, q: string) => req<{ matches: SearchMatch[] }>(`/api/terminals/${id}/conversation/search?q=${encodeURIComponent(q)}`),
  sendInput: (id: string, data: string) => req<void>(`/api/terminals/${id}/input`, { method: 'POST', body: body({ data }) }),
  // Progressive scrollback: the ring's true byte count, so a client that attached with a
  // trimmed replay (mobile) can tell whether older history exists and is worth rebuilding for.
  getScrollbackSize: (id: string) =>
    req<{ totalBytes: number }>(`/api/terminals/${id}/scrollback`).then((r) => r.totalBytes),
  // A plain string keeps the original `{ text }` wire (byte-identical); a block array
  // is sent as `{ content }` so an attached image travels as a real content block.
  // `source: 'user'` tags this as a direct human send (the single chokepoint every
  // composer funnels through), distinct from the coordinator's own agency-mcp sends.
  getHarnessCapabilities: () => req<HarnessCapability[]>('/api/setup/harnesses'),
  // `canned: true` marks fixed text a card click sent (the need-card acknowledgement): the
  // daemon logs it as 'canned', so it can never count as the user's own words in the ledger.
  sendStructuredMessage: (id: string, content: string | ContentBlock[], opts?: { canned?: boolean }) =>
    postOnce(`/api/terminals/${id}/message`, { ...(typeof content === 'string' ? { text: content } : { content }), source: 'user', ...(opts?.canned ? { canned: true } : {}) }),
  // The stall watchdog's flags: read once after the events socket connects; changes then come as `terminal:stall` events.
  listStalls: () => req<StallState[]>('/api/terminals/stalls'),
  // The membrane: the gated tool/question a structured AGENT thread is blocked on (or null).
  getPermission: (terminalId: string) => req<PendingPermission | null>(`/api/terminals/${terminalId}/permission`),
  // Resolve it: allow (optionally with an AskUserQuestion answers map) or deny (with a message).
  // A chat reply to a pending question denies with `reply` (+ `imageCount` images sent next as
  // their own turn) and needs the requestId: 404 = that question is gone, 409 = this harness
  // can't take a reply. `canned` denies with a card's fixed Discuss or Dismiss text.
  answerPermission: (terminalId: string, payload: {
    requestId?: string; decision: 'allow' | 'deny'; answers?: Record<string, string>; message?: string;
    reply?: string; imageCount?: number; canned?: 'discuss' | 'dismiss';
    /** A server's question: "Always allow" (with allow), or a form's values. */
    always?: boolean; content?: Record<string, unknown>;
  }) =>
    req<void>(`/api/terminals/${terminalId}/permission`, { method: 'POST', body: body(payload) }),
  // Approvals of a chat thread (core os/approvals-routes.ts): auto / ask / smart, the blocked-action cards.
  getApprovals: (terminalId: string) => req<ThreadApprovals>(`/api/terminals/${terminalId}/approvals`),
  setApprovals: (terminalId: string, mode: 'auto' | 'ask' | 'smart') =>
    req<{ mode: string; live: boolean }>(`/api/terminals/${terminalId}/approvals`, { method: 'POST', body: body({ mode }) }),
  // A Grok/OpenCode thread a restart interrupted (core os/continuity.ts): continue it.
  continueThread: (terminalId: string) => req<void>(`/api/terminals/${terminalId}/continue`, { method: 'POST' }),
  resolveBlocked: (terminalId: string, blockId: string, decision: 'allow' | 'keep') =>
    req<void>(`/api/terminals/${terminalId}/blocked/${encodeURIComponent(blockId)}`, { method: 'POST', body: body({ decision }) }),
  // Autonomy dial: supervised (surface gated tools as Needs) ⇄ autonomous (auto-allow, run free).
  setAutonomy: (terminalId: string, mode: 'supervised' | 'autonomous') =>
    req<Terminal>(`/api/terminals/${terminalId}/autonomy`, { method: 'POST', body: body({ mode }) }),
  // Graceful interrupt: stop the current turn WITHOUT killing the thread.
  interrupt: (terminalId: string) => req<void>(`/api/terminals/${terminalId}/interrupt`, { method: 'POST' }),
  // Trigger native Claude Code compaction on the thread's current context.
  compactTerminal: (terminalId: string) => req<void>(`/api/terminals/${terminalId}/compact`, { method: 'POST' }),
  // Should the Pretty view offer to summarize before resuming this thread?
  getResumeAdvice: (terminalId: string) => req<ResumeAdvice>(`/api/terminals/${terminalId}/resume-advice`),
  // Live-switch a running claude/codex thread between CLI (pty) and Pretty (structured),
  // resuming its conversation. Rejects (409) when the thread is busy or has no session yet.
  // `force`: switch a working CLI thread anyway (the user confirmed stopping its turn).
  switchTransport: (terminalId: string, transport: 'structured' | 'pty', opts?: { force?: boolean }) =>
    req<Terminal>(`/api/terminals/${terminalId}/transport`, { method: 'POST', body: body({ transport, ...(opts?.force ? { force: true } : {}) }) }),
  // The Pretty model switcher: run `model` from the thread's next turn, keeping the conversation.
  // 409 while a turn runs (or a live CLI thread); 400 when the harness refuses the model.
  setThreadModel: (terminalId: string, model: string) =>
    req<{ model: string; terminal: Terminal; clearedEffort?: string; effortNow?: string }>(`/api/terminals/${terminalId}/model`, { method: 'POST', body: body({ model }) }),
  // The Pretty effort picker: run `effort` from the thread's next turn. Claude and Codex (a Codex effort must be one the
  // thread's model takes); 409 while a turn runs, for a live CLI thread, or for Grok and OpenCode; 400 when refused.
  setThreadEffort: (terminalId: string, effort: string) =>
    req<{ effort: string; terminal: Terminal }>(`/api/terminals/${terminalId}/effort`, { method: 'POST', body: body({ effort }) }),
  // The efforts each Codex model takes, and the one it runs at by default, as the running app-server reports them; live is null when none runs.
  codexModelEfforts: () => req<{ live: Record<string, string[]> | null; defaults?: Record<string, string> | null }>('/api/codex/model-efforts'),
  // Chat-wide model and effort (slash menu). null = the default. A change applies from the next turn.
  endlessSettings: () => req<ChatSettings>('/api/endless/settings'),
  setEndlessSettings: (change: { harness?: 'claude' | 'codex'; model?: string | null; effort?: string | null; accountId?: string | null; fast?: boolean }) =>
    req<ChatSettings>('/api/endless/settings', { method: 'PUT', body: body(change) }),
  // Move a Claude Code / Codex thread to another signed-in account (multi-account): pins
  // config.accountId server-side and restarts a running thread. 404 unknown account, 409 when the
  // thread type has no accounts, is a Codex Pretty thread off cli, or is busy (then `force`).
  switchAccount: (terminalId: string, accountId: string, opts?: { force?: boolean }) =>
    req<Terminal>(`/api/terminals/${terminalId}/account`, { method: 'PATCH', body: body({ accountId, ...(opts?.force ? { force: true } : {}) }) }),
  // Overseer: find-or-create this project's coordinator thread (idempotent) → { terminalId }.
  // opts apply only when this call CREATES the coordinator (setup card / first directive).
  // `coordinatorHarness` picks which harness backs the coordinator itself (Phase 2); absent
  // defaults server-side to claude-code.
  ensureOverseerCoordinator: (sessionId: string, opts?: { model?: string; workerHarness?: string; coordinatorHarness?: string }) =>
    req<{ terminalId: string }>(`/api/sessions/${sessionId}/overseer/coordinator`, { method: 'POST', ...(opts && Object.keys(opts).length ? { body: body(opts) } : {}) }),

  getSetupState: () => req<SetupState>(`/api/setup/state`),
  recheckProviders: (fresh?: boolean) => req<ProviderStatus[]>(`/api/setup/providers${fresh ? '?fresh=1' : ''}`),

  // Per-harness settings (server-backed — the daemon needs them at spawn time).
  getHarnessSettings: () => req<HarnessSettingsResponse>('/api/settings/harnesses'),
  // Same on every device (daemon-stored). `saved` is false until the first PUT (stores/settings.ts loadSharedSettings).
  getDictationSettings: () => req<DictationSettings>('/api/settings/dictation'),
  putDictationSettings: (patch: Partial<Record<'provider' | 'model' | 'secretName', string | null>> & { cleanFillers?: boolean | null }) =>
    req<DictationSettings>('/api/settings/dictation', { method: 'PUT', body: body(patch) }),
  getCoordinatorSettings: () => req<CoordinatorSettings>('/api/settings/coordinator'),
  putCoordinatorSettings: (patch: { name: string | null }) =>
    req<CoordinatorSettings>('/api/settings/coordinator', { method: 'PUT', body: body(patch) }),
  getToolCallSettings: () => req<ToolCallSettings>('/api/settings/tool-calls'),
  putToolCallSettings: (patch: { default?: ToolCallsMode | null; thread?: { id: string; mode: ToolCallsMode | null } }) =>
    req<ToolCallSettings>('/api/settings/tool-calls', { method: 'PUT', body: body(patch) }),
  getInboxSettings: () => req<InboxSettings>('/api/settings/inbox'),
  putInboxSettings: (autoDelete: { enabled?: boolean; days?: number; includeUnread?: boolean }) =>
    req<InboxSettings>('/api/settings/inbox', { method: 'PUT', body: body({ autoDelete }) }),
  getTelemetrySetting: () => req<{ enabled: boolean }>('/api/settings/telemetry'),
  setTelemetrySetting: (enabled: boolean) => req<{ enabled: boolean }>('/api/settings/telemetry', { method: 'PUT', body: body({ enabled }) }),
  putHarnessSettings: (patch: Record<string, Partial<Record<'defaultModel' | 'defaultMode' | 'defaultApprovals' | 'keySecret', string | null>> & { models?: OpencodeModel[] | null; skipAgentSummaries?: boolean | null; autoArchiveMs?: number | null; spinnerVerbs?: SpinnerVerbs | null; spinnerSets?: SpinnerSet[] | null }>) =>
    req<HarnessSettingsResponse>('/api/settings/harnesses', { method: 'PUT', body: body(patch) }),
  /** Search OpenRouter's public catalog (daemon-cached) for the OpenCode "add a model" box. */
  searchOpencodeCatalog: (q: string) =>
    req<OpencodeCatalogEntry[]>(`/api/settings/harnesses/opencode/catalog?q=${encodeURIComponent(q)}`),
  recheckTailscale: () => req<TailscaleStatus>(`/api/setup/tailscale`),
  completeSetup: () => req<{ ok: true }>(`/api/setup/complete`, { method: 'POST' }),
  /** Runs that CLI's own install one-liner on the daemon host. Slow — minutes, not seconds. */
  installProvider: (name: ProviderName) => req<InstallResult>(`/api/setup/install/${name}`, { method: 'POST' }),
  installProgress: (name: ProviderName) => req<InstallProgress>(`/api/setup/install/${name}`),
  // Sign-in inside the app (Antigravity): start gives a link, then the person pastes the code.
  cliSignInStatus: (name: ProviderName) => req<{ session: CliSignInSession | null }>(`/api/setup/signin/${name}`),
  cliSignInStart: (name: ProviderName) => req<CliSignInSession>(`/api/setup/signin/${name}`, { method: 'POST' }),
  cliSignInCode: (name: ProviderName, code: string, id?: string) => req<CliSignInSession>(`/api/setup/signin/${name}/code`, { method: 'POST', body: body({ code, ...(id ? { id } : {}) }) }),
  cliSignInCancel: (name: ProviderName) => req<void>(`/api/setup/signin/${name}`, { method: 'DELETE' }),
  // The in-app sign-in of an added Antigravity account (plan 2026-12-08 Task 13): the same attempt as
  // cliSignIn*, run with that account's HOME, so the login lands in its folder.
  accountsAgyLogin: (id: string) => req<CliSignInSession>(`/api/accounts/agy/${encodeURIComponent(id)}/login`, { method: 'POST' }),
  accountsAgyLoginCode: (id: string, code: string, sessionId?: string) => req<CliSignInSession>(`/api/accounts/agy/${encodeURIComponent(id)}/login/code`, { method: 'POST', body: body({ code, ...(sessionId ? { id: sessionId } : {}) }) }),
  accountsAgyLoginStatus: (id: string) => req<{ session: CliSignInSession | null }>(`/api/accounts/agy/${encodeURIComponent(id)}/login`),
  accountsAgyLoginCancel: (id: string) => req<void>(`/api/accounts/agy/${encodeURIComponent(id)}/login`, { method: 'DELETE' }),
  updateTerminal: (id: string, fields: { label?: string; config?: Record<string, unknown> }) =>
    req<Terminal>(`/api/terminals/${id}`, { method: 'PATCH', body: body(fields) }),
  /** Spend one banked limit reset (Codex). Owner only. */
  useResetCredit: (provider: string, creditId?: string, accountId?: string) => req<{ outcome: string }>('/api/usage-limits/reset-credit', { method: 'POST', body: JSON.stringify({ provider, ...(creditId ? { creditId } : {}), ...(accountId ? { accountId } : {}) }) }),
  relaunchTerminal: (id: string) => req<Terminal>(`/api/terminals/${id}/relaunch`, { method: 'POST' }),
  resetTerminalStatus: (id: string) => req<void>(`/api/terminals/${id}/reset-status`, { method: 'POST' }),
  /** Why the thread is in its state (W2-G): the lifecycle record, the last events and the explanation. Read only. */
  getThreadDiagnostics: (id: string) => req<ThreadDiagnostics>(`/api/terminals/${encodeURIComponent(id)}/diagnostics`),
  restoreTerminal: (id: string) => req<Terminal>(`/api/terminals/${id}/restore`, { method: 'POST' }),
  // Launch a QUEUED worker (status='queued') now — moves it from the Queued bucket into live work.
  startTerminal: (id: string) => req<void>(`/api/terminals/${id}/start`, { method: 'POST' }),
  stopTerminal: (id: string) => req<void>(`/api/terminals/${id}/stop`, { method: 'POST' }),
  archiveTerminal: (id: string) => req<void>(`/api/terminals/${id}`, { method: 'DELETE' }),
  setAutoArchive: (id: string, enabled: boolean, ms?: number) =>
    req<Terminal>(`/api/terminals/${id}/auto-archive`, { method: 'PATCH', body: body({ enabled, ...(ms !== undefined ? { ms } : {}) }) }),
  reorderTerminals: (sessionId: string, order: string[]) =>
    req<void>(`/api/sessions/${sessionId}/terminals/reorder`, { method: 'POST', body: body({ order }) }),
  moveTerminal: (id: string, sessionId: string) =>
    req<Terminal>(`/api/terminals/${id}/move`, { method: 'POST', body: body({ sessionId }) }),
  // Board-only state: acknowledge a finished thread, or manually correct its derived column.
  // 'working' is not an offerable override target — the daemon rejects it (400): the other
  // three are judgements the human may make, but working is an observed fact.
  setBoardState: (terminalId: string, patch: { acknowledged?: boolean; override?: 'needs_help' | 'complete' | 'resting' | null }) =>
    req<void>(`/api/terminals/${terminalId}/board`, { method: 'POST', body: body(patch) }),

  listProviders: () => req<Provider[]>('/api/providers'),
  getGitInfo: (sessionId: string) => req<{ branch: string | null }>(`/api/sessions/${sessionId}/git`),
  // Branch + working-tree changes; a non-git working dir answers { branch: null, files: [] }.
  getGitStatus: (sessionId: string) => req<GitStatus>(`/api/sessions/${sessionId}/git/status`),
  getLastDirectory: () => req<{ directory: string | null }>('/api/state/last-directory'),
  browse: (path: string) => req<FileEntry[]>(`/api/state/browse?path=${encodeURIComponent(path)}`),
  stateMkdir: (path: string) => req<{ ok: true; path: string }>(`/api/state/mkdir?path=${encodeURIComponent(path)}`, { method: 'POST' }),
  getSessionStats: (sessionId: string) => req<SessionStats>(`/api/state/session-stats/${sessionId}`),

  // Files (sandboxed to the session working dir)
  listFiles: (sessionId: string, p = '.') => req<FileEntry[]>(`/api/sessions/${sessionId}/files?path=${encodeURIComponent(p)}`),
  // Every file path under the working dir (git-visible + gitignored hidden paths) — feeds Files search.
  listFilesFlat: (sessionId: string) => req<{ files: string[]; truncated: boolean }>(`/api/sessions/${sessionId}/files/flat`),
  /** Is the file binary? Reads only the start of it (file chips use this for a file type the app does not know). */
  sniffFile: async (sessionId: string, p: string): Promise<{ binary: boolean }> => {
    const r = await req<{ binary?: boolean }>(`/api/sessions/${sessionId}/files/read?path=${encodeURIComponent(p)}&sniff=1`);
    return { binary: !!r.binary };
  },
  readFile: (sessionId: string, p: string) => req<{ content: string; path: string }>(`/api/sessions/${sessionId}/files/read?path=${encodeURIComponent(p)}`),
  // Byte-route URL for an image file (sandboxed to the session working dir). Sync URL
  // builder (no fetch) so it can feed an <img src> directly; the route streams raw bytes.
  imageUrl: (sessionId: string, p: string) => `/api/sessions/${sessionId}/files/image?path=${encodeURIComponent(p)}`,
  // Attachment URL for any file type (sandboxed to the session working dir). Sync URL builder;
  // the route streams raw bytes with Content-Disposition: attachment so the browser saves it.
  downloadUrl: (sessionId: string, p: string) => `/api/sessions/${sessionId}/files/download?path=${encodeURIComponent(p)}`,
  // Which capabilities does the daemon we're talking to have? `canReveal` is true only when
  // this browser is on the SAME machine as the daemon (see core files/reveal.ts).
  getHost: () =>
    req<{ platform: string; flavor: 'macos' | 'wsl' | 'linux'; fileManagerName: string | null; canReveal: boolean }>(
      `/api/state/host`,
    ),
  revealFiles: (sessionId: string, paths: string[]) =>
    req<{ ok: true }>(`/api/sessions/${sessionId}/files/reveal`, { method: 'POST', body: body({ paths }) }),
  writeFile: (sessionId: string, p: string, content: string) =>
    req<{ ok: true; path: string }>(`/api/sessions/${sessionId}/files/write?path=${encodeURIComponent(p)}`, { method: 'PUT', body: body({ content }) }),
  makeDirectory: (sessionId: string, p: string) =>
    req<{ ok: true; path: string }>(`/api/sessions/${sessionId}/files/mkdir?path=${encodeURIComponent(p)}`, { method: 'POST' }),
  renameFile: (sessionId: string, from: string, to: string) =>
    req<{ ok: true; path: string }>(`/api/sessions/${sessionId}/files/rename`, { method: 'POST', body: body({ from, to }) }),
  // 409 (code 'exists') when `to` exists; `overwrite` replaces an existing FILE only.
  copyFile: (sessionId: string, from: string, to: string, overwrite = false) =>
    req<{ ok: true; path: string; entry: { name: string; isDirectory: boolean; path: string; size: number | null } }>(
      `/api/sessions/${sessionId}/files/copy`, { method: 'POST', body: body({ from, to, overwrite }) }),
  deleteFile: (sessionId: string, p: string) =>
    req<{ ok: true }>(`/api/sessions/${sessionId}/files?path=${encodeURIComponent(p)}`, { method: 'DELETE' }),
  uploadInbox: async (sessionId: string, file: File): Promise<InboxUpload> => {
    const fd = new FormData();
    fd.append('file', file);
    const res = await fetch(apiPath(`/api/sessions/${sessionId}/files/inbox`), { method: 'POST', body: fd });
    if (!res.ok) throw new Error(`upload failed: ${res.status}`);
    return (await res.json()) as InboxUpload;
  },

  /**
   * uploadInbox with progress and a cancel (2026-11-05: the composers' upload tray). XHR, not
   * fetch: fetch reports no upload progress. Same request, cookies included (same origin).
   * `abort()` rejects the promise with an AbortError.
   */
  uploadInboxTracked: (sessionId: string, file: File, onProgress: (fraction: number) => void): { promise: Promise<InboxUpload>; abort: () => void } => {
    const xhr = new XMLHttpRequest();
    const promise = new Promise<InboxUpload>((resolve, reject) => {
      xhr.open('POST', apiPath(`/api/sessions/${sessionId}/files/inbox`));
      xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) { reject(new Error(`upload failed: ${xhr.status}`)); return; }
        try { resolve(JSON.parse(xhr.responseText) as InboxUpload); } catch { reject(new Error('upload failed: bad response')); }
      };
      xhr.onerror = () => reject(new Error('upload failed: network'));
      xhr.onabort = () => reject(new DOMException('Upload cancelled', 'AbortError'));
      const fd = new FormData();
      fd.append('file', file);
      xhr.send(fd);
    });
    return { promise, abort: () => xhr.abort() };
  },

  // Voice dictation — upload recorded audio; the daemon resolves the key + calls the provider.
  transcribe: async (
    blob: Blob,
    opts: { provider: string; model: string; secretName: string; mimeType: string; language?: string },
  ): Promise<{ text: string; language?: string }> => {
    const fd = new FormData();
    fd.append('file', blob, 'audio');
    fd.append('provider', opts.provider);
    fd.append('model', opts.model);
    fd.append('secretName', opts.secretName);
    fd.append('mimeType', opts.mimeType);
    if (opts.language) fd.append('language', opts.language);
    const res = await fetch(apiPath('/api/transcribe'), { method: 'POST', body: fd });
    if (!res.ok) {
      const e = await res.json().catch(() => ({ error: res.statusText }));
      throw new Error(e.error || `transcribe failed: ${res.status}`);
    }
    return (await res.json()) as { text: string; language?: string };
  },

  sendFileReference: (terminalId: string, p: string, mode: 'agent-context' | 'shell-path' = 'agent-context') =>
    req<{ ok: true; sentText: string }>(`/api/terminals/${terminalId}/send-file-reference`, { method: 'POST', body: body({ path: p, mode }) }),

  // Agents (schedules + runs)
  listSchedules: (projectId?: string) => req<AgentSchedule[]>(`/api/agents/schedules${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  getSchedule: (id: string) => req<AgentSchedule>(`/api/agents/schedules/${id}`),
  createSchedule: (input: CreateScheduleInput) => req<AgentSchedule>('/api/agents/schedules', { method: 'POST', body: body(input) }),
  updateSchedule: (id: string, fields: Partial<CreateScheduleInput>) => req<AgentSchedule>(`/api/agents/schedules/${id}`, { method: 'PATCH', body: body(fields) }),
  deleteSchedule: (id: string) => req<void>(`/api/agents/schedules/${id}`, { method: 'DELETE' }),
  runScheduleNow: (id: string) => req<AgentRun>(`/api/agents/schedules/${id}/run-now`, { method: 'POST' }),
  listRuns: (q: { scheduleId?: string; projectId?: string } = {}) => {
    const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    const qs = params.toString();
    return req<AgentRun[]>(`/api/agents/runs${qs ? `?${qs}` : ''}`);
  },
  cancelRun: (id: string) => req<AgentRun>(`/api/agents/runs/${id}/cancel`, { method: 'POST' }),
  markRunOpened: (id: string) => req<AgentRun>(`/api/agents/runs/${id}/opened`, { method: 'POST' }),
  runEvents: (id: string) => req<{ steps: RunStep[] }>(`/api/agents/runs/${id}/events`),
  agentsOverview: () => req<AgentOverview>('/api/agents/overview'),

  // Secrets (Doppler)
  getSecretsStatus: () => req<DopplerStatus>('/api/secrets/status'),
  /** A field that is left out keeps its saved value; `{ tokenScope }` alone changes only the scope. */
  setDopplerConnection: (input: Partial<{ token: string; project: string; config: string; enabled: boolean; readOnly: boolean; tokenScope: DopplerTokenScope }>) =>
    req<DopplerStatus>('/api/secrets/connection', { method: 'PUT', body: body(input) }),
  /** The Doppler token in one thread's shell (token scope 'opted-in'). It applies at the thread's next start. */
  setThreadSecretsEnv: (id: string, enabled: boolean) =>
    req<{ id: string; secretsEnv: boolean; appliesAt: 'next-spawn'; message: string }>(`/api/terminals/${encodeURIComponent(id)}/secrets-env`, { method: 'PUT', body: body({ enabled }) }),
  disconnectDoppler: () => req<void>('/api/secrets/connection', { method: 'DELETE' }),
  listDopplerProjects: () => req<DopplerProject[]>('/api/secrets/projects'),
  listDopplerConfigs: (project: string) => req<DopplerConfig[]>(`/api/secrets/configs?project=${encodeURIComponent(project)}`),
  listSecrets: (q: { project?: string; config?: string } = {}) => {
    const params = new URLSearchParams(Object.entries(q).filter(([, v]) => v) as [string, string][]);
    const qs = params.toString();
    return req<DopplerSecret[]>(`/api/secrets${qs ? `?${qs}` : ''}`);
  },
  // Accounts per harness (multi-account spec 2026-11-06).
  // The CLI login's stock name reads as "Your Claude account" on a hosted workspace (lib/hostCopy.ts).
  // Each list the daemon sent is mapped; `grok` and `agy` stay absent when an older daemon sent none.
  getAccounts: () => req<AccountsView>('/api/accounts').then((v) => {
    if (!v || !Array.isArray(v.claude) || !Array.isArray(v.codex)) return v;
    const out: AccountsView = { ...v };
    for (const p of ACCOUNT_PROVIDERS) {
      const list = v[p];
      if (Array.isArray(list)) out[p] = list.map((a) => ({ ...a, label: accountDisplayLabel(p, a.label, a.isCli) }));
    }
    return out;
  }),
  // Company connections on a hosted box (core os/tools-proxy.ts). A local daemon answers hosted:false.
  getOsConnections: () => req<OsConnections>('/api/os/connections'),
  refreshOsConnections: () => req<OsConnections>('/api/os/connections/refresh', { method: 'POST' }),
  getOsTools: () => req<OsToolsList>('/api/os/tools'),
  /** A new Claude account; with `accountId`, "Sign in again" for that saved account (its token is replaced in place). */
  /** `kind: 'folder'`: a full sign-in for a NEW account, in a folder of its own (it keeps the claude.ai connectors). */
  accountsClaudeLogin: (label: string, accountId?: string, kind?: 'folder') => req<ClaudeLoginSessionT>('/api/accounts/claude/login', { method: 'POST', body: body({ label, ...(accountId ? { accountId } : {}), ...(kind ? { kind } : {}) }) }),
  /** "Check again": the daemon reads that Claude account's usage and profile now, whatever its wait. */
  accountsCheckUsage: (id: string) => req<{ ok: boolean }>(`/api/accounts/claude/${encodeURIComponent(id)}/check`, { method: 'POST' }),
  /** A new account folder (not signed in yet) for a provider that the daemon calls addable (plan 2026-12-08 Task 9). */
  accountsAdd: (provider: 'codex' | 'grok' | 'agy', label: string) => req<{ id: string; label: string }>(`/api/accounts/${provider}`, { method: 'POST', body: body({ label }) }),
  accountsAddCodex: (label: string) => api.accountsAdd('codex', label),
  accountsCodexLogin: (id: string) => req<CodexLoginSession>(`/api/accounts/codex/${encodeURIComponent(id)}/login`, { method: 'POST' }),
  accountsCodexLoginStatus: (id: string) => req<CodexLoginSession>(`/api/accounts/codex/${encodeURIComponent(id)}/login`),
  accountsCodexLoginCancel: (id: string) => req<void>(`/api/accounts/codex/${encodeURIComponent(id)}/login`, { method: 'DELETE' }),
  accountsSetDefault: (provider: AccountProvider, id: string) => req<AccountsView['defaults']>(`/api/accounts/${provider}/default`, { method: 'PUT', body: body({ id }) }),
  accountsRemove: (provider: AccountProvider, id: string) => req<{ unpinned: number; kept?: { dir: string; count: number } } | void>(`/api/accounts/${provider}/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  accountsRename: (provider: AccountProvider, id: string, label: string) => req<AccountsView>(`/api/accounts/${provider}/${encodeURIComponent(id)}`, { method: 'PATCH', body: body({ label }) }),
  accountsThreads: (provider: AccountProvider, id: string) => req<AccountThread[]>(`/api/accounts/${provider}/${encodeURIComponent(id)}/threads`),
  // Previews: what threads handed the user to look at or copy.
  // Plugins (docs/superpowers/specs/2026-11-07-plugins-design.md).
  listPlugins: () => req<{ plugins: PluginRow[] }>('/api/plugins'),
  scaffoldPlugin: (id: string, name: string) => req<PluginRow>('/api/plugins/scaffold', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, name }) }),
  enablePlugin: (id: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/enable`, { method: 'POST' }),
  disablePlugin: (id: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/disable`, { method: 'POST' }),
  reloadPlugin: (id: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/reload`, { method: 'POST' }),
  removePlugin: (id: string, opts: { keepData?: boolean } = {}) => req<void>(`/api/plugins/${encodeURIComponent(id)}${opts.keepData ? '?keepData=1' : ''}`, { method: 'DELETE' }),
  /** "Download thread" (2026-11-13): the whole conversation as `<label>-<date>.md`, built by the daemon. */
  exportThread: async (terminalId: string): Promise<void> => {
    const res = await fetch(apiPath(`/api/terminals/${encodeURIComponent(terminalId)}/export`), { cache: 'no-store' });
    if (!res.ok) throw new ApiError(`Export failed: ${res.status}`, res.status);
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'thread.md';
    saveBlob(await res.blob(), name);
  },
  /** Download a plugin's documents, settings and file references as `<id>-data-<date>.json`. */
  exportPluginData: async (id: string): Promise<void> => {
    const res = await fetch(apiPath(`/api/plugins/${encodeURIComponent(id)}/export`), { cache: 'no-store' });
    if (!res.ok) throw new ApiError(`Export failed: ${res.status}`, res.status);
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? `${id}-data.json`;
    saveBlob(await res.blob(), name);
  },
  /** Send an exported file back in. merge overwrites the same keys; replace clears the plugin's data first. */
  importPluginData: async (id: string, file: File, mode: 'merge' | 'replace' = 'merge', opts: { force?: boolean } = {}): Promise<PluginImportResult> => {
    const text = await readFileText(file);
    const q = new URLSearchParams({ mode, ...(opts.force ? { force: '1' } : {}) });
    const res = await fetch(apiPath(`/api/plugins/${encodeURIComponent(id)}/import?${q}`), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
    if (!res.ok) {
      let message = '';
      try { const b = await res.json(); message = typeof b?.message === 'string' ? b.message : typeof b?.error === 'string' ? b.error : ''; } catch { /* not JSON */ }
      if (!message && res.status === 400) message = 'This is not a valid export file.';
      throw new ApiError(message || `Import failed: ${res.status}`, res.status);
    }
    return (await res.json()) as PluginImportResult;
  },
  /** A plugin's model budget (coach spec section 7.4): owner-only; null = no cap of that kind. */
  pluginBudget: (id: string) => req<{ percentWeekly: number | null; usdWeekly: number | null }>(`/api/plugins/${encodeURIComponent(id)}/budget`),
  setPluginBudget: (id: string, budget: { percentWeekly?: number | null; usdWeekly?: number | null }) => req<{ percentWeekly: number | null; usdWeekly: number | null }>(`/api/plugins/${encodeURIComponent(id)}/budget`, { method: 'PUT', body: JSON.stringify(budget) }),
  /** A plugin's estimated share of an account's 5-hour and weekly windows (coach spec section 7.3); null = not known. */
  pluginAssistShare: (id: string, q: { accountId?: string; harness?: 'claude' | 'codex' } = {}) => {
    const p = new URLSearchParams();
    if (q.accountId) p.set('accountId', q.accountId);
    if (q.harness) p.set('harness', q.harness);
    return req<{ fiveHour: PluginAssistShare | null; sevenDay: PluginAssistShare | null }>(`/api/plugins/${encodeURIComponent(id)}/assist/share${p.toString() ? `?${p.toString()}` : ''}`);
  },
  /** The assist meter by time (coach spec section 7.2): no `from` = the last 7 days. */
  pluginAssistUsage: (id: string, range: { from?: string; to?: string } = {}) => {
    const q = new URLSearchParams();
    if (range.from) q.set('from', range.from);
    if (range.to) q.set('to', range.to);
    return req<PluginAssistUsage>(`/api/plugins/${encodeURIComponent(id)}/assist/usage${q.toString() ? `?${q.toString()}` : ''}`);
  },
  pluginAssist: (id: string, body: PluginAssistRequest) => req<PluginAssistResult>(`/api/plugins/${encodeURIComponent(id)}/assist`, { method: 'POST', body: JSON.stringify(body) }),
  pluginLogs: async (id: string, lines = 200): Promise<string> => {
    const res = await fetch(apiPath(`/api/plugins/${encodeURIComponent(id)}/logs?lines=${lines}`), { cache: 'no-store' });
    if (!res.ok) throw new ApiError(`GET plugin logs failed: ${res.status}`, res.status);
    return res.text();
  },
  // Marketplaces, installs and skills (plugins slice 6).
  listMarketplaces: () => req<{ marketplaces: Marketplace[] }>('/api/plugins/marketplaces'),
  addMarketplace: (url: string) => req<Marketplace>('/api/plugins/marketplaces', { method: 'POST', body: JSON.stringify({ url }) }),
  removeMarketplace: (slug: string) => req<void>(`/api/plugins/marketplaces/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
  pullMarketplace: (slug: string) => req<Marketplace>(`/api/plugins/marketplaces/${encodeURIComponent(slug)}/pull`, { method: 'POST' }),
  setMarketplaceTrusted: (slug: string, on: boolean) => req<Marketplace>(`/api/plugins/marketplaces/${encodeURIComponent(slug)}/trusted`, { method: 'POST', body: JSON.stringify({ on }) }),
  pluginCatalog: () => req<{ entries: CatalogEntry[] }>('/api/plugins/catalog'),
  pluginUpdates: () => req<{ updates: PluginUpdate[] }>('/api/plugins/updates'),
  checkPluginUpdates: () => req<{ updated: string[]; updates: PluginUpdate[] }>('/api/plugins/updates/check', { method: 'POST' }),
  installPlugin: (marketplace: string, id: string, version?: string) => req<PluginRow>('/api/plugins/install', { method: 'POST', body: JSON.stringify({ marketplace, id, ...(version ? { version } : {}) }) }),
  pluginVersions: (id: string) => req<{ versions: MarketVersion[] }>(`/api/plugins/${encodeURIComponent(id)}/versions`),
  updatePlugin: (id: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/update`, { method: 'POST' }),
  rollbackPlugin: (id: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/rollback`, { method: 'POST' }),
  pinPlugin: (id: string, version: string | null) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/pin`, { method: 'POST', body: JSON.stringify({ version }) }),
  setPluginAutoUpdate: (id: string, on: boolean) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/auto-update`, { method: 'POST', body: JSON.stringify({ on }) }),
  // Memory (docs/superpowers/specs/2026-11-17-memory-design.md, part 6).
  memoryScopes: () => req<{ scopes: MemoryScopeInfo[] }>('/api/memory/scopes'),
  memoryPages: (scope: string) => req<{ pages: MemoryPageSummary[] }>(`/api/memory/pages?scope=${encodeURIComponent(scope)}`),
  memoryPage: (id: number) => req<{ page: MemoryPage; notes: MemoryNote[] }>(`/api/memory/pages/${id}`),
  memoryCreatePage: (p: { scope: string; slug: string; description?: string; body?: string }) => req<MemoryPage>('/api/memory/pages', { method: 'POST', body: body(p) }),
  memoryUpdatePage: (id: number, p: { description?: string; body?: string; expectedSha?: string; pinned?: boolean }) => req<MemoryPage>(`/api/memory/pages/${id}`, { method: 'PUT', body: body(p) }),
  memoryDeletePage: (id: number) => req<MemoryPage>(`/api/memory/pages/${id}`, { method: 'DELETE' }),
  memoryVersions: (id: number) => req<{ versions: MemoryVersion[] }>(`/api/memory/pages/${id}/versions`),
  memoryRestore: (id: number, versionId: number) => req<MemoryPage>(`/api/memory/pages/${id}/restore`, { method: 'POST', body: body({ versionId }) }),
  memoryNotes: (scope: string, status: 'new' | 'live' = 'live') => req<{ notes: MemoryNote[] }>(`/api/memory/notes?scope=${encodeURIComponent(scope)}&status=${status}`),
  memoryAddNote: (p: { scope: string; text: string; about?: string }) => req<MemoryNote>('/api/memory/notes', { method: 'POST', body: body(p) }),
  memoryDeleteNote: (id: number) => req<{ ok: true }>(`/api/memory/notes/${id}`, { method: 'DELETE' }),
  memorySearch: (q: string, scope?: string) => req<{ results: MemorySearchHit[] }>(`/api/memory/search?q=${encodeURIComponent(q)}${scope ? `&scope=${encodeURIComponent(scope)}` : ''}`),
  memorySearchLog: (q: string, project?: string | null, limit?: number) => req<{ results: MemoryLogHit[] }>(`/api/memory/search?in=log&q=${encodeURIComponent(q)}${project ? `&project=${encodeURIComponent(project)}` : ''}${limit ? `&limit=${limit}` : ''}`),
  /** Every stored thread of every project and Chat, newest first; `before` pages older. */
  memoryRecent: (opts: { limit?: number; before?: string | null; beforeProject?: string; beforeThread?: string; subagents?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit) q.set('limit', String(opts.limit));
    if (opts.before) q.set('before', opts.before);
    if (opts.beforeProject && opts.beforeThread) { q.set('beforeProject', opts.beforeProject); q.set('beforeThread', opts.beforeThread); }
    if (opts.subagents) q.set('subagents', '1');
    const s = q.toString();
    return req<{ threads: MemoryRecentThread[]; more: boolean }>(`/api/memory/log/recent${s ? `?${s}` : ''}`);
  },
  memoryRetrievals: (limit = 50) => req<MemoryRetrievals>(`/api/memory/retrievals?limit=${limit}`),
  /** One answer from the memory log, read-only, with numbered sources. */
  memoryAsk: (b: MemoryAskBody) => req<MemoryAskResult>('/api/memory/ask', { method: 'POST', body: body(b) }),
  /** Forget a project's event log (the file is deleted). */
  memoryLogProjects: () => req<{ projects: MemoryLogProject[] }>('/api/memory/log/projects'),
  memoryLogThreads: (project: string) => req<{ project: { id: string; name: string }; threads: MemoryLogThread[]; more: number; subagentThreads?: number }>(`/api/memory/log/threads?project=${encodeURIComponent(project)}`),
  memoryLogRead: (project: string, thread: string, from: number, to: number) =>
    req<MemoryLogRead>(`/api/memory/log/read?project=${encodeURIComponent(project)}&thread=${encodeURIComponent(thread)}&from=${from}&to=${to}`),
  memoryForgetLog: (project: string) => req<{ erased: string[] }>(`/api/memory/log?project=${encodeURIComponent(project)}`, { method: 'DELETE' }),
  memoryBlock: (project: string | null) => req<{ text: string; chars: number; cap: number }>(`/api/memory/block${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  memoryProviders: (project: string | null) => req<{ providers: MemoryProviderInfo[] }>(`/api/memory/providers${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  memorySetProviderRead: (id: string, reading: boolean) => req<{ providers: MemoryProviderInfo[] }>(`/api/memory/providers/${encodeURIComponent(id)}`, { method: 'PUT', body: body({ reading }) }),
  memoryEntries: (scope: string) => req<{ entries: MemoryEntry[] }>(`/api/memory/entries?scope=${encodeURIComponent(scope)}`),
  /** Write-through. A 409 means the file changed: the error carries no text; call memoryEntryConflict to read it. */
  memoryAddEntry: (provider: string, p: { scope: string; title?: string; description?: string; text: string }) =>
    req<{ ok: true; entry: MemoryEntry | null }>(`/api/memory/providers/${encodeURIComponent(provider)}/entries`, { method: 'POST', body: body(p) }),
  memoryUpdateEntry: (id: number, text: string, expectedSha: string) => req<{ ok: true; entry: MemoryEntry | null }>(`/api/memory/entries/${id}`, { method: 'PUT', body: body({ text, expectedSha }) }),
  memoryDeleteEntry: (id: number, expectedSha: string) => req<{ ok: true }>(`/api/memory/entries/${id}?expectedSha=${encodeURIComponent(expectedSha)}`, { method: 'DELETE' }),
  memorySettings: () => req<MemorySettings>('/api/memory/settings'),
  memoryUpdateSettings: (p: Partial<Omit<MemorySettings, 'available'>>) => req<MemorySettings>('/api/memory/settings', { method: 'PUT', body: body(p) }),
  memoryThread: (terminalId: string) => req<{ offRecord: boolean; logEvents?: number }>(`/api/memory/threads/${encodeURIComponent(terminalId)}`),
  memorySetOffRecord: (terminalId: string, offRecord: boolean) => req<{ offRecord: boolean }>(`/api/memory/threads/${encodeURIComponent(terminalId)}`, { method: 'PUT', body: body({ offRecord }) }),
  listSkills: (project?: string) => req<{ skills: SkillRow[] }>(`/api/skills${project ? `?project=${encodeURIComponent(project)}` : ''}`),
  installSkill: (marketplace: string, id: string) => req<SkillRow>('/api/skills/install', { method: 'POST', body: JSON.stringify({ marketplace, id }) }),
  /** A new skill from a draft (coach spec section 4.8): written and enabled; 409 for an id that exists. */
  createSkill: (d: { id: string; name: string; description: string; body: string; projects?: string[] }) => req<{ skill: SkillRow }>('/api/skills', { method: 'POST', body: JSON.stringify(d) }),
  removeSkill: (id: string) => req<void>(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  enableSkill: (id: string, project?: string) => req<SkillRow>(`/api/skills/${encodeURIComponent(id)}/enable`, { method: 'POST', body: JSON.stringify(project ? { project } : {}) }),
  disableSkill: (id: string, project?: string) => req<SkillRow>(`/api/skills/${encodeURIComponent(id)}/disable`, { method: 'POST', body: JSON.stringify(project ? { project } : {}) }),
  restartPluginWorker: (id: string) => req<WorkerStats>(`/api/plugins/${encodeURIComponent(id)}/worker/restart`, { method: 'POST' }),
  copyPlugin: (id: string, newId: string) => req<PluginRow>(`/api/plugins/${encodeURIComponent(id)}/copy`, { method: 'POST', body: JSON.stringify({ id: newId }) }),
  // Plugin storage and settings (spec section 5). A missing document is null, not an error.
  listPluginDocs: (id: string) => req<{ docs: PluginDocMeta[] }>(`/api/plugins/${encodeURIComponent(id)}/data`),
  listPluginDocsWithValues: (id: string) => req<{ docs: PluginDoc[] }>(`/api/plugins/${encodeURIComponent(id)}/data?values=1`),
  getPluginDoc: async (id: string, key: string): Promise<PluginDoc | null> => {
    try { return await req<PluginDoc>(`/api/plugins/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}`); }
    catch (e) { if (e instanceof ApiError && e.status === 404) return null; throw e; }
  },
  setPluginDoc: (id: string, key: string, value: unknown) => req<PluginDoc>(`/api/plugins/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}`, { method: 'PUT', body: JSON.stringify({ value }) }),
  deletePluginDoc: (id: string, key: string) => req<void>(`/api/plugins/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  getPluginSettings: (id: string) => req<{ value: unknown; updatedAt: string | null }>(`/api/plugins/${encodeURIComponent(id)}/settings`),
  setPluginSettings: (id: string, value: unknown) => req<{ value: unknown; updatedAt: string }>(`/api/plugins/${encodeURIComponent(id)}/settings`, { method: 'PUT', body: JSON.stringify({ value }) }),
  // A one-time sign-in code for another device (Settings → Devices & access). 404 on a hosted box, where
  // there is no sign-in page to type it on.
  makePairCode: () => req<{ code: string; expiresAt: number }>('/api/access/pair-code', { method: 'POST' }),
  // Signed-in devices (Settings → Devices & access). 404 on a hosted box.
  // Addresses a phone could use to reach this computer (a browser on it only knows `localhost`). Owner only.
  /** `tailscaleHttps` / `tailscaleFunnel`: `tailscale serve` https origins that lead to this daemon (absent before 4.24.0). */
  getAccessAddresses: () => req<{ tailscale: string[]; lan: string[]; tailscaleHttps?: string[]; tailscaleFunnel?: string[]; tailscaleTcpForward?: number[]; tailscaleServeClash?: number[] }>('/api/access/addresses'),
  /** The switch for the credential-free Tailscale path (4.24.0). 404 before it, and on a hosted box. */
  /** `timeoutMs`: a time limit (the re-read after a failed change, review 4 E-5). None: no limit, as before. */
  getTailscaleAccess: (timeoutMs?: number) => {
    if (!timeoutMs) return req<TailscaleAccessState>('/api/access/tailscale');
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    return req<TailscaleAccessState>('/api/access/tailscale', { signal: ctl.signal }).finally(() => clearTimeout(t));
  },
  /** With a time limit (default 10 s): after it, the request is dropped and the caller reads the daemon's value again. */
  setTailscaleAccess: (mode: TailscaleMode, timeoutMs = 10_000) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    return req<{ mode: TailscaleMode; mayWiden: boolean }>('/api/access/tailscale', { method: 'PUT', body: body({ mode }), signal: ctl.signal })
      .finally(() => clearTimeout(t));
  },
  getDevices: () => req<DeviceList>('/api/access/devices'),
  renameDevice: (id: string, name: string) =>
    req<void>(`/api/access/devices/${encodeURIComponent(id)}`, { method: 'PATCH', body: body({ name }) }),
  revokeDevice: (id: string) => req<void>(`/api/access/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  endLegacyDevices: () => req<void>('/api/access/devices/end-legacy', { method: 'POST' }),
  // One value, only on an explicit reveal or copy; the listing carries names only.
  getSecretValue: async (name: string) =>
    (await req<{ value: string }>(`/api/secrets/${encodeURIComponent(name)}/value`, { headers: { 'X-Dispatch-Reveal': '1' } })).value,
  setSecret: (input: { name: string; value: string }) => req<void>('/api/secrets', { method: 'POST', body: body(input) }),
  deleteSecret: (name: string) => req<void>(`/api/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' }),

  // Tools (bundled CLIs). `refresh` re-runs the auth checks instead of serving the cached answer.
  getTools: (opts?: { refresh?: boolean }) => req<ToolsResponse>(opts?.refresh ? '/api/tools?refresh=1' : '/api/tools'),

  // Integrations (own MCP catalog)
  listIntegrations: () => req<{ integrations: Integration[] }>('/api/integrations'),
  addIntegration: (input: AddIntegrationInput) => req<Integration>('/api/integrations', { method: 'POST', body: body(input) }),
  setIntegrationEnabled: (id: string, enabled: boolean) => req<Integration>(`/api/integrations/${encodeURIComponent(id)}`, { method: 'PATCH', body: body({ enabled }) }),
  setIntegrationAuth: (id: string, auth: IntegrationAuth | null) => req<Integration>(`/api/integrations/${encodeURIComponent(id)}`, { method: 'PATCH', body: body({ auth }) }),
  /** Check one row now, with no thread involved (Retry: `retry` asks again at once). */
  checkIntegration: (id: string, retry = false) => req<Integration>(`/api/integrations/${encodeURIComponent(id)}/check`, { method: 'POST', body: body({ retry }) }),
  /** Check every row that is on (when Settings > Integrations opens). */
  checkIntegrations: () => req<{ integrations: Integration[] }>('/api/integrations/check', { method: 'POST', body: body({}) }),
  signInIntegration: (id: string) => req<{ status: IntegrationStatus | null }>(`/api/integrations/${encodeURIComponent(id)}/sign-in`, { method: 'POST' }),
  removeIntegration: (id: string) => req<{ removed: boolean }>(`/api/integrations/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  exportIntegrations: () => req<IntegrationsExport>('/api/integrations/export'),
  importIntegrations: (doc: IntegrationsExport) => req<{ added: string[]; skipped: string[]; reasons?: { name: string; reason: string }[] }>('/api/integrations/import', { method: 'POST', body: body(doc) }),

  // Push notifications
  getPushKey: () => req<{ publicKey: string }>('/api/push/key'),
  pushSubscribe: (deviceId: string, subscription: unknown) => req<{ ok: true }>('/api/push/subscribe', { method: 'POST', body: body({ deviceId, subscription }) }),
  // Stored push subscriptions (Settings → Devices & access). Owner only.
  getPushSubscriptions: () => req<{ subscriptions: PushSubscriptionInfo[] }>('/api/push/subscriptions'),
  revokePushSubscription: (deviceId: string) => req<{ ok: true }>(`/api/push/subscriptions/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
  pushUnsubscribe: (deviceId: string) => req<{ ok: true }>('/api/push/unsubscribe', { method: 'POST', body: body({ deviceId }) }),
  pushPresence: (deviceId: string, foreground: boolean, activeTerminalId: string | null = null, view?: 'chat') =>
    req<{ ok: true }>('/api/push/presence', { method: 'POST', body: body({ deviceId, foreground, activeTerminalId, ...(view ? { view } : {}) }) }),
  // The iPhone app (4.22.0): the APNs key (owner; never returned) and the test notification.
  getApnsKey: () => req<ApnsKeyInfo>('/api/push/apns'),
  setApnsKey: (k: { keyId: string; teamId: string; bundleId: string; key: string }) => req<ApnsKeyInfo>('/api/push/apns', { method: 'PUT', body: body(k) }),
  deleteApnsKey: () => req<void>('/api/push/apns', { method: 'DELETE' }),
  testApns: () => req<ApnsTestResult>('/api/push/apns/test', { method: 'POST' }),
  setTerminalAlerts: (id: string, enabled: boolean) =>
    req<Terminal>(`/api/terminals/${id}/alerts`, { method: 'PATCH', body: body({ enabled }) }),

  // Browser auth relay
  listAuthRequests: () => req<AuthRequest[]>('/api/auth-requests'),
  markAuthOpened: (id: string) => req<AuthRequest>(`/api/auth-requests/${id}/opened`, { method: 'POST' }),
  completeAuth: (id: string) => req<AuthRequest>(`/api/auth-requests/${id}/complete`, { method: 'POST' }),
  dismissAllAuth: () => req<{ completed: number }>(`/api/auth-requests/complete-all`, { method: 'POST' }),
  forwardAuthCallback: (id: string, url: string) =>
    req<AuthRequest>(`/api/auth-requests/${id}/callback`, { method: 'POST', body: body({ url }) }),

  // Auto-updater
  getUpdateState: () => req<UpdateState>('/api/state/update'),
  getUpdateProgress: () => req<UpdateProgress>('/api/update/progress'),
  checkUpdate: () => req<UpdateState>('/api/update/check', { method: 'POST' }),
  // Accent-tinted PWA icons (rendered client-side, served by the daemon)
  putAppearanceIcons: (icons: Record<string, string>) =>
    req<{ ok: boolean; written: string[] }>('/api/appearance/icons', { method: 'PUT', body: body({ icons }) }),
  // Bespoke (not `req()`): a 409 preflight failure is a meaningful { ok: false, reason }
  // payload the banner needs to render, not an exception to throw away.
  applyUpdate: async (force?: boolean, switchBack?: boolean) => {
    const res = await fetch(apiPath('/api/update/apply'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(force ? { force: true } : {}), ...(switchBack ? { switchBack: true } : {}) }),
    });
    return (await res.json()) as {
      ok: boolean;
      reason?: string;
      dirty?: { status: string; path: string }[];
      dirtyOverflow?: number;
      forceable?: boolean;
      /** The copy runs a version above the newest release and the request did not say switchBack. */
      needsSwitchBack?: boolean;
      /** True on a hosted box, where an update rolls the container onto a new
       *  image. Failure advice differs: there is no checkout to clean up, and
       *  no `dispatch update` to run — the box has no shell for the user. */
      hosted?: boolean;
    };
  },

  // Analytics (usage, throughput, personal stats)
  analyticsSummary: (r: AnalyticsRange) => req<AnalyticsSummary>(`/api/analytics/summary${qs(r)}`),
  analyticsSeries: (o: AnalyticsRange & { metric: AnalyticsMetric; groupBy: AnalyticsGroupBy }) =>
    req<AnalyticsPoint[]>(`/api/analytics/series${qs(o)}`),
  analyticsTop: (o: AnalyticsRange & { dimension: AnalyticsDimension }) =>
    req<AnalyticsTopRow[]>(`/api/analytics/top${qs(o)}`),
  analyticsRecords: () => req<AnalyticsRecords>('/api/analytics/records'),
  analyticsTracking: () => req<AnalyticsTracking>('/api/analytics/tracking'),
  analyticsControlPlane: (r: AnalyticsRange) => req<ControlPlaneAnalytics>(`/api/analytics/control-plane${qs(r)}`),
  analyticsOverview: (r: AnalyticsRange) => req<OverviewAnalytics>(`/api/analytics/overview${qs(r)}`),

  // The status snapshot of a thread (W3-C): what the `system/status` frame of the structured socket carries.
  getTerminalStatus: (id: string) => req<import('./types').StatusSnapshot>(`/api/terminals/${encodeURIComponent(id)}/status`),
  // A page of the thread's message journal (W3-D). `before`: older items, for scroll back. `after`: newer items.
  // The URL of an image that the message journal keeps outside an item's payload (a `journal_image`
  // source). A sync URL builder, for an <img src>; the route answers with the picture's bytes.
  journalImageUrl: (terminalId: string, imageId: string) => apiPath(`/api/terminals/${encodeURIComponent(terminalId)}/journal/images/${encodeURIComponent(imageId)}`),
  getJournal: (id: string, params: { before?: number; after?: number; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.before != null) q.set('before', String(params.before));
    if (params.after != null) q.set('after', String(params.after));
    if (params.limit != null) q.set('limit', String(params.limit));
    const query = q.toString();
    return req<import('./types').JournalPage>(`/api/terminals/${encodeURIComponent(id)}/journal${query ? `?${query}` : ''}`);
  },
  // A thread's subagents (subagents-v1), one harness-neutral interface: the list (with the harness's flags),
  // one subagent's steps, a person's message for one (the main agent passes it on), and a stop.
  listSubagents: (id: string) => req<import('./types').ThreadSubagentList>(`/api/terminals/${encodeURIComponent(id)}/agents`),
  getSubagentJournal: (id: string, agentId: string) =>
    req<import('./types').ThreadSubagentJournal>(`/api/terminals/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}/journal?limit=500`),
  messageSubagent: (id: string, agentId: string, text: string) =>
    req<{ delivered: 'via-parent' }>(`/api/terminals/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}/message`, { method: 'POST', body: JSON.stringify({ text }) }),
  stopSubagent: (id: string, agentId: string) =>
    req<{ result: string }>(`/api/terminals/${encodeURIComponent(id)}/agents/${encodeURIComponent(agentId)}/stop`, { method: 'POST' }),
  // Diff review and thread worktrees (W3-G). `terminalId` null reviews the project directory.
  getThreadDiff: (sessionId: string, terminalId: string | null, path?: string) =>
    req<ThreadDiff>(`/api/sessions/${sessionId}/git/diff?${new URLSearchParams({ ...(terminalId ? { terminalId } : {}), ...(path ? { path } : {}) }).toString()}`),
  // Stages the files (git add). It makes no commit.
  approveChanges: (sessionId: string, terminalId: string | null, paths: string[]) =>
    req<{ staged: string[] }>(`/api/sessions/${sessionId}/git/approve`, { method: 'POST', body: body({ terminalId, paths }) }),
  // Restores the tracked files and removes the new files in `paths`. Only those files.
  discardChanges: (sessionId: string, terminalId: string | null, paths: string[]) =>
    req<DiscardResult>(`/api/sessions/${sessionId}/git/discard`, { method: 'POST', body: body({ terminalId, paths }) }),
  createWorktree: (sessionId: string, input: { name?: string } = {}) =>
    req<ThreadWorktree>(`/api/sessions/${sessionId}/worktrees`, { method: 'POST', body: body(input) }),
  listWorktrees: (sessionId: string) => req<{ worktrees: ThreadWorktreeState[] }>(`/api/sessions/${sessionId}/worktrees`),
  // Refused by the daemon when the worktree has uncommitted work or a live thread. The branch stays.
  removeWorktree: (sessionId: string, path: string) =>
    req<{ removed: true; path: string; branch: string }>(`/api/sessions/${sessionId}/worktrees/remove`, { method: 'POST', body: body({ path }) }),

  // The Threads view of Analytics (core analytics/threads.ts): the threads of a range, and one thread.
  analyticsThreads: (o: AnalyticsThreadsQuery) => req<import('./types').ThreadsAnalytics>(`/api/analytics/threads${qs(o)}`),
  analyticsThread: (terminalId: string, r: AnalyticsRange) =>
    req<import('./types').ThreadAnalytics>(`/api/analytics/threads/${encodeURIComponent(terminalId)}${qs(r)}`),
};

/** What OS last said about the person's company connections (GET /api/os/connections). No secrets. */
export interface OsConnections {
  hosted: boolean;
  reachable: boolean;
  error: string | null;
  fetchedAt: string | null;
  entitled: string[] | null;
  profile: 'business' | 'developer' | null;
  osPublicUrl: string | null;
  osToolsEnabled: boolean;
  needsConsent: Array<{ system: string; label: string; connectUrl: string }>;
  servers: string[];
}

/** OS's company tools as the Company connections panel lists them (GET /api/os/tools). */
export interface OsToolsList {
  enabled: boolean;
  reachable: boolean;
  error?: string;
  tools: Array<{ name: string; title: string | null; description: string | null; system: string | null; readOnly: boolean | null }>;
}

/** An action the harness blocked by itself (Claude's classifier, Codex's reviewer). */
export interface BlockedAction { id: string; toolName: string; title: string; detail: string | null; reason: string | null; riskLevel?: string | null; at: number }
export interface ThreadApprovals { mode: 'auto' | 'ask' | 'smart'; blocked: BlockedAction[]; pending: import('./types').PendingPermission | null }

/**
 * The payload of the Usage view of Analytics (GET /api/analytics/usage): what the summary, the
 * series and the top lists do not give. It takes the filters and the surface of those routes.
 */
export const usageApi = {
  analyticsUsage: (r: AnalyticsRange) => req<import('./types').UsageView>(`/api/analytics/usage${qs(r)}`),
};

/** The request of the Threads list: the shared filters, an order and a page (the daemon gives 50 rows by default, 200 at most). */
export type AnalyticsThreadsQuery = AnalyticsRange & { sort?: import('./types').ThreadsSort; limit?: number; offset?: number };
