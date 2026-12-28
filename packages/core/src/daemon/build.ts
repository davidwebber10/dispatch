/**
 * The one composition root of the daemon (W3-A of the 2026-11-09 engineering program).
 *
 * `buildDaemon` builds every service and the Express app. `createApp` (tests) and `startServer` (the
 * daemon) both call it, so a wire cannot exist in one and be absent from the other. The differences
 * between a test build and the daemon are inputs: the gate (`auth`), calls that leave the process
 * (`network`), repeating jobs (`timers`), and the facts of a real process (`port`, `shimEnv`; `startServer` also sets the home folder of the overseer memory).
 *
 * The build itself starts nothing: no listener, no interval, no recovery. The caller does that:
 *   attach(server) → listen → listening(port) → bootRecover() → startTimers() … stop().
 */
import { wireJournal } from '../journal/wire.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type http from 'http';
import { fileURLToPath } from 'url';
import express from 'express';
import type Database from 'better-sqlite3';
import * as pendingQuestionsDb from '../db/pending-questions.js';
import * as terminalsDb from '../db/terminals.js';
import * as sessionsDb from '../db/sessions.js';
import { expandHome } from '../sessions/project-dir.js';
import * as appState from '../db/app-state.js';
import * as usageDb from '../db/usage.js';
import type { SessionService } from '../sessions/service.js';
import { PTYManager } from '../pty/manager.js';
import { AgentService } from '../agents/service.js';
import { createDaemonStallWatchdog } from '../runtime/stall-watchdog.js';
import type { StallWatchdog } from '../runtime/stall-watchdog.js';
import { RolesService } from '../roles/service.js';
import { AuthRequestService } from '../auth/service.js';
import { ClaudeLoginService } from '../auth/claude-login.js';
import { CodexLoginService } from '../auth/codex-login.js';
import { AccountsStore, adoptClaudeLoginToken, genericClaudeSignInTarget, type AccountProvider } from '../auth/accounts.js';
import { accountProviderOfType } from '../providers/account-providers.js';
import { claudeLoginSources, makeBoxClaudeAuthenticated, makeClaudeSignedIn, setClaudeSignedInSource } from '../auth/claude-login-sources.js';
import { seedAccountClaudeState } from '../auth/claude-account-state.js';
import type { KeyRegistry } from '../auth/principals.js';
import type { AccessGate, GateDeps } from '../auth/access-gate.js';
import type { PairCodes } from '../auth/pair-code.js';
import type { DeviceStore } from '../auth/devices.js';
import type { NoCredentialStats } from '../auth/no-credential-stats.js';
import type { TailscaleAccess } from '../auth/tailscale-access.js';
import { securityHeaders } from '../auth/security-headers.js';
import { mountApiRoutes, type ApiRouteDeps } from '../server-routes.js';
import { liveHostContext, readHostContext } from '../profile/host-context.js';
import { jsonErrorHandler } from '../http/error-handler.js';
import { requireCanonicalPath } from '../http/canonical-path.js';
import { inboundBoxToken, osBoxToken } from '../platform/box-secrets.js';
import { sealRoutes } from '../http/route-registry.js';
import { GATE_LOCAL, type BusinessGateState } from '../profile/business-gate.js';
import { BUSINESS_ROUTES, businessProjectsRoot } from '../profile/business-routes.js';
import { principalOf } from '../auth/request-principal.js';
import { createJsonBody } from '../http/json-body.js';
import { jsonCompression } from '../http/compress.js';
import { OsConnectionsProvider, type OsConnectionsState } from '../integrations/os-provider.js';
import { OsSkillsSync, osSkillsTarget } from '../os/os-skills.js';
import { notePersonMessage } from '../os/idle-info.js';
import { createOsToolsRouter, OsToolCatalog, osSystemServerSpecs, systemsForSpawn } from '../os/tools-proxy.js';
import { SharedIntegrations, noBrowserDir } from '../integrations/shared-proxy.js';
import { IntegrationHealth } from '../integrations/health.js';
import { LiveIntegrations } from '../integrations/live-servers.js';
import { claudeLiveServers } from '../structured/claude-live-servers.js';
import { ClaudeCliLogin, planOf } from '../auth/claude-cli-login.js';
import { useCleanClaudeLogin, isHostedBox } from '../os/hosted-mode.js';
import { boxLog } from '../os/box-log.js';
import { createMemoryGuardHost, type MemoryGuardHost } from '../os/memory-guard-host.js';
import { createProcessReaper, type ProcessReaper } from '../os/process-reaper.js';
import { wireStopOnAuthFailure, wireRestartOnAuthFailure } from '../os/auth-stop.js';
import { createApprovalsRouter } from '../os/approvals-routes.js';
import { approvalTitle } from '../os/approvals.js';
import { createContinuityRouter } from '../os/continuity.js';
import { setProfileSource, resolveProfile } from '../os/profile.js';
import { setCompanyModelSource } from '../os/company-model.js';
import { createModelRelayRouter } from '../os/model-relay.js';
import { companyClaudePermitted, mayLiftForcedLogin, syncLoginPolicy } from '../os/login-policy.js';
import { COMPANY_STARTING_ACTIVITY, companyRefusalReason, setCompanyLoginGate } from '../os/company-login-gate.js';
import { agySignedInWith, detectProvider } from '../setup/detect.js';
import { AgyLogin } from '../auth/agy-login.js';
import { AgyModelSource } from '../providers/agy-models.js';
import { IntegrationsService, type IntegrationLauncher } from '../integrations/service.js';
import { HeartbeatService } from '../platform/heartbeat.js';
import { bestEffort, compactLimits, diskUse } from '../platform/fleet-stats.js';
import { imageToolsNote } from '../tools/image-tools.js';
import { childEnv, inheritedEnv } from '../platform/inherited-env.js';
import { platform } from '../platform/index.js';
import { UsageRecorder } from '../usage/recorder.js';
import { closeInterruptedTurns } from '../analytics/recorder.js';
import { attachPtyCapture } from '../analytics/pty-capture.js';
import { repairResumedClaudeTurns } from '../analytics/repair-resume.js';
import { trackingStartedAt } from '../routes/analytics.js';
import { opencodeKeySecretName } from '../settings/harness-settings.js';
import { toolStatuses, awarenessNote } from '../tools/status.js';
import { ToolAuthProber } from '../tools/auth-probe.js';
import { SecretsService } from '../secrets/service.js';
import { PushService } from '../push/service.js';
import { threadPushTitle, wireThreadSettledPush } from '../push/notify.js';
import { createThreadNotifier } from '../push/thread-notify.js';
import { StatusService } from '../status/service.js';
import { createEventsBroadcaster, type EventBroadcaster } from '../ws/events.js';
import { ClaudeStructuredSessionManager, type IStructuredManager } from '../structured/manager.js';
import { CodexStructuredSessionManager } from '../structured/codex-manager.js';
import { QuestionRules, setQuestionRules } from '../structured/question-rules.js';
import type { UsageLimitService } from '../limits/service.js';
import type { LimitSnapshots } from '../limits/snapshot.js';
import type { UsageGauge } from '../limits/gauge.js';
import { fetchClaudeProfile } from '../limits/claude-usage.js';
import * as gaugeSettings from '../limits/gauge-settings.js';
import type { TerminalMonitor } from '../terminal-monitor.js';
import { ThreadAutoNamer } from '../sessions/thread-auto-namer.js';
import { claudeTitleGenerator, codexTitleGenerator, firstTitle, usable } from '../sessions/cli-namer.js';
import { pickHarness } from '../plugins/assist-share.js';
import { getRunningVersion } from '../update/version.js';
import type { PluginRegistry } from '../plugins/registry.js';
import type { ThreadEvents } from '../plugins/thread-events.js';
import type { PluginHooks } from '../plugins/hooks.js';
import type { PluginWorkers } from '../plugins/workers.js';
import type { MarketplaceService } from '../plugins/marketplaces.js';
import type { PluginInstaller } from '../plugins/installer.js';
import type { SkillsService } from '../plugins/skills.js';
import { createAssistRunner, commandAssistRunner, type AssistRunner, type AssistHarness } from '../assist/run.js';
import { LedgerService } from '../overseer/ledger-service.js';
import { WatchDispatcher } from '../sessions/watch-dispatcher.js';
import type { DeliveryOutbox } from '../delivery/outbox.js';
import { createDeliveryOutbox, subscribeDeliveryOutbox } from '../delivery/wiring.js';
import { wireRestoredQuestions } from '../sessions/boot-reconcile.js';
import { EndlessService, limitsFromEnv, startEndless } from '../endless/service.js';
import { createThreadTarget, type ThreadDeps } from '../voice/targets/thread.js';
import { mindSpawner } from '../voice/pipeline/mind.js';
import { VoiceService } from '../voice/service.js';
import { wireChatThreadSignedOut } from '../endless/signed-out.js';
import { MemoryService, projectsFromDb } from '../memory/service.js';
import { ChatLog } from '../memory/chat-log.js';
import { TurnIndexer } from '../memory/turn-indexer.js';
import { EventLog } from '../memory/event-log.js';
import type { MemoryAskRunner } from '../memory/ask.js';
import { buildProviders } from '../memory/providers/index.js';
import { ThreadTranscripts } from '../sessions/thread-transcripts.js';
import { normalizeBasePath, stripBasePath } from './base-path.js';
import { NoopPTYManager, type PtyLike } from './noop-pty.js';
import { wireAuth } from './wire-auth.js';
import { wirePlugins } from './wire-plugins.js';
import { buildWatchDeliver, createSessionService, wireHarnesses, wireSessionService } from './wire-harnesses.js';
import { wireLimits } from './wire-limits.js';
import { wirePty, wireSpawnEnv } from './wire-pty.js';
import { createDaemonSockets, createUpgradeHandler, type DaemonSockets } from './sockets.js';
import { defaultWebDist, mountWeb } from './web.js';
import { daemonTimers, startDaemonTimers } from './timers.js';
import { runBootRecovery } from './boot-recover.js';
import { privsep } from '../privsep/config.js';
import { ShareService } from '../share/service.js';
import { KEYCHAIN_INSTALL_ACCOUNT, ShareServerConfigStore, defaultVault, hostedShareUrl } from '../share/config.js';
import { TurnStore, markerDir } from '../share/turns.js';
import { installGateHook } from '../share/gate-hook.js';
import { GateReadiness } from '../share/gate-ready.js';
import { readAccessToken } from '../auth/access-token.js';
import { ownerDisplayName } from '../share/owner-name.js';
import { INBOX_PLUGIN_ID, INBOX_TAB, ShareFiles, ShareTabsSource, inboxImageReader } from '../share/tabs.js';
import { pathPolicyFor as shareTabsPathPolicy } from '../files/path-policy-default.js';
import { defaultSecretRoots as shareTabsSecretRoots } from '../files/secret-paths.js';
import { apnsOriginFromEnv, createApnsSender, type ApnsSend } from '../push/apns.js';
import { inboxUnreadTotal } from '../routes/inbox.js';
import { createApnsKeyStore, type ApnsKeyStore } from '../push/apns-key.js';
import { InboxSecretStore } from '../inbox/secret-store.js';
import { readSessionBackfill } from '../sessions/cc-sessions.js';
import { agentDirFor, runDirFor } from '../privsep/paths.js';

export { NoopPTYManager, type PtyLike };

export interface BuildDaemonOptions {
  db: Database.Database;
  /** The data directory (`~/.dispatch` for the daemon): Doppler files, plugins, keys, accounts. */
  dataDir: string;
  /** Default: `process.env`. Read for DISPATCH_BASE_PATH, DISPATCH_BOX_TOKEN, DISPATCH_WEB_DIST and the like. */
  env?: NodeJS.ProcessEnv;
  /** Default: `Date.now`. Given to the gate, the stall watchdog and the usage-limit services. */
  clock?: () => number;
  /** `gate` (default): the request gate of the daemon. `open`: no gate; a caller with no key is the owner (tests). */
  auth?: 'open' | 'gate';
  /** Structured managers by provider name, in place of the real ones (no CLI runs). Must include `claude-code`. */
  managers?: Partial<Record<string, IStructuredManager>>;
  /** Default: a real PTYManager. Tests pass `new NoopPTYManager()`. */
  pty?: PtyLike;
  /**
   * Default true. False: the build makes no call that leaves the process on its own: no account read from
   * Anthropic or the Codex CLI, no title or assist model, no tailscale CLI, no CLI auth probe, no update,
   * telemetry or marketplace check.
   */
  network?: boolean;
  /** Default true. False: `startTimers()` starts nothing, and the plugin workers keep no schedule tick. */
  timers?: boolean;
  /** The built web client. Default: DISPATCH_WEB_DIST or `packages/web/dist`. null: serve no web client. */
  webDist?: string | null;

  // Facts of a real daemon process. A test build has none of them.
  /** The port that the daemon will ask for. Threads are told this address until `listening()` corrects it. */
  port?: number;
  /** The env of the installed browser shim (platform.installBrowserShim). */
  shimEnv?: Record<string, string>;

  // Test seams, as `createApp` always had them.
  /** Test seam: run the shared integrations (integrations/shared-proxy.ts) with this bridge path and server command. */
  sharedIntegrations?: { bridgePath: string; command: { command: string; args: string[] }; mcpRemoteConfigDir?: string; fetch?: typeof fetch };
  /** Directory for bundled CLI tools (defaults to <dataDir>/tools). */
  toolsDir?: string;
  /** The plugins folder (defaults to <dataDir>/plugins). */
  pluginsDir?: string;
  /** The memory event log folder, one SQLite file per project (defaults to <dataDir>/memory/log). */
  memoryLogDir?: string;
  /** Test seam: the runner of the Memory tab's Ask (default: Chat's, EndlessService.memoryAsk). */
  memoryAsk?: MemoryAskRunner;
  /** The bundled plugins folder. Default: <repo>/packages/plugins. null: none. */
  bundledDir?: string | null;
  /** Model assist for plugins. Default: the signed-in CLIs with the network, else none. */
  assistRunner?: AssistRunner | null;
  /** A pre-built SecretsService (a fake Doppler client). */
  secretsService?: SecretsService;
  /** Spawn this in place of the real `claude` (fake-claude). */
  structuredCommand?: { command: string; args: string[] };
  /** The key registry (tests mint keys through it). Exposed as `app.locals.keys`. */
  keys?: KeyRegistry;
  /** A stand-in for the Chat service that the `/api/endless` routes use. */
  endless?: EndlessService;
  /** A stand-in for what the `/api/usage-limits` routes use. */
  usageLimits?: ApiRouteDeps['usageLimits'];
  /** The accounts that the plugin assist route knows. */
  assistAccounts?: ApiRouteDeps['assistAccounts'];
  /** The Cloudflare Access verifier of the gate (tests pass one with a fake key fetch). */
  cfAccess?: GateDeps['cfAccess'];
  /** The tailscale reader of the gate. */
  tailscale?: TailscaleAccess;
  /** Test seam: the APNs send, in place of the HTTP/2 sender (no request to Apple). */
  apnsSend?: ApnsSend;
}

/** Every service of the daemon, by name. W3-B takes the constructor inputs of the SessionService parts from here. */
export interface DaemonServices {
  db: Database.Database;
  dataDir: string;
  // Auth
  keys: KeyRegistry;
  noCredentialStats: NoCredentialStats;
  accessGate: AccessGate | undefined;
  pairCodes: PairCodes | undefined;
  devices: DeviceStore | undefined;
  authRequestService: AuthRequestService;
  claudeLogin: ClaudeLoginService;
  codexLogin: CodexLoginService;
  accounts: AccountsStore;
  // Sockets and events
  sockets: DaemonSockets;
  broadcaster: EventBroadcaster;
  // Threads
  ptyManager: PtyLike;
  sessionService: SessionService;
  statusService: StatusService;
  /** Every structured manager, by provider name. */
  harnessManagers: Map<string, IStructuredManager>;
  /** The Claude manager of the threads. */
  structuredManager: IStructuredManager;
  terminalMonitor: TerminalMonitor;
  threadAutoNamer: ThreadAutoNamer;
  stallWatchdog: StallWatchdog;
  /** Stops idle thread processes on a host that asks for it (os/process-reaper.ts). Null on every local install. */
  processReaper: ProcessReaper | null;
  /** Stops a command that fills the box's memory, on a host that asks for it (os/memory-guard-host.ts). Null on every local install. */
  memoryGuard: MemoryGuardHost | null;
  // Agents and roles
  agentService: AgentService;
  rolesService: RolesService;
  // Delivery
  outbox: DeliveryOutbox;
  watchDispatcher: WatchDispatcher;
  ledgerService: LedgerService;
  pushService: PushService;
  /** The APNs key of the iPhone app (`<dataDir>/apns.json`). */
  apnsKeys: ApnsKeyStore;
  // Chat
  endless: EndlessService;
  endlessManager: IStructuredManager;
  memory: MemoryService;
  /** Conversation search (memory layer 1): indexes each thread's words. */
  memoryTurns: TurnIndexer;
  // Limits and usage
  usageLimits: UsageLimitService;
  limitSnapshots: LimitSnapshots;
  usageGauge: UsageGauge;
  usage: UsageRecorder;
  boxHeartbeat: HeartbeatService;
  // Secrets, integrations and tools
  secretsService: SecretsService;
  integrationsService: IntegrationsService;
  osConnections: OsConnectionsProvider;
  /**
   * When the first answers after start are settled (os-provider.ts startBootRefresh). On a hosted box: the
   * platform answered and the company login decision is final for now (os/company-login-gate.ts).
   */
  osBootSettled?: (s: OsConnectionsState) => boolean;
  /** The platform's connection skills, written as Claude Code skills (os/os-skills.ts). Hosted only. */
  osSkills: OsSkillsSync;
  toolsAuth: ToolAuthProber;
  /** Build the spawn env of the threads again (after a secrets, sign-in or settings change). */
  refreshSpawnEnv: () => void;
  // Plugins
  plugins: PluginRegistry;
  marketplaces: MarketplaceService;
  installer: PluginInstaller;
  skills: SkillsService;
  threadEvents: ThreadEvents;
  pluginHooks: PluginHooks;
  pluginWorkers: PluginWorkers;
  assistRunner: AssistRunner | null;
  /** Share a thread live (share/service.ts). */
  share: ShareService;
}

export interface Daemon {
  app: express.Express;
  services: DaemonServices;
  /** The mount prefix of the app (DISPATCH_BASE_PATH), '' for none. */
  basePath: string;
  /** The folder of the web client that the app serves; null when it serves none. */
  webDist: string | null;
  /** Route the WebSocket upgrades of this HTTP server to the daemon. `stop()` closes the server. */
  attach(server: http.Server): void;
  /**
   * The daemon listens on `port`: threads, hooks and Chat are told the address, and the port is saved.
   * `shimEnv`: the env of a browser shim that was installed again for a port other than the one asked for.
   */
  listening(port: number, update?: { shimEnv?: Record<string, string> }): void;
  /** Start every repeating job (daemon/timers.ts). The answer ends them; `stop()` does too. With `timers: false` it starts nothing. */
  startTimers(): () => void;
  /** Recover from the last shutdown: parked threads, interrupted turns, dead processes, the outbox. */
  bootRecover(opts?: { settleMs?: number }): Promise<void>;
  /** End the timers, the processes, the sockets and the attached servers. The database stays open: its owner closes it. */
  stop(): void;
}

/** Repo root (the same from src/ in dev and from dist/ once built: both sit at the same depth under packages/core). */
export function resolveRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
}

/**
 * The integration launcher (integrations/launcher.ts) for integrations with `${NAME}` refs,
 * reading the Doppler connection saved in `secretsDir` — the SecretsService's own dir. Null
 * when the compiled launcher.js isn't there (a tsx dev run), so those integrations keep
 * their plain spec rather than point a harness at a missing file.
 */
/** The stdio bridge a harness without loopback HTTP runs for a shared integration (os/os-mcp-bridge.ts); null under tsx. */
function integrationBridgePath(): string | null {
  const p = fileURLToPath(new URL('../os/os-mcp-bridge.js', import.meta.url));
  return fs.existsSync(p) ? p : null;
}

function integrationLauncher(secretsDir: string): IntegrationLauncher | null {
  const launcherPath = fileURLToPath(new URL('../integrations/launcher.js', import.meta.url));
  return fs.existsSync(launcherPath) ? { nodePath: process.execPath, launcherPath, secretsDir } : null;
}

/**
 * The analytics boot steps, run once per build before any route is mounted.
 *
 * `trackingStartedAt` belongs HERE, not on the first request to /api/analytics:
 * stamped lazily on first read, it would record "the first time someone opened
 * the Analytics view", not the instant recording actually began.
 */
function bootAnalytics(db: Database.Database, dataDir: string): void {
  // A daemon that died mid-turn left rows open; close them before anything reads them.
  closeInterruptedTurns(db);
  // The history importer was removed by decision: analytics is live recording
  // from the tracking start and nothing else. An install that used the old
  // Import button still holds message-grain rows that would mix units into
  // every turn count forever — and the remove control is gone too, so boot is
  // the only place left that can honor the decision. Idempotent; a no-op sweep
  // costs one indexed statement.
  usageDb.deleteBackfilled(db);
  // Stamp the recording start at the instant recording begins. Written once;
  // every later boot reads back the original value.
  trackingStartedAt(db);
  // The one-time correction of turns that counted a resumed Claude thread more than one
  // time. It backs up first, runs one time, and records a failure instead of throwing;
  // the guard here is the second line of defence: analytics history must never stop a start.
  try { repairResumedClaudeTurns(db, { backupDir: path.join(dataDir, 'backups') }); }
  catch (err) { console.warn('Analytics repair failed:', err instanceof Error ? err.message : String(err)); }
}

/**
 * Subscribe PTY usage capture to explicit turn boundaries.
 *
 * `isStructured` is the double-count gate. It must go through `SessionService.isStructuredTerminal`,
 * which checks BOTH `config.transport === 'structured'` AND a registered manager for
 * the type — a `transport: 'structured'` Codex row is still a PTY thread when
 * Codex-Pretty is off.
 */
function wirePtyUsageCapture(db: Database.Database, statusService: StatusService, sessionService: SessionService, broadcaster: EventBroadcaster): void {
  statusService.addTurnBoundaryListener(attachPtyCapture({
    db,
    isStructured: (terminalId) => {
      const t = terminalsDb.getById(db, terminalId);
      return !!t && sessionService.isStructuredTerminal(t);
    },
    onTurnClosed: () => broadcaster.broadcast({ type: 'analytics-dirty' }),
  }));
}

/**
 * The decision ledger's live wiring (pinned card spec 2026-10-08, Unit 3): every write of either
 * LedgerService — the router's, returned here, and the one inside SessionService (the agent
 * owner-decisions capture) — broadcasts `ledger:changed` on the events socket, so the web app's
 * pinned card loads again. A failed broadcast never fails the write (LedgerService catches it).
 */
export function wireLedger(db: Database.Database, sessionService: SessionService, broadcaster: EventBroadcaster): LedgerService {
  const onChange = (sessionId: string) => broadcaster.broadcast({ type: 'ledger:changed', sessionId });
  sessionService.setLedgerChangeListener(onChange);
  return new LedgerService(db, { onChange });
}

function validate(opts: BuildDaemonOptions): void {
  const o = opts as Partial<BuildDaemonOptions> | undefined;
  if (!o?.db) throw new Error('buildDaemon: "db" is required (an open better-sqlite3 database).');
  if (!o.db.open) throw new Error('buildDaemon: "db" is closed. Give an open database.');
  if (typeof o.dataDir !== 'string' || !o.dataDir) throw new Error('buildDaemon: "dataDir" is required (the data directory of the daemon).');
}

export function buildDaemon(opts: BuildDaemonOptions): Daemon {
  validate(opts);
  const { db, dataDir } = opts;
  const env = opts.env ?? process.env;
  const network = opts.network ?? true;
  const timersOn = opts.timers ?? true;
  const basePath = normalizeBasePath(env.DISPATCH_BASE_PATH);
  /** Shared secret the router injects on every request to a hosted box. Unset ⇒ open (local). */
  const boxToken = inboundBoxToken(env);
  // The host facts at boot (profile/host-context.ts). The profile in them is only the fallback: the
  // live one is OS's answer (os/profile.ts), read by `hostContext()` below once the provider exists.
  const bootHostContext = readHostContext(env);
  // The daemon's own address for first-party callers (hooks, the shim, MCP helpers): loopback, the
  // bound port and the base path. It is also the only destination that a thread key may be sent to.
  // null until a port is known: a build that never listens tells no thread an address.
  let daemonApi: string | null = opts.port === undefined ? null : `http://127.0.0.1:${opts.port}${basePath}`;
  let shimEnv = opts.shimEnv ?? {};

  // ── The app and the gate ────────────────────────────────────────────────────
  const app = express();
  // One spelling per route (http/canonical-path.ts): the router matches case-sensitively and strictly,
  // and a path that is not in canonical form is refused before any gate or route reads it. Set BEFORE
  // the first `use`: Express reads both settings when it makes the app's router.
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  app.disable('x-powered-by'); // no answer names the framework
  app.use(securityHeaders);
  // Strip the mount prefix ONCE, before anything routes. Everything downstream —
  // all the route mounts, the static handler, the SPA fallback — keeps its existing
  // root-relative paths and is unaware the app is served under a prefix.
  if (basePath) app.use(stripBasePath(basePath));
  app.use(requireCanonicalPath);
  // The live profile, for the parts built before the provider that reads it (the box gate): the
  // fallback until `profileNow` exists further down.
  let profileRef: () => 'business' | 'developer' = () => resolveProfile(null, env);
  const auth = wireAuth({ db, dataDir, mode: opts.auth ?? 'gate', basePath, boxToken, network, profile: () => profileRef(), keys: opts.keys, clock: opts.clock, cfAccess: opts.cfAccess, tailscale: opts.tailscale });
  const { keys } = auth;
  app.locals.keys = keys;
  auth.install(app);
  app.use(createJsonBody()); // 1 MiB; the few routes with big payloads get the large cap (http/json-body.ts)
  app.use(jsonCompression()); // API JSON over 1 KB goes out as br or gzip (http/compress.ts)

  // ── Sockets, events and plugins ─────────────────────────────────────────────
  const sockets = createDaemonSockets();
  const broadcaster = createEventsBroadcaster(sockets.events);
  const ptyManager: PtyLike = opts.pty ?? new PTYManager(shimEnv);
  const pluginsDir = opts.pluginsDir ?? path.join(dataDir, 'plugins');
  const bundledDir = opts.bundledDir === undefined ? path.join(resolveRepoRoot(), 'packages', 'plugins') : opts.bundledDir;
  const pluginSvc = wirePlugins({
    db, dataDir, pluginsDir, bundledDir, broadcaster, keys, runningVersion: getRunningVersion(),
    logDir: platform.logDir(), daemonApi: () => daemonApi ?? '', timers: timersOn,
  });
  const { plugins, marketplaces, installer, skills, threadEvents, pluginHooks, pluginWorkers } = pluginSvc;
  Object.assign(app.locals, { plugins, marketplaces, installer, skills, threadEvents, pluginWorkers });
  const authRequestService = new AuthRequestService(broadcaster);

  // ── Titles and model assist: the user's own sign-ins, then OpenRouter ────────
  // Name once from the first submitted user prompt; transcript activity is a legacy
  // fallback. Titles: Claude Haiku via `claude -p`, then Codex, on the user's own sign-ins, and only
  // then OpenRouter (cli-namer.ts). The CLIs run under the thread spawn env, so Dispatch's saved
  // Claude token signs them in like a thread. With no network the thread keeps its prefix-derived name.
  const secretsService = opts.secretsService ?? new SecretsService(dataDir);
  // The OpenCode/OpenRouter key by its CONFIGURED Doppler name, resolved fresh per attempt so key
  // changes apply without a restart. null (not throw) when Doppler isn't connected.
  const resolveOpenRouterKey = async (): Promise<string | null> => {
    if (!network) return null;
    try { return (await secretsService.getSecret(opencodeKeySecretName(db))) ?? null; }
    catch { return null; }
  };
  const accounts = new AccountsStore(dataDir);
  // THE source of a Claude login for every process that is not a thread (spec 2026-11-23): the
  // account overlay on the base env. Titles, assist, Chat and the probes all take it from here.
  const claudeLogins = claudeLoginSources(accounts, () => spawnEnv.current());
  const titleCliDeps = { env: (accountId?: string) => claudeLogins.processEnv(accountId) };
  const threadConfig = (terminalId: string): Record<string, unknown> | null => {
    try { return JSON.parse(terminalsDb.getById(db, terminalId)?.config || '{}'); } catch { return null; }
  };
  /** Every account assist may sign in as, the default of each harness first; OpenRouter last, when a key is set. */
  const assistSignedIn = async (): Promise<{ harness: AssistHarness; accountId: string }[]> => {
    const out: { harness: AssistHarness; accountId: string }[] = [];
    for (const h of ['claude', 'codex'] as const) {
      const ids = accounts.list(h).map((a) => a.id);
      const def = accounts.defaultId(h);
      // The CLI's own login (`cli`) needs the CLI signed in; an added account needs the CLI installed and its own login.
      const cliOk = (await usable(h, titleCliDeps, 'cli').catch(() => null)) !== null;
      const installed = (await usable(h, { ...titleCliDeps, signedIn: async () => true }).catch(() => null)) !== null;
      for (const id of [def, ...ids.filter((x) => x !== def)]) {
        const ok = id === 'cli' ? cliOk : installed && (h === 'claude' ? !!accounts.claudeToken(id) : accounts.codexSignedIn(id));
        if (ok) out.push({ harness: h, accountId: id });
      }
    }
    if (await resolveOpenRouterKey().catch(() => null)) out.push({ harness: 'openrouter', accountId: 'openrouter' });
    return out;
  };
  // Model assist for plugins (spec section 3.4): the same signed-in CLI the titles use, else the OpenRouter key.
  const assistRunner: AssistRunner | null = opts.assistRunner !== undefined ? opts.assistRunner
    : !network ? null
    : env.DISPATCH_ASSIST_COMMAND ? commandAssistRunner(env.DISPATCH_ASSIST_COMMAND)
    : createAssistRunner({
        cli: titleCliDeps, getApiKey: resolveOpenRouterKey,
        // The account a call signs in as (multi-account): the same overlay a thread on that account gets.
        accountEnv: (h, id) => accounts.spawnEnv(h === 'claude' ? 'claude-code' : 'codex', { accountId: id }),
        defaultAccount: (h) => accounts.defaultId(h),
        // `auto` (coach spec section 5): the signed-in account with the most weekly room, from the usage gauge.
        pickAuto: async () => pickHarness(limits.usageGauge.summary(), await assistSignedIn()),
      });
  const threadAutoNamer = new ThreadAutoNamer(db, broadcaster, network
    ? {
      getApiKey: resolveOpenRouterKey,
      // A title is made on the Claude account of its thread (owner decision 2, spec 2026-11-23); on the default
      // Claude account for a thread of another harness, whose account is not a Claude one.
      cliTitle: (text, terminalId) => firstTitle([claudeTitleGenerator(titleCliDeps), codexTitleGenerator(titleCliDeps)])(
        text, { accountId: claudeLogins.accountForTitle(terminalsDb.getById(db, terminalId)?.type, threadConfig(terminalId)) }),
    }
    : {});

  // ── Threads: SessionService, agents, roles, delivery, status ────────────────
  const sessionService = createSessionService({ db, pty: ptyManager, mcpConfigPath: path.join(privsep() ? runDirFor(dataDir, 'mcp') : dataDir, 'mcp.json'), keys, keyDir: runDirFor(dataDir, 'keys') });
  if (opts.port !== undefined) sessionService.setDaemonPort(opts.port); // corrected by listening() if the daemon falls back to another port
  if (opts.structuredCommand) sessionService.setStructuredCommandOverride(opts.structuredCommand);
  const agentService = new AgentService(db, sessionService, broadcaster, path.join(dataDir, 'runs'));
  // Built ahead of rolesService so it can be handed in as RolesService's push dep — backs the
  // 2-consecutive-failed-nights auto-disable Needs-you (Task 7).
  const apnsKeys = createApnsKeyStore(dataDir);
  // The APNs sender (push/apns.ts). DISPATCH_APNS_ORIGIN is a test seam (D13): only a loopback http origin.
  const apnsOrigin = apnsOriginFromEnv(env.DISPATCH_APNS_ORIGIN);
  if (env.DISPATCH_APNS_ORIGIN && !apnsOrigin) console.warn('[push] DISPATCH_APNS_ORIGIN is not http://127.0.0.1:<port> or http://localhost:<port>; it is ignored.');
  else if (apnsOrigin) console.warn(`[push] DISPATCH_APNS_ORIGIN is on: APNs notifications go to ${apnsOrigin} (a test server on this computer). They do not go to Apple.`);
  const apnsSender = createApnsSender(apnsOrigin ? { origin: () => apnsOrigin } : {});
  const pushService = new PushService(db, {
    vapidDir: dataDir,
    apns: {
      key: () => apnsKeys.get(),
      send: opts.apnsSend ?? apnsSender.send,
      deviceKnown: auth.devices ? (id) => auth.devices!.has(id) : undefined,
      badge: () => inboxUnreadTotal(db),
      fromTag: auth.pushFromTag,
    },
    // "Show message text in notifications" (Settings > Notifications, D7).
    showText: () => gaugeSettings.get(db).notificationText,
    browserKinds: () => { const g = gaugeSettings.get(db); return { chat: g.browserChatReplies, inbox: g.browserInboxItems }; },
    reportAlerts: () => gaugeSettings.get(db).chatReportAlerts,
  });
  // A revoke of a signed-in device, a cap eviction and a stale-token prune remove its APNs token too (D1, D2).
  auth.devices?.onRevoke((id) => { pushService.removeApnsDevice(id); });
  const rolesService = new RolesService({ db, agentService, sessionService, pushService });
  agentService.setRoleRunner(rolesService);
  // Wakes watchers on peer status edges (see sessions/watch-dispatcher.ts).
  // A wake and a worker's notice are written to the delivery outbox first, then delivered (W2-C).
  const outbox = createDeliveryOutbox(db, sessionService, buildWatchDeliver(sessionService));
  const watchDispatcher = new WatchDispatcher(db, outbox);
  // Endless Chat hears every status edge here (a thread's error edge reports); its settles
  // come from the settled listener below.
  let onEndlessStatus: ((terminalId: string, status: string) => void) | null = null;
  const statusService = new StatusService(
    db, broadcaster,
    (id) => threadAutoNamer.notifyActivity(id),
    (terminalId, status) => {
      // Endless first, in its own try: a throw in either hook must not drop the other.
      try { onEndlessStatus?.(terminalId, status); } catch (err) { console.warn('[endless] status edge failed:', err); }
      watchDispatcher.onStatus(terminalId, status);
    },
    (id, prompt) => threadAutoNamer.notifyPrompt(id, prompt),
  );
  subscribeDeliveryOutbox(outbox, statusService);
  // Who started each thread's turn (sessions/turn-source.ts): a turn settles on the committed status.
  statusService.onStatus((terminalId, snapshot) => sessionService.turnSources.onStatus(terminalId, snapshot.status));
  // Plugins observe hook payloads, spawns, declarations and prompts (plugins design, section 3.3).
  statusService.setHookListener((p, id, payload) => threadEvents.onHookPayload(p, id, payload));
  const harnesses = wireHarnesses({ db, sessionService, statusService, threadEvents, env, injected: opts.managers });
  // Hosted box log (os/box-log.ts): each thread's exit, with its harness and exit code. Local: no line.
  if (isHostedBox(env)) {
    for (const [harness, manager] of harnesses.managers) manager.on('exit', (terminalId: string, code?: number) => boxLog('thread.exit', { thread: terminalId, harness, transport: 'structured', exitCode: code ?? null }));
    ptyManager.on('exit', (id: string, code?: number) => {
      let harness: string | null = null;
      try { harness = terminalsDb.getById(db, id)?.type ?? null; } catch { /* the row is gone */ }
      boxLog('thread.exit', { thread: id, harness, transport: 'pty', exitCode: code ?? null });
    });
  }
  // A process that ended runs none of the turns it had queued.
  for (const manager of harnesses.managers.values()) manager.on('exit', (terminalId: string) => sessionService.turnSources.onExit(terminalId));
  ptyManager.on('exit', (id: string) => sessionService.turnSources.onExit(id));
  const journalWiring = wireJournal(db, harnesses.managers.values()); // W3-D: the message journal
  // Memory (spec 2026-11-17-memory-design.md): the daemon-owned store, the event log (one file per
  // project), its routes and the block. No model call.
  const memoryLog = new EventLog(opts.memoryLogDir ?? path.join(dataDir, 'memory', 'log'));
  const memory = new MemoryService({
    log: memoryLog,
    // Chat's messages as the Chat scope (memory/chat-log.ts): read from Chat's own table, no copy. Chat is made below.
    chat: new ChatLog({
      memoryRange: (...a) => endless.store.memoryRange(...a),
      memorySearch: (...a) => endless.store.memorySearch(...a),
      memoryStats: () => endless.store.memoryStats(),
    }),
    db, projects: () => projectsFromDb(db), broadcast: (e) => broadcaster.broadcast(e),
    business: () => profileRef() === 'business', lastSeq: (id) => journalWiring.journal.lastSeq(id) || null,
    // The memory providers: Dispatch's own store, and the harnesses' own memory folders (mirrored, spec 4.8).
    providers: buildProviders({ db, home: os.homedir() }),
    // The Memory tab's Ask: a read-only process of Chat's (endless/service.ts memoryAsk), on a Claude account.
    claudeAccounts: { has: (id) => accounts.has('claude', id), defaultId: () => accounts.defaultId('claude') },
    ask: opts.memoryAsk ?? ((input) => endless.memoryAsk(input)),
    // Turned on (memory is off by default): the conversation catch-up and the provider mirror, once.
    // A switch back on (a pause ended, a thread back on the record, a project remembered again): the cursors move past what is there.
    onBackOn: (threads) => { void memoryTurns.skipAhead(threads).catch((err) => console.warn('[memory] could not move the log cursors on:', err)); },
    onActive: () => {
      void memoryTurns.catchUp().catch((err) => console.warn('[memory] conversation catch-up failed:', err));
      setImmediate(() => { try { memory.syncProviders(); } catch (err) { console.warn('[memory] provider sync failed:', err); } });
    },
  });
  // The event log (L2): every thread's events, appended when a thread settles and once at start.
  const transcriptFiles = new ThreadTranscripts(db);
  const memoryTurns = new TurnIndexer({
    db, journal: journalWiring.journal, log: memoryLog, locate: (id) => transcriptFiles.transcriptLocation(id),
    active: () => memory.active(), paused: () => memory.available() && memory.settings().paused, skip: (id) => memory.keepsOut(id),
  });
  // Idle thread processes (os/process-reaper.ts): only when the host sets DISPATCH_IDLE_PROCESS_MINUTES or
  // DISPATCH_MAX_LIVE_PROCESSES. A local install sets neither: no reaper, no hook, nothing changes.
  const processReaper = createProcessReaper({
    db, managers: harnesses.managers,
    stop: (id) => sessionService.stopTerminal(id),
    log: (event, fields, level) => { if (isHostedBox(env)) boxLog(event, fields, level); else console.log(`[reaper] ${event} ${JSON.stringify(fields)}`); },
    ...(opts.clock ? { now: opts.clock } : {}),
  });
  processReaper?.attach();
  // The memory guard (os/memory-guard-host.ts): only when the host sets DISPATCH_MEMORY_GUARD=1. A local
  // install does not: no guard, no helper process, nothing changes. Started by the timers.
  const WITH_TURN = new Set(['working', 'needs_input']);
  const memoryGuard = createMemoryGuardHost({
    threads: () => (db.prepare('SELECT id, pid, status FROM terminals WHERE archived_at IS NULL AND pid > 1').all() as Array<{ id: string; pid: number; status: string }>)
      // The saved pid of a thread that is not running here can name another process by now.
      .filter((t) => ptyManager.isAlive(t.id) || !!sessionService.structuredManagerForTerminal(t.id)?.isAlive(t.id))
      .map((t) => ({ id: t.id, pid: t.pid, working: WITH_TURN.has(t.status) })),
    tell: (id, text) => { sessionService.sendThreadMessage(id, text); },
    notice: (id, message) => { sessionService.structuredManagerForTerminal(id)?.postEvent?.(id, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message }); },
    interrupt: (id) => sessionService.interrupt(id),
    log: (event, fields, level) => { if (isHostedBox(env)) boxLog(event, fields, level); else console.log(`[memory-guard] ${event} ${JSON.stringify(fields)}`); },
    ...(opts.clock ? { now: opts.clock } : {}),
  });
  wireRestoredQuestions(db, sessionService, harnesses.managers.values(), statusService); // a pending question survives a restart (W2-C)
  agentService.setLifecycleService(statusService);
  // An automation run asked for an approval: its thread and its run need the person, and the person hears it.
  sessionService.heldApprovals.onChange = (id, front) => {
    if (!db.open) return;
    const run = agentService.noteRunApproval(id, !!front);
    if (!run) return;
    if (!front) return statusService.markWorking(id, 'Working…');
    statusService.markNeedsInput(id, `Needs approval: ${front.toolName ?? 'tool'}`);
    const t = threadPushTitle(db, id);
    if (t) void pushService.notifyThread({ terminalId: id, sessionId: t.sessionId, title: t.title, body: 'Needs your approval' });
  };
  sessionService.heldApprovals.onLost = (id, lost) => {
    // A run that ends or is stopped closes the connection too: only a run that goes on without the call tells the person.
    setTimeout(() => {
      if (!db.open || !agentService.noteRunApprovalLost(id, lost.toolName ?? 'tool')) return;
      const t = threadPushTitle(db, id);
      if (t) void pushService.notifyThread({ terminalId: id, sessionId: t.sessionId, title: t.title, body: 'An approval ended with no answer, and the action did not run' });
    }, 1000).unref();
  };
  statusService.onHarnessCommitted((event) => { if (event.type === 'process.exited') rolesService.handleTerminalExit(event.terminalId); });

  // ── Chat (spec 2026-10-13): its own Claude manager, so its turn and compaction
  // processes never reach SessionService's thread listeners. ───────────────────
  const endlessManager: IStructuredManager = new ClaudeStructuredSessionManager();
  // Chat on Codex (owner, 2026-11-28): its own app-server, started at the first Codex turn, so a Chat
  // turn never shares a process (or its argv and env) with a Pretty Codex thread.
  const endlessCodexManager: IStructuredManager = new CodexStructuredSessionManager();
  const ledgerService = wireLedger(db, sessionService, broadcaster);
  const endless = new EndlessService({
    ledger: ledgerService,
    db, broadcaster, manager: endlessManager, codexManager: endlessCodexManager,
    // Chat runs on the account it was switched to, else the default Claude account (spec 2026-11-23,
    // changed 2026-11-27), read at each turn.
    claudeLoginEnv: (accountId) => claudeLogins.overlay(accountId),
    claudeAccounts: { has: (id) => accounts.has('claude', id), defaultId: () => accounts.defaultId('claude') },
    chatDir: agentDirFor(dataDir, 'chat'),
    home: os.homedir(),
    // A turn the user starts gets the servers a thread gets from Dispatch (owner, 2026-11-13: "all
    // tools should be given to Chat"): Doppler and every integration. Read at each such turn, after
    // the build, so the services declared below exist by then.
    toolSpecs: () => {
      const sec = secretsService.getServerSpec();
      osSkills.beforeSpawn();
      return [...(sec ? [sec] : []), ...integrationsService.getServerSpecs(), ...osConnections.getServerSpecs()];
    },
    limits: limitsFromEnv(env.DISPATCH_ENDLESS_LIMITS),
    openRouterKey: resolveOpenRouterKey,
    finalOutput: (id) => sessionService.finalOutput(id),
    activeModel: (id) => sessionService.activeModel(id),
    conversation: (id, o) => sessionService.getConversation(id, o),
    pendingPermission: (id) => sessionService.getPendingPermission(id),
    // 4.22.0: a Chat turn that replied or failed notifies the owner (design 6.2 rule 1). Never awaited.
    onTurnDone: (t) => { void pushService.notifyChat(t); },
    onApproval: (t) => { void pushService.notifyChatApproval({ title: approvalTitle(t.toolName, t.input) }); },
    reportAlerts: () => gaugeSettings.get(db).chatReportAlerts,
  });
  // 4.22.0: the notify thread tool. Its Chat row goes to the service built here, never the opts.endless stand-in.
  const notifier = createThreadNotifier({ db, push: pushService, logNotice: (id, text) => endless.logNotice(id, text), limits: pushService.noticeLimits });
  // Stage 2: a thread Chat started reports when it settles (finished or asking) or fails.
  endless.setKeyRegistry(keys);
  statusService.addThreadSettledListener(({ terminalId, threadStatus }) => endless.onThreadSettled({ terminalId, threadStatus }));
  statusService.addThreadSettledListener(({ terminalId }) => {
    memoryTurns.schedule(terminalId);
    // A settled thread may have written its harness's memory: sync its project's mirror (nothing while memory is off).
    const sessionId = terminalsDb.getById(db, terminalId)?.session_id;
    if (sessionId) setImmediate(() => { try { memory.syncProviders({ sessionId }); } catch (err) { console.warn('[memory] provider sync failed:', err); } });
  });
  onEndlessStatus = (terminalId, status) => endless.onThreadStatus(terminalId, status);
  // Chat voice mode (2026-11-28): a voice model in front of Chat. It holds the voice key and the open session.
  // Through the plugin registry: a voice send's plugin:data then reaches the registry's taps too (a shared
  // thread's Inbox tab follows it); every other event goes to the same broadcaster as before.
  const voiceEvents: EventBroadcaster = { broadcast: (e) => plugins.broadcast(e) };
  // 4.18.0 Talk to a thread: the same engine with a thread as its target (voice/targets/thread.ts).
  const voiceThreadDeps: ThreadDeps = {
    terminal: (id) => {
      const t = sessionService.getTerminal(id);
      if (!t || t.archivedAt) return null;
      const cfg = t.config as Record<string, unknown>;
      return {
        id, label: t.label || 'thread', projectName: sessionService.get(t.sessionId)?.name ?? '', type: t.type,
        transport: cfg.transport === 'structured' ? 'structured' : 'pty',
        ...(typeof cfg.mission === 'string' && cfg.mission.trim() ? { mission: cfg.mission } : {}),
      };
    },
    status: (id) => { const s = statusService.snapshot(id); return s ? { status: s.status, activity: s.activity } : null; },
    tail: (id, limit) => sessionService.conversationTail(id, limit),
    pending: (id) => sessionService.getPendingPermission(id),
    answerPermission: (id, requestId, d) => {
      const ok = sessionService.answerPermission(id, requestId, d);
      if (ok && !sessionService.getPendingPermission(id)) statusService.markWorking(id, 'Working…');
      return ok;
    },
    // As POST /api/terminals/:id/message with source 'user': a PTY gets it typed in and is marked working.
    send: (id, text) => {
      const sent = sessionService.sendThreadMessage(id, text, 'user');
      sessionService.noteUserPrompt(id, sent.delivered ?? text, 'user');
      sessionService.noteUserMessageToAgent(id, text);
      if (sent.transport === 'pty') statusService.markWorking(id, 'Thinking…');
      return { transport: sent.transport };
    },
    interrupt: (id) => sessionService.interrupt(id),
    manager: (id) => {
      const t = sessionService.getTerminal(id);
      return t && (t.config as Record<string, unknown>).transport === 'structured' ? sessionService.structuredManagerForTerminal(id) ?? null : null;
    },
    onStatus: (listener) => statusService.onStatus((id, s) => listener(id, { status: s.status, activity: s.activity })),
    lastOutcome: (id) => {
      const o = (sessionService.getTerminal(id)?.config as { lastOutcome?: { summary?: string; at?: string } } | undefined)?.lastOutcome;
      return o?.summary && o.at ? { summary: o.summary, at: o.at } : null;
    },
  };
  const voice = new VoiceService({
    db, secrets: secretsService, broadcaster: voiceEvents, chat: () => opts.endless ?? endless, env,
    thread: (id) => (voiceThreadDeps.terminal(id) ? createThreadTarget(id, voiceThreadDeps) : null),
    finalOutput: (id) => sessionService.finalOutput(id),
    // 4.18.0: the mind of the pipeline providers, on the default Claude account, in Chat's folder.
    mindSpawn: mindSpawner({ cwd: agentDirFor(dataDir, 'chat'), env: () => claudeLogins.processEnv() }),
  });
  voice.threadProject = (id) => sessionService.getTerminal(id)?.sessionId ?? null;
  // Chat's sign-in pill (endless/signed-out.ts): a thread Chat started that stops on its login is recorded.
  const stopChatSignedOut = wireChatThreadSignedOut({ db, managers: harnesses.managers.values(), record: endless.signedOut });

  // ── Sign-ins, accounts and limits ───────────────────────────────────────────
  // Terminal-free Claude login (design doc §11.2). Its token is injected by the spawn-env refresh,
  // so a box authenticated mid-session takes effect on the next spawn without a daemon restart.
  const claudeLogin = new ClaudeLoginService(dataDir);
  // A hosted box (or DISPATCH_CLAUDE_LOGIN=cli) signs in with Claude Code's own `claude auth login`:
  // no token is read, kept or injected (auth/claude-cli-login.ts). A local install keeps setup-token.
  if (useCleanClaudeLogin(env)) {
    claudeLogin.useCleanLogin(new ClaudeCliLogin({ env: () => childEnv(spawnEnv.current()) }), { ownerEmail: env.DISPATCH_OWNER_EMAIL });
  } else {
    // A local install: one account can be signed in the same way, in a folder of its own, so that it
    // keeps its claude.ai connectors (spec 2026-11-24). Every other sign-in stays setup-token.
    claudeLogin.useFolderLogin(new ClaudeCliLogin({ env: () => childEnv(spawnEnv.current()) }));
  }
  // An account signed in with a folder of its own (a hosted added account, or a local full sign-in).
  const localInstall = !useCleanClaudeLogin(env);
  claudeLogin.onAccountConfigDir = ({ id, label, configDir, status }) => {
    // A local install: the new folder takes over "the first run is done" and the trusted project
    // folders of this computer, so its first interactive thread does not open on Claude Code's
    // first-run screen (auth/claude-account-state.ts). A hosted box has its own image state.
    // Only for a NEW account: "Sign in again" must not change what the account already says.
    if (localInstall && !accounts.has('claude', id)) seedAccountClaudeState(configDir);
    accounts.upsertClaudeConfigDir({ id, label, configDir, ...(status.email ? { email: status.email } : {}), ...(planOf(status) ? { plan: planOf(status)! } : {}) });
    endless.signedOut.signedIn('claude', id); // Chat's sign-in pill: this account works again
  };
  // Added Codex accounts sign in with `codex login --device-auth` under the threads' spawn env
  // (PATH with the bundled tools), so it runs the same `codex` the threads do.
  const codexLogin = new CodexLoginService({
    env: () => childEnv(spawnEnv.current()),
    isSignedIn: (home) => fs.existsSync(path.join(home, 'auth.json')),
  });
  // Antigravity's in-app sign-in (auth/agy-login.ts): ONE for the daemon, shared by the Setup screen
  // (the CLI login) and Settings → Accounts (an added account, with its HOME). One attempt runs at a
  // time; a start for another login ends the one that waits (plan 2026-12-08 Task 13).
  const agyLogin = new AgyLogin();
  // The environment of an added Antigravity account: its home folder made first, then the threads'
  // spawn env with the account's HOME over it.
  const agyEnv = (accountId: string): Record<string, string> => {
    accounts.prepare('antigravity', { accountId });
    return childEnv(spawnEnv.current(), accounts.spawnEnv('antigravity', { accountId }), { BROWSER: 'true' });
  };
  // The sign-in check of the account list (routes/accounts.ts) makes no links: the thread start and the
  // sign-in build the account's home (review A10). A home not built yet reads as not signed in.
  const agySignedIn = (accountId: string) => agySignedInWith(childEnv(spawnEnv.current(), accounts.spawnEnv('antigravity', { accountId }), { BROWSER: 'true' }));
  // Live Antigravity models (`agy models`): asks the default account first, then falls back to the
  // CLI login and any other added accounts so whichever login is signed in supplies the picker list.
  const agyModels = new AgyModelSource({
    envs: () => {
      const base = spawnEnv.current();
      const defId = accounts.defaultId('agy');
      const envs: Record<string, string>[] = [childEnv(base, accounts.spawnEnv('antigravity', { accountId: defId }), { BROWSER: 'true' })];
      if (defId !== 'cli') envs.push(childEnv(base, { BROWSER: 'true' }));
      for (const a of accounts.view().agy) {
        if (a.isCli || a.id === defId) continue;
        envs.push(childEnv(base, accounts.spawnEnv('antigravity', { accountId: a.id }), { BROWSER: 'true' }));
      }
      return envs;
    },
  });
  const limits = wireLimits({
    db, env, sessionService, statusService, endless, endlessManager, claudeManager: harnesses.claude,
    accounts, claudeLogin, pushService, broadcaster, spawnEnv: () => spawnEnv.current(), network, clock: opts.clock,
  });
  const { usageLimits, limitSnapshots, usageGauge } = limits;
  // A thread whose login failed (os/auth-stop.ts). Hosted: its process is stopped once the turn ends (~185 MB
  // each). Local: the process stays, so the chat keeps its sign-in card; the next message replaces it first,
  // because a running `claude` keeps the login it started with ("Sign in again" on an added account saves a
  // NEW token that only a new process receives). Only Claude: the other harnesses share a process or hold no
  // login in their env.
  const stopAuthWatch = isHostedBox(env) || useCleanClaudeLogin(env)
    ? wireStopOnAuthFailure({ managers: harnesses.managers.values(), stop: (id) => sessionService.stopTerminal(id), onAuthFailure: () => claudeLogin.noteAuthFailure() })
    : wireRestartOnAuthFailure([harnesses.claude]);
  // Fleet totals are a read-only projection of the canonical analytics ledger.
  const usage = new UsageRecorder(db);
  wireThreadSettledPush(db, statusService, pushService);
  wirePtyUsageCapture(db, statusService, sessionService, broadcaster);
  rolesService.wireSettled(statusService);
  // Accounts per harness (multi-account spec 2026-11-06). The single saved login of earlier
  // versions becomes the account `saved`; a login started for a new account lands here, and the
  // profile call fills in its email, account id and plan.
  accounts.migrateSavedClaudeToken(claudeLogin.getToken());
  // "Is this Claude account signed in", for the account a process will run on (spec 2026-11-23).
  // A token account: a token is stored. A hosted account: Claude Code's own status in its folder.
  // The CLI login: the CLI's own answer, and never the old saved token (it is no longer a login
  // of its own: the migration above made it an account).
  const claudeAccountSignedIn = makeClaudeSignedIn({
    accounts, usesCleanLogin: () => claudeLogin.usesCleanLogin,
    cliStatus: (o) => claudeLogin.cliStatus(o ?? {}),
    machine: async () => (await detectProvider('claude')).signedIn,
  });
  setClaudeSignedInSource(claudeAccountSignedIn);
  const boxAuthenticated = makeBoxClaudeAuthenticated({
    usesCleanLogin: () => claudeLogin.usesCleanLogin, cleanAuthenticated: () => claudeLogin.isAuthenticated(),
    signedIn: () => claudeAccountSignedIn(),
  });
  claudeLogin.onAccountToken = async (token, label, accountId) => {
    // Profile first, so signing an existing account in again updates it (adoptClaudeLoginToken).
    // With an account id ("Sign in again", W1-H) that account's token is replaced in place.
    const account = await adoptClaudeLoginToken(accounts, token, label, fetchClaudeProfile, accountId);
    endless.signedOut.signedIn('claude', account.id); // Chat's sign-in pill: this account works again
    // The page shows the account and, when it is not the default, asks before the default changes.
    return { id: account.id, label: account.label, isDefault: accounts.defaultId('claude') === account.id };
  };
  // A sign-in from the generic card lands in an account too (spec 2026-11-23): the old single
  // file is not written any more, so no login exists that the Accounts page does not show.
  claudeLogin.genericTarget = () => genericClaudeSignInTarget(accounts);

  // ── Secrets, integrations, tools and the spawn env ──────────────────────────
  // Doppler secrets: token-backed connection + per-spawn injection (DOPPLER_* env +
  // an MCP server) so Claude Code / Codex agents can add & retrieve secrets.
  const sharedSeam = opts.sharedIntegrations;
  const integrationsService = new IntegrationsService(db, integrationLauncher(dataDir), () => { const st = secretsService.status(); return st.connected && st.enabled; },
    { ...(sharedSeam?.mcpRemoteConfigDir ? { mcpRemoteConfigDir: () => sharedSeam.mcpRemoteConfigDir! } : {}), noBrowserDir: () => noBrowserDir(dataDir) });
  // One shared copy of each remote integration (integrations/shared-proxy.ts). Only with the built bridge
  // (a tsx dev run keeps the per-thread servers) and once the daemon's address is known.
  const sharedBridge = sharedSeam?.bridgePath ?? integrationBridgePath();
  const resolveIntegrationRefs = async (names: string[]): Promise<Record<string, string>> => {
    const st = secretsService.status();
    const out: Record<string, string> = {};
    for (const n of names) {
      let v: string | null = null;
      if (st.connected && st.enabled) { try { v = await secretsService.getSecret(n); } catch { v = null; } }
      // The fallback is the environment a child gets, never a credential of the daemon's own.
      if (typeof v !== 'string') v = inheritedEnv(env)[n] ?? null;
      if (typeof v === 'string') out[n] = v;
    }
    return out;
  };
  const sharedIntegrations = sharedBridge ? new SharedIntegrations({
    list: () => integrationsService.list(),
    signInOf: (i) => integrationsService.signInOf(i),
    signInDirOf: (i) => integrationsService.signInDirOf(i),
    markOAuth: (i) => integrationsService.markOAuth(i.id),
    resolve: resolveIntegrationRefs,
    dataDir,
    env,
    ...(sharedSeam ? { command: sharedSeam.command } : {}),
    ...(sharedSeam?.fetch ? { fetch: sharedSeam.fetch } : {}),
    serving: () => env.DISPATCH_SHARED_INTEGRATIONS !== '0',
  }) : null;
  // "Always allow" for a server's question, per server and tool (structured/question-rules.ts).
  setQuestionRules(new QuestionRules(() => appState.get(db, 'server_question_rules'), (v) => appState.set(db, 'server_question_rules', v)));
  // Every row's status and the check with no thread involved (integrations/health.ts).
  const integrationHealth = new IntegrationHealth({ shared: sharedIntegrations, resolve: resolveIntegrationRefs, env });
  // DISPATCH_SHARED_INTEGRATIONS=0 puts every thread back on its own copy (the way back, docs/integrations.md).
  if (sharedIntegrations && sharedBridge) {
    integrationsService.setShared({ specFor: (i) => (daemonApi && env.DISPATCH_SHARED_INTEGRATIONS !== '0' ? sharedIntegrations.specFor(i, daemonApi, sharedBridge) : null) });
  }
  // Tools brokered by OS, resolved per spawn (design §4.2.1).
  const osConnections = new OsConnectionsProvider({ baseUrl: env.OS_BASE_URL, boxToken: osBoxToken(env), ownerEmail: env.DISPATCH_OWNER_EMAIL });
  // OS's tool list: which company systems get a server (os/tools-proxy.ts). Follows every change of OS's answer.
  const osToolCatalog = new OsToolCatalog({ provider: osConnections });
  if (osConnections.enabled) osToolCatalog.start();
  // The platform's connection skills (os/os-skills.ts): at start and every 15 minutes (timers.ts), and
  // before each spawn. Same box headers as the connections fetch. Nothing on a local install.
  const osSkills = new OsSkillsSync({
    baseUrl: osConnections.osBaseUrl(), headers: () => osConnections.boxHeaders(),
    enabled: osConnections.enabled && network, target: osSkillsTarget(env),
  });
  // Claude Code's forced login (os/login-policy.ts): a root-owned drop-in, present unless the platform's
  // CURRENT answer grants a company Claude model and turns the person's own login off. Fail closed: it is
  // written at start, before the platform answers. Hosted boxes only; a daemon that is not root changes nothing.
  let osBootSettled: ((s: OsConnectionsState) => boolean) | undefined;
  if (isHostedBox(env)) {
    const gateway = env.DISPATCH_ALLOW_MODEL_GATEWAY?.trim() === '1';
    let lastForced: boolean | null = null;
    let lastProblem: string | null = null;
    const loginListeners = new Set<() => void>();
    const followLogin = () => {
      const r = syncLoginPolicy(osConnections.modelAccess(), { gateway });
      if (r.forced !== lastForced || r.problem !== lastProblem) boxLog('claude.login-policy', { forced: r.forced, ...(r.problem ? { problem: r.problem } : {}) }, r.problem ? 'warn' : 'info');
      lastForced = r.forced;
      lastProblem = r.problem;
      for (const fn of loginListeners) { try { fn(); } catch { /* a listener never breaks the policy */ } }
    };
    followLogin();
    osConnections.onChange(followLogin);
    // The quick re-asks after start (boot-recover.ts) go on until the forced login could be lifted, or
    // until they run out: an answer that grants the company model a few seconds late is not left to
    // the next minute's poll. No answer keeps the login forced (fail closed).
    osBootSettled = (s) => s.reachable && (gateway || mayLiftForcedLogin(s.modelAccess));
    osConnections.onBootSettled(() => { for (const fn of loginListeners) { try { fn(); } catch { /* as above */ } } });
    // A company-model thread waits for the decision instead of starting into a forced login.
    // The gateway's text is on the box before a company thread starts: the thread's prompt carries it.
    osToolCatalog.onFirstAsk(() => { for (const fn of loginListeners) { try { fn(); } catch { /* as above */ } } });
    setCompanyLoginGate({
      decision: () => {
        if (osToolCatalog.pendingFirstAsk()) return { state: 'waiting' };
        if (companyClaudePermitted(env)) return { state: 'ready' };
        if (!osConnections.bootSettled) return { state: 'waiting' };
        const st = osConnections.snapshot();
        return { state: 'refused', reason: companyRefusalReason(st.modelAccess, st.fetchedAt !== null, lastProblem) };
      },
      onChange: (fn) => { loginListeners.add(fn); return () => { loginListeners.delete(fn); }; },
      markStarting: (id) => statusService.markWorking(id, COMPANY_STARTING_ACTIVITY),
      markFailed: (id) => statusService.setTerminalState(id, 'error'),
    });
  }
  // ONE profile for this daemon: OS's live answer (kept while OS is unreachable), else DISPATCH_PROFILE,
  // else business on a hosted box / developer locally. The gate, the sockets, the page and every spawn read it.
  const profileNow = () => resolveProfile(osConnections.snapshot().profile, env);
  setProfileSource(profileNow);
  // Company models (os/company-model.ts): what the platform grants now, and whether the person has a
  // Claude login of their own a thread could use (the account the thread names, else the default).
  setCompanyModelSource({
    access: () => osConnections.modelAccess(),
    proxy: () => osConnections.modelProxy(),
    personalClaudeSignedIn: async (config) => (await claudeAccountSignedIn(claudeLogins.accountOf(config))) === true,
  });
  profileRef = profileNow;
  const hostContext = () => liveHostContext(bootHostContext, { profile: profileNow(), osPublicUrl: osConnections.snapshot().osPublicUrl });
  // The business profile's table and what its guard may ask (profile/business-gate.ts). The guard is the
  // first handler of every route; it reads this state per request, so a profile change applies at once.
  const routeIds = new WeakMap<object, string>();
  const gateState: BusinessGateState = {
    profile: profileNow,
    table: BUSINESS_ROUTES,
    ids: routeIds,
    facts: {
      thread: (id) => {
        const row = terminalsDb.getById(db, id);
        if (!row) return null;
        let config: Record<string, unknown> = {};
        try { const parsed = JSON.parse(row.config || '{}'); if (parsed && typeof parsed === 'object') config = parsed; } catch { /* an unreadable config is an empty one */ }
        return { type: row.type, config };
      },
      projectsRoot: () => businessProjectsRoot(),
    },
    keyKind: (req) => {
      try { const p = principalOf(req); return p.kind === 'owner' || p.kind === 'none' ? null : p.kind; } catch { return null; }
    },
  };
  app.locals[GATE_LOCAL] = gateState;
  const toolsBase = opts.toolsDir ?? runDirFor(dataDir, 'tools');
  // Whether each bundled CLI can really sign in from a thread: runs its authCheck with the
  // thread spawn env (kept current by the refresh below), not this daemon's bare env.
  const toolsAuth = new ToolAuthProber({ base: toolsBase });
  wireSessionService(sessionService, {
    onUserPrompt: (id, text, source) => { if (source === 'user') { threadAutoNamer.notifyPrompt(id, text); notePersonMessage(db, new Date()); } threadEvents.onPrompt(id, text, source); },
    onSpawned: (id, tools) => threadEvents.onSpawned(id, tools),
    onStatusDeclared: (id, decl) => threadEvents.onStatus(id, decl),
    // Plugins, then skills, then the memory block (spec 2026-11-17-memory-design.md, section 4.3): every harness.
    pluginInjection: (harness, sessionId) => {
      const inj = plugins.modelInjection(harness);
      return { ...inj, prompts: [...inj.prompts, ...skills.injection(sessionId, harness), ...memory.injection(sessionId, harness)], memoryTools: memory.available() };
    },
    terminalStatusWriter: (id, status) => statusService.setTerminalState(id, status),
    onTerminalChanged: (sessionId) => broadcaster.broadcast({ type: 'session:tabs-changed', sessionId }),
    usageLimits,
    wakeWorkingMarker: (id) => statusService.markWorking(id, 'Thinking…'),
    // `threadLogin` makes the account's files first (an Antigravity account's home folder, made again at
    // each start: spec 5.3), then gives the account and its environment from one answer, so a figure the
    // process reports is filed under the account its env was built for (plan 2026-12-21, 2.2).
    accountLogin: (type, config) => { const l = accounts.threadLogin(type, config); return { accountId: l.accountId, env: { ...l.env, ...secretsService.getThreadTokenEnv(config) } }; },
    accountDirectory: accounts.directory(),
    secretsServerSpec: () => ({ spec: secretsService.getServerSpec(), prompt: secretsService.getSystemPrompt() }),
    // OS's standing instruction (systemPrompt of /api/dispatch/connections) goes into every thread's
    // prompts the way the Doppler note does (Claude --append-system-prompt, Codex developerInstructions,
    // Grok --rules, OpenCode's rules file), but on its own wire: a box with no Doppler gets it too.
    osPrompt: () => osConnections.getSystemPrompt(),
    // The company tools (os/os-servers.ts): one server per company system that has a tool for this
    // person (a not-connected one has its `connect` tool), reaching OS only through this daemon's
    // loopback route (os/tools-proxy.ts). A running thread keeps the SET of servers it started with;
    // the tools of each change live (list_changed). A new system reaches the next spawn.
    integrationsSpecs: () => {
      // Called once per spawn: the platform's skills are asked for again behind it (coalesced).
      osSkills.beforeSpawn();
      const specs = [...integrationsService.getServerSpecs(), ...osConnections.getServerSpecs()];
      if (osConnections.osToolsUrl() && daemonApi) specs.push(...osSystemServerSpecs(daemonApi, systemsForSpawn(osConnections, osToolCatalog)));
      return specs;
    },
    toolsAwareness: () => {
      // Sync, so it can only serve the cache; a stale one is refreshed behind this spawn.
      // Not without the network: the check runs each bundled CLI, and a test's tools folder can be a real one.
      if (network && toolsAuth.isStale()) void toolsAuth.refresh();
      const cli = awarenessNote(toolStatuses({ base: toolsBase, env: toolsAuth.threadEnv(), checks: toolsAuth.snapshot().results }));
      // A hosted image lists its document tools in /etc/dispatch/tools.json: one line points to it.
      return [cli, imageToolsNote()].filter(Boolean).join('\n\n');
    },
  });
  const spawnEnv = wireSpawnEnv({
    db, dataDir, env, toolsBase, shimEnv: () => shimEnv, daemonApi: () => daemonApi,
    claudeLogin, osConnections, secretsService, toolsAuth, ptyManager,
    managers: () => [harnesses.claude, endlessManager, endlessCodexManager, ...harnesses.extra.values()],
    opencode: () => harnesses.extra.get('opencode'),
  });
  secretsService.onChange(spawnEnv.refresh);
  // A new login reaches every spawn env first; then Chat's failed summaries run again with it.
  claudeLogin.onChange(() => { spawnEnv.refresh(); endless.retryCompaction(); });
  spawnEnv.refresh();

  // ── CLI (PTY) threads, the watchdog and the routes ──────────────────────────
  const { terminalMonitor } = wirePty({ db, ptyManager, broadcaster, agentService, statusService, authRequestService, usageLimits, threadAutoNamer });
  // Stall watchdog (W1-D): flags a working thread that sent no frame for 10 minutes
  // (DISPATCH_STALL_MINUTES). It only flags. It rides the scheduler tick (daemon/timers.ts); it has no timer.
  const stallWatchdog = createDaemonStallWatchdog({
    db, broadcaster,
    lastFrameAt: (id) => sessionService.structuredManagerForTerminal(id)?.lastFrameAt?.(id) ?? ptyManager.lastOutputAt(id),
    ...(opts.clock ? { now: opts.clock } : {}),
  });
  app.locals.stallWatchdog = stallWatchdog; // GET /api/terminals/stalls reads it
  // The "why" panel (W2-G) reads the saved notices and questions of W2-C.
  app.locals.deliveryOutbox = outbox;
  app.locals.pendingQuestions = { get: (id: string) => pendingQuestionsDb.get(db, id) };
  // Per-box state projection for the OS control plane (design §4.4.5); started by the timers.
  const boxHeartbeat = new HeartbeatService(db, () => ({
    // Token mode: the sign-in is an account now, so the old single file no longer says it (review of #189).
    authenticated: boxAuthenticated(),
    toolsReachable: osConnections.snapshot().reachable,
    usage7d: usage.total(7),
    usageByModel7d: usage.byModel(7),
    // Fleet management (OS contract "Fleet management"): each is best effort; a failed read leaves the key out.
    usage24h: bestEffort(() => usage.total(1)),
    usageLimits: bestEffort(() => compactLimits(usageGauge.summary())),
    disk: bestEffort(() => diskUse(os.homedir(), dataDir)),
    memory: bestEffort(() => memoryGuard?.snapshot()),
    pluginJobs: pluginWorkers.scheduledJobs(),
  }), { onAccepted: (beat) => { if (beat.memory) memoryGuard?.heartbeatAccepted(beat.memory); } });

  // Company tools (os/tools-proxy.ts): the loopback route of each company-system server, and the
  // state the Company connections panel reads. On a local install OS is not configured, so the routes
  // answer "not hosted" and inject nothing. Mounted by mountApiRoutes (osRouters) with approvals and continuity.
  const osRouters = [
    createOsToolsRouter({
      provider: osConnections,
      catalog: osToolCatalog,
      onUnreachable: (terminalId, message) => {
        sessionService.structuredManagerForTerminal(terminalId)?.postEvent?.(terminalId, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message });
      },
      // An export result is saved into the thread's working folder (os/export-download.ts), the folder its process runs in.
      workspaceFor: (terminalId) => {
        const row = terminalsDb.getById(db, terminalId);
        if (!row || row.archived_at) return null;
        const dir = row.working_dir || sessionsDb.getById(db, row.session_id)?.working_dir;
        return dir ? expandHome(dir) : null;
      },
      exportScratchDir: path.join(dataDir, 'export-downloads'),
      // `x-dispatch-turn-source` on every call to the platform (sessions/turn-source.ts).
      turnSourceFor: (terminalId) => sessionService.turnSourceOf(terminalId),
    }),
    // Company models (os/model-relay.ts): a company-model Claude thread's Messages traffic, to the platform's proxy.
    createModelRelayRouter({
      access: () => osConnections.modelAccess(),
      proxy: () => osConnections.modelProxy(),
      boxHeaders: () => osConnections.boxHeaders(),
      thread: (id) => {
        const row = terminalsDb.getById(db, id);
        if (!row || row.archived_at) return null;
        let config: Record<string, unknown> = {};
        try { const parsed = JSON.parse(row.config || '{}'); if (parsed && typeof parsed === 'object') config = parsed; } catch { /* an unreadable config is an empty one */ }
        return { type: row.type, config };
      },
      turnSourceFor: (terminalId) => sessionService.turnSourceOf(terminalId),
    }),
    createApprovalsRouter(db, sessionService, statusService),
    createContinuityRouter(db, sessionService),
  ];
  bootAnalytics(db, dataDir);
  // Share a thread live (spec 2026-12-01): the owner's shares, their outbound host sockets and the viewer prompts.
  // The tool gate's PreToolUse command hook and the per-thread marker files (share/gate-hook.ts, turns.ts):
  // it fails closed, where an HTTP hook would let a tool run while the daemon is down.
  const shareGateDir = markerDir(dataDir);
  const shareGateScript = installGateHook(shareGateDir);
  const shareGateReady = new GateReadiness();
  const shareGateCtx = { ownHosts: [os.hostname()], ownPorts: [] as number[] };
  const shareInbox = new InboxSecretStore(db, dataDir);
  // Share tabs (2026-12-02): plugin tabs (the Inbox first) and the read-only Files tab on the viewer page.
  const shareTabs = new ShareTabsSource({
    db, plugins, home: os.homedir(), image: inboxImageReader(db, dataDir),
    files: new ShareFiles({ policy: shareTabsPathPolicy(db), secretRoots: shareTabsSecretRoots(dataDir) }),
  });
  const share = new ShareService({
    tabs: shareTabs,
    // The free relay (lookwith.me) is the default share server while the owner has none of their own; its install
    // token lives like the owner secret (Keychain on macOS, the 0600 file elsewhere).
    db, config: new ShareServerConfigStore(dataDir, defaultVault(), { hostedUrl: hostedShareUrl(), tokenVault: defaultVault(undefined, undefined, KEYCHAIN_INSTALL_ACCOUNT) }),
    turns: new TurnStore(db, shareGateDir),
    gateReady: (tid) => shareGateReady.has(tid),
    gateHookSeen: (tid) => shareGateReady.seen(tid),
    inFlight: (tid) => (harnesses.claude instanceof ClaudeStructuredSessionManager ? harnesses.claude.inFlight(tid) : 0),
    gate: shareGateCtx,
    // Never shown to a viewer, whatever Hide secrets says (viewer-scrub.ts): Dispatch's folders become [dispatch].
    viewerScrub: { dirs: [dataDir, shareGateDir, runDirFor(dataDir, 'hooks')] },
    ownerName: ownerDisplayName,
    knownSecrets: () => {
      const out = secretsService.knownValues();
      try { for (const r of shareInbox.list()) { const v = shareInbox.readValue(r.id); if (v) out.push(v); } } catch { /* none */ }
      return out;
    },
    // The daemon's access token (security review 2, M9): masked even with Hide secrets off. Thread keys are
    // masked by their shape (share/mask.ts).
    alwaysSecrets: () => {
      try { const t = readAccessToken(dataDir); return t ? [t] : []; } catch { return []; }
    },
    threads: {
      get: (tid) => {
        const row = terminalsDb.getById(db, tid);
        if (!row || row.archived_at) return null;
        const dir = row.working_dir || sessionsDb.getById(db, row.session_id)?.working_dir;
        let mcpServers: string[] = [];
        try { const c = JSON.parse(row.config || '{}') as { toolsAvailable?: unknown }; if (Array.isArray(c.toolsAvailable)) mcpServers = c.toolsAvailable.filter((x): x is string => typeof x === 'string'); } catch { /* none */ }
        return { id: row.id, sessionId: row.session_id, type: row.type, label: row.label, status: row.status, structured: sessionService.isStructuredTerminal(row), cwd: dir ? expandHome(dir) : null, mcpServers };
      },
      send: (tid, content) => { sessionService.sendThreadMessage(tid, content, 'viewer'); },
      interrupt: (tid) => {
        const m = sessionService.structuredManagerForTerminal(tid);
        if (m?.isAlive(tid)) m.interrupt(tid);
        else ptyManager.write(tid, '\x1b');
      },
      transcript: (tid) => {
        const row = terminalsDb.getById(db, tid);
        if (!row || row.type !== 'claude-code' || !row.external_id) return null;
        const dir = row.working_dir || sessionsDb.getById(db, row.session_id)?.working_dir;
        return dir ? readSessionBackfill(expandHome(dir), row.external_id, 400) : null;
      },
    },
    journal: journalWiring.journal,
    // Live text (2026-12-02): the main agent's blocks that still stream reach the viewers word by word.
    live: { blocks: (tid) => journalWiring.recorder.liveBlocks(tid), onChange: (f) => journalWiring.recorder.onLive(f) },
    // One renderer (2026-12-02): the viewer page draws the owner's compaction bar, retry row and sign-in notice.
    viewState: { of: (tid) => journalWiring.recorder.viewState(tid), onChange: (f) => journalWiring.recorder.onState(f) },
    pty: ptyManager, managers: [...harnesses.managers.values()], push: pushService,
    broadcast: (e) => broadcaster.broadcast(e), assist: assistRunner,
  });
  // The Pretty permission path checks the viewer gate first (belt and braces with the PreToolUse hook),
  // and the owner's own input waits while a viewer's turn runs (review item 2).
  if (harnesses.claude instanceof ClaudeStructuredSessionManager) {
    harnesses.claude.viewerGate = (tid, tool, input) => share.canUseTool(tid, tool, input);
    harnesses.claude.inputHold = (tid, source, send) => share.holdStructuredInput(tid, source, send);
    harnesses.claude.inputNote = (tid, source) => share.messageNote(tid, source);
  }
  ptyManager.inputHold = (tid, data, write, source) => share.holdPtyInput(tid, data, write, source);
  // A shared thread's Inbox tab follows the Inbox (a new item, a delete, a prune); a plugin change resends every tab.
  // A burst (a prune deletes many) is built once, 150 ms after its first event.
  let shareInboxTimer: ReturnType<typeof setTimeout> | null = null;
  plugins.tapBroadcast((e) => {
    if (e.type === 'plugin:data' && e.id === INBOX_PLUGIN_ID) {
      shareInboxTimer ??= setTimeout(() => { shareInboxTimer = null; share.refreshTab(INBOX_TAB); }, 150);
      shareInboxTimer.unref?.();
    } else if (e.type === 'plugin:changed') share.refreshAllTabs();
  });
  sessionService.setAutoResumeGuard((tid) => share.beforeAutoResume(tid));
  let sharesRestored = false;
  // A new or turned-on integration and the threads that already run (integrations/live-servers.ts):
  // each harness's adapter says whether a running thread can take a new server.
  const claudeLive = claudeLiveServers({
    control: harnesses.claude.controlRequest ? (id, r, what, ms) => harnesses.claude.controlRequest!(id, r, what, ms) : undefined,
    isAlive: (id) => harnesses.claude.isAlive(id),
  });
  harnesses.claude.on?.('exit', (id: string) => claudeLive.forget(id));
  const liveIntegrations = new LiveIntegrations({
    adapters: [claudeLive],
    specsFor: (names) => integrationsService.getServerSpecs().filter((sp) => names.includes(sp.integration ?? sp.name)),
    liveThreads: () => {
      const rows = db.prepare("SELECT * FROM terminals WHERE archived_at IS NULL AND type != 'shell'").all() as terminalsDb.TerminalRow[];
      return rows.filter((t) => terminalsDb.isPtyType(t.type)).flatMap((t) => {
        const structured = sessionService.isStructuredTerminal(t);
        const alive = structured ? !!sessionService.structuredManagerForTerminal(t.id)?.isAlive(t.id) : ptyManager.isAlive(t.id);
        return alive ? [{ id: t.id, label: t.label, type: t.type, structured, busy: t.status === 'working' }] : [];
      });
    },
  });
  // The one list of /api routes.
  mountApiRoutes(app, {
    db, sessionService, statusService, agentService, rolesService, authRequestService,
    claudeLogin, codexLogin, agyLogin, agyEnv, agySignedIn, agyModels, accounts, assistAccounts: opts.assistAccounts, secretsService, integrationsService, sharedIntegrations, integrationHealth, liveIntegrations, pushService, apnsKeys, notifier, ledgerService,
    toolsBase, toolsAuth, dataDir, repoRoot: resolveRepoRoot(),
    broadcaster, plugins, assistRunner, terminalsBroadcaster: broadcaster,
    noCredentialStats: auth.noCredentialStats, pairCodes: auth.pairCodes, devices: auth.devices, cookiePath: basePath || '/',
    reachableAddresses: auth.reachableAddresses, tailscaleMode: auth.tailscaleMode, refreshPtyEnv: spawnEnv.refresh,
    endless: opts.endless ?? endless, voice, memory, usageLimits: opts.usageLimits ?? limits.routeDeps,
    watchCatchUp: (id) => watchDispatcher.catchUp(id), outbox, journal: journalWiring.journal, osRouters,
    hostContext, share,
  });
  osConnections.onChange(() => {
    spawnEnv.refresh();
    broadcaster.broadcast({ type: 'os:connections', state: osConnections.publicSnapshot() });
  });
  const webDist = opts.webDist === undefined ? defaultWebDist(env) : opts.webDist;
  const servesWeb = mountWeb(app, { webDist, basePath, dataDir, plugins, hostContext });
  // Every route is now registered. Give each its pattern for the profile guard, and refuse to build an
  // app that holds a route registered around the guard (http/route-registry.ts).
  sealRoutes(app, routeIds);
  // Last: every error that no route answered becomes a JSON status and message, never a stack trace.
  app.use(jsonErrorHandler);

  const services: DaemonServices = {
    db, dataDir, keys, noCredentialStats: auth.noCredentialStats, accessGate: auth.accessGate, pairCodes: auth.pairCodes, devices: auth.devices,
    authRequestService, claudeLogin, codexLogin, accounts, sockets, broadcaster, ptyManager, sessionService, statusService,
    harnessManagers: harnesses.managers, structuredManager: harnesses.claude, terminalMonitor, threadAutoNamer, stallWatchdog, processReaper, memoryGuard,
    agentService, rolesService, outbox, watchDispatcher, ledgerService, pushService, apnsKeys, endless, endlessManager, memory, memoryTurns,
    usageLimits, limitSnapshots, usageGauge, usage, boxHeartbeat, secretsService, integrationsService, osConnections, osBootSettled, osSkills, toolsAuth,
    refreshSpawnEnv: spawnEnv.refresh, plugins, marketplaces, installer, skills, threadEvents, pluginHooks, pluginWorkers, assistRunner, share,
  };

  // ── The life of the daemon ──────────────────────────────────────────────────
  const servers: http.Server[] = [];
  let stopTimers: (() => void) | null = null;
  let stopped = false;
  const onUpgrade = createUpgradeHandler({
    sockets, basePath, boxToken: auth.boxToken, ownerPeerOk: auth.ownerPeerOk, profile: profileNow, threadFacts: gateState.facts.thread, accessGate: auth.accessGate, devices: auth.devices, tailscaleMode: auth.tailscaleMode,
    sessionService, statusService, ptyManager, terminalMonitor, claudeManager: harnesses.claude, share,
    voiceAudio: (id, ws) => voice.attachAudio(id, ws),
  });
  return {
    app, services, basePath, webDist: servesWeb ? webDist : null,
    attach(server) {
      server.on('upgrade', onUpgrade);
      servers.push(server);
    },
    listening(port, update) {
      const api = `http://127.0.0.1:${port}${basePath}`;
      sessionService.setDaemonPort(port);
      sessionService.setDaemonApi(api);
      if (api !== daemonApi || update?.shimEnv) {
        daemonApi = api;
        if (update?.shimEnv) shimEnv = update.shimEnv;
        spawnEnv.refresh();
      }
      // Workers (plugins design, section 4): start the worker of each enabled plugin, now that its address is known.
      pluginWorkers.sync();
      // Store port in app state
      appState.set(db, 'port', String(port));
      // Endless Chat needs the real port for its memory MCP server config. A failed start
      // logs and disables only the chat (its routes answer 503); the daemon keeps running.
      startEndless(endless, port);
      // Status hooks: tell SessionService how to make spawned agents phone home with
      // lifecycle events (Claude hooks settings file + Codex notify helper).
      const here = path.dirname(fileURLToPath(import.meta.url));
      sessionService.setStatusContext({
        serverUrl: api,
        hooksDir: runDirFor(dataDir, 'hooks'),
        codexHelperPath: path.resolve(here, '../../scripts/codex-notify.mjs'),
        grokHelperPath: path.resolve(here, '../../scripts/grok-hook.mjs'),
        shareGate: { script: shareGateScript, dir: shareGateDir, ready: { mark: (tid) => shareGateReady.mark(tid), expect: (tid) => shareGateReady.expect(tid) } },
      });
      shareGateCtx.ownPorts.push(port);
      // Live shares reconnect to their relay rooms once the daemon listens (outbound sockets only).
      if (network && !sharesRestored) { sharesRestored = true; share.restore(); }
    },
    startTimers() {
      if (stopTimers) return stopTimers;
      if (!timersOn || stopped) return () => {};
      return stopTimers = startDaemonTimers(daemonTimers(services, { network }));
    },
    bootRecover: (o) => runBootRecovery(services, { network, settleMs: o?.settleMs }),
    stop() {
      if (stopped) return;
      stopped = true;
      sessionService.revokeEveryKey(); // the sticky Codex Pretty keys end with the daemon
      stopTimers?.();
      plugins.stop();
      pluginHooks.stop();
      void pluginWorkers.stop();
      // A sign-in in flight ends with the daemon (its child is not left behind). The next daemon
      // starts with no sign-in in progress; the page then offers to start again.
      if (claudeLogin.usesCleanLogin) claudeLogin.cancel();
      usageLimits.stop();
      usageGauge.stop();
      boxHeartbeat.stop();
      apnsSender.close();
      osConnections.stop();
      osSkills.stop();
      sharedIntegrations?.stopAll();
      stopAuthWatch();
      stopChatSignedOut();
      threadAutoNamer.dispose();
      share.shutdown(); // the host sockets close; the shares stay and are restored at the next start
      // The open voice call ends at the provider: it must not bill after the daemon is gone.
      void voice.shutdown();
      endless.stop();
      endlessManager.killAll();
      endlessCodexManager.killAll();
      ptyManager.killAll();
      // Each manager kill settles its thread to `waiting` synchronously; keep the mid-turn overseer
      // threads `working` so the next boot's kickstart resumes them.
      sessionService.shutdownPreservingInterruptedTurns(() => {
        harnesses.claude.killAll();
        for (const manager of harnesses.extra.values()) manager.killAll();
      });
      // WebSocketServer.close() stops upgrades but leaves connected browsers alive.
      // Those upgraded sockets keep Node running forever, so WSL's updater times out
      // waiting for this process to exit. Disconnect them explicitly before closing.
      for (const wss of sockets.all) {
        for (const client of wss.clients) client.terminate();
        wss.close();
      }
      for (const server of servers) {
        server.close();
        server.closeAllConnections();
      }
    },
  };
}
