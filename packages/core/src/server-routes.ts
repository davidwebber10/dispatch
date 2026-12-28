import type { Express, Request, Response, Router } from 'express';
import type Database from 'better-sqlite3';
import type { SessionService } from './sessions/service.js';
import type { StatusService } from './status/service.js';
import type { AgentService } from './agents/service.js';
import type { RolesService } from './roles/service.js';
import type { AuthRequestService } from './auth/service.js';
import fs from 'fs';
import path from 'path';
import type { ClaudeLoginService } from './auth/claude-login.js';
import { CodexLoginService } from './auth/codex-login.js';
import { createThreadSecretsRouter } from './routes/thread-secrets.js';
import { createInboxSecretsRouter } from './routes/inbox-secrets.js';
import type { SecretsService } from './secrets/service.js';
import type { IntegrationsService } from './integrations/service.js';
import type { PushService } from './push/service.js';
import type { LedgerService } from './overseer/ledger-service.js';
import type { EndlessService } from './endless/service.js';
import type { LimitSnapshots } from './limits/snapshot.js';
import type { UsageSummary } from './limits/gauge.js';
import type { CodexRefresh } from './limits/codex-refresh.js';
import type { ToolAuthProber } from './tools/auth-probe.js';
import type { EventBroadcaster } from './ws/events.js';
import type { NoCredentialStats } from './auth/no-credential-stats.js';
import type { PairCodes } from './auth/pair-code.js';
import type { DeviceStore } from './auth/devices.js';
import type { Reachable } from './auth/reachable-addresses.js';
import { COOKIE_NAME } from './auth/access-token.js';
import { principalOf } from './auth/request-principal.js';
import { parseTailscaleMode, WidenRefused, type TailscaleModeService, type TailscaleModeCaller } from './auth/tailscale-mode.js';
import { GATE_TAILSCALE_PATH } from './auth/access-gate.js';
import { isLoopbackName, normalizeHostHeader } from './auth/known-hosts.js';
import { directLoopback } from './routes/integrations.js';
import { platform } from './platform/index.js';
import { noCredentialStatsHandler, whoamiHandler } from './auth/request-principal.js';
import { ownerOnly, ownerOnlyStrict, policyRouter, publicRoute } from './auth/route-policy.js';
import { mountRouter } from './http/route-registry.js';
import { TranscriptionService } from './transcription/service.js';
import { createSessionsRouter } from './routes/sessions.js';
import { createTerminalsRouter } from './routes/terminals.js';
import { createLedgerRouter } from './routes/ledger.js';
import { createPluginsRouter } from './routes/plugins.js';
import { createInboxRouter } from './routes/inbox.js';
import { defaultSecretRoots } from './files/secret-paths.js';
import type { PluginRegistry } from './plugins/registry.js';
import type { AssistRunner } from './assist/run.js';
import { createEventsRouter } from './routes/events.js';
import { createAgentsRouter } from './routes/agents.js';
import { createRolesRouter } from './routes/roles.js';
import { createProvidersRouter } from './routes/providers.js';
import { createServersRouter } from './routes/servers.js';
import { createSecretsRouter } from './routes/secrets.js';
import { createHarnessSettingsRouter } from './routes/harness-settings.js';
import { createTelemetrySettingsRouter } from './routes/telemetry-settings.js';
import { createServerQuestionsRouter } from './routes/server-questions.js';
import { createInboxSettingsRouter } from './routes/inbox-settings.js';
import { createDictationSettingsRouter, createCoordinatorSettingsRouter, createToolCallSettingsRouter } from './routes/shared-settings.js';
import { fillerCleanupEnabled } from './settings/shared-settings.js';
import { createUsageLimitSettingsRouter } from './routes/usage-limit-settings.js';
import { createTranscribeRouter } from './routes/transcribe.js';
import { createSetupRouter } from './routes/setup.js';
import { createFilesRouter } from './routes/files.js';
import { createGitRouter, createWorktreesRouter } from './routes/git.js';
import { createAuthRouter } from './routes/auth.js';
import { createClaudeAuthRouter } from './routes/claude-auth.js';
import { createAccountsRouter } from './routes/accounts.js';
import type { AccountsStore } from './auth/accounts.js';
import type { AgyLogin } from './auth/agy-login.js';
import type { AgyModelSource } from './providers/agy-models.js';
import { ACCOUNT_PROVIDER_SPECS, type AccountProvider } from './providers/account-providers.js';
import * as terminalsDb from './db/terminals.js';
import { clearAccount } from './sessions/thread-config.js';
import { readClaudeToken, fetchClaudeProfile } from './limits/claude-usage.js';
import { createStateRouter } from './routes/state.js';
import { createIntegrationsRouter } from './routes/integrations.js';
import type { SharedIntegrations } from './integrations/shared-proxy.js';
import type { IntegrationHealth } from './integrations/health.js';
import type { LiveIntegrations } from './integrations/live-servers.js';
import { createPushRouter } from './routes/push.js';
import { createToolsRouter } from './routes/tools.js';
import { createUpdateRouter } from './routes/update.js';
import { createAppearanceRouter } from './routes/appearance.js';
import { createWatchesRouter } from './routes/watches.js';
import { createOutboxRouter } from './routes/outbox.js';
import { createJournalRouter } from './routes/journal.js';
import { createSubagentsRouter } from './routes/subagents.js';
import { createAnalyticsRouter } from './routes/analytics.js';
import { createEndlessRouter } from './routes/endless.js';
import { createVoiceRouter } from './routes/voice.js';
import type { VoiceService } from './voice/service.js';
import { createMemoryRouter } from './routes/memory.js';
import type { MemoryService } from './memory/service.js';
import { createUsageLimitsRouter } from './routes/usage-limits.js';
import { createBootstrapRouter } from './routes/bootstrap.js';
import { hostContextResponse, type HostContext } from './profile/host-context.js';
import { createChatsRouter } from './routes/chats.js';
import { createShareRouter } from './share/routes.js';
import type { ShareService } from './share/service.js';
import { signOutCodexCli } from './auth/codex-signout.js';
import { createApnsRouter } from './routes/push-apns.js';
import { createNotifyRouter } from './routes/notify.js';
import type { ThreadNotifier } from './push/thread-notify.js';
import type { ApnsKeyStore } from './push/apns-key.js';

/** Everything the `/api` routes need. `createApp` (tests) and `startServer` (daemon) both build one. */
export interface ApiRouteDeps {
  db: Database.Database;
  sessionService: SessionService;
  statusService: StatusService;
  agentService: AgentService;
  rolesService: RolesService;
  authRequestService: AuthRequestService;
  claudeLogin: ClaudeLoginService;
  /** The device-code sign-in for added Codex accounts. Absent: one is built on the daemon's own env. */
  codexLogin?: CodexLoginService;
  /**
   * Antigravity's in-app sign-in, one for the daemon: the Setup screen and Settings → Accounts share it
   * (plan 2026-12-08 Task 13). Absent: the Setup router makes its own, and an account cannot sign in.
   */
  agyLogin?: AgyLogin;
  /** The environment of an added Antigravity account (its home folder made first). */
  agyEnv?: (accountId: string) => Record<string, string>;
  /** Whether an added Antigravity account is signed in. */
  agySignedIn?: (accountId: string) => Promise<boolean | 'unknown'>;
  /** Live Antigravity models (`agy models`, cached). Absent in bare unit tests. */
  agyModels?: Pick<AgyModelSource, 'list' | 'invalidate'>;
  /** Accounts per harness (multi-account spec). Absent in a bare createApp: the routes are not mounted. */
  accounts?: AccountsStore;
  /** The accounts the plugin assist route knows (test seam); defaults to `accounts`. */
  assistAccounts?: Pick<AccountsStore, 'has' | 'defaultId'>;
  secretsService: SecretsService;
  integrationsService: IntegrationsService;
  /** The daemon's shared copy of remote integrations (integrations/shared-proxy.ts); absent in a bare app. */
  sharedIntegrations?: SharedIntegrations | null;
  /** Every row's status and the check with no thread (integrations/health.ts); absent in a bare app. */
  integrationHealth?: IntegrationHealth | null;
  /** A new integration and the running threads (integrations/live-servers.ts); absent in a bare app. */
  liveIntegrations?: LiveIntegrations | null;
  pushService: PushService;
  /** The APNs key of the iPhone app (push/apns-key.ts). Absent: the `/api/push/apns` routes are not mounted. */
  apnsKeys?: ApnsKeyStore;
  /** The `notify` thread tool (push/thread-notify.ts). Absent (a bare createApp): its route is not mounted. */
  notifier?: ThreadNotifier;
  ledgerService: LedgerService;
  toolsBase: string;
  toolsAuth: ToolAuthProber;
  /** The data directory (appearance files). */
  dataDir: string;
  repoRoot: string;
  /** For the sessions router. */
  broadcaster: EventBroadcaster;
  /** Plugins (docs/superpowers/specs/2026-11-07-plugins-design.md). */
  plugins: PluginRegistry;
  /** Model assist for plugins (spec section 3.4); null when no model is configured. */
  assistRunner?: AssistRunner | null;
  /** For the terminals router. `createApp` leaves it unset, as it always has. */
  terminalsBroadcaster?: EventBroadcaster;
  noCredentialStats: NoCredentialStats;
  /** One-time sign-in codes (Settings → Devices & access). Absent in `createApp` and on a hosted box, where
   *  there is no sign-in page to type one on: `POST /api/access/pair-code` then answers 404. */
  pairCodes?: PairCodes;
  /** Signed-in devices (Settings → Devices & access). Absent in `createApp` and on a hosted box: the device routes then answer 404. */
  devices?: DeviceStore;
  /** Addresses a phone could use to reach this computer (Settings > Devices & access). Absent in `createApp`: the route then answers empty lists. */
  reachableAddresses?: (port?: number) => Promise<Reachable>;
  /** The owner's switch for the credential-free Tailscale path. Absent in `createApp` and on a hosted box: its routes answer 404. */
  tailscaleMode?: TailscaleModeService;
  /** Cookie Path, for clearing a device's own cookie when it revokes itself. */
  cookiePath?: string;
  /** Re-reads the spawn env after a secrets or harness-settings write (daemon only). */
  refreshPtyEnv?: () => void;
  /** Absent in `createApp` unless a test passes a stub: `/api/endless` then answers 503. */
  endless?: EndlessService;
  /** Chat voice mode. Absent (a test app with no Chat): `/api/voice` answers 503. */
  voice?: VoiceService;
  /** Memory (spec 2026-11-17-memory-design.md). Absent in a bare createApp: `/api/memory` is not mounted. */
  memory?: MemoryService;
  /** Daemon only: the account limit figures behind `/api/usage-limits`. `createApp` leaves it unset, as main does. */
  /** Catches a watch up with a target that already settled; absent in tests that do not need it. */
  watchCatchUp?: (watchId: string) => string | null;
  /** The delivery outbox (W2-C): GET /api/outbox lists its rows. */
  outbox?: import('./delivery/outbox.js').DeliveryOutbox;
  /**
   * The hosted-box routers (os/*: company tools, approvals, continuity), each mounted at /api. Built in
   * daemon/build.ts from services this file does not know; absent in a bare createApp.
   */
  osRouters?: import('express').Router[];
  /** The message journal (W3-D): GET /api/terminals/:terminalId/journal reads its pages. */
  journal?: import('./journal/journal.js').MessageJournal;
  /**
   * The profile and host facts NOW (profile/host-context.ts `liveHostContext`), read per request so a
   * profile change from OS applies without a restart. Absent (a bare createApp): developer, not hosted.
   */
  hostContext?: HostContext | (() => HostContext);
  /** Share a thread live (share/service.ts). Absent in a bare app: the share routes are not mounted. */
  share?: ShareService;
  usageLimits?: {
    /** The Refresh button of the usage window (2026-11-09): read every account now. */
    refresh?: (harness?: string) => Promise<void>;
    snapshots: LimitSnapshots;
    accountFor: (provider: string) => string;
    /** The gauge's summary and the shared Codex refresher (#127). */
    summary?: () => UsageSummary;
    refreshCodex?: CodexRefresh;
    /** Applies a settings PUT live: the gauge rebroadcasts with the new threshold. */
    onSettingsChange?: () => void;
    /** Spend a banked limit reset (Codex). */
    useResetCredit?: (provider: string, creditId?: string, accountId?: string) => Promise<string | null>;
  };
}

/**
 * The one list of `/api` mounts. Order matters: `/api/sessions` before `/api/sessions/:id/files`,
 * and the `/api` terminals and ledger routers before the rest, exactly as before.
 */
export function mountApiRoutes(app: Express, deps: ApiRouteDeps): void {
  const d = deps;
  const given = d.hostContext ?? { profile: 'developer', hosted: false, osBaseUrl: null, ownerEmail: null };
  const hostContext = (): HostContext => (typeof given === 'function' ? given() : given);
  // Every router goes through `mount`, so the route registry knows its mount path (http/route-registry.ts):
  // the profile table (profile/business-routes.ts) is keyed by the registered pattern of each route.
  const mount = (prefix: string, router: Router): void => mountRouter(app, prefix, router);
  // The routes that belong to no router of their own. A policyRouter like every other: each route starts
  // with the profile guard.
  const top = policyRouter();
  top.get('/api/whoami', publicRoute, whoamiHandler);
  // What the page needs at launch to choose its profile, theme and way back to OS. No secrets.
  top.get('/api/host-context', ownerOnly, (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    // `capabilities`: what this build enforces. OS reads it at provisioning (box contract 2026-11-11).
    res.json(hostContextResponse(hostContext()));
  });
  top.get('/api/access/no-credential-stats', ownerOnly, noCredentialStatsHandler(d.noCredentialStats));
  // The owner (a signed-in or local browser) makes a code; a thread key gets owner_only. The code
  // is the only secret that leaves the daemon: the token itself is never served. Strict (W1-B): a code signs a
  // device in as the owner, so a local call with no credential must look like the web page.
  top.post('/api/access/pair-code', ownerOnlyStrict, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!d.pairCodes) return void res.status(404).json({ error: 'not_available' });
    res.json(d.pairCodes.issue());
  });

  mountDeviceRoutes(top, d);

  // Owner only: the lists name this computer's network addresses. A browser on this computer only knows `localhost`.
  // The request's local port is the port this daemon listens on, also for a request that `tailscale serve` relayed.
  top.get('/api/access/addresses', ownerOnly, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const none = { tailscale: [], lan: [], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [] };
    (d.reachableAddresses?.(req.socket.localPort) ?? Promise.resolve(none))
      .then((r) => res.json(r))
      .catch(() => res.json(none));
  });

  mountTailscaleModeRoutes(top, d);

  mount('', top);
  for (const r of d.osRouters ?? []) mount('/api', r);
  mount('/api', createChatsRouter(d.db)); // docs/headless-api.md
  if (d.share) mount('/api', createShareRouter(d.share)); // share a thread live (spec 2026-12-01)
  mount('/api/sessions', createSessionsRouter(d.sessionService, d.broadcaster, d.db, { onDeleted: d.memory ? (id) => d.memory!.projectDeleted(id) : undefined }));
  mount('/api', createTerminalsRouter(d.sessionService, d.terminalsBroadcaster, d.statusService));
  if (d.journal) mount('/api', createJournalRouter(d.journal, (id) => !!d.sessionService.getTerminal(id))); // W3-D
  if (d.notifier) mount('/api', createNotifyRouter(d.notifier)); // 4.22.0: the notify thread tool
  // subagents-v1: the subagents of a thread (list, one subagent's journal, stop).
  mount('/api', createSubagentsRouter({
    journal: d.journal,
    thread: (id) => d.sessionService.getTerminal(id),
    manager: (id) => d.sessionService.structuredManagerForTerminal(id),
    send: (id, text, turnSource) => {
      d.sessionService.sendThreadMessage(id, text, 'user', undefined, undefined, turnSource);
      d.sessionService.noteUserPrompt(id, text, 'user');
    },
  }));
  mount('/api', createThreadSecretsRouter(d.db, { broadcast: (e) => d.terminalsBroadcaster?.broadcast(e) }));
  mount('/api', createLedgerRouter(d.ledgerService));
  // Inbox → Send a secret (2026-11-12): the owner's secrets for a thread, by a short ID. Under the Inbox plugin's path
  // (/api/plugins/previews/secrets), mounted before the plugins router.
  mount('/api', createInboxSecretsRouter(d.db, {
    dataDir: d.dataDir, secrets: d.secretsService, secretRoots: defaultSecretRoots(d.dataDir),
    broadcast: (e) => d.broadcaster.broadcast(e),
  }));
  const accountsForAssist = d.assistAccounts ?? d.accounts;
  mount('/api', createPluginsRouter(d.plugins, d.db, d.assistRunner ?? null, {
    summary: d.usageLimits?.summary,
    defaultAccount: accountsForAssist ? (h) => accountsForAssist.defaultId(h) : undefined,
    hasAccount: accountsForAssist ? (h, id) => accountsForAssist.has(h, id) : undefined,
    push: d.pushService,
    // A new Inbox item rings each device (4.22.0, design 6.2 rule 4), inside its limits (push/notice-limits.ts).
    // A voice send writes its doc directly and sends none (D10).
    onInboxDrop: (drop) => { void d.pushService.notifyInbox(drop); },
    secretRoots: defaultSecretRoots(d.dataDir),
    dataDir: d.dataDir,
  }));
  // The Inbox for a view outside this web client (docs/headless-api.md section 11).
  mount('/api', createInboxRouter(d.db, { broadcast: (e) => d.plugins.broadcast(e), secretRoots: defaultSecretRoots(d.dataDir), dataDir: d.dataDir }));
  mount('/api/events', createEventsRouter(d.statusService, d.share ? (tid, payload, gateOnly) => d.share!.hookEvent(tid, payload, gateOnly) : undefined, {
    policy: (tid, tool, input) => d.sessionService.toolPolicyVerdict(tid, tool, input),
    approve: (tid, payload) => d.sessionService.holdRunApproval(tid, payload),
  }));
  mount('/api/agents', createAgentsRouter(d.agentService));
  mount('/api/roles', createRolesRouter(d.rolesService));
  mount('/api/providers', createProvidersRouter());
  mount('/api/servers', createServersRouter(d.db));
  mount('/api/secrets', createSecretsRouter(d.secretsService, d.refreshPtyEnv));
  mount('/api/settings/harnesses', createHarnessSettingsRouter(d.db, d.secretsService, d.refreshPtyEnv, d.agyModels ? { agyModels: d.agyModels } : {}));
  mount('/api/settings/telemetry', createTelemetrySettingsRouter(d.db));
  mount('/api/settings/server-questions', createServerQuestionsRouter());
  mount('/api/settings/inbox', createInboxSettingsRouter(d.db));
  mount('/api/settings/dictation', createDictationSettingsRouter(d.db));
  mount('/api/settings/coordinator', createCoordinatorSettingsRouter(d.db));
  mount('/api/settings/tool-calls', createToolCallSettingsRouter(d.db));
  mount('/api/settings/usage-limits', createUsageLimitSettingsRouter(d.db, { onChange: () => d.usageLimits?.onSettingsChange?.() }));
  mount('/api/transcribe', createTranscribeRouter(new TranscriptionService(d.secretsService), { cleanFillers: () => fillerCleanupEnabled(d.db) }));
  mount('/api/setup', createSetupRouter(d.db, d.secretsService, undefined, {
    ...(d.agyLogin ? { agyLogin: d.agyLogin } : {}),
    ...(d.agyModels ? { onAgyAuthChanged: () => d.agyModels!.invalidate() } : {}),
  }));
  mount('/api/sessions/:id/files', createFilesRouter(d.db));
  mount('/api/sessions/:id/git', createGitRouter(d.db));
  mount('/api/sessions/:id/worktrees', createWorktreesRouter(d.db)); // W3-G
  mount('/api/auth-requests', createAuthRouter(d.authRequestService));
  mount('/api/claude-auth', createClaudeAuthRouter(d.claudeLogin));
  if (d.accounts) {
    const accounts = d.accounts;
    const typeOf = (provider: AccountProvider) => ACCOUNT_PROVIDER_SPECS[provider].type;
    mount('/api/accounts', createAccountsRouter(accounts, d.claudeLogin, {
      // The CLI login's profile comes from its own token (keychain or credentials file) and is
      // only shown; an added account's is written back so the next list needs no call.
      // The plan of an account is named by the usage read (limits/claude-get-usage.ts, from the login's own display
      // name) and wins: a profile that finds a plan already saved leaves it, so the two never take turns writing it.
      claudeProfile: async (accountId) => {
        const withoutKnownPlan = (id: string, p: { email?: string; plan?: string }) => (accounts.claudePlan(id) ? { ...p, plan: undefined } : p);
        // The clean login (hosted): `claude auth status` in the account's own config dir; no token is read.
        if (d.claudeLogin.usesCleanLogin) {
          const st = await d.claudeLogin.cliStatus({ configDir: accountId === 'cli' ? null : accounts.claudeConfigDir(accountId) });
          if (!st?.loggedIn) return null;
          const p = { ...(st.email ? { email: st.email } : {}), ...(st.planTier || st.subscriptionType ? { plan: st.planTier || st.subscriptionType } : {}) };
          if (accountId !== 'cli') accounts.updateClaude(accountId, withoutKnownPlan(accountId, p));
          return p;
        }
        const token = accountId === 'cli' ? await readClaudeToken({}) : accounts.claudeToken(accountId);
        if (!token) return null;
        const p = await fetchClaudeProfile(token);
        if (p && accountId !== 'cli') accounts.updateClaude(accountId, withoutKnownPlan(accountId, p));
        return p;
      },
      threads: {
        pinnedTo: (provider, accountId) => terminalsDb.listPinnedToAccount(d.db, typeOf(provider), accountId).map((t) => ({ id: t.id, label: t.label, sessionId: t.session_id })),
        unpin: (provider, accountId) => clearAccount(d.db, typeOf(provider), accountId),
      },
      ...(d.agyLogin && d.agyEnv ? { agyLogin: d.agyLogin, agyEnv: d.agyEnv } : {}),
      ...(d.agySignedIn ? { agySignedIn: d.agySignedIn } : {}),
      ...(d.agyModels ? { onAgyAuthChanged: () => d.agyModels!.invalidate() } : {}),
      codexLogin: d.codexLogin ?? new CodexLoginService({ env: () => process.env, isSignedIn: (home) => fs.existsSync(path.join(home, 'auth.json')) }),
      // codex-signout-v1: the person signs the box's own Codex login out (auth/codex-signout.ts).
      codexSignOut: () => signOutCodexCli({
        home: accounts.codexHomeOrCli('cli'),
        env: () => process.env,
        busyThread: () => (d.db.prepare(`SELECT label FROM terminals WHERE type = 'codex' AND archived_at IS NULL AND status IN ('working', 'needs_input') LIMIT 1`).get() as { label: string } | undefined)?.label ?? null,
        stopThreads: () => d.sessionService.structuredManagerFor('codex')?.killAll(),
        forgetUsage: () => d.usageLimits?.snapshots.forget('codex', 'cli'),
      }),
    }));
  }
  mount('/api/state', createStateRouter(d.db));
  mount('/api/integrations', createIntegrationsRouter(d.integrationsService, d.sharedIntegrations ?? null, { health: d.integrationHealth ?? null, live: d.liveIntegrations ?? null }));
  mount('/api/push', createPushRouter(d.pushService));
  if (d.apnsKeys) mount('/api/push/apns', createApnsRouter({ keys: d.apnsKeys, push: d.pushService }));
  mount('/api/tools', createToolsRouter({ base: d.toolsBase, prober: d.toolsAuth }));
  mount('/api/update', createUpdateRouter(d.broadcaster, d.repoRoot, d.db));
  mount('/api/appearance', createAppearanceRouter(d.dataDir));
  mount('/api/watches', createWatchesRouter(d.db, d.watchCatchUp));
  if (d.outbox) mount('/api/outbox', createOutboxRouter(d.outbox));
  mount('/api/analytics', createAnalyticsRouter(d.db));
  if (d.usageLimits) mount('/api', createUsageLimitsRouter(d.db, d.usageLimits.snapshots, { accountFor: d.usageLimits.accountFor, refreshCodex: d.usageLimits.refreshCodex, summary: d.usageLimits.summary, refresh: d.usageLimits.refresh, useResetCredit: d.usageLimits.useResetCredit }));
  if (d.endless) mount('/api/endless', createEndlessRouter(d.endless));
  else app.use('/api/endless', ownerOnly, (_req, res) => { res.status(503).json({ error: 'Chat is unavailable' }); });
  if (d.memory) mount('/api/memory', createMemoryRouter(d.memory));
  if (d.voice) mount('/api/voice', createVoiceRouter(d.voice));
  else app.use('/api/voice', ownerOnly, (_req, res) => { res.status(503).json({ error: 'Voice is unavailable' }); });
  mount('/api/bootstrap', createBootstrapRouter(app)); // W2-H: the launch calls in one answer, each part read through its own route
}

/**
 * Signed-in devices (network exposure spec 8.1/8.2). Owner only: a thread key gets 403 from
 * `ownerOnly` before any handler runs. A device cookie is the owner's, so a signed-in phone can
 * list and revoke the others, and itself.
 */
/**
 * Settings > Devices & access > Tailscale: the owner's switch for the credential-free Tailscale path
 * (auth/tailscale-mode.ts). GET: owner only, so a device that got in by the path can see it. PUT: owner only and
 * strict; widening it needs a real credential (a paired device, the token) or a true local caller. A caller that
 * got in only by a Tailscale rule may narrow it. This is a rule of the page, NOT a security boundary (security
 * review 2, finding 3): such a caller has owner power, so it can make a sign-in code, sign in with it, and widen.
 */
/** Relay headers that a proxy on this machine adds: with any of them the caller is not this machine itself. */
const RELAY_HEADERS = ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server', 'via', 'tailscale-user-login', 'tailscale-funnel-request', 'cf-access-jwt-assertion'];

/**
 * May this request widen the Tailscale switch? A real owner credential (a paired device's cookie, the access token,
 * the box header) or a true local caller: loopback (or, on WSL, the Windows host), no relay header, a loopback Host.
 * Never a caller that got in only by a Tailscale rule, nor a thread key (ownerOnlyStrict refuses keys first).
 */
export function mayWidenTailscale(req: Request): boolean {
  let p: ReturnType<typeof principalOf> | null = null;
  try { p = principalOf(req); } catch { return false; }
  if (p.kind === 'owner') return true;
  if (p.kind !== 'none' || p.via !== 'local') return false;
  if (directLoopback(req)) return true;
  if (RELAY_HEADERS.some((n) => req.headers[n] !== undefined)) return false;
  return platform.isLocalClient({ remoteAddress: req.socket?.remoteAddress, host: req.headers.host, proxied: false });
}

/** The kind of caller for the switch's log line. No address, no secret. */
export function tailscaleModeCaller(req: Request): TailscaleModeCaller {
  let p: ReturnType<typeof principalOf> | null = null;
  try { p = principalOf(req); } catch { return 'allowed host'; }
  if (p.kind === 'owner') return 'credential';
  const path = (req as unknown as Record<symbol, unknown>)[GATE_TAILSCALE_PATH];
  if (path === 'serve') return 'tailscale serve path';
  if (path === 'direct') return 'tailscale direct path';
  if (mayWidenTailscale(req)) return 'local';
  // A loopback Host with a relay header (X-Forwarded-Proto, Via, …): a proxy on this machine, not a vouched name.
  return isLoopbackName(normalizeHostHeader(req.headers.host)) ? 'local proxy' : 'allowed host';
}

export function mountTailscaleModeRoutes(app: Router, d: Pick<ApiRouteDeps, 'tailscaleMode'>): void {
  app.get('/api/access/tailscale', ownerOnly, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const svc = d.tailscaleMode;
    if (!svc) return void res.status(404).json({ error: 'not_available' });
    void svc.facts().then((f) => res.json({ mode: svc.get(), mayWiden: mayWidenTailscale(req), ...f }))
      .catch(() => res.json({ mode: svc.get(), mayWiden: mayWidenTailscale(req), running: false, userspace: false, allowedTailnetHosts: [] }));
  });
  app.put('/api/access/tailscale', ownerOnlyStrict, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const svc = d.tailscaleMode;
    if (!svc) return void res.status(404).json({ error: 'not_available' });
    const mode = parseTailscaleMode((req.body as { mode?: unknown } | undefined)?.mode);
    if (!mode) return void res.status(400).json({ error: 'bad_request', message: 'mode is off, serve or direct' });
    try {
      res.json({ mode: svc.set(mode, { mayWiden: mayWidenTailscale(req), by: tailscaleModeCaller(req) }), mayWiden: mayWidenTailscale(req) });
    } catch (e) {
      if (e instanceof WidenRefused) {
        return void res.status(403).json({ error: 'widen_refused', message: 'Change this on the Mac, or on a device that signed in with a code.' });
      }
      res.status(500).json({ error: 'save_failed' });
    }
  });
}

function mountDeviceRoutes(app: Router, d: ApiRouteDeps): void {
  const devices = d.devices;
  const currentDevice = (req: Request): string | null => {
    const p = principalOf(req);
    return p.kind === 'owner' && p.deviceId ? p.deviceId : null;
  };
  const unavailable = (res: Response) => void res.status(404).json({ error: 'not_available' });

  app.get('/api/access/devices', ownerOnly, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!devices) return unavailable(res);
    const current = currentDevice(req);
    res.json({
      devices: devices.list().map((x) => ({ ...x, current: x.id === current })),
      currentDeviceId: current,
      legacyOpen: devices.legacyAllowed(),
    });
  });

  app.patch('/api/access/devices/:id', ownerOnly, (req, res) => {
    if (!devices) return unavailable(res);
    const name = (req.body as { name?: unknown } | undefined)?.name;
    if (typeof name !== 'string' || !name.trim()) return void res.status(400).json({ error: 'bad_name' });
    if (!devices.rename(String(req.params.id), name)) return void res.status(404).json({ error: 'no_such_device' });
    res.json({ ok: true });
  });

  app.delete('/api/access/devices/:id', ownerOnly, (req, res) => {
    if (!devices) return unavailable(res);
    const id = String(req.params.id);
    const self = currentDevice(req) === id;
    if (!devices.revoke(id)) return void res.status(404).json({ error: 'no_such_device' });
    // Signing out this very browser: drop its cookie too, so the page lands on the sign-in page.
    if (self) res.append('Set-Cookie', `${COOKIE_NAME}=; Path=${d.cookiePath || '/'}; Max-Age=0; HttpOnly; SameSite=Lax`);
    res.json({ ok: true });
  });

  // Turns off the shared cookie that every browser held before the device list. A browser that
  // has not opened Dispatch since the update has to sign in again.
  app.post('/api/access/devices/end-legacy', ownerOnly, (_req, res) => {
    if (!devices) return unavailable(res);
    devices.endLegacy();
    res.json({ ok: true });
  });
}
