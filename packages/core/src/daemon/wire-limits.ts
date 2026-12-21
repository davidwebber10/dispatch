import path from 'path';
import type { EventEmitter } from 'events';
import type Database from 'better-sqlite3';
import type { SessionService } from '../sessions/service.js';
import type { StatusService } from '../status/service.js';
import type { EndlessService } from '../endless/service.js';
import type { PushService } from '../push/service.js';
import type { ClaudeLoginService } from '../auth/claude-login.js';
import type { AccountsStore } from '../auth/accounts.js';
import type { IStructuredManager } from '../structured/manager.js';
import type { EventBroadcaster } from '../ws/events.js';
import type { ApiRouteDeps } from '../server-routes.js';
import type { UsageLimit } from '../limits/detect.js';
import { UsageLimitService, CHAT_ID, isChatTurnId } from '../limits/service.js';
import { LimitSnapshots, parseClaudeRateLimit } from '../limits/snapshot.js';
import { migrateLimitSnapshots } from '../limits/snapshot-migration.js';
import { accountIdFor, tokenAccountId, codexAccountId, codexLoginChangedAt, claudePlanName } from '../limits/account.js';
import { UsageGauge } from '../limits/gauge.js';
import { createCodexRefresh, type CodexRefresh } from '../limits/codex-refresh.js';
import { createCodexPoll, type CodexPoll } from '../limits/codex-poll.js';
import { createAgyPoll } from '../limits/agy-poll.js';
import { createClaudeProbe } from '../limits/claude-probe.js';
import { createClaudeUsageReader, readClaudeToken } from '../limits/claude-usage.js';
import { childEnv } from '../platform/inherited-env.js';
import { createClaudeGetUsageProbe } from '../limits/claude-get-usage.js';
import { usageWithoutToken } from '../os/hosted-mode.js';
import { ACCOUNT_PROVIDERS, ACCOUNT_PROVIDER_SPECS } from '../providers/account-providers.js';

export interface LimitInputs {
  db: Database.Database;
  env: NodeJS.ProcessEnv;
  sessionService: SessionService;
  statusService: StatusService;
  endless: EndlessService;
  /** Chat's own Claude manager. */
  endlessManager: IStructuredManager;
  /** The Claude manager of the threads. */
  claudeManager: IStructuredManager;
  accounts: AccountsStore;
  claudeLogin: ClaudeLoginService;
  pushService: PushService;
  broadcaster: EventBroadcaster;
  /** The spawn env of a thread, as the last refresh left it (daemon/wire-pty.ts). */
  spawnEnv: () => Record<string, string>;
  /** False: no account is read from Anthropic or from the Codex CLI. The figures of the threads still arrive. */
  network: boolean;
  clock?: () => number;
}

export interface LimitServices {
  usageLimits: UsageLimitService;
  limitSnapshots: LimitSnapshots;
  usageGauge: UsageGauge;
  /** Which login an account is on. */
  limitAccount: (provider: string, accountId?: string) => string;
  refreshCodex: CodexRefresh;
  pollCodex: CodexPoll;
  /** What `/api/usage-limits` needs. */
  routeDeps: NonNullable<ApiRouteDeps['usageLimits']>;
}

/**
 * Usage-limit auto-resume and the usage gauge.
 *
 * A thread an agent CLI stopped for its quota is parked in the db and woken after the reset
 * (limits/service.ts). The managers emit 'usage-limit'; SessionService routes it here. Chat's own
 * turn parks under CHAT_ID and wakes through Chat's retry.
 */
export function wireLimits(i: LimitInputs): LimitServices {
  const { db, sessionService, statusService, endless, endlessManager, accounts, claudeLogin, broadcaster } = i;
  const now = i.clock ?? Date.now;
  const usageLimits = new UsageLimitService({
    db,
    markPaused: (id, label) => { if (id !== CHAT_ID) statusService.markScheduled(id, label); },
    wake: (id, text) => sessionService.resumeAfterUsageLimit(id, text),
    note: (id, text, o) => endless.noteLimit(id === CHAT_ID ? null : id, text, o.deliver),
    chat: { isBusy: () => endless.turns.status !== 'idle', wake: () => endless.wakeAfterLimit() },
    ...(i.clock ? { now: i.clock } : {}),
  });
  // The account's limit figures for the Details panel: Claude from its stream, Codex from its session file (routes/usage-limits.ts).
  const limitSnapshots = new LimitSnapshots(db);
  // Once (plan 2026-12-21, 4.1): drop the figures misfiled under an added Claude account. Through the live store,
  // before any reader, listener or manager event below is wired.
  migrateLimitSnapshots(limitSnapshots, accounts, db);
  // A headless box signs in with an injected token (the CLI's own file does not change), so that token is the account.
  // Which login an account is on, so a figure from one login is never shown as current after a switch
  // (limits/account.ts). `cli`: the CLI's own file or keychain; an added Claude account: its token;
  // an added Codex account: the auth.json in its own folder.
  const limitAccount = (provider: string, accountId = 'cli'): string => {
    if (accountId !== 'cli') {
      if (provider === 'claude-code') return tokenAccountId(accounts.claudeToken(accountId)) || `acct:${accountId}`;
      if (provider === 'codex') {
        const dir = accounts.codexHome(accountId);
        return (dir && codexAccountId({ ...i.env, CODEX_HOME: dir })) || `acct:${accountId}`;
      }
      // Grok and Antigravity (spec 2026-12-08): the Dispatch account is the identity of the login.
      return `acct:${accountId}`;
    }
    // The identity of the CLI login is the CLI's own credential, never a saved token (spec 2026-11-23):
    // with the old token here, the figures of this login were filed under another account.
    return accountIdFor(provider);
  };
  // A figure belongs to the account the process was spawned on (plan 2026-12-21, 2.3). The event carries it (the
  // session's account, from the same answer as its env). A Chat process is no thread: Chat knows which account it
  // started on. Never the thread's config read now, and never today's default: a thread with no saved account
  // spawned on the CLI login keeps reporting that login after the default moves. With no account (a company-model
  // thread runs on the relay) the figure is dropped: the gauge's own reads refill each account within minutes.
  const dropped = new Set<string>();
  for (const m of [i.claudeManager, endlessManager] as EventEmitter[]) {
    m.on('rate-limit', (id: string, info: unknown, accountId?: string | null) => {
      const acc = accountId || (m === endlessManager ? endless.accountOfProcess(id) : null);
      if (!acc) {
        if (!dropped.has(id)) {
          if (dropped.size >= 500) dropped.clear();
          dropped.add(id);
          console.log(`[usage-limit] a figure of ${id} was dropped: the process names no account`);
        }
        return;
      }
      // The account was removed while its process ran: filing the figure would create a key for an account that
      // is gone. Only a list read whole says so (`removed`); an unreadable list never drops a figure.
      if (accounts.removed('claude', acc)) return;
      limitSnapshots.record('claude-code', limitAccount('claude-code', acc), parseClaudeRateLimit(info), now(), undefined, false, undefined, acc);
    });
  }
  // The usage gauge (#127): the header chip, the paused banner and the one-push-per-window warning.
  // It hears every recorded snapshot and every pause change, and refreshes Codex on its own tick.
  // Per account (multi-account spec 2026-11-06): the CLI login reads as before; an added Claude
  // account reads with its own token; an added Codex account reads under its own CODEX_HOME.
  const codexEnvFor = (accountId: string): Record<string, string> => {
    const dir = accountId === 'cli' ? null : accounts.codexHome(accountId);
    return childEnv(i.spawnEnv(), dir ? { CODEX_HOME: dir } : {});
  };
  const codexRootsFor = (accountId: string) => {
    const dir = accountId === 'cli' ? null : accounts.codexHome(accountId);
    return dir ? { sessions: path.join(dir, 'sessions'), archived: path.join(dir, 'archived_sessions') } : null;
  };
  const refreshCodex = createCodexRefresh(limitSnapshots, {
    accountFor: limitAccount, rootsFor: codexRootsFor,
    codexLoginChangedAt: (accountId) => { const dir = accountId === 'cli' ? null : accounts.codexHome(accountId); return codexLoginChangedAt(dir ? { ...i.env, CODEX_HOME: dir } : i.env); },
  });
  // With no Codex thread of an account active lately, ask Codex itself (codex-poll.ts), signed in as a thread is.
  const pollCodex = createCodexPoll({ snapshots: limitSnapshots, accountFor: limitAccount, env: codexEnvFor });
  // Claude's figures for CLI-only use: a tiny background turn when they go stale (claude-probe.ts).
  // An added account runs it with its own token: its `setup-token` token cannot read the usage endpoint (2026-11-07).
  const probeClaude = createClaudeProbe({
    snapshots: limitSnapshots, accountFor: limitAccount,
    // `cli` too gets its overlay (an empty token): a probe of the CLI login must not run on another login (spec 2026-11-23).
    env: (accountId = 'cli') => childEnv(i.spawnEnv(), accounts.spawnEnv('claude-code', { accountId })),
  });
  // Claude's usage as claude.ai shows it (claude-usage.ts): every window, Fable included, and the extra-usage
  // spend. `cli` reads with the CLI's own login (file or keychain); an added account with its saved token.
  // The tiny turn above is the fallback when an account's read fails.
  const readClaudeUsage = createClaudeUsageReader({
    snapshots: limitSnapshots, accountFor: limitAccount,
    token: async (accountId) => (accountId === 'cli' ? readClaudeToken({}) : accounts.claudeToken(accountId)),
  });
  // Every account of the four providers (spec 2026-12-08). A snapshot's `provider` is the terminal type.
  const accountRefs = () => ACCOUNT_PROVIDERS.flatMap((p) =>
    accounts.list(p).map((a) => ({ provider: ACCOUNT_PROVIDER_SPECS[p].type as string, accountId: a.id, label: a.label, ...(a.stockLabel ? { stockLabel: true } : {}) })));
  // The readers that leave the process (Anthropic, the Codex CLI, a Claude turn) exist only with the network.
  // A hosted box (the clean login) reads no Claude credential: no token reader, no credits read, and the
  // probe is Claude Code's own get_usage control request (no model turn). With no figures the rings hide.
  const tokenless = usageWithoutToken(i.env);
  const getUsage = createClaudeGetUsageProbe({
    snapshots: limitSnapshots, accountFor: limitAccount,
    // `cli` too gets its overlay (an empty token): a probe of the CLI login must not run on another login (spec 2026-11-23).
    env: (accountId = 'cli') => childEnv(i.spawnEnv(), accounts.spawnEnv('claude-code', { accountId })),
    // Plan names (plan 2026-12-21, 2.5): from each login's own folder. A token account has no folder here.
    folderPlan: (accountId) => {
      if (accountId === 'cli') return claudePlanName(i.env);
      const dir = accounts.claudeConfigDir(accountId);
      return dir ? claudePlanName({ CLAUDE_CONFIG_DIR: dir }) : '';
    },
    listedPlan: (accountId) => accounts.claudePlan(accountId),
    // Saved only on a change: a save fires accountsChanged, which can start another read.
    onPlan: (accountId, plan) => accounts.updateClaude(accountId, { plan }),
  });
  // Antigravity's weekly limit from `agy usage --json` (agy-poll.ts, spec 2026-12-08), run with the env of a
  // thread of the account: an added account's home folder is made first (prepare), then HOME points at it.
  const pollAgy = createAgyPoll({
    snapshots: limitSnapshots, accountFor: limitAccount,
    env: (accountId) => childEnv(i.spawnEnv(), accounts.threadEnv('antigravity', { accountId })),
  });
  const polls = { antigravity: (accountId: string) => pollAgy(accountId) };
  const remote = !i.network ? {}
    : tokenless
      ? { pollCodex, codexCredits: (accountId?: string) => pollCodex.credits(accountId), probeClaude: getUsage, polls }
      : {
        pollCodex, codexCredits: (accountId?: string) => pollCodex.credits(accountId), claudeCredits: (accountId?: string) => readClaudeUsage.credits(accountId), readClaudeUsage, polls,
        // An account with a login folder (a full sign-in, spec 2026-11-24) holds no token here: its
        // figures come from Claude Code's own get_usage request, with no model turn, as on a hosted box.
        probeClaude: (accountId?: string) => (accountId && accountId !== 'cli' && accounts.claudeConfigDir(accountId) ? getUsage(accountId) : probeClaude(accountId)),
      };
  const usageGauge = new UsageGauge({
    db, snapshots: limitSnapshots, broadcast: (e) => broadcaster.broadcast(e as { type: string }), push: i.pushService, accountFor: limitAccount, accounts: accountRefs,
    refreshCodex, ...remote, claudeTokenStamp: (accountId) => accounts.claudeTokenStamp(accountId), ...(i.clock ? { now: i.clock } : {}),
  });
  accounts.onChange(() => usageGauge.accountsChanged());
  // W1-H: what each Claude sign-in can do for the usage figures rides on the accounts view; "Check again" reads now.
  accounts.setUsageAccessSource((accountId) => usageGauge.claudeUsageAccess(accountId));
  accounts.onCheckUsage((accountId) => usageGauge.checkClaudeNow(accountId));
  limitSnapshots.addRecordListener((provider, accountId) => usageGauge.onRecord(provider, accountId));
  usageLimits.addChangeListener(() => usageGauge.pausesChanged());
  // A finished turn ends a resumed thread's retry chain: CLI threads through the status settle,
  // Chat through its own manager. An owner action on Chat ends its pause.
  statusService.addThreadSettledListener(({ terminalId }) => usageLimits.onTurnSettled(terminalId));
  endlessManager.on('idle', (id: string) => { if (isChatTurnId(id)) usageLimits.onTurnSettled(CHAT_ID); });
  endlessManager.on('failed', (id: string) => { if (isChatTurnId(id)) usageLimits.onTurnEnded(CHAT_ID); });
  endlessManager.on('needs-help', (id: string) => { if (isChatTurnId(id)) usageLimits.onTurnSettled(CHAT_ID); });
  endless.onOwnerAction = () => usageLimits.onUserMessage(CHAT_ID);
  endlessManager.on('usage-limit', (id: string, limit: UsageLimit) => {
    if (isChatTurnId(id) && endless.turns.status !== 'idle') usageLimits.park(CHAT_ID, 'claude-code', limit);
  });
  return {
    usageLimits, limitSnapshots, usageGauge, limitAccount, refreshCodex, pollCodex,
    routeDeps: {
      snapshots: limitSnapshots, accountFor: limitAccount, refreshCodex,
      summary: () => usageGauge.summary(), refresh: (harness?: string) => usageGauge.refreshNow(harness), onSettingsChange: () => usageGauge.settingsChanged(),
      useResetCredit: (p: string, creditId?: string, accountId?: string) => (p === 'codex' && i.network ? pollCodex.useCredit(creditId, accountId) : Promise.resolve(null)),
    },
  };
}
