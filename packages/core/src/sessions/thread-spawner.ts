import { expandHome } from './project-dir.js';
import { noteResumeAsked } from '../os/process-reaper.js';
import { redactKeys } from '../auth/redact-keys.js';
import { clientMessage } from '../http/client-message.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as messageSourceDb from '../db/message-source.js';
import { getProvider } from '../providers/registry.js';
import { dispatchClaudeSettings, businessClaudeEnv } from '../providers/claude-code.js';
import { PTYManager } from '../pty/manager.js';
import type { KeyHandle, KeyRegistry } from '../auth/principals.js';
import { composeInjection, unkeyedSpecs, type McpServerSpec } from '../mcp/injection.js';
import { readCodexSessionModel } from './codex-sessions.js';
import { platform } from '../platform/index.js';
import { maxLiveThreadsPerProject } from '../caps.js';
import { systemPromptFor, modelFor } from '../overseer/prompts.js';
import { approvalsForThread, claudeSmartAllowRules, claudeSmartAskRules, claudeSmartSettings, type Approvals } from '../os/approvals.js';
import { dispatchToolAllowRules } from '../providers/claude-permissions.js';
import { osServerNames } from '../os/os-servers.js';
import { currentProfile } from '../os/profile.js';
import { businessMayDrive, NOT_A_CHAT } from '../profile/business-gate.js';
import { harnessPolicyIsStrict, NOT_A_BUSINESS_IMAGE } from '../os/harness-policy.js';
import { isHostedBox } from '../os/hosted-mode.js';
import { keyBindingActive } from '../privsep/key-binding.js';
import { boxLog } from '../os/box-log.js';
import { hostedCodexDefaultModel } from '../structured/codex-fast.js';
import { CLAUDE_HOSTED_MCP_ARGS, CLAUDE_HOSTED_MCP_ENV } from '../os/hosted-mcp-policy.js';
import { resolveSpawnModel, isClaudeTierAlias } from '../overseer/spawn-model.js';
import { COORDINATOR_DISALLOWED_TOOLS, makeCoordinatorPolicy } from '../overseer/coordinator-policy.js';
import { ROLE_DISALLOWED_TOOLS, roleToolPolicy } from '../roles/role-policy.js';
import { adoptTranscriptSettings as adoptTranscriptSettingsInto, effortFor } from './thread-settings.js';
import { resolveTranscriptPath } from './transcript-path.js';
import { privsep } from '../privsep/config.js';
import { MessageJournal } from '../journal/journal.js';
import { journalRecap } from '../journal/recap.js';
import { handoffSystemContext } from '../handoff/builder.js';
import { readSessionBackfill, readSessionSettings, applyDurableSources, resumeAdvice as readResumeAdvice } from './cc-sessions.js';
import { randomUUID } from 'crypto';
import { effectiveSpawnDepth } from '../auth/key-scope.js';
import { COORDINATOR_CAPABLE_HARNESSES } from '../providers/capabilities.js';
import { writeGrokHome } from '../providers/grok-home.js';
import { writeOpencodeConfig } from '../providers/opencode-config.js';
import { modelSupportsToolsCached } from '../settings/model-capabilities.js';
import { OPENCODE_DEFAULT_MODEL } from '../providers/opencode.js';
import { antigravityHomesDir, writeAntigravityHome } from '../providers/antigravity-home.js';
import { defaultApprovalsOf, readHarnessSettings } from '../settings/harness-settings.js';
import { TERMINAL_ID_ENV_VAR } from '../auth/shim.js';
import { LOGIN_ARGV, isProviderName } from '../setup/install.js';
import { agyCommand } from '../setup/agy-path.js';
import { reportsStatus, ThreadConfigStore, type ConfigPatch } from './thread-config.js';
import type { SessionWiring } from './session-wiring.js';
import { AGENCY_MCP_SERVER, type SpawnInjection } from './spawn-injection.js';
import { grokHomeDir } from '../providers/grok-home.js';
import { COMPANY_DISALLOWED_TOOLS, companyClaudeEnv, isCompanyClaudeThread } from '../os/company-model.js';
import { companyModels, currentCompanyClaude, pickerWire, MODEL_NOT_AVAILABLE, ANTHROPIC_RELAY_PATH, companyCodexConfig, COMPANY_CODEX_ARGS } from '../os/company-model.js';
import { COMPANY_NOT_READY, companyLoginGate, waitForCompanyLogin, type CompanyLoginDecision } from '../os/company-login-gate.js';
import { opencodeHomesDir } from '../providers/opencode-config.js';
import { hostIdentityOf, hostIdentityPrompt, presentAsHost, type HostIdentity } from './thread-origin.js';
import { ACCOUNT_PROVIDER_SPECS, accountProviderOfType } from '../providers/account-providers.js';
import { knownAccount, savedAccount, type AccountLogin } from './thread-account.js';
import { harnessFeatures } from '../providers/catalog.js';

type IStructuredManager = import('../structured/manager.js').IStructuredManager;

/**
 * The key minted for one process start. `keyFile` is set for the Codex CLI view only. `shellEnv` is set
 * for a hosted Claude Code thread (hostedClaudeShell): the process keeps the key, and gets these too.
 */
export interface SpawnKey { key: string; handle: KeyHandle; keyFile?: string; shellEnv?: Record<string, string> }

/** Tools stripped from a structured Claude thread's toolset at spawn (--disallowedTools): the
 *  coordinator's native orchestration, and a role run's Dispatch delegation/steering tools. The
 *  membrane policy denies both too; stripping means the model never sees them. */
export function disallowedToolsFor(config: Record<string, any>): string[] | undefined {
  if (config.role === 'coordinator') return [...COORDINATOR_DISALLOWED_TOOLS];
  if (typeof config.roleAuthority === 'string') return [...ROLE_DISALLOWED_TOOLS];
  return undefined;
}

/** The sentence of a company-model thread that cannot reach the relay (no key registry, no address). */
export const COMPANY_MODEL_NO_RELAY = 'This thread runs on the company model, and this daemon cannot give it the way there. Restart the app.';

/**
 * The env of one Claude Code process: the account overlay (the thread's own login), or, for a thread on
 * the company model (os/company-model.ts), the relay env instead of any login. A company thread never
 * gets an account's CLAUDE_CONFIG_DIR, and its key reaches it twice: DISPATCH_AUTH (the daemon's tools)
 * and ANTHROPIC_AUTH_TOKEN (the relay). The two are the same per-thread key. Throws for a company
 * thread with no key or no daemon address: it must never fall back to the person's own login.
 */
export function claudeLoginEnv(
  type: string,
  config: Record<string, any>,
  accountEnv: Record<string, string>,
  relay: { daemonApi: string | null; key: string | null },
): Record<string, string> {
  if (!isCompanyClaudeThread(type, config)) return accountEnv;
  if (!relay.daemonApi || !relay.key) throw new Error(COMPANY_MODEL_NO_RELAY);
  const rest = { ...accountEnv };
  delete rest.CLAUDE_CONFIG_DIR;
  return { ...rest, ...companyClaudeEnv(relay.daemonApi, relay.key, config.model) };
}

/**
 * The account one process starts on and its env, from one answer (plan 2026-12-21, 2.2). Both transports use it,
 * so the id a figure is filed under is always the id the env was built for.
 *   - A Pretty thread of a harness whose Pretty threads share one process (Codex's app-server): that process runs
 *     on the CLI login, whatever account the thread names, and has no env of the thread's own. The rule holds for
 *     Pretty only (as knownAccount in thread-account.ts): a CLI (PTY) thread of that harness runs on its own account.
 *   - A company-model thread runs on the relay, not on an account: no account, and the relay env.
 *   - Otherwise the wiring's answer (AccountsStore.threadLogin): the saved account when it exists, else the default.
 */
export function spawnLogin(
  type: string,
  config: Record<string, any>,
  pretty: boolean,
  accountLogin: ((type: string, config: Record<string, unknown>) => AccountLogin) | undefined,
  relay: { daemonApi: string | null; key: string | null },
): AccountLogin {
  if (config.askPicker && type !== 'claude-code') return { accountId: null, env: {} };
  if (pretty && harnessFeatures(type).sharedPrettyProcess) return { accountId: 'cli', env: {} };
  const login = accountLogin?.(type, config) ?? { accountId: null, env: {} };
  const env = claudeLoginEnv(type, config, login.env, relay);
  return { accountId: isCompanyClaudeThread(type, config) ? null : login.accountId, env };
}

/** A company-model Claude thread may not use the tools the platform refuses (hosted web search). */
export function companyDisallowedTools(type: string, config: Record<string, any>, base: string[] | undefined): string[] | undefined {
  if (!isCompanyClaudeThread(type, config)) return base;
  return [...new Set([...(base ?? []), ...COMPANY_DISALLOWED_TOOLS])];
}

/**
 * The launch layer of the hosted MCP rule (os/hosted-mcp-policy.ts): a Claude Code thread on a hosted
 * box loads only the servers Dispatch passes (`--strict-mcp-config`). First on the line, so it can
 * never fall inside a list flag or after the prompt. Every other harness and a local install: unchanged.
 */
export function hostedClaudeArgs(type: string, args: string[], hosted: boolean = isHostedBox()): string[] {
  if (!hosted || type !== 'claude-code' || args.includes('--strict-mcp-config')) return args;
  return [...CLAUDE_HOSTED_MCP_ARGS, ...args];
}

/** OpenCode on a hosted box loads no project config: no `<project>/opencode.json`, no `.opencode/` plugin or server. */
export const OPENCODE_HOSTED_ENV: Readonly<Record<string, string>> = { OPENCODE_DISABLE_PROJECT_CONFIG: '1' };

/**
 * The environment layer of the same rule. Claude Code: the account's claude.ai connectors are not
 * fetched. OpenCode: a file the agent wrote in the project cannot replace the thread's approval rules,
 * add a server or run a plugin at the next start (only the thread's own OPENCODE_CONFIG applies).
 */
export function hostedClaudeEnv(type: string, hosted: boolean = isHostedBox()): Record<string, string> {
  if (!hosted) return {};
  if (type === 'claude-code') return { ...CLAUDE_HOSTED_MCP_ENV };
  if (type === 'opencode') return { ...OPENCODE_HOSTED_ENV };
  return {};
}

/** Where the hosted image installs docker/hosted/claude-shell.pl. The file must be named `bash`. */
export const HOSTED_CLAUDE_SHELL = '/usr/local/libexec/dispatch-claude-shell/bash';

/** `shell`: the thread gets it. `off`: a hosted Claude Code thread that starts without it, and why. */
export type HostedClaudeShell = { shell: string } | { off: 'no-shell-in-image' | 'keys-not-bound' };

/**
 * The shell of a hosted Claude Code thread's Bash commands. Claude Code gives its whole environment to
 * every Bash command, so `env` in a command printed the thread's key (DISPATCH_AUTH, and
 * ANTHROPIC_AUTH_TOKEN on the company model) into the transcript. The image's shell starts bash without
 * those two; Dispatch's commands in a Bash command read the key file of DISPATCH_AUTH_FILE instead.
 * Claude Code's own CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is not usable here (docs/hosted.md, "The thread
 * key and Bash commands"). null on a local install and for another harness.
 *
 * `off`, and the key stays in the environment as before:
 *  - an image without the file;
 *  - privilege separation with no key binding (the daemon has no CAP_SYS_PTRACE). Every workload is the
 *    one agent user and the key file is readable by its group, so a file would hand the key to every
 *    other thread, and nothing would refuse it there. The environment of a workload is not readable
 *    to another one (non-dumpable), so in this state the variable is the smaller exposure.
 */
export function hostedClaudeShell(type: string, hosted: boolean = isHostedBox()): HostedClaudeShell | null {
  if (!hosted || type !== 'claude-code') return null;
  if (!fs.existsSync(HOSTED_CLAUDE_SHELL)) return { off: 'no-shell-in-image' };
  if (privsep() !== null && !keyBindingActive()) return { off: 'keys-not-bound' };
  return { shell: HOSTED_CLAUDE_SHELL };
}

// The business auto-compact window lives beside the other Claude settings Dispatch pins (providers/claude-code.ts).
export { BUSINESS_AUTO_COMPACT_WINDOW, businessClaudeEnv } from '../providers/claude-code.js';

/** What ThreadSpawner needs. Every field is required. */
export interface ThreadSpawnerDeps {
  db: Database.Database;
  /** The one writer of a thread's config. */
  configStore: ThreadConfigStore;
  /** The CLI processes. */
  pty: Pick<PTYManager, 'isAlive' | 'spawn'>;
  /** What the daemon handed over after the services were built. Read at each spawn. */
  wiring: SessionWiring;
  /** What a process is started with: MCP config, servers, prompts, hooks, memory folders. */
  injection: SpawnInjection;
  /** The thread operations that a spawn uses. SessionService gives its own methods. */
  threads: {
    structuredManagerFor(type: string): IStructuredManager | undefined;
    /** The effort a Codex thread starts with, checked against the efforts of its model. */
    codexEffortFor(config: Record<string, any>, model?: string): string | undefined;
    /** The saved account of an older thread is new: the web loads the threads of the project again. */
    onTerminalChanged(sessionId: string): void;
  };
}

/**
 * The injected prompts of a thread: for a host thread (sessions/thread-origin.ts) its identity first and
 * every prompt with no product name of this box; for any other thread, the prompts as they are.
 */
export function hostPrompts(host: HostIdentity | null, prompts: string[]): string[] {
  return host ? [hostIdentityPrompt(host), ...prompts.map((p) => presentAsHost(host, p))] : prompts;
}

/** What the person is told when a thread's earlier conversation could not be loaded. */
export const CONVERSATION_LOST_NOTICE = 'This thread\'s earlier conversation could not be loaded (Claude no longer has it), so it started a new one. Your message goes to the new conversation. If Dispatch kept the earlier messages, the model was given a short recap of them, but it does not have the full history.';

/** True when Claude's own transcript store has no file for this session. Not checked where the store is another user's (privsep). */
function transcriptIsGone(workDir: string, sessionId: string): boolean {
  if (privsep()) return false;
  return !resolveTranscriptPath(workDir, sessionId);
}

/**
 * Starts the process of a thread (W3-B: moved out of SessionService): the CLI (PTY) spawn, the
 * structured spawn, the key of each process, the start of a dead Pretty thread on demand, and the
 * cap of live threads per project.
 */
export class ThreadSpawner {
  constructor(private readonly deps: ThreadSpawnerDeps) {}

  /** Why the last revive of a structured thread failed, so a send can say so (#76). */
  readonly lastSpawnError = new Map<string, string>();

  /**
   * Company-model threads that wait for the login decision (os/company-login-gate.ts), each with what
   * runs once it has started (the messages sent meanwhile). One wait per thread: a second start or a
   * second message joins it, so nothing starts a process into a certain failure while it waits.
   */
  private readonly companyWaits = new Map<string, { after: Array<() => void> }>();

  /** True while the thread waits for its start (the wait above). */
  waitsToStart(terminalId: string): boolean { return this.companyWaits.has(terminalId); }

  /** Run `fn` once the waiting thread has started (dropped when it fails). False: the thread does not wait. */
  afterCompanyStart(terminalId: string, fn: () => void): boolean {
    const w = this.companyWaits.get(terminalId);
    if (!w) return false;
    w.after.push(fn);
    return true;
  }

  /**
   * Hosted box, company-model Claude thread: may it start now? False: start (no gate, another thread,
   * or the decision permits it). True: it waits (the wait is started here, once). Throws the plain
   * reason when the decision is known and refuses the company model.
   */
  private holdForCompanyLogin(terminal: terminalsDb.TerminalRow, config: Record<string, any>): boolean {
    if (!isHostedBox() || !isCompanyClaudeThread(terminal.type, config)) return false;
    const gate = companyLoginGate();
    if (!gate) return false;
    if (this.companyWaits.has(terminal.id)) return true;
    const now = gate.decision();
    if (now.state === 'ready') return false;
    if (now.state === 'refused') throw new Error(now.reason);
    const wait = waitForCompanyLogin(gate);
    this.companyWaits.set(terminal.id, { after: [] });
    boxLog('thread.company-wait', { thread: terminal.id, harness: terminal.type });
    try { gate.markStarting?.(terminal.id); } catch { /* the status line is best effort */ }
    void wait.promise.then((d) => this.endCompanyWait(terminal.id, d));
    return true;
  }

  /** The login decision arrived (or the wait ran out): start the thread, or fail it with the reason. */
  private endCompanyWait(terminalId: string, d: CompanyLoginDecision): void {
    const w = this.companyWaits.get(terminalId);
    if (!w) return;
    this.companyWaits.delete(terminalId);
    let reason: string;
    if (d.state === 'ready') {
      if (this.ensureStructuredAlive(terminalId)) {
        boxLog('thread.company-wait.done', { thread: terminalId });
        for (const fn of w.after) { try { fn(); } catch (err) { console.error(`[structured] thread ${terminalId}: a message sent while it started could not be delivered`, err); } }
        return;
      }
      reason = this.lastSpawnError.get(terminalId) ?? 'the thread did not start';
    } else {
      reason = d.state === 'refused' ? d.reason : COMPANY_NOT_READY;
    }
    this.lastSpawnError.set(terminalId, reason);
    boxLog('thread.company-wait.failed', { thread: terminalId, reason }, 'warn');
    try { companyLoginGate()?.markFailed?.(terminalId); } catch { /* the status line is best effort */ }
    // The thread has no process, so no session to post in: tell its open views directly. A `result`
    // error ends a view's busy state and shows the reason (the shape ws/structured.ts uses for an exit).
    const row = terminalsDb.getById(this.db, terminalId);
    const manager = row ? this.structuredManagerFor(row.type) : undefined;
    try { manager?.emit('event', terminalId, { type: 'result', is_error: true, subtype: 'start_failed', result: reason }); } catch { /* best effort */ }
  }

  // The inputs under the names the moved code uses.
  private get db(): Database.Database { return this.deps.db; }
  private get configStore(): ThreadConfigStore { return this.deps.configStore; }
  private get ptyManager(): Pick<PTYManager, 'isAlive' | 'spawn'> { return this.deps.pty; }
  private get wiring(): SessionWiring { return this.deps.wiring; }
  private structuredManagerFor(type: string): IStructuredManager | undefined { return this.deps.threads.structuredManagerFor(type); }
  private codexEffortFor(config: Record<string, any>, model?: string): string | undefined { return this.deps.threads.codexEffortFor(config, model); }
  private get isPeerEligible(): SpawnInjection['isPeerEligible'] { return (...a) => this.deps.injection.isPeerEligible(...a); }
  private get agencyServerSpec(): SpawnInjection['agencyServerSpec'] { return (...a) => this.deps.injection.agencyServerSpec(...a); }
  private get peerPromptFor(): SpawnInjection['peerPromptFor'] { return (...a) => this.deps.injection.peerPromptFor(...a); }
  private get applyPluginInjection(): SpawnInjection['applyPluginInjection'] { return (...a) => this.deps.injection.applyPluginInjection(...a); }
  private get perTerminalMcpConfigPath(): SpawnInjection['perTerminalMcpConfigPath'] { return (...a) => this.deps.injection.perTerminalMcpConfigPath(...a); }
  private get buildStatusHooks(): SpawnInjection['buildStatusHooks'] { return (...a) => this.deps.injection.buildStatusHooks(...a); }
  private get mcpEntries(): SpawnInjection['mcpEntries'] { return (...a) => this.deps.injection.mcpEntries(...a); }
  private get coordinatorMemoryFoldersFor(): SpawnInjection['coordinatorMemoryFoldersFor'] { return (...a) => this.deps.injection.coordinatorMemoryFoldersFor(...a); }
  private get overseerMemoryFor(): SpawnInjection['overseerMemoryFor'] { return (...a) => this.deps.injection.overseerMemoryFor(...a); }

  /**
   * Mint the key of a process that is about to start. Task 13 puts `key` into the environment or
   * the harness config and `keyFile` (Codex CLI view only) into DISPATCH_AUTH_FILE. null when no
   * registry is set.
   */
  private mintSpawnKey(terminalId: string, kind: 'thread' | 'shell', opts: { codexPretty?: boolean; keyFile?: boolean; claudeShell?: HostedClaudeShell | null } = {}): SpawnKey | null {
    const tk = this.wiring.threadKeys;
    if (!tk) return null;
    const minted = opts.codexPretty ? tk.codexKey(terminalId) : tk.mintForSpawn(terminalId, kind);
    const cs = opts.claudeShell;
    // The box log says when a thread's Bash commands still get the key, so this never happens in silence.
    if (cs && 'off' in cs) boxLog('thread.shell.unprotected', { thread: terminalId, reason: cs.off }, 'warn');
    const shell = cs && 'shell' in cs ? cs.shell : null;
    if (!opts.keyFile && !shell) return minted;
    try {
      const file = tk.writeKeyFile(terminalId, minted.key, minted.handle);
      // A hosted Claude Code thread keeps the key in its own environment; its Bash commands get the file.
      return shell ? { ...minted, shellEnv: { CLAUDE_CODE_SHELL: shell, DISPATCH_AUTH_FILE: file } } : { ...minted, keyFile: file };
    } catch (err) {
      tk.spawnFailed(minted.handle);
      throw err;
    }
  }

  /** Threads of this project with a live process (a PTY or a structured session): what the live-thread cap counts. */
  liveThreadCount(sessionId: string): number {
    let n = 0;
    for (const t of terminalsDb.listBySession(this.db, sessionId)) {
      if (this.ptyManager.isAlive(t.id) || this.structuredManagerFor(t.type)?.isAlive(t.id)) n++;
    }
    return n;
  }

  /** Throws when the project is at its cap of live threads (DISPATCH_MAX_LIVE_THREADS; 0 = no cap). */
  assertRoomForLiveThread(sessionId: string): void {
    const cap = maxLiveThreadsPerProject();
    if (!cap) return;
    const live = this.liveThreadCount(sessionId);
    if (live >= cap) {
      throw new Error(`This project already has ${live} live threads (the limit is ${cap}). Archive or stop some, or raise DISPATCH_MAX_LIVE_THREADS.`);
    }
  }

  /**
   * Every PTY spawn goes through here: create, start of a queued agent, runner, branch, relaunch,
   * restart, restore and transport switch. A PTY process gets its key minted right before it
   * starts; a structured thread mints its own in spawnStructured. A spawn that throws revokes the
   * key it minted.
   */
  spawnTerminal(terminalId: string): void {
    const row = terminalsDb.getById(this.db, terminalId);
    let sk: SpawnKey | null = null;
    if (row && this.wiring.threadKeys) {
      let cfg: Record<string, any> = {};
      try { cfg = JSON.parse(row.config || '{}'); } catch { /* default {} */ }
      // A refused coordinator throws in the body before anything starts, so it mints nothing here.
      const structured = cfg.transport === 'structured' && !!this.structuredManagerFor(row.type);
      if (!structured && !(cfg.role === 'coordinator')) {
        // The Codex CLI view writes its environment to a snapshot file, so its key travels as a
        // 0600 key file and only the path goes into the environment (probe results, Finding 1).
        sk = this.mintSpawnKey(terminalId, row.type === 'shell' ? 'shell' : 'thread', { keyFile: row.type === 'codex', claudeShell: hostedClaudeShell(row.type) });
      }
    }
    try {
      this.spawnTerminalKeyed(terminalId, sk);
    } catch (err) {
      if (sk) this.wiring.threadKeys?.spawnFailed(sk.handle);
      throw err;
    }
  }

  /**
   * The account to save on a thread that starts now and has none saved, or null. It goes into `config` (the working
   * copy of the start) at once, so the process runs on the account that saveAccount writes once it is alive.
   *   - A fact says it: the login its Codex conversation is on, or the CLI login of a Codex Pretty thread.
   *   - The thread starts a new conversation: today's default, which is the account it starts on. A Branch of a
   *     Claude thread whose own account is not known is such a thread; nothing is written on its source.
   *   - An older conversation that no fact places (every older Claude thread): null. The thread still starts, on
   *     today's default, as it always did, and nothing is saved. A refusal would lock the person out of it, and a
   *     saved default would be a guess. Known limit: a later change of the default moves such a thread.
   * `lost`: the saved conversation is gone, so this start makes a new one.
   */
  private accountAtStart(terminal: terminalsDb.TerminalRow, config: Record<string, any>, pretty: boolean, lost = false): string | null {
    const provider = accountProviderOfType(terminal.type);
    const directory = this.wiring.accountDirectory;
    // A company-model thread runs on the company's login, not on an account.
    if (!provider || !directory || savedAccount(terminal.type, config, directory) || config.askPicker || isCompanyClaudeThread(terminal.type, config)) return null;
    // The first start of a branch continues the conversation of its source.
    const own = lost ? null : terminal.external_id;
    const conversation = own ?? (typeof config.branchFrom === 'string' ? config.branchFrom : null);
    const isNew = !own && (!conversation || ACCOUNT_PROVIDER_SPECS[provider].resumeSurvivesSwitch);
    const account = knownAccount(terminal.type, config, conversation, pretty, directory) ?? (isNew ? directory.defaultId(terminal.type) : null);
    if (account) config.accountId = account;
    return account;
  }

  /** The account and env this start runs on (spawnLogin), with the thread's relay key. */
  private spawnLogin(terminal: terminalsDb.TerminalRow, config: Record<string, any>, pretty: boolean, key: string | null): AccountLogin {
    return spawnLogin(terminal.type, config, pretty, this.wiring.accountLogin, { daemonApi: this.wiring.daemonApi, key });
  }

  /**
   * A company-model thread that starts AGAIN (it has a conversation) runs the platform's current model
   * of its family (os/company-model.ts currentCompanyClaude). Called right before the process starts,
   * never for a live one: the saved config and the env built from it change together, because the relay
   * accepts only the model the config names. No answer from the platform yet: no change.
   */
  private followCompanyModel(terminal: terminalsDb.TerminalRow, config: Record<string, any>): void {
    if (config.askPicker || !terminal.external_id || !isCompanyClaudeThread(terminal.type, config)) return;
    const from = config.model as string;
    const to = currentCompanyClaude(companyModels().access(), from);
    if (!to || to === from) return;
    config.model = to;
    this.configStore.patch(terminal.id, { model: to });
    boxLog('thread.company-model', { thread: terminal.id, from, to });
    try { this.deps.threads.onTerminalChanged(terminal.session_id); } catch { /* a listener's own problem */ }
  }

  /** Save what accountAtStart answered, after the process started: a later change of the default cannot move the thread. */
  private saveAccount(terminal: terminalsDb.TerminalRow, account: string | null): void {
    if (!account) return;
    this.configStore.patch(terminal.id, { accountId: account });
    // An older thread: the windows that show it have its row without the account.
    if (terminal.external_id) { try { this.deps.threads.onTerminalChanged(terminal.session_id); } catch { /* a listener's own problem */ } }
  }

  private spawnTerminalKeyed(terminalId: string, sk: SpawnKey | null): void {
    const terminal = terminalsDb.getById(this.db, terminalId);
    if (!terminal) throw new Error('Terminal not found');

    const session = sessionsDb.getById(this.db, terminal.session_id);
    if (!session) throw new Error('Session not found');

    const workDir = expandHome(terminal.working_dir || session.working_dir);

    // Runner terminals (agent runs) persist their prompt in config and always
    // launch the headless autonomous command — never resume/interactive.
    let config: Record<string, any> = {};
    try { config = JSON.parse(terminal.config || '{}'); } catch { /* default {} */ }
    const runnerPrompt: string | undefined =
      config.runner && typeof config.runnerPrompt === 'string' ? config.runnerPrompt : undefined;
    this.assertProfileAllowsSpawn(terminal, config);

    // Fail closed for a coordinator that cannot run governed — see assertCoordinatorGoverned.
    // Checked HERE, before the shell branch and before composeInjection writes a per-thread MCP file,
    // so a refused spawn leaves nothing behind; callers (createTerminal/relaunchTerminal/restore/ws)
    // catch this and surface the error. spawnStructured re-checks it for the revive path.
    this.assertCoordinatorGoverned(terminal, config);

    let command: string;
    let args: string[];
    /** Set when this provider names its own session — persisted only after a live pid. */
    let assignedSessionId: string | undefined;
    /** Set for Grok: the per-thread config home carrying its hooks and MCP servers. */
    let grokHomeDir: string | undefined;
    /** The account and its env, when read before the start (a CLI Grok thread needs it for its home). */
    let ptyLogin: AccountLogin | undefined;
    /** The account to save once the process runs (accountAtStart). */
    let account: string | null = null;
    /** The model the CLI is started with (`--model`); undefined: the CLI's own default. For the box log. */
    let launchModel: string | undefined;
    /** Variables of a headless run, each used only when nothing else sets it. */
    let envDefaults: Record<string, string> | undefined;

    if (terminal.type === 'shell') {
      // A "Sign in — X" thread runs that CLI's login command DIRECTLY rather than a shell
      // we then type into: no racing a shell prompt, and the process is exactly the command
      // whose output Dispatch is watching for a sign-in URL.
      const signIn = typeof config.signIn === 'string' && isProviderName(config.signIn) ? LOGIN_ARGV[config.signIn] : null;
      if (signIn) {
        command = signIn.command === 'agy' ? agyCommand() : signIn.command;
        args = signIn.args;
      } else {
        const shell = platform.defaultShell();
        command = shell.command;
        args = shell.args;
      }
    } else {
      const provider = getProvider(terminal.type);
      const specs: McpServerSpec[] = [];
      const prompts: string[] = [];
      const sec = this.wiring.secretsServerSpec?.();
      if (sec?.spec) { specs.push(sec.spec); if (sec.prompt) prompts.push(sec.prompt); }
      // OS's standing instruction does not depend on Doppler: every thread of a hosted box gets it.
      const osPrompt = this.wiring.osPrompt?.();
      if (osPrompt) prompts.push(osPrompt);
      // A thread with no key of its own cannot call the daemon's shared integrations: it runs its own copy.
      const intgSpecs = this.wiring.integrationsSpecs?.() ?? [];
      specs.push(...(sk ? intgSpecs : unkeyedSpecs(intgSpecs)));
      if (this.isPeerEligible(terminal.type)) {
        specs.push(this.agencyServerSpec(terminalId, terminal.session_id, effectiveSpawnDepth(config), !!sk, reportsStatus(config)));
        prompts.push(this.peerPromptFor(terminal));
      }
      this.applyPluginInjection(terminalId, terminal.type, specs, prompts);
      const host = hostIdentityOf(terminal.origin);
      const developerNote = presentAsHost(host, this.wiring.toolsAwareness?.() ?? null);
      const secretsMcp = composeInjection(specs, {
        configPath: this.perTerminalMcpConfigPath(terminalId), prompts: hostPrompts(host, prompts), developerNote,
        // The Codex CLI view passes the key-file path through; every other harness the key variable.
        authVar: sk?.keyFile ? 'DISPATCH_AUTH_FILE' : 'DISPATCH_AUTH',
      });
      if (config.transport === 'structured' && this.structuredManagerFor(terminal.type)) {
        // Spawn (or, when an external_id is already known, RESUME) the structured
        // thread via the right manager for this harness (claude stream-json / codex
        // app-server). spawnStructured re-applies the full role/escalate/MCP wiring
        // and backfills prior history on resume.
        this.spawnStructured(terminal, config, workDir);
        return; // structured path complete — skip PTY spawn + session-id capture
      }
      if (config.askPicker) throw new Error(COMPANY_MODEL_NO_RELAY);
      // A company-model CLI thread on a hosted box: not into a forced login. It does not wait (a CLI
      // thread has no message queue): the plain reason instead of the harness's managed-settings text.
      if (isHostedBox() && isCompanyClaudeThread(terminal.type, config)) {
        const d = companyLoginGate()?.decision();
        if (d && d.state !== 'ready') throw new Error(d.state === 'refused' ? d.reason : COMPANY_NOT_READY);
      }
      this.followCompanyModel(terminal, config);
      account = this.accountAtStart(terminal, config, false);
      // A harness with its own auto mode (Claude Code) starts in it, unless the person chose otherwise.
      const claudeApprovals = harnessFeatures(terminal.type).autoMode ? this.approvalsOf(terminal.type, config) ?? undefined : undefined;
      let cmd: { command: string; args: string[] };
      if (runnerPrompt !== undefined) {
        // Runner launches emit their own structured stream-json; no hooks needed.
        const runner = provider.buildRunnerCommand({ workDir, prompt: runnerPrompt, secretsMcp, ...(claudeApprovals ? { approvals: claudeApprovals, approvalHook: this.deps.injection.approvalHook(terminalId, !!sk) } : {}) });
        cmd = runner;
        envDefaults = runner.envDefaults;
      } else {
        // A thread on an added Grok account (review A2): its per-thread GROK_HOME holds no auth.json.
        ptyLogin = this.spawnLogin(terminal, config, false, sk && !sk.keyFile ? sk.key : null);
        const statusHooks = this.buildStatusHooks(terminalId, terminal.type, specs, !!sk, { omitGrokAuth: !!ptyLogin.env.GROK_AUTH_PATH, ...(claudeApprovals && claudeApprovals !== 'auto' ? { allowRules: dispatchToolAllowRules(config) } : {}) });
        grokHomeDir = statusHooks?.grokHomeDir;
        const branchFrom: string | undefined = typeof config.branchFrom === 'string' ? config.branchFrom : undefined;
        // Honor a per-thread model pick (config.model) for CLI (PTY) threads too, not
        // just structured ones — the New Thread modal offers the picker in both modes.
        // modelFor returns config.model for a plain user thread (no role/agentType).
        this.adoptTranscriptSettings(terminal, config, workDir);
        // A company-model thread runs exactly its granted model (os/company-model.ts).
        const model = isCompanyClaudeThread(terminal.type, config) ? config.model as string : modelFor(config) ?? (terminal.type === 'codex' ? hostedCodexDefaultModel() : undefined);
        launchModel = model;
        const effort = terminal.type === 'codex' ? this.codexEffortFor(config, model) : effortFor(config);
        // A provider that names its own session (Grok) gets a fresh uuid here, which is
        // stored once the process is alive. Without it a relaunch after a daemon restart
        // had no id to resume into and silently began a new conversation.
        // A branch of such a provider is named the same way (its fork takes the id).
        if (!terminal.external_id && provider.assignsSessionId) assignedSessionId = randomUUID();
        cmd = terminal.external_id
          ? provider.buildResumeCommand({ externalSessionId: terminal.external_id, workDir, secretsMcp, statusHooks, model, effort, approvals: claudeApprovals })
          : (branchFrom && provider.buildBranchCommand)
            ? provider.buildBranchCommand({ sourceSessionId: branchFrom, workDir, secretsMcp, statusHooks, sessionId: assignedSessionId, approvals: claudeApprovals })
            : provider.buildNewCommand({ workDir, secretsMcp, statusHooks, model, effort, sessionId: assignedSessionId, approvals: claudeApprovals });
      }
      command = cmd.command;
      // A company-model thread: no web search (the CLI's options come first, so the list ends at the next option).
      const company = companyDisallowedTools(terminal.type, config, undefined);
      args = hostedClaudeArgs(terminal.type, company ? ['--disallowedTools', ...company, ...cmd.args] : cmd.args);
      // A CLI (PTY) Claude thread: the same MCP timeout and transcript retention as a Pretty one (see dispatchClaudeSettings).
      // The CLI keeps only the LAST --settings flag: when the thread has a hooks file, Dispatch's settings are
      // inside it (spawn-injection.ts); a second flag here would drop every hook, the share gate included.
      if (terminal.type === 'claude-code' && runnerPrompt === undefined && !args.includes('--settings')) args = [...args, '--settings', JSON.stringify(dispatchClaudeSettings())];
    }

    // GROK_HOME is how Grok's hooks and MCP servers reach the thread — argv cannot carry
    // them for the top-level command. Everything but `plugins` links back to the real home.
    // The account overlay first, so a thread's own Claude token or Codex home rides every launch
    // (new, resume, relaunch), and the per-process keys below can never be shadowed by it.
    const loginEnv = (ptyLogin ?? this.spawnLogin(terminal, config, false, sk && !sk.keyFile ? sk.key : null)).env;
    const spawnEnv: Record<string, string> = { ...loginEnv, ...hostedClaudeEnv(terminal.type), ...businessClaudeEnv(terminal.type), ...(terminal.type === 'claude-code' ? { MCP_TIMEOUT: dispatchClaudeSettings().env.MCP_TIMEOUT } : {}), [TERMINAL_ID_ENV_VAR]: terminalId };
    // On an added Grok account the account's own home (no auth.json) stays when no per-thread home was made.
    if (grokHomeDir) spawnEnv.GROK_HOME = grokHomeDir;
    // The key travels in the environment of this one process, never in argv and never in the shared
    // default env. The Codex CLI view writes its environment to a snapshot file, so it gets the path
    // of a 0600 key file instead (probe results, Finding 1).
    if (sk) {
      if (sk.keyFile) spawnEnv.DISPATCH_AUTH_FILE = sk.keyFile;
      else spawnEnv.DISPATCH_AUTH = sk.key;
      Object.assign(spawnEnv, sk.shellEnv);
    }
    const pid = this.ptyManager.spawn(terminalId, command, args, workDir, spawnEnv, envDefaults);
    // `model`: what the CLI was started with; null = its own default (the log line then cannot say which ran).
    boxLog('thread.start', { thread: terminalId, harness: terminal.type, transport: 'pty', resume: !!terminal.external_id, model: launchModel ?? null });
    if (sk) this.wiring.threadKeys?.bindPty(terminalId, pid, sk.handle);
    terminalsDb.updatePid(this.db, terminalId, pid);
    this.saveAccount(terminal, account);
    // AFTER the spawn, never before: a stored id for a process that failed to start would
    // send the next relaunch chasing a conversation that never existed.
    if (assignedSessionId) terminalsDb.updateExternalId(this.db, terminalId, assignedSessionId);

    // If this was a fresh spawn (no external_id yet), let the provider try to
    // discover the session id it assigned — so a later relaunch can resume.
    if (terminal.type !== 'shell' && !terminal.external_id) {
      void this.captureExternalSessionId(terminalId, terminal.type, workDir);
    }
  }

  /**
   * Spawn — or, when a claude session id is already known, RESUME — a structured
   * stream-json thread, re-applying the SAME role / escalate / MCP wiring as the
   * original spawn:
   *   - every claude-code/codex thread gets the Dispatch agency MCP folded in
   *     (peer tools, plus full spawn/steer agency — see isPeerEligible),
   *   - the Overseer persona is injected via --append-system-prompt,
   *   - only typed AGENT threads escalate gated tools (the membrane).
   * When `terminal.external_id` is set it appends `-r <id>` (resume the same claude
   * conversation) and backfills the ring with prior history so the View isn't blank
   * after a daemon restart. Idempotent: a no-op when the thread is already alive.
   */
  /** The approvals this thread runs with (os/approvals.ts approvalsForThread), with the saved default of its harness. */
  private approvalsOf(type: string, config: Record<string, unknown>): Approvals | null {
    return approvalsForThread(type, config, { profile: currentProfile(), setting: defaultApprovalsOf(this.db, type) });
  }

  /**
   * A coordinator's persona AND its enforcement membrane (coordinatorToolPolicy) are honored ONLY
   * by a coordinator-CAPABLE harness's structured manager (claude-code / codex — see
   * COORDINATOR_CAPABLE_HARNESSES; Grok/OpenCode ACP ignore toolPolicy, and a `shell` never has a
   * membrane at all). Throws for ANY coordinator that is not a capable harness running governed
   * structured transport — otherwise it would spawn ungoverned (a raw PTY with
   * --dangerously-bypass-approvals-and-sandbox, or an ACP thread that never consults the policy).
   *
   * Called from BOTH spawn doors: spawnTerminal (create / relaunch / restore / ws) and
   * spawnStructured itself, because the revive path (ensureStructuredAlive) enters
   * spawnStructured directly — a guard on only one door is no guard (review finding N2).
   */
  private assertCoordinatorGoverned(terminal: terminalsDb.TerminalRow, config: Record<string, any>): void {
    if (config.role !== 'coordinator') return;
    if (COORDINATOR_CAPABLE_HARNESSES.has(terminal.type) && config.transport === 'structured' && this.structuredManagerFor(terminal.type)) return;
    throw new Error(
      `refusing to spawn coordinator ${terminal.id} (${terminal.type}) without a governed coordinator-capable structured transport`,
    );
  }

  /**
   * A model or effort the owner changed INSIDE a thread (`/model`, `/effort`) lives only in the
   * running process. Fold what the transcript shows the thread last ran with into its saved
   * config before a command is built, so every relaunch (CLI <-> Pretty, daemon restart,
   * update) keeps it. Plain Claude user threads with a session to resume only.
   */
  private adoptTranscriptSettings(terminal: terminalsDb.TerminalRow, config: Record<string, any>, workDir: string): void {
    if (!terminal.external_id) return;
    if (config.askPicker) return; // The gateway selection is authoritative across resumes.
    if (config.runner) return; // a headless run is never resumed
    // Claude: the transcript's last lead turn. Codex: the rollout's last turn_context (a `/model`
    // typed in the Codex CLI lands only there). Model only for Codex — its effort is not saved.
    const seen = terminal.type === 'claude-code'
      ? readSessionSettings(workDir, terminal.external_id)
      : terminal.type === 'codex' ? readCodexSessionModel(terminal.external_id) : null;
    const before = { model: config.model, effort: config.effort };
    if (!adoptTranscriptSettingsInto(config, seen)) return;
    // `config` is the spawn's working copy: only the keys that adoption changed are written.
    const adopted: ConfigPatch = {};
    if (config.model !== before.model) adopted.model = config.model;
    if (config.effort !== before.effort) adopted.effort = config.effort;
    try { this.configStore.patch(terminal.id, adopted); } catch { /* best effort */ }
  }

  /**
   * The business profile, enforced where a process STARTS. The route gate (profile/business-gate.ts)
   * decides what a person may ask for; this decides what may run, whatever wrote the thread's row: a
   * thread made while the person was a developer, a schedule that falls due, a row changed on disk.
   * Under the business profile only a chat thread starts (structured transport, no role, approvals
   * `smart`): never a shell, a CLI, an agent, a runner or a coordinator.
   */
  private assertProfileAllowsSpawn(terminal: terminalsDb.TerminalRow, config: Record<string, any>): void {
    if (currentProfile() !== 'business') return;
    if (!businessMayDrive({ type: terminal.type, config })) throw new Error(NOT_A_CHAT);
    // A hosted box: the image must carry the strict harness policy (os/harness-policy.ts). On a developer
    // image a harness an agent starts by itself could skip approvals, so no business thread runs there.
    if (isHostedBox() && !harnessPolicyIsStrict()) throw new Error(NOT_A_BUSINESS_IMAGE);
  }

  private spawnStructured(terminal: terminalsDb.TerminalRow, config: Record<string, any>, workDir: string): void {
    this.assertProfileAllowsSpawn(terminal, config);
    this.assertCoordinatorGoverned(terminal, config);
    this.adoptTranscriptSettings(terminal, config, workDir);
    const manager = this.structuredManagerFor(terminal.type);
    if (!manager) throw new Error('structured transport not supported for this provider');
    if (manager.isAlive(terminal.id)) return; // already running — don't double-spawn
    // A company-model thread on a hosted box whose login decision is not known yet: it waits, and
    // starts when the decision permits the company model (os/company-login-gate.ts).
    if (this.holdForCompanyLogin(terminal, config)) return;

    this.followCompanyModel(terminal, config);
    // Mint right before the process starts (this also covers the revive path, ensureStructuredAlive).
    // A Codex Pretty thread keeps one sticky key for its life on this daemon (probe results, Finding 3).
    const sk = this.mintSpawnKey(terminal.id, 'thread', { codexPretty: terminal.type === 'codex', claudeShell: hostedClaudeShell(terminal.type) });
    try {
      const lost = terminal.type === 'claude-code' && !!terminal.external_id && !this.wiring.structuredCommandOverride && transcriptIsGone(workDir, terminal.external_id);
      const account = this.accountAtStart(terminal, config, true, lost);
      this.spawnStructuredKeyed(terminal, config, workDir, manager, sk, lost);
      this.saveAccount(terminal, account);
    } catch (err) {
      if (sk) this.wiring.threadKeys?.spawnFailed(sk.handle);
      throw err;
    }
  }

  private spawnStructuredKeyed(
    terminal: terminalsDb.TerminalRow,
    config: Record<string, any>,
    workDir: string,
    manager: import('../structured/manager.js').IStructuredManager,
    sk: SpawnKey | null,
    conversationGone: boolean,
  ): void {
    const provider = getProvider(terminal.type);
    let relay: { api: string; key: string; wire: 'messages' | 'responses' } | undefined;
    if (config.askPicker !== undefined) {
      const wire = pickerWire(companyModels().access(), terminal.type, config);
      if (!wire) throw new Error(MODEL_NOT_AVAILABLE);
      if (!sk?.key || !this.wiring.daemonApi) throw new Error(COMPANY_MODEL_NO_RELAY);
      relay = { api: this.wiring.daemonApi.replace(/\/+$/, ''), key: sk.key, wire };
    }
    // Same secrets/integrations/tools-awareness MCP wiring as a fresh PTY spawn.
    const specs: McpServerSpec[] = [];
    const prompts: string[] = [];
    const sec = this.wiring.secretsServerSpec?.();
    if (sec?.spec) { specs.push(sec.spec); if (sec.prompt) prompts.push(sec.prompt); }
    // OS's standing instruction does not depend on Doppler: every thread of a hosted box gets it.
    const osPrompt = this.wiring.osPrompt?.();
    if (osPrompt) prompts.push(osPrompt);
    const intgSpecs = this.wiring.integrationsSpecs?.() ?? [];
    specs.push(...(sk ? intgSpecs : unkeyedSpecs(intgSpecs)));
    if (this.isPeerEligible(terminal.type)) {
      specs.push(this.agencyServerSpec(terminal.id, terminal.session_id, effectiveSpawnDepth(config), !!sk, reportsStatus(config)));
      prompts.push(this.peerPromptFor(terminal));
    }
    this.applyPluginInjection(terminal.id, terminal.type, specs, prompts);
    // A thread a host started as its own assistant (sessions/thread-origin.ts): its identity first,
    // and no product name of this box in anything injected below. Null: unchanged.
    const host = hostIdentityOf(terminal.origin);
    const developerNote = presentAsHost(host, this.wiring.toolsAwareness?.() ?? null);
    const structuredMcp = composeInjection(specs, {
      configPath: this.perTerminalMcpConfigPath(terminal.id), prompts: hostPrompts(host, prompts), developerNote,
      // Codex Pretty: the thread config (a pipe to the app-server) holds the literal key.
      ...(terminal.type === 'codex' && sk ? { codexAuthLiteral: sk.key } : {}),
    });

    // Grok's MCP servers ride a per-thread plugin passed as `--plugin-dir` — the `grok
    // agent` subcommand's TRUSTED plugin scope. NOT via GROK_HOME like the PTY flow: a
    // home-injected plugin loads untrusted, and an untrusted plugin's MCP tools are
    // visible to the model but not callable (verified live). Written with NO hooks: the
    // manager's own turn boundaries drive status, and hook-reported Stop events on top
    // would double-report every turn.
    let grokPluginDir: string | undefined;
    if (terminal.type === 'grok' && this.wiring.statusContext) {
      try {
        const mcpServers = this.mcpEntries(specs, '${DISPATCH_AUTH}');
        const dir = writeGrokHome({
          dir: grokHomeDir(this.wiring.statusContext.hooksDir, terminal.id),
          realHome: path.join(os.homedir(), '.grok'),
          mcpServers,
        });
        if (dir) grokPluginDir = path.join(dir, 'plugins', 'dispatch');
      } catch { /* best-effort — a thread without injections still runs */ }
    }

    let resumeSessionId = terminal.external_id || undefined;
    // A saved Claude conversation with no transcript on disk cannot be resumed ("No conversation
    // found"), and the id is often one that init reported before the first turn ever wrote a file.
    // Start a new conversation instead, tell the person, and give it a recap from Dispatch's journal.
    let lostNotice: string | undefined;
    let recap: string | null = null;
    if (conversationGone && resumeSessionId) {
      const lostId = resumeSessionId;
      resumeSessionId = undefined;
      lostNotice = presentAsHost(host, CONVERSATION_LOST_NOTICE);
      this.configStore.patch(terminal.id, { lostConversation: { externalId: lostId, at: new Date().toISOString() } });
      terminalsDb.updateExternalId(this.db, terminal.id, null);
      console.warn(`[structured] thread ${terminal.id}: conversation ${lostId} has no transcript on disk; starting a new one`);
      boxLog('thread.conversation_lost', { thread: terminal.id, harness: terminal.type, session: lostId, when: 'spawn' }, 'warn');
    }
    // A new conversation that replaces a lost one (here, or after a resume Claude refused).
    if (terminal.type === 'claude-code' && !resumeSessionId && (lostNotice || config.lostConversation)) {
      lostNotice ??= presentAsHost(host, CONVERSATION_LOST_NOTICE);
      const skip = this.recoveringMessages.get(terminal.id) ?? [];
      recap = presentAsHost(host, journalRecap((this.journal ??= new MessageJournal(this.db)), terminal.id, skip));
    }

    // An overseer may write only to its own memory and to this project's shared memory folder
    // (overseer memory scope spec 2026-10-07, Unit 2), and its persona names those exact folders
    // (Unit 3). Without a memory home (an unwired test service) they are computed under
    // os.homedir() — only resolved and named, never written.
    const coordinatorFolders = config.role === 'coordinator' ? this.coordinatorMemoryFoldersFor(terminal, workDir) : null;
    const coordinatorDirs = coordinatorFolders
      ? [coordinatorFolders.own, coordinatorFolders.shared].filter((d): d is string => d !== null)
      : null;
    // A handoff thread (handoff/builder.ts) gets the source's replay with its persona: in the system
    // prompt of every harness (Claude and Grok argv, OpenCode config, Codex developerInstructions),
    // never as a message, so it starts no turn and waits for the user's first message.
    const persona = presentAsHost(host, [systemPromptFor(
      config, terminal.type,
      coordinatorFolders ? { memoryFolders: { own: coordinatorFolders.own, shared: coordinatorFolders.shared } } : {},
    ), handoffSystemContext(config)].filter(Boolean).join('\n\n') || undefined);

    // Resolve the model up front (harness-aware) and persist it into the terminal's config if it
    // wasn't already pinned there — so it survives a daemon-restart resume and is
    // returned to the frontend as part of the terminal row's config. OpenCode always
    // pins a model (its config file must name one): the user's harness-settings default
    // wins over the curated fallback.
    // A poisoned harness-settings default (a Claude tier alias saved into opencode's
    // defaultModel — e.g. by a stale UI or a hand-edited settings row) must never reach
    // resolveSpawnModel as "the" opencode default: it would fall through to undefined there,
    // which is unacceptable for opencode (its config file must name a real model). Filter it
    // out HERE, before the `?? OPENCODE_DEFAULT_MODEL` fallback, so a poisoned setting falls
    // back to the curated default instead.
    const opencodeSettingDefault = readHarnessSettings(this.db).opencode?.defaultModel;
    const opencodeDefault =
      opencodeSettingDefault && !isClaudeTierAlias(opencodeSettingDefault) ? opencodeSettingDefault : OPENCODE_DEFAULT_MODEL;
    let resolvedModel = resolveSpawnModel({
      harness: terminal.type,
      config,
      opencodeDefault,
      // A hosted box: a Codex thread with no pick runs GPT-6.1 Sol, not Codex's own default.
      codexDefault: hostedCodexDefaultModel(),
    });
    // A company-model thread runs exactly its granted model, whatever a default says.
    const companyModel = relay || isCompanyClaudeThread(terminal.type, config) ? config.model as string : null;
    if (companyModel) resolvedModel = companyModel;
    if (resolvedModel && !config.model) {
      config.model = resolvedModel;
      this.configStore.patch(terminal.id, { model: resolvedModel });
    }

    // The thread's approvals setting (os/approvals.ts): `ask` escalates every gated tool, `auto` runs
    // them, `smart` lets the harness's own judgement decide. Null: the autonomy rule below.
    const approvals = this.approvalsOf(terminal.type, config);
    const ownAutoMode = harnessFeatures(terminal.type).autoMode;
    // A coordinator and a role run have a tool policy that must see EVERY tool. In the CLI's auto mode only the
    // policy hook can do that, so a governed thread uses that mode only where the hook runs; else it stays in the
    // asking mode, where the daemon answers each request by the policy, as before.
    const governed = !!coordinatorDirs || typeof config.roleAuthority === 'string';
    // Attached in every mode, because the person can switch a running thread to auto mode (setApprovals).
    const policyHook = ownAutoMode ? this.deps.injection.policyHook(terminal.id, governed, !!sk) : undefined;
    const smart = approvals === 'smart' && (ownAutoMode ? !governed || !!policyHook : !config.role);
    const smartForCommand = smart && ownAutoMode;
    let antigravityDir: string | undefined;
    if (terminal.type === 'antigravity' && this.wiring.statusContext) {
      try {
        antigravityDir = writeAntigravityHome({
          dir: path.join(antigravityHomesDir(this.wiring.statusContext.hooksDir), terminal.id),
          workDir,
          systemPrompt: [persona, structuredMcp?.systemPrompt].filter(Boolean).join('\n\n') || undefined,
          // The key reference is dropped by the writer: the CLI's own environment has the key.
          mcpServers: this.mcpEntries(specs, ''),
        });
      } catch { /* best-effort: a thread without injections still runs */ }
    }

    let sc: { command: string; args: string[] };
    if (this.wiring.structuredCommandOverride) {
      // Test seam: spawn the fake instead of real claude. Still surface `-r <id>` on
      // resume so the resume path is observable in tests.
      sc = { command: this.wiring.structuredCommandOverride.command, args: [...this.wiring.structuredCommandOverride.args] };
      if (resumeSessionId) sc.args.push('-r', resumeSessionId);
    } else {
      // Coordinators get their native-orchestration tools (Agent/Task/Workflow) stripped at
      // spawn: the CLI auto-approves those tools without a can_use_tool request, so the
      // membrane's coordinatorToolPolicy deny (below) never reaches them. Removal from the
      // toolset is the enforcement; the policy deny remains as a backstop.
      // A Claude overseer loads only its own memory folder (overseer memory scope spec, Unit 1).
      const autoMemoryDirectory = this.overseerMemoryFor(terminal, config, workDir, coordinatorFolders);
      // The share tool gate's PreToolUse command hook (share/gate-hook.ts): only when the gate is set up.
      const gateCommand = terminal.type === 'claude-code' ? this.deps.injection.gateCommand(terminal.id) : undefined;
      const built = provider.buildStructuredCommand?.({ workDir, secretsMcp: structuredMcp, appendSystemPrompt: [persona, recap].filter(Boolean).join('\n\n') || undefined, resumeSessionId, model: resolvedModel, effort: terminal.type === 'claude-code' ? effortFor(config) : undefined, grokPluginDir, antigravityDir, disallowedTools: companyDisallowedTools(terminal.type, config, disallowedToolsFor(config)), autoMemoryDirectory, ...(smartForCommand ? { smartApprovals: { settings: claudeSmartSettings(claudeSmartAskRules(), [...claudeSmartAllowRules(specs), ...dispatchToolAllowRules(config)]) } } : {}), ...(policyHook ? { policyHook } : {}), ...(gateCommand ? { gateHook: { command: gateCommand } } : {}) });
      if (gateCommand && built) this.wiring.statusContext?.shareGate?.ready.mark(terminal.id);
      if (!built) throw new Error('structured transport not supported for this provider');
      sc = built;
    }
    sc = { command: sc.command, args: hostedClaudeArgs(terminal.type, sc.args) };

    // On resume, restore prior conversation from the claude transcript JSONL. Claude-only:
    // the Codex manager has no Claude transcript to read — it backfills its own history from
    // `thread/resume`/`thread/read` (see CodexStructuredSessionManager.backfill), driven by
    // the `resumeId` field passed to manager.spawn below (set regardless of harness). Pinned
    // in coordinator-restart.test.ts: a Codex resume carries `resumeId` and no seedEvents,
    // even when a same-named claude transcript exists on disk.
    const rawSeedEvents = resumeSessionId && terminal.type === 'claude-code' ? readSessionBackfill(workDir, resumeSessionId) : undefined;
    // Merge back any durably-stored `source` tags (see db/message-source.ts) — the
    // transcript itself carries none, so a revived thread would otherwise lose the "via
    // Dispatch" badge on every turn sent before the CLI process last exited.
    const seedUuids = rawSeedEvents?.map((e) => (e as any)?.uuid).filter((u): u is string => typeof u === 'string') ?? [];
    const seedEvents = rawSeedEvents?.length
      ? applyDurableSources(
          rawSeedEvents,
          messageSourceDb.getForUuids(this.db, terminal.id, seedUuids),
          messageSourceDb.getNamesForUuids(this.db, terminal.id, seedUuids),
        )
      : rawSeedEvents;

    // Autonomy dial: agents run AUTONOMOUSLY by default — they auto-allow every tool and
    // never prompt the human; the only thing that pauses an agent is an AskUserQuestion,
    // which the manager always surfaces and the service routes UP to the coordinator. Only
    // an explicit config.autonomy === 'supervised' re-arms the per-tool membrane (rare opt-in,
    // surfaces plain gated tools to the human). Persisted in config.autonomy so it survives a
    // resume after a daemon restart.
    const escalate = approvals === 'ask' ? true : approvals === 'auto' ? false : config.role === 'agent' && config.autonomy === 'supervised';

    // Daemon-enforced ground rules for the coordinator's own tool use (see coordinator-policy.ts) —
    // consulted by the manager's can_use_tool membrane ahead of the escalate/auto-allow branches.
    // A role-run incarnation (config.role === 'agent' with roleAuthority set — see roles/service.ts
    // fire()) gets the equivalent role-policy.ts membrane instead, keyed to its own authority level.
    // roleAuthority is untyped at this call site (config: Record<string, any>); role-policy.ts
    // itself validates it and fails closed to 'observe' for anything it doesn't recognize, so the
    // `as never` cast here is safe — it defers validation, not skips it.
    // ONE invariant, TWO consumers: a Codex coordinator runs the governed read-only + on-request
    // sandbox (below), and BECAUSE of that every surfaced command approval is a sandbox-escape
    // request the membrane must deny wholesale (commandsEscalate). Keying both off this single const
    // keeps them from drifting apart — if a future change moves a Codex coordinator off read-only,
    // both the sandbox override and the command-deny must change together. The same holds for MCP:
    // an MCP tool runs outside the sandbox, so a sandboxed coordinator may call only Dispatch's own.
    const codexCoordinator = terminal.type === 'codex' && config.role === 'coordinator';
    const toolPolicy =
      coordinatorDirs
        ? // A Claude coordinator has no sandbox — its Bash 'allow' just runs — so it keeps the
          // denylist (commandsEscalate false) and its MCP tools. A Codex coordinator denies every
          // escalated command and every MCP tool but Dispatch's own. Either may write only to its
          // own memory and to this project's shared memory folder (coordinatorDirs, above).
          makeCoordinatorPolicy(coordinatorDirs, codexCoordinator
            ? { commandsEscalate: true, allowedMcpServers: [AGENCY_MCP_SERVER] }
            : { commandsEscalate: false })
        : typeof config.roleAuthority === 'string'
          ? roleToolPolicy(config.roleAuthority as never)
          : undefined;

    // OpenCode's whole injection (model, permission mode, system prompt, MCP servers)
    // rides ONE per-thread config file pointed at via OPENCODE_CONFIG — `opencode acp`
    // takes no flags for any of it. Best-effort like the grok plugin dir: a thread
    // without injections still runs, on OpenCode's own global config.
    let opencodeEnv: Record<string, string> | undefined;
    if (terminal.type === 'opencode' && this.wiring.statusContext) {
      try {
        const mcpServers = this.mcpEntries(specs, '{env:DISPATCH_AUTH}', { http: true });
        // A model with no tool-capable endpoint (settings/model-capabilities.ts) runs
        // chat-only: every tool off, no MCP, and no peer-tools block in the prompt (it
        // would describe tools the model cannot call). The verdict is pinned in
        // config.toolsDisabled on first sight so a resume never re-decides it; the create
        // route pre-pins it for a picked model, and this is the fallback for a thread
        // created without a pick. A cold cache (null) means "tools on" and is NOT pinned,
        // so the next spawn re-asks once the kicked load has landed.
        let toolsDisabled = relay ? false : typeof config.toolsDisabled === 'boolean' ? config.toolsDisabled : undefined;
        if (toolsDisabled === undefined && resolvedModel) {
          const supports = modelSupportsToolsCached(resolvedModel);
          if (supports !== null) {
            toolsDisabled = !supports;
            config.toolsDisabled = toolsDisabled;
            this.configStore.patch(terminal.id, { toolsDisabled });
          }
        }
        const cfgPath = writeOpencodeConfig({
          dir: path.join(opencodeHomesDir(this.wiring.statusContext.hooksDir), terminal.id),
          ...(relay ? { company: {
            baseUrl: relay.api + (relay.wire === 'responses' ? '/api/os-model/openai/v1' : ANTHROPIC_RELAY_PATH + '/v1'),
            wire: relay.wire,
          } } : {}),
          model: resolvedModel,
          escalate,
          smart,
          systemPrompt: [persona, toolsDisabled ? undefined : structuredMcp?.systemPrompt].filter(Boolean).join('\n\n') || undefined,
          mcpServers,
          osServers: osServerNames(specs),
          askSystems: relay ? specs : undefined,
          toolsDisabled,
        });
        opencodeEnv = {
          OPENCODE_CONFIG: cfgPath,
          ...(relay ? {
            OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
            OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
          } : {}),
        };
      } catch {
        if (relay) throw new Error(COMPANY_MODEL_NO_RELAY); // never run on a global provider
      }
    }
    if (relay && terminal.type === 'opencode' && !opencodeEnv) throw new Error(COMPANY_MODEL_NO_RELAY);
    if (relay && terminal.type === 'codex') sc.args.push(...COMPANY_CODEX_ARGS);

    const login = this.spawnLogin(terminal, config, true, sk?.key ?? null);
    const pid = manager.spawn(terminal.id, {
      command: sc.command,
      args: sc.args,
      workDir,
      escalate,
      toolPolicy,
      seedEvents,
      ...(smart ? { approvals: 'smart' as const } : {}),
      ...(policyHook ? { policyHooked: true } : {}),
      // Codex resumes/pins-model out-of-band over JSON-RPC (Claude encodes both in `args` and
      // ignores these); shared on the interface so this one call drives either manager.
      resumeId: resumeSessionId,
      model: resolvedModel,
      effort: terminal.type === 'codex' ? this.codexEffortFor(config, resolvedModel) : undefined,
      // The account the env below was built for (spawnLogin): named on a system/auth_required event, so the chat
      // can say WHICH login is signed out, and carried on each rate-limit and usage-limit event, so a figure is
      // filed under the login that reported it. None for a company-model thread (it runs on the relay).
      accountId: login.accountId ?? undefined,
      // Codex delivers this via thread/start's `developerInstructions` (see codex-manager.ts) — the
      // ONLY per-thread prompt channel it has, so it must carry the persona AND the peer/tools
      // block (structuredMcp.systemPrompt: roster, own id, secrets/tools note), exactly like the
      // OpenCode join above. A per-thread developerInstructions also supersedes the app-server's
      // global `-c developer_instructions` note, so leaving the block out would drop it. Only the
      // Codex manager reads this field; Claude/Grok/OpenCode get theirs via argv/config paths.
      systemPrompt: [persona, structuredMcp?.systemPrompt].filter(Boolean).join('\n\n') || undefined,
      // A codex COORDINATOR must run `on-request` + `read-only` (NOT the manager's default
      // `workspace-write`) so the Task 5 enforcement membrane actually fires: under
      // `workspace-write`, an in-workspace repo write / `git commit` / `git push` runs WITHOUT
      // ever surfacing an approval, so handleApproval's toolPolicy gate (coordinatorToolPolicy)
      // never sees exactly the actions it must deny. Read-only + on-request instead surfaces
      // EVERY write/command needing write or network as an approval for the policy to gate —
      // repo writes and git commit/push get denied, and its own memory writes get allowed
      // (toolPolicy above is built per-harness via makeCoordinatorPolicy(coordinatorWriteDirs(…)),
      // so a codex coordinator writes to ~/.codex/dispatch-coordinator and the project's shared
      // Claude memory folder — Task 7, overseer memory scope Unit 2).
      // Every other codex thread (agents, role runs) — and every non-codex harness, which
      // ignores these fields entirely — keeps today's manager-construction defaults.
      ...(codexCoordinator
        ? { approvalPolicy: 'on-request' as const, sandbox: 'read-only' as const }
        : {}),
      // Codex: every Pretty thread shares ONE app-server, whose argv/env belong to whichever
      // thread spawned it first — so nothing thread-specific may ride them (M3). The thread's own
      // MCP servers (its `dispatch` identity) and its terminal id for shell commands (the
      // browser-auth shim) ride its thread/start + thread/resume `config` instead.
      ...(terminal.type === 'codex'
        ? {
            threadConfig: {
              ...(structuredMcp?.codexThreadConfig ?? {}),
              ...(relay ? companyCodexConfig(relay.api, relay.key) : {}),
              [`shell_environment_policy.set.${TERMINAL_ID_ENV_VAR}`]: terminal.id,
              // The thread's shell commands (the browser-auth shim) carry its own key (probe results).
              ...(sk ? { 'shell_environment_policy.set.DISPATCH_AUTH': sk.key } : {}),
            },
          }
        : {}),
      // Codex keeps {} (the shared app-server env must hold nothing per thread); every other
      // harness gets its own key in the env of its own process.
      // Codex keeps {} (the shared app-server env must hold nothing per thread), so a Codex Pretty
      // thread always runs on the CLI login; an added Codex account is for CLI-mode threads.
      env: terminal.type === 'codex'
        ? {}
        : { ...login.env, ...hostedClaudeEnv(terminal.type), ...businessClaudeEnv(terminal.type), [TERMINAL_ID_ENV_VAR]: terminal.id, ...(sk ? { DISPATCH_AUTH: sk.key, ...sk.shellEnv } : {}), ...(opencodeEnv ?? {}) },
      // A hosted Claude Code thread: the box logs the servers its init frame names and warns about any
      // it did not pass (os/hosted-mcp-policy.ts).
      ...(isHostedBox() && terminal.type === 'claude-code' ? { mcpExpected: specs.map((s) => s.name) } : {}),
      ...(companyModel ? { modelSource: 'company' as const } : {}),
    });
    // `model`: what the harness was asked to run; null = its own default. The model it reports back is the
    // `thread.model` line (structured/manager.ts, structured/codex-manager.ts).
    boxLog('thread.start', { thread: terminal.id, harness: terminal.type, transport: 'structured', resume: !!resumeSessionId, model: resolvedModel ?? null, ...(companyModel ? { modelSource: 'company' } : {}) });
    if (sk) this.wiring.threadKeys?.bindStructured(terminal.id, sk.handle);
    terminalsDb.updatePid(this.db, terminal.id, pid);
    if (lostNotice) manager.postEvent?.(terminal.id, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message: lostNotice });
  }

  /** Text of the messages being sent again to a new conversation (so the recap leaves them out). */
  readonly recoveringMessages = new Map<string, string[]>();
  private journal?: MessageJournal;

  /**
   * Lazily revive a structured thread on demand (its ws connects or it receives a
   * message) after a daemon restart: if it's not alive but is a non-archived
   * structured claude-code thread, re-spawn it — resuming the same claude
   * conversation when an external_id was captured, else spawning fresh. Idempotent —
   * returns true if alive (or already was), false only for non-structured/archived
   * threads. Never throws.
   */
  ensureStructuredAlive(terminalId: string): boolean {
    const terminal = terminalsDb.getById(this.db, terminalId);
    if (!terminal || terminal.archived_at) return false;
    const manager = this.structuredManagerFor(terminal.type);
    if (!manager) return false; // no structured transport for this harness (e.g. codex until Phase B)
    if (manager.isAlive(terminalId)) return true;
    let config: Record<string, any> = {};
    try { config = JSON.parse(terminal.config || '{}'); } catch { /* default {} */ }
    if (config.transport !== 'structured') return false;
    // A queued row is deliberately parked (created-but-not-spawned): never let a
    // ws-connect (drill-in) or stray message auto-spawn it. Only the explicit
    // startQueuedTerminal promote path (which strips this flag first) may spawn it.
    if (config.queued === true) return false;
    // No external_id ⇒ spawn FRESH. A structured thread that never captured a claude
    // session id (created-but-not-yet-run, or a coordinator whose process the restart
    // killed before init) must still come back to life rather than silently swallow
    // messages. With an external_id, spawnStructured resumes the same conversation.
    const session = sessionsDb.getById(this.db, terminal.session_id);
    if (!session) return false;
    const workDir = expandHome(terminal.working_dir || session.working_dir);
    noteResumeAsked(terminalId, config); // a dormant thread's resume clock (os/process-reaper.ts); nothing otherwise
    try {
      this.spawnStructured(terminal, config, workDir);
      this.lastSpawnError.delete(terminalId);
      return manager.isAlive(terminalId);
    } catch (err) {
      const cause = redactKeys(err instanceof Error ? clientMessage(err) : String(err)); // a system error's text names folders
      this.lastSpawnError.set(terminalId, cause);
      console.error(`[structured] thread ${terminalId} could not start: ${cause}`);
      return false;
    }
  }

  private async captureExternalSessionId(terminalId: string, type: string, workDir: string): Promise<void> {
    const provider = getProvider(type);
    if (!provider.captureSessionId) return;
    const spawnTime = Date.now();
    try {
      const sid = await provider.captureSessionId({ workDir, spawnTime, deadlineMs: 30_000 });
      if (!sid) return;
      const current = terminalsDb.getById(this.db, terminalId);
      if (!current || current.external_id) return;
      terminalsDb.updateExternalId(this.db, terminalId, sid);
    } catch {
      // Best-effort; relaunch will simply start a fresh session if we miss it.
    }
  }
}
