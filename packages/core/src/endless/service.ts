/**
 * Endless Chat composition root: one store, one view keeper, one compactor, one turn
 * runner, the memory MCP config, saved images, and the events-socket broadcasts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import type { EventBroadcaster } from '../ws/events.js';
import type { IStructuredManager, PermissionDecision } from '../structured/manager.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { EndlessStore, type EndlessMessage, type Page } from './store.js';
import { ViewKeeper } from './view-keeper.js';
import { Compactor } from './compactor.js';
import { TurnRunner, type ChatQuestion, type EndlessEvent, type TurnStatus, type SendDisposition, type TurnDone, type TurnPurpose } from './turn-runner.js';
import { appendLogged, type LogInput, type LogOptions } from './log.js';
import { reportText, threadOrigin, recoveryOutcome, pendingQuestionText, type PendingPrompt } from './reports.js';
import type { KeyRegistry } from '../auth/principals.js';
import { createSummarizer } from './summarizer-choice.js';
import type { Summarizer, Usage, UsageMeta } from './summarizer.js';
import { recordSurfaceTurn } from '../analytics/surfaces.js';
import { systemPromptWith } from './prompt.js';
import { TURN_MODEL, claudeFastModel } from './claude-args.js';
import { CHAT_HARNESSES, DEFAULT_CHAT_HARNESS, codexTurnSpawn, type ChatHarness } from './codex-turn.js';
import { catalogModelChoices, validateEffort } from '../providers/slash-commands.js';
import { codexModelSource } from '../providers/codex-models.js';
import { collectPaneThreads, type PaneThread } from './pane.js';
import { buildStatusBlock, collectProjects, type ProjectStatus } from './status-block.js';
import { zoom, dateOf, readImage, RecallError, type ZoomImage } from './recall.js';
import { importOnce } from './import.js';
import { DEFAULT_LIMITS, type ViewLimits } from './view.js';
import { nodeName } from './tree.js';
import { redactKeys, redactKeysDeep } from '../auth/redact-keys.js';
import { resolveProject, overseerOf, type ProjectRef } from './projects.js';
import { runLookup, LookupError } from './lookup.js';
import { runMemoryAsk, AskError, type AskRunInput, type AskRunOutput } from '../memory/ask.js';
import * as ledgerDb from '../db/ledger.js';
import { SNIPPET_OPEN, SNIPPET_CLOSE } from './store.js';
import type { LedgerService } from '../overseer/ledger-service.js';
import type { McpServerSpec } from '../mcp/injection.js';
import { DocsService } from '../docs/service.js';
import { privsep } from '../privsep/config.js';
import { publishToAgent, runDirFor } from '../privsep/paths.js';
import type { ConvPage, ConvPageOptions } from '../conversation/reader.js';
import { resolveThreadRef, readThreadMessages, filterThreads, ThreadRefError, type ThreadFilter } from './thread-read.js';
import { agentMkdir, agentWriteFile } from '../privsep/agent-fs.js';
import { detectAuthFailure } from '../auth/auth-failure.js';
import { SignedOutRecord, type SignedOutEntry } from './signed-out.js';

export class UserError extends Error {}

/**
 * Voice mode (2026-11-28): what the voice layer hears of Chat as it happens. Layer 1 of the spoken
 * output is this type: a reply is the TEXT Chat wrote to the user (a `unii` row). A tool call, a
 * tool result and thinking have no member here, so they cannot reach the voice model.
 */
export type VoiceFeed =
  | { type: 'reply'; text: string }
  | { type: 'turn'; status: TurnStatus; error?: string };

/** Voice (4.17.0): what voiceRecord writes. The engine owns the type (voice/target.ts). */
export type { VoiceRecord } from '../voice/target.js';
import type { VoiceRecord } from '../voice/target.js';
import { createThreadDirectory } from '../voice/directory.js';
import { cleanNoticeLine } from '../push/thread-notify.js';
import { TITLE_PART_MAX } from '../push/notify.js';
/** What the voice may read of Chat on request (the `chat_status` tool). Texts are raw: the voice layer scrubs them. */
/** What a voice session starts with (voice/context.ts builds the text). Texts are raw: the voice layer scrubs them. */
export interface VoiceContextRaw {
  /** Summary lines of the memory view, oldest first. A line that is one tool call or one tool result is left out. */
  memory: string[];
  projects: { name: string; working: number; needsYou: number; openItems: number }[];
  working: string[];
  needsYou: string[];
  openItems: { project: string; text: string }[];
}

export interface VoiceStatus {
  turn: TurnStatus;
  /** The newest text Chat wrote to the user, or null. */
  lastReply: string | null;
  /** The newest thread reports, newest first. Thread output: untrusted. */
  reports: string[];
  projects: { name: string; working: number; needsYou: number }[];
  working: string[];
  needsYou: string[];
}

export type WireMessage = Omit<EndlessMessage, 'media'> & { media: string[]; projectName: string | null };

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/**
 * Documents Chat takes besides images (2026-10-28: a PDF could not be attached on a phone at all).
 * They are saved to the media folder like images, but the model cannot see them as blocks: the turn
 * names their paths instead and the model reads them with its Read tool (which reads PDFs).
 */
export const FILE_EXT: Record<string, string> = {
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json',
};
const MAX_FILE_BYTES = 20 * 1024 * 1024;
export interface SendFile { name: string; media_type: string; data: string }

/** The saved file keeps the user's name (so the model and the user recognise it), reduced to safe characters, with the type's extension. */
export function safeFileName(name: string, ext: string): string {
  const base = path.basename(String(name || '')).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 80);
  const stem = base.replace(/\.[^.]*$/, '') || 'file';
  return `${stem}.${ext}`;
}

/** `DISPATCH_ENDLESS_LIMITS=low,high,compactionLow,compactionHigh` (end-to-end checks only). */
export function limitsFromEnv(raw?: string): ViewLimits {
  const n = (raw ?? '').split(',').map((s) => Number(s.trim()));
  if (n.length !== 4 || n.some((x) => !Number.isFinite(x) || x <= 0)) return DEFAULT_LIMITS;
  return { low: n[0], high: n[1], compactionLow: n[2], compactionHigh: n[3] };
}

/** How many of Chat's processes keep their account on record: far more than ever run at once. */
const PROCESS_ACCOUNTS_KEPT = 100;

export interface EndlessServiceOptions {
  db: Database.Database;
  broadcaster: EventBroadcaster;
  manager: IStructuredManager;
  /**
   * Chat's own Codex manager (owner, 2026-11-28: Codex is an option for Chat turns; Claude stays the
   * default, and compactions stay on Claude Haiku). Absent: Chat runs on Claude only.
   */
  codexManager?: IStructuredManager;
  chatDir: string;
  home: string;
  /**
   * The servers a thread gets from Dispatch (Doppler and every integration), for a turn the user
   * starts (owner, 2026-11-13: "all tools should be given to Chat"). Read at each such turn.
   */
  toolSpecs?: () => McpServerSpec[];
  summarizer?: Summarizer;
  /**
   * The login of a Claude account as environment variables: Chat turns and compactions run on it.
   * Null: the default Claude account.
   */
  claudeLoginEnv?: (accountId: string | null) => Record<string, string>;
  /** The Claude accounts Chat can be switched to. Absent: Chat has no account setting. */
  claudeAccounts?: { has: (id: string) => boolean; defaultId: () => string };
  keys?: KeyRegistry;
  limits?: ViewLimits;
  timeZone?: string;
  now?: () => number;
  openRouterKey?: () => Promise<string | null>;
  turn?: { waitMs?: number; graceMs?: number; command?: string; commandArgs?: string[] };
  /** Tests run a fake CLI for the voice lookup. */
  lookup?: { command?: string; commandArgs?: string[]; timeoutMs?: number; model?: string };
  /** A thread's final output for its report (SessionService.finalOutput). */
  finalOutput?: (terminalId: string) => string;
  /** The model a thread runs now, for the Chat pane's thread rows (SessionService.activeModel). */
  activeModel?: (terminalId: string) => string | undefined;
  /** A window of a thread's transcript (SessionService.getConversation), for Chat's read_thread. */
  conversation?: (terminalId: string, opts: ConvPageOptions) => Promise<ConvPage>;
  /** The question or gated tool a thread waits on (SessionService.getPendingPermission). */
  pendingPermission?: (terminalId: string) => PendingPrompt | null;
  /** The daemon's ledger service: Chat acts as a project's overseer through it. */
  ledger?: LedgerService;
  /** Each Chat turn has ended (TurnRunner `onTurnDone`): the "Chat replied" notification (design 6.2 rule 1). */
  onTurnDone?: (t: TurnDone) => void;
  /** A tool of the running turn waits for the person's approval: the "needs your approval" notification. */
  onApproval?: (t: { toolName: string; input: unknown }) => void;
  /** The owner's switch `chatReportAlerts` (TurnDeps.reportAlerts). Absent: on. */
  reportAlerts?: () => boolean;
}

/** The clientId of a Chat send (4.22.0, the iPhone app): 1 to 64 letters, digits, `_` or `-`. */
export const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** A second send with the same clientId inside this window starts no turn (design 6.3). */
export const CLIENT_ID_WINDOW_MS = 600_000;
/** The most clientIds that the in-memory map keeps (the store answers for the rest). */
const CLIENT_ID_MAX = 500;

export class EndlessService {
  readonly store: EndlessStore;
  readonly views: ViewKeeper;
  readonly compactor: Compactor;
  readonly turns: TurnRunner;
  readonly mediaDir: string;
  readonly mcpConfigPath: string;
  /** The tools file of a turn the user starts: memory + toolSpecs (see chatToolsConfig). */
  readonly toolsMcpConfigPath: string;
  /** The tools file of a voice lookup: memory and the Dispatch integrations, no Doppler (see writeLookupConfig). */
  readonly lookupMcpConfigPath: string;
  /** The memory server's entry, set at boot (it names the daemon's port). */
  private memoryServer: ChatMcpServer | null = null;
  /** The read-only doc resolver behind GET /doc (chat thread visibility spec, 12.5). */
  readonly docs: DocsService;
  private readonly timeZone: string;
  private readonly now: () => number;
  /** The clientIds of the sends inside the window, with the time of each (CLIENT_ID_WINDOW_MS). */
  private readonly clientIds = new Map<string, number>();
  /** 'new' until start(); 'failed' if start() threw (the chat routes then answer 503). */
  private phase: 'new' | 'ready' | 'failed' = 'new';
  /** The server question open in the running turn (turn-runner.ts onQuestion), or null. */
  private question: ChatQuestion | null = null;
  private readonly usage: { turns: Usage[]; compactions: Usage[] } = { turns: [], compactions: [] };
  /** The Claude account each of Chat's processes started on (the newest PROCESS_ACCOUNTS_KEPT of them). */
  private readonly processAccounts = new Map<string, string>();
  /** Threads with a settle edge scheduled this tick: one ending claims at most one report. */
  private readonly settling = new Set<string>();
  /**
   * Chat threads whose last status edge was 'error': a repeated error edge is the same ending.
   * Cleared by the next other edge; capped, for a thread archived while in error.
   */
  private readonly errored = new Set<string>();
  /** The boot process reconcile is over: no error edge of it is left to drop. */
  endBoot(): void { this.bootReported.clear(); }

  /**
   * Threads reportCompletedAtBoot just reported as finished. The process reconcile that follows
   * ends such a thread (its row still reads 'working', no process lives) with an error edge: that
   * edge is the same ending, so it is dropped once. Any other edge of the thread passes.
   */
  private readonly bootReported = new Set<string>();

  private keys: KeyRegistry | undefined;
  /** The voice session that listens, if one is open. */
  private readonly voiceListeners = new Set<(e: VoiceFeed) => void>();

  /**
   * The reply bridge for voice mode. The listener gets Chat's reply text and the turn edges, and
   * nothing else (see VoiceFeed). Returns the function that removes it. A listener that throws is
   * logged and never breaks Chat.
   */
  onVoiceFeed(listener: (e: VoiceFeed) => void): () => void {
    this.voiceListeners.add(listener);
    return () => { this.voiceListeners.delete(listener); };
  }

  private feedVoice(e: VoiceFeed): void {
    for (const l of this.voiceListeners) {
      try { l(e); } catch (err) { console.warn('[endless] a voice listener failed:', err); }
    }
  }

  /** Chat's state for the voice `chat_status` tool: names, counts, the last reply and the last reports. No tool output. */
  voiceStatus(): VoiceStatus {
    const projects = collectProjects(this.o.db, this.store);
    const threads = this.threads();
    return {
      turn: this.state().turn.status,
      lastReply: this.store.lastOfKindAny('unii')?.text ?? null,
      reports: this.store.newestOfKind('work', 3).map((m) => m.text),
      projects: projects.filter((p) => p.live + p.needsYou > 0).map((p) => ({ name: p.name, working: p.live, needsYou: p.needsYou })),
      working: threads.filter((t) => t.status === 'working').map((t) => t.label),
      needsYou: threads.filter((t) => t.status === 'needs_input').map((t) => t.label),
    };
  }

  /**
   * The context of a new voice session: Chat's memory as summaries, the projects with activity, the
   * threads that work or wait, the open ledger items. Layer 1 of the spoken output holds here too: a
   * view line that stands for one tool call or one tool result is left out, so the voice gets
   * summaries of the talk and of the reports, never a raw tool row.
   */
  voiceContext(): VoiceContextRaw {
    const memory: string[] = [];
    for (const line of this.views.lines()) {
      if (!line.text) continue;
      if (line.l === 0) {
        const kind = this.store.get(line.i)?.kind;
        if (kind === 'tool' || kind === 'echo') continue;
      }
      memory.push(line.text);
    }
    const projects = collectProjects(this.o.db, this.store);
    const threads = this.threads();
    const openItems: { project: string; text: string }[] = [];
    for (const p of projects) {
      if (!p.openItems || openItems.length >= 20) continue;
      const open = new Set(ledgerDb.listOpenSeqs(this.o.db, p.id));
      for (const item of ledgerDb.listBySession(this.o.db, p.id)) {
        if (open.has(item.seq) && openItems.length < 20) openItems.push({ project: p.name, text: item.text });
      }
    }
    return {
      memory,
      projects: projects.map((p) => ({ name: p.name, working: p.live, needsYou: p.needsYou, openItems: p.openItems })),
      working: threads.filter((t) => t.status === 'working').map((t) => t.label),
      needsYou: threads.filter((t) => t.status === 'needs_input').map((t) => t.label),
      openItems,
    };
  }

  /**
   * One thread by its name, for the voice `read_thread` tool: its state and its last output. The
   * best match of the name wins: the same label, then a label that holds the words. Null: no thread fits.
   */
  voiceThread(name: string): { label: string; project: string; status: string; output: string } | null {
    return createThreadDirectory({ db: this.o.db, finalOutput: this.o.finalOutput }).thread(name);
  }

  /** A search in the Chat log for the voice `search_memory` tool: what the owner said, what Chat replied, what threads reported. Never a tool row. */
  voiceSearch(query: string, limit = 5): { kind: 'owner' | 'chat' | 'report'; text: string; at: number }[] {
    const spoken = (kind: string) => (kind === 'user' ? 'owner' : kind === 'unii' ? 'chat' : kind === 'work' ? 'report' : null);
    let hits = this.store.search(query, { limit: 40 }).filter((h) => spoken(h.kind));
    if (!hits.length) {
      // A spoken question has more words than a row has ("what did we decide about the inbox default"): no row holds
      // them all. Then the rows that hold the most of its longer words win, the newest first.
      const words = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4))].slice(0, 8);
      const score = new Map<number, { n: number; h: (typeof hits)[number] }>();
      for (const w of words) {
        for (const h of this.store.search(w, { limit: 40 })) {
          if (!spoken(h.kind)) continue;
          const e = score.get(h.i);
          if (e) e.n += 1; else score.set(h.i, { n: 1, h });
        }
      }
      hits = [...score.values()].sort((a, b) => b.n - a.n || b.h.i - a.h.i).map((e) => e.h);
    }
    return hits.slice(0, limit).map((h) => ({
      kind: spoken(h.kind) as 'owner' | 'chat' | 'report',
      text: redactKeys(h.snippet.split(SNIPPET_OPEN).join('').split(SNIPPET_CLOSE).join('')), at: h.createdAt,
    }));
  }

  /** The servers of a lookup: memory and the Dispatch integrations. Doppler is left out: a secret must never reach the voice. */
  private writeLookupConfig(): string {
    if (!this.memoryServer || !this.o.toolSpecs) return this.mcpConfigPath;
    try {
      const cfg = chatToolsConfig(this.memoryServer, this.o.toolSpecs().filter((s) => s?.name !== 'doppler'));
      fs.writeFileSync(this.lookupMcpConfigPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.chmodSync(this.lookupMcpConfigPath, 0o600);
      return this.lookupMcpConfigPath;
    } catch (err) {
      console.warn('[endless] could not write the lookup tools file; this lookup has the memory server only:', redactKeys(String(err)));
      return this.mcpConfigPath;
    }
  }

  /**
   * Voice tools (4.17.0): what the voice tool runner needs of Chat (voice/runner.ts). The servers of a
   * lookup (memory and the Dispatch integrations, no Doppler), Chat's folder and process manager, and a
   * summarizer key for the memory server: every write route of the daemon refuses that key. `revoke`
   * ends the key when the runner stops.
   */
  voiceToolsSetup(): { manager: IStructuredManager; workDir: string; mcpConfigPath: () => string; env: (process: string) => Record<string, string>; revoke: () => void } {
    let minted: ReturnType<KeyRegistry['mint']> | null | undefined = null;
    return {
      manager: this.o.manager, workDir: this.o.chatDir,
      mcpConfigPath: () => this.writeLookupConfig(),
      env: (process: string): Record<string, string> => {
        minted ??= this.keys?.mint({ kind: 'chat', startedBy: 'summarizer', process });
        return minted ? { DISPATCH_AUTH: minted.key } : {};
      },
      revoke: () => { if (minted) { try { this.keys?.revoke(minted.handle); } catch { /* gone */ } minted = null; } },
    };
  }

  /**
   * Voice (4.17.0, owner: "all voice turns and tool calls are shared into Chat's conversation"): one
   * line of the talk, or one voice tool call and its result, into Chat's log. It starts no turn, and it
   * never feeds the voice (the `voice` ref). The owner's words carry the voice mark.
   */
  voiceRecord(e: VoiceRecord, project: string | null): void {
    if (this.closed || this.phase !== 'ready') return;
    try {
      if (e.type !== 'tool') this.log({ kind: e.type === 'owner' ? 'user' : 'unii', text: e.text, project, ref: 'voice' });
      else {
        const ref = `voice:${e.id}`;
        this.log({ kind: 'tool', text: `${e.name} ${JSON.stringify(e.input ?? {})}`, project, ref });
        this.log({ kind: 'echo', text: e.output, project, ref, ...(e.ok ? {} : { isError: true }) });
      }
    } catch (err) {
      console.warn('[endless] a voice line could not be logged:', err instanceof Error ? err.message : err);
    }
  }

  private lookupRunning = false;
  /**
   * The voice `look_up` tool: a read-only process answers one question from Chat's memory and the read
   * tools (endless/lookup.ts). One at a time. Nothing of it is logged. Rejects with a LookupError.
   */
  async voiceLookup(question: string): Promise<string> {
    if (this.phase !== 'ready' || this.closed) throw new LookupError('Chat is unavailable');
    if (this.lookupRunning) throw new LookupError('another lookup still runs');
    this.lookupRunning = true;
    try {
      const answer = await runLookup({
        manager: this.o.manager, chatDir: this.o.chatDir,
        mcpConfigPath: () => this.writeLookupConfig(),
        context: () => [...this.views.turnBlocks(), buildStatusBlock(collectProjects(this.o.db, this.store), { now: this.now(), timeZone: this.timeZone, projectId: null })],
        keys: () => this.keys,
        loginEnv: this.lookupLoginEnv,
        ...this.o.lookup,
      }, question);
      return redactKeys(answer);
    } finally {
      this.lookupRunning = false;
    }
  }
  private lookupLoginEnv: ((processId: string) => Record<string, string>) | undefined;
  /**
   * The Memory tab's Ask (memory/ask.ts): one read-only process on Chat's memory server alone, with an Ask key
   * (the memory read routes only). It runs on the account it is given (null: the default Claude account),
   * writes nothing to the Chat log, and its usage counts under the `memory` surface. Several may run at once.
   */
  memoryAsk(input: AskRunInput): Promise<AskRunOutput> {
    if (this.phase !== 'ready' || this.closed) return Promise.reject(new AskError('Ask is unavailable: Chat is not running.', 503));
    const accountId = input.accountId ?? this.o.claudeAccounts?.defaultId() ?? null;
    return runMemoryAsk({
      manager: this.o.manager, workDir: this.o.chatDir, mcpConfigPath: this.mcpConfigPath,
      keys: () => this.keys,
      env: this.o.claudeLoginEnv?.(input.accountId) ?? {},
      ...(this.o.lookup?.command ? { command: this.o.lookup.command } : {}),
      ...(this.o.lookup?.commandArgs ? { commandArgs: this.o.lookup.commandArgs } : {}),
      onUsage: (u) => {
        if (this.closed) return;
        recordSurfaceTurn(this.o.db, {
          surface: 'memory', ...(u.id ? { key: `ask:${u.id}` } : {}), terminalId: 'memory-ask',
          provider: 'claude-code', model: u.model ?? input.model, accountId: accountId ?? '',
          endedAt: new Date(this.now()).toISOString(), durationMs: u.durationMs, outcome: u.error ? 'error' : 'idle', coverage: 'reported',
          tokens: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheCreate: u.cacheWrite },
        });
      },
    }, input);
  }


  /**
   * The accounts that are signed out for Chat (its own turn, or a thread it started), for the sign-in
   * pill (signed-out.ts). The daemon adds the threads and the sign-ins (daemon/build.ts).
   */
  readonly signedOut: SignedOutRecord;

  constructor(private readonly o: EndlessServiceOptions) {
    this.keys = o.keys;
    this.signedOut = new SignedOutRecord((entries) => { if (!this.closed) this.o.broadcaster.broadcast({ type: 'endless:signed-out', entries }); });
    this.store = new EndlessStore(o.db);
    this.views = new ViewKeeper(this.store, o.limits, { defer: true });
    this.mediaDir = path.join(o.chatDir, 'media');
    // With privilege separation the chat folder is the agent's: the config the daemon writes for the
    // harness goes to the agent run dir (read-only for workloads) instead.
    this.mcpConfigPath = path.join(privsep() ? runDirFor(o.chatDir, 'chat') : o.chatDir, 'memory.mcp.json');
    this.toolsMcpConfigPath = path.join(path.dirname(this.mcpConfigPath), 'tools.mcp.json');
    this.lookupMcpConfigPath = path.join(path.dirname(this.mcpConfigPath), 'lookup.mcp.json');
    this.timeZone = o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    this.now = o.now ?? Date.now;
    this.docs = new DocsService(o.db, this.store, this.now);
    // The login of one of Chat's processes, read when it starts. Which account that was is kept, because the
    // process reports its usage figures later, maybe after a switch.
    const loginEnv = o.claudeLoginEnv ? (processId: string): Record<string, string> => {
      const pinned = this.pinnedAccount();
      const accountId = pinned ?? o.claudeAccounts?.defaultId();
      if (accountId) {
        this.processAccounts.set(processId, accountId);
        if (this.processAccounts.size > PROCESS_ACCOUNTS_KEPT) this.processAccounts.delete(this.processAccounts.keys().next().value!);
      }
      return o.claudeLoginEnv!(pinned);
    } : undefined;
    this.lookupLoginEnv = loginEnv;
    const summarizer = o.summarizer ?? createSummarizer({
      manager: o.manager, chatDir: o.chatDir, mcpConfigPath: this.mcpConfigPath,
      openRouterKey: o.openRouterKey ?? (async () => null), onUsage: (u, meta) => this.note('compactions', u, meta),
      keys: () => this.keys,
      loginEnv,
    });
    this.compactor = new Compactor({
      store: this.store, views: this.views, summarizer,
      systemPrompt: () => this.systemPrompt(), projectName: (id) => this.projectName(id),
      onFailed: (ref, error) => console.warn(`[endless] compaction ${nodeName(ref.l, ref.i)} failed: ${error}`),
    });
    this.turns = new TurnRunner({
      store: this.store, views: this.views, compactor: this.compactor, manager: o.manager,
      chatDir: o.chatDir, mcpConfigPath: this.mcpConfigPath,
      toolsMcpConfigPath: o.toolSpecs ? () => this.writeToolsConfig() : undefined,
      systemPrompt: () => this.systemPrompt(),
      statusBlock: (project) => buildStatusBlock(collectProjects(o.db, this.store), { now: this.now(), timeZone: this.timeZone, projectId: project }),
      projectName: (id) => this.projectName(id),
      log: (input) => this.log(input),
      emit: (e) => this.emit(e),
      readImage,
      onUsage: (u, meta) => this.note('turns', u, meta),
      onQuestion: (q) => {
        this.question = q;
        this.emit({ type: 'endless:question', question: q ? redactKeysDeep(q) : null });
        // A tool that waits for approval holds the whole turn: tell the person wherever they are.
        if (q && !q.question) {
          try { o.onApproval?.({ toolName: q.toolName, input: q.input }); }
          catch (err) { console.warn('[endless] an approval listener failed:', err instanceof Error ? err.message : String(err)); }
        }
      },
      keys: () => this.keys,
      loginEnv,
      settings: () => {
        const c = this.chatSettings();
        // Fast mode only where the model has it (fastAvailable); an unsupported model sends no flag.
        return { model: c.model ?? undefined, effort: c.effort ?? undefined, fast: c.fast && c.fastAvailable };
      },
      harness: () => this.harness(),
      onTurnEnded: (t) => this.noteTurnEnded(t),
      onTurnDone: o.onTurnDone,
      reportAlerts: o.reportAlerts,
      threadWaits: (id) => { const t = terminalsDb.getById(o.db, id); return !!t && !t.archived_at && t.status === 'needs_input'; },
      codex: o.codexManager ? {
        manager: o.codexManager,
        spawn: (t) => {
          if (!this.memoryServer) throw new Error('Chat has not started: the memory server is not set');
          // A report turn gets no Dispatch servers (SEC-07); a user turn gets them all, read at the turn.
          return codexTurnSpawn({ ...t, workDir: o.chatDir, memory: this.memoryServer, specs: t.reportTurn ? [] : (o.toolSpecs?.() ?? []) });
        },
      } : undefined,
      ...o.turn,
    });
  }

  /** After the daemon listens: the MCP config, a stopped turn marked, recovery, the one-time import. */
  start(port: number): void {
    // recover() replaces the compactor's unbuilt list: a second call would lose work.
    if (this.phase !== 'new') return;
    try {
      this.boot(port);
      this.phase = 'ready';
      // After compactor.recover() (in boot): a report that recovery logs starts a turn.
      this.recoverReports();
    } catch (err) {
      this.phase = 'failed';
      this.compactor.stop();
      throw err;
    }
  }

  /** The daemon's key registry: Chat turns and compactions get a Chat key from it. */
  setKeyRegistry(keys: KeyRegistry): void { this.keys = keys; }

  /** True after a successful start(); the routes refuse every request until then. */
  /**
   * Write the tools file for a turn the user starts and return its path (2026-11-13). It is written
   * for each such turn, so an integration added, changed or turned off applies at the next turn. A
   * failure falls back to the memory-only file: the turn still runs.
   */
  private writeToolsConfig(): string {
    if (!this.memoryServer || !this.o.toolSpecs) return this.mcpConfigPath;
    try {
      const cfg = chatToolsConfig(this.memoryServer, this.o.toolSpecs());
      fs.writeFileSync(this.toolsMcpConfigPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.chmodSync(this.toolsMcpConfigPath, 0o600); // an older file keeps its mode on overwrite
      return this.toolsMcpConfigPath;
    } catch (err) {
      console.warn('[endless] could not write the tools file; this turn has the memory server only:', redactKeys(String(err)));
      return this.mcpConfigPath;
    }
  }

  get available(): boolean { return this.phase === 'ready'; }

  /**
   * During daemon shutdown the DB closes before the killed turn's `finally` (a microtask
   * after the synchronous 'exit') runs. Writes then return early; turn_status keeps its
   * running/waiting value, so the next boot marks the turn interrupted.
   */
  private get closed(): boolean { return !this.o.db.open; }

  private boot(port: number): void {
    // Loaded here, not in the constructor: a corrupt saved view then fails only the chat.
    this.views.load();
    agentMkdir(this.mediaDir);
    const memoryMcp = fileURLToPath(new URL('./memory-mcp.js', import.meta.url));
    // alwaysLoad: the memory tools are in every turn's prompt, never deferred behind tool search. About 40% of
    // turns began with a ToolSearch round trip only to load them (review 2026-11-28).
    this.memoryServer = { command: 'node', args: [memoryMcp], env: { DISPATCH_PORT: String(port), DISPATCH_AUTH: '${DISPATCH_AUTH}' }, alwaysLoad: true };
    fs.writeFileSync(this.mcpConfigPath, JSON.stringify({ mcpServers: { memory: this.memoryServer } }, null, 2), { mode: 0o600 });
    fs.chmodSync(this.mcpConfigPath, 0o600); // an older file keeps its mode on overwrite
    publishToAgent(this.mcpConfigPath);
    const last = this.store.getState('turn_status');
    if (last === 'running' || last === 'waiting') this.store.setState('turn_status', 'interrupted');
    this.compactor.recover();
    importOnce({ db: this.o.db, store: this.store, home: this.o.home, log: (input) => this.log(input) });
  }

  stop(): void { this.compactor.stop(); }

  systemPrompt(): string { return systemPromptWith(this.instructions()); }
  /**
   * The owner's Chat-wide model, effort (slash menu, 2026-11-06) and account (2026-11-27). One setting for
   * the whole of Chat, not per message. `model` null means the default (TURN_MODEL); `effort` null means
   * the CLI's own; `accountId` null means the default Claude account.
   * Every turn is a new `claude -p` process, so a change applies from the next turn with no restart.
   */
  chatSettings(): ChatSettingsWire {
    const harness = this.harness();
    const k = keysOf(harness);
    return {
      harness, harnesses: this.o.codexManager ? [...CHAT_HARNESSES] : [DEFAULT_CHAT_HARNESS],
      model: this.store.getState(k.model) || null, effort: this.store.getState(k.effort) || null,
      defaultModel: harness === 'codex' ? CODEX_DEFAULT_MODEL : TURN_MODEL,
      ...chatFast(harness, this.store.getState(k.model) || null, this.store.getState('chat_fast') === '1'),
      ...(this.o.claudeAccounts ? { accountId: this.pinnedAccount() } : {}),
    };
  }
  /** The harness that runs Chat's turns (2026-11-28). Codex only when this daemon has Chat's Codex manager. */
  harness(): ChatHarness {
    return this.store.getState('chat_harness') === 'codex' && this.o.codexManager ? 'codex' : DEFAULT_CHAT_HARNESS;
  }
  /** The account Chat is switched to; null: it follows the default (also when that account was removed). */
  private pinnedAccount(): string | null {
    const id = this.store.getState('chat_account') || null;
    return id && this.o.claudeAccounts?.has(id) ? id : null;
  }
  /**
   * A Chat turn ended. A failure that says the login is signed out or expired records Chat's account; a
   * turn that worked clears it. Claude turns run on Chat's account (the one this process started on);
   * Codex turns run on the Codex CLI login.
   */
  private noteTurnEnded(t: { processId: string; harness: ChatHarness; error?: string }): void {
    const provider = t.harness === 'codex' ? 'codex' : 'claude';
    const accountId = provider === 'codex' ? 'cli' : this.accountOfProcess(t.processId) ?? this.o.claudeAccounts?.defaultId() ?? 'cli';
    if (!t.error) { this.signedOut.chatSucceeded(provider, accountId); return; }
    const reason = detectAuthFailure(t.error);
    if (reason) this.signedOut.chatFailed(provider, accountId, reason);
  }

  /** The account one of Chat's processes (a turn, a compaction) started on, or null when not known. */
  accountOfProcess(processId: string): string | null { return this.processAccounts.get(processId) ?? null; }
  setChatSettings(change: { harness?: string | null; model?: string | null; effort?: string | null; accountId?: string | null; fast?: boolean }): void {
    if (change.harness === undefined && change.model === undefined && change.effort === undefined && change.accountId === undefined && change.fast === undefined) throw new UserError('Send a harness, a model, an effort, an account or fast mode to change.');
    if (change.harness != null && !CHAT_HARNESSES.includes(change.harness as ChatHarness)) throw new UserError('Chat runs on Claude or Codex.');
    if (change.harness === 'codex' && !this.o.codexManager) throw new UserError('This daemon cannot run Chat on Codex.');
    if (change.accountId && !this.o.claudeAccounts?.has(change.accountId)) throw new UserError('That account cannot run Chat. Pick a Claude account.');
    // A model and an effort are checked against (and saved for) the harness the change ends on; null goes back to its default.
    const harness: ChatHarness = change.harness === undefined ? this.harness() : ((change.harness ?? DEFAULT_CHAT_HARNESS) as ChatHarness);
    if (change.model) {
      if (harness === 'codex') {
        const known = catalogModelChoices('codex').some((m) => m.value === change.model) || codexModelSource.list().models.some((m) => m.model === change.model);
        if (!known && !/^[a-z][a-z0-9.\-]{1,60}$/.test(change.model)) throw new UserError('That model does not run on Codex. Pick a Codex model.');
      } else {
        const known = catalogModelChoices('claude-code').some((m) => m.value === change.model);
        if (!known && !/^claude-[a-z0-9][a-z0-9.\-]{0,60}(\[[a-z0-9]{1,8}\])?$/.test(change.model)) {
          throw new UserError('That model does not run in Chat. Pick a Claude model.');
        }
      }
    }
    if (change.effort) {
      const bad = validateEffort(harness === 'codex' ? 'codex' : 'claude-code', change.effort);
      if (bad) throw new UserError(bad);
    }
    const k = keysOf(harness);
    if (change.harness !== undefined) this.store.setState('chat_harness', harness === DEFAULT_CHAT_HARNESS ? '' : harness);
    if (change.model !== undefined) this.store.setState(k.model, change.model ?? '');
    if (change.effort !== undefined) this.store.setState(k.effort, change.effort ?? '');
    if (change.fast !== undefined) this.store.setState('chat_fast', change.fast ? '1' : '');
    if (change.accountId !== undefined && change.accountId !== this.pinnedAccount()) {
      this.store.setState('chat_account', change.accountId ?? '');
      // A pause for the old account's usage limit does not hold the new one; a failed memory compaction retries on it.
      this.onOwnerAction?.();
      this.retryCompaction();
    }
    // Another device that has Chat open takes the change without a reload.
    if (!this.closed) {
      try { this.o.broadcaster.broadcast({ type: 'endless:settings', ...this.chatSettings() }); } catch { /* a missed broadcast is caught by the chip's reload on open */ }
    }
  }
  instructions(): string { return this.store.getState('instructions') ?? ''; }
  setInstructions(text: string): void { this.store.setState('instructions', text); }

  projectName(id: string | null): string | null {
    return id ? sessionsDb.getById(this.o.db, id)?.name ?? null : null;
  }

  /** A project by name or id, for the thread tools; UserError when unknown or ambiguous. */
  project(ref: string): ProjectRef {
    const r = resolveProject(sessionsDb.list(this.o.db), ref);
    if (!r.ok) throw new UserError(r.error);
    return r.project;
  }

  /**
   * The ledger tools for Chat. The ledger belongs to the project's Control Plane (only its
   * overseer writes, and quotes are checked against its user messages), so Chat acts as that
   * overseer, for the actions that need no quote of the user.
   */
  ledger(action: string, body: Record<string, unknown>): unknown {
    const ledger = this.o.ledger;
    if (!ledger) throw new UserError('the ledger is not available');
    const { project: ref, ...args } = body;
    // Chat says that something needs the user: the turn is not quiet (TurnDone.quiet), also when the ledger refuses the item.
    if (action === 'add') this.turns.needsUser();
    const p = this.project(typeof ref === 'string' ? ref : '');
    const overseer = overseerOf(this.o.db, p.id);
    if (!overseer) throw new UserError(`${p.name} has no Control Plane, and its ledger belongs to it. Ask the user to open the project's Control Plane once.`);
    switch (action) {
      case 'list': {
        const r = ledger.list(p.id, overseer, { forRecap: false });
        return { text: r.text, openIds: r.openIds, rules: r.rules };
      }
      case 'show': return ledger.show(p.id, overseer, args);
      case 'add': {
        const source = args.source as { kind?: unknown } | null | undefined;
        if (source && typeof source === 'object' && source.kind === 'user') {
          throw new UserError('Chat cannot record an item with a user source: it has no quote of the user. Use another source kind, or ask the user to add it in the project\'s Control Plane.');
        }
        return ledger.add(p.id, overseer, { ...args, author: 'chat' });
      }
      case 'resolve':
        if (args.status !== 'withdrawn') {
          throw new UserError('Chat can only withdraw an item (status "withdrawn", with a reason). The user answers or parks items in the project\'s Control Plane.');
        }
        return ledger.resolve(p.id, overseer, args);
      case 'title': return ledger.setTitle(p.id, overseer, args);
      default: throw new UserError(`unknown ledger action: ${action}`);
    }
  }

  /** Chat sent work to a thread it started: the thread then owes Chat one more report. */
  arm(terminalId: string): { armed: boolean } {
    const t = terminalsDb.getById(this.o.db, terminalId);
    if (!t) throw new UserError(`unknown thread: ${terminalId}`);
    if (threadOrigin(t) !== 'endless') throw new UserError(`not a Chat thread: ${terminalId}`);
    this.store.armReport(terminalId, this.now());
    return { armed: true };
  }

  /** The send of an armed job failed: take back the one report that arm owed. */
  disarm(terminalId: string): { disarmed: boolean } {
    return { disarmed: this.store.claimReport(terminalId) };
  }

  /**
   * Every status edge of a thread (StatusService onWatchStatus). Only the edge INTO 'error'
   * reports (a crash; the settled listener never fires for it); a repeated error edge with no
   * other status between (a hook error, then the process exit) is the same ending.
   */
  onThreadStatus(terminalId: string, status: string): void {
    // Only the reconcile's error edge is the same ending: any other edge means the thread lives.
    if (status !== 'error') this.bootReported.delete(terminalId);
    if (status === 'working' && this.isChatThread(terminalId)) this.store.clearReportNote(terminalId);
    if (status !== 'error') {
      this.errored.delete(terminalId);
      // A question is always delivered, even when the settle edge did not fire for it (the
      // thread was not 'working' before, e.g. a watch woke it). The report dedupes identical text.
      if (status === 'needs_input' && this.isChatThread(terminalId)) this.onThreadSettled({ terminalId, threadStatus: 'needs_input' });
      return;
    }
    if (status === 'error' && this.bootReported.delete(terminalId)) return;
    if (this.errored.has(terminalId) || !(this.store.hasPendingReport(terminalId) || this.isChatThread(terminalId))) return;
    // Bounded: a thread archived while in error never gets the clearing edge.
    if (this.errored.size >= 500) this.errored.clear();
    this.errored.add(terminalId);
    this.onThreadSettled({ terminalId, threadStatus: 'error' });
  }

  /**
   * The StatusService settled edge (and the error edge). Deferred one tick, like the roles
   * listener, so that the turn's outcome and texts are recorded first. Both hooks can fire for
   * one ending in the same tick: the second is dropped, so one ending writes one report. When a
   * settle and an error arrive in the same tick, the first one wins: the settle listener runs
   * first, so the report carries the settle's outcome and text. Never throws.
   */
  onThreadSettled(info: { terminalId: string; threadStatus: string }): void {
    const id = info.terminalId;
    if (this.settling.has(id)) return;
    this.settling.add(id);
    setImmediate(() => {
      this.settling.delete(id);
      try { this.report(id, info.threadStatus, true); }
      catch (err) { console.warn(`[endless] the report of ${id} failed:`, err); }
    });
  }

  /**
   * Log the thread's report once (the claim and the append share one transaction; a long
   * report is split, never clipped), then, after the commit, hand it to the turn runner: it
   * starts a turn, joins a starting one, or reaches the running one.
   *
   * Ruling (Task 6 fix round 1): every ending (idle/done, error, and recovery) claims ALL of the
   * thread's owed reports and writes ONE report. A question (needs_input) is not an ending: it
   * writes one interim report and claims nothing (ruling I-1, final review). The CLI folds a message it
   * gets mid-turn into the running turn (Task 1 probe c), so one turn can end several jobs; a
   * leftover count would make a user-started turn report, or recovery log a duplicate.
   * Accepted risk: when the CLI runs job 2 as a separate later turn, job 2 gets no report of
   * its own (Chat can still read_thread).
   */
  reportThread(terminalId: string, outcome: string): EndlessMessage[] {
    return this.report(terminalId, outcome);
  }

  private isChatThread(terminalId: string): boolean {
    const t = terminalsDb.getById(this.o.db, terminalId);
    return !!t && !t.archived_at && threadOrigin(t) === 'endless';
  }

  /**
   * `live` marks a status edge seen now (not recovery). A live edge of a Chat thread reports even
   * when no report is owed: a turn a background watch woke, or one the user steered inside the
   * thread, owes nothing but Chat still must hear it. Such an unsolicited report claims nothing
   * and drops text identical to the thread's latest report.
   */
  private report(terminalId: string, outcome: string, live = false): EndlessMessage[] {
    if (this.phase !== 'ready' || this.closed) return [];
    const owed = this.store.hasPendingReport(terminalId);
    if (!owed && !(live && this.isChatThread(terminalId))) return [];
    const t = terminalsDb.getById(this.o.db, terminalId);
    const gone = !t || outcome === 'gone';
    // Ruling (final review I-1): a question is INTERIM. It logs the question and keeps the
    // owed reports, so the job's real ending (after the answer) still reports its result.
    const interim = !gone && outcome === 'needs_input';
    if (interim && owed && !live && this.store.waitingReported(terminalId)) return [];
    const output = gone ? '' : interim ? this.waitingText(terminalId) : this.o.finalOutput?.(terminalId) ?? '';
    const text = redactKeys(reportText(t?.label || terminalId, gone ? 'gone' : outcome, output));
    // The same question or ending twice in a row is one report; a new question always reports.
    // The same text again with no 'working' edge between is one ending seen twice (a hook edge
    // plus the exit edge). A new turn clears the note (onThreadStatus), so a re-asked question or
    // a later turn with the same result reports.
    const last = this.store.lastReport(terminalId);
    if ((interim || !owed) && last && last.text === text) return [];
    const note = () => this.store.noteReport(terminalId, text, this.now());
    const claim = !owed ? () => { note(); return true; }
      : interim ? () => { this.store.markWaitingReported(terminalId); note(); return true; }
      : () => { const ok = this.store.claimAllReports(terminalId); if (ok) note(); return ok; };
    const written = this.log({ kind: 'work', text, project: t?.session_id ?? null, ref: terminalId }, { claim });
    if (written.length) {
      this.turns.deliver({ i: written[0].i, kind: 'work', text: written.map((m) => m.text).join(''), project: written[0].project, rows: written.length, thread: terminalId });
    }
    return written;
  }

  /**
   * One line about a usage-limit pause (limits/service.ts) for any thread, or for Chat itself
   * (`terminalId` null). Logged as a work line. `deliver` also wakes Chat to read it (the cap
   * notice); a pause or a resume does not, so Chat's own budget is not spent on it. Never throws.
   */
  noteLimit(terminalId: string | null, text: string, deliver: boolean): void {
    if (this.phase !== 'ready' || this.closed) return;
    try {
      const t = terminalId ? terminalsDb.getById(this.o.db, terminalId) : null;
      const written = this.log({ kind: 'work', text, project: t?.session_id ?? null, ref: t ? terminalId : null });
      if (deliver && written.length) this.turns.deliver({ i: written[0].i, kind: 'work', text: written.map((m) => m.text).join(''), project: written[0].project, rows: written.length });
    } catch (err) {
      console.warn('[endless] the usage-limit note failed:', err);
    }
  }

  /**
   * A thread's notice (the `notify` tool, 4.22.0): one `work` row, `[<thread label>] notice: <text>`, with the
   * thread as `ref`. It starts no turn: Chat reads it at its next turn, as it reads a report. Answers the row's
   * `i`, or null when Chat is not ready or the thread is unknown. The caller cleaned the text to one line; the
   * label (a thread can set it) is cleaned here the same way and clipped to the label part of a notice title.
   */
  logNotice(terminalId: string, text: string): number | null {
    if (this.phase !== 'ready' || this.closed) return null;
    const t = terminalsDb.getById(this.o.db, terminalId);
    if (!t) return null;
    const label = cleanNoticeLine(t.label, TITLE_PART_MAX) || terminalId;
    const written = this.log({ kind: 'work', text: `[${label}] notice: ${text}`, project: t.session_id, ref: terminalId });
    return written.length ? written[0].i : null;
  }

  /** What a waiting thread asks: its pending question or gated tool, else its last output. */
  private waitingText(terminalId: string): string {
    let asked = '';
    try { asked = pendingQuestionText(this.o.pendingPermission?.(terminalId)); }
    catch (err) { console.warn(`[endless] the pending question of ${terminalId} failed:`, err); }
    return asked || (this.o.finalOutput?.(terminalId) ?? '');
  }

  /**
   * At start: report each thread that ended while no one listened, once (claiming all its
   * owed reports, like any ending). A thread that still runs keeps its reports for its own
   * settle or error edge.
   */
  private recoverReports(): void {
    for (const id of this.store.pendingReports()) {
      try {
        const outcome = recoveryOutcome(terminalsDb.getById(this.o.db, id) ?? null, this.store.waitingReported(id));
        if (outcome) this.report(id, outcome);
      } catch (err) {
        console.warn(`[endless] the recovered report of ${id} failed:`, err);
      }
    }
  }

  /**
   * After the boot kickstart: a thread it skipped because its turn completed reads 'working' (the
   * shutdown race), so recovery left it to a settle edge that never comes. Each such Chat thread
   * that still owes a report reports as idle (final review M-5). Never throws.
   */
  reportCompletedAtBoot(terminalIds: readonly string[]): void {
    for (const id of terminalIds) {
      try {
        const t = terminalsDb.getById(this.o.db, id);
        if (t && threadOrigin(t) === 'endless') {
          if (this.report(id, 'idle').length) this.bootReported.add(id);
        }
      } catch (err) {
        console.warn(`[endless] the boot report of ${id} failed:`, err);
      }
    }
  }

  toWire(m: EndlessMessage): WireMessage {
    return { ...m, media: m.media.map((f) => path.basename(f)), projectName: this.projectName(m.project) };
  }

  log(input: LogInput, opts: LogOptions = {}): EndlessMessage[] {
    if (this.closed) return [];
    // Rows carry the service clock (the clientId window of `send` reads it). The default clock is Date.now, as before.
    const written = appendLogged({ store: this.store, views: this.views, compactor: this.compactor }, { createdAt: this.now(), ...input }, opts);
    // The messages are committed: a failed broadcast must not hide them from the caller
    // (a report that is logged must also be delivered).
    for (const m of written) {
      try { this.o.broadcaster.broadcast({ type: 'endless:message', message: this.toWire(m) }); }
      catch (err) { console.warn('[endless] a message broadcast failed:', err); }
    }
    // Voice mode hears Chat's own words only. The other kinds (tool, echo, user, work, note) stop here.
    if (input.kind === 'unii' && input.ref !== 'voice' && written.length && this.voiceListeners.size) this.feedVoice({ type: 'reply', text: written.map((m) => m.text).join('') });
    return written;
  }

  private emit(e: EndlessEvent): void {
    if (this.closed) return;
    if (e.type === 'endless:turn') {
      this.store.setState('turn_status', e.status);
      this.store.setState('turn_error', e.error ?? '');
    }
    this.o.broadcaster.broadcast(e);
    if (e.type === 'endless:turn' && this.voiceListeners.size) this.feedVoice({ type: 'turn', status: e.status, ...(e.error ? { error: e.error } : {}) });
  }

  private note(kind: 'turns' | 'compactions', u: Usage, meta: UsageMeta = {}): void {
    const list = this.usage[kind];
    list.push(u);
    if (list.length > 200) list.shift();
    // Analytics tracking (2026-11-28): the same usage as one closed turn in the usage ledger
    // (surface `chat`; a memory summary has role `summary`; a turn that a memory question started has
    // surface `memory`). It never throws, and the lists above are what they always were.
    if (this.closed) return;
    recordSurfaceTurn(this.o.db, {
      surface: kind === 'turns' && meta.purpose === 'memory' ? 'memory' : 'chat', ...(meta.id ? { key: `${kind}:${meta.id}` } : {}), terminalId: 'chat',
      provider: u.harness === 'codex' ? 'codex' : 'claude-code', model: u.model ?? meta.model ?? '',
      role: kind === 'compactions' ? 'summary' : '', endedAt: new Date(this.now()).toISOString(), durationMs: meta.durationMs ?? 0,
      outcome: meta.error ? 'error' : 'idle', coverage: meta.partial ? 'partial' : 'reported', fast: meta.fast ?? null,
      tokens: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheCreate: u.cacheWrite },
    });
  }

  /** `voice`: the owner said the text in voice mode. Its row carries the voice mark; nothing else differs. */
  /** `purpose`: `memory` for a question from the Memory view (spec 2026-11-17-memory-design.md, 5.5); only the usage label differs. */
  send(body: { text: string; project: string | null; images: { media_type: string; data: string }[]; files?: SendFile[]; voice?: boolean; clientId?: string; purpose?: TurnPurpose }): SendDisposition | 'duplicate' {
    const files = body.files ?? [];
    if (!body.text.trim() && body.images.length === 0 && files.length === 0) throw new UserError('a message needs text or an attachment');
    if (body.project && !sessionsDb.getById(this.o.db, body.project)) throw new UserError(`unknown project: ${body.project}`);
    for (const img of body.images as unknown[]) {
      const ok = !!img && typeof img === 'object' && typeof (img as any).media_type === 'string' && typeof (img as any).data === 'string';
      if (!ok) throw new UserError('each image needs a media_type and base64 data');
      if (!EXT[(img as any).media_type]) throw new UserError(`unsupported image type: ${(img as any).media_type}`);
    }
    for (const f of files as unknown[]) {
      const ok = !!f && typeof f === 'object' && typeof (f as any).media_type === 'string' && typeof (f as any).data === 'string';
      if (!ok) throw new UserError('each file needs a media_type and base64 data');
      if (!FILE_EXT[(f as any).media_type]) throw new UserError(`unsupported file type: ${(f as any).media_type} (Chat takes PDF, TXT, MD, CSV and JSON)`);
    }
    // The checks above come first: a refused send uses up no clientId. Then a send that the daemon already took
    // (a Retry, also one that comes while the first still waits for its row, or after a restart) starts nothing.
    const clientId = typeof body.clientId === 'string' && body.clientId ? body.clientId : null;
    if (clientId && !CLIENT_ID_RE.test(clientId)) throw new UserError('clientId must be 1 to 64 characters: letters, digits, _ or -');
    if (clientId) {
      const now = this.now();
      this.pruneClientIds(now);
      const seen = this.clientIds.get(clientId);
      if (seen !== undefined && now - seen <= CLIENT_ID_WINDOW_MS) return 'duplicate';
      if (this.store.hasClientId(clientId, now - CLIENT_ID_WINDOW_MS)) return 'duplicate';
      this.clientIds.delete(clientId);   // a set after a delete goes to the end: the Map stays in send order
      this.clientIds.set(clientId, now);
      while (this.clientIds.size > CLIENT_ID_MAX) {
        const oldest = this.clientIds.keys().next().value;
        if (oldest === undefined) break;
        this.clientIds.delete(oldest);
      }
    }
    try {
      const media = [
        ...body.images.map((img, k) => this.saveImage(img, k)),
        ...files.map((f, k) => this.saveFile(f, body.images.length + k)),
      ];
      this.onOwnerAction?.();
      return this.turns.send({ text: body.text, project: body.project, media, ...(body.voice ? { voice: true } : {}), ...(clientId ? { clientId } : {}), ...(body.purpose === 'memory' ? { purpose: 'memory' as const } : {}) });
    } catch (err) {
      if (clientId) this.clientIds.delete(clientId);
      throw err;
    }
  }

  /** Drop the clientIds older than the window (the Map keeps them in the order of their send). */
  private pruneClientIds(now: number): void {
    for (const [id, at] of this.clientIds) {
      if (now - at <= CLIENT_ID_WINDOW_MS) break;
      this.clientIds.delete(id);
    }
  }

  private saveFile(f: SendFile, k: number): string {
    const ext = FILE_EXT[f.media_type];
    if (!ext) throw new UserError(`unsupported file type: ${f.media_type}`);
    const data = Buffer.from(String(f.data ?? ''), 'base64');
    if (data.length === 0 || data.length > MAX_FILE_BYTES) throw new UserError('a file must be between 1 byte and 20 MB');
    agentMkdir(this.mediaDir);
    const file = path.join(this.mediaDir, `${this.now()}-${k}-${randomUUID().slice(0, 8)}-${safeFileName(f.name, ext)}`);
    agentWriteFile(file, data);
    return file;
  }

  private saveImage(img: { media_type: string; data: string }, k: number): string {
    const ext = EXT[img.media_type];
    if (!ext) throw new UserError(`unsupported image type: ${img.media_type}`);
    const data = Buffer.from(String(img.data ?? ''), 'base64');
    if (data.length === 0 || data.length > MAX_IMAGE_BYTES) throw new UserError('an image must be between 1 byte and 10 MB');
    agentMkdir(this.mediaDir);
    const file = path.join(this.mediaDir, `${this.now()}-${k}-${randomUUID().slice(0, 8)}.${ext}`);
    agentWriteFile(file, data);
    return file;
  }

  /**
   * Wake Chat after its own usage-limit pause: a work line and a turn on it. Not `retry()`, which
   * would run the owner's last message again even if Chat already answered it. False when Chat is busy.
   */
  wakeAfterLimit(): boolean {
    if (this.phase !== 'ready' || this.closed || this.turns.status !== 'idle') return false;
    const written = this.log({ kind: 'work', text: 'Your usage limit has reset. Continue where you left off.', project: null, ref: null });
    if (!written.length) return false;
    // The daemon's own line, not a thread's: the turn keeps the full tool set, so the task it resumes can finish.
    this.turns.deliver({ i: written[0].i, kind: 'work', text: written.map((m) => m.text).join(''), project: null, rows: written.length, trusted: true, reduced: this.turns.lastTurnReduced });
    return true;
  }
  /** Set by the daemon: the owner acted on Chat (send, retry, stop), which ends a usage-limit pause. */
  onOwnerAction?: () => void;
  retry(): boolean { this.onOwnerAction?.(); return this.turns.retry(); }
  stopTurn(): boolean { this.onOwnerAction?.(); return this.turns.stop(); }
  /** A Claude login just changed: summaries that failed on the old login run again now. */
  retryCompaction(): void { if (!this.closed) this.compactor.retryFailed(); }

  /** The person's answer to the server question open in Chat's turn (turn-runner.ts answerQuestion). */
  answerQuestion(requestId: string, decision: PermissionDecision): boolean {
    this.onOwnerAction?.();
    return this.turns.answerQuestion(requestId, decision);
  }

  state(): { turn: { status: TurnStatus; error: string | null }; total: number; compactor: { unbuilt: number; merges: number; running: number }; usage: { turns: Usage[]; compactions: Usage[] }; signedOut: SignedOutEntry[]; question: ChatQuestion | null } {
    const live = this.turns.status;
    const saved = (this.store.getState('turn_status') ?? 'idle') as TurnStatus;
    const status: TurnStatus = live !== 'idle' ? live : saved === 'failed' || saved === 'interrupted' ? saved : 'idle';
    const error = status === 'failed' ? this.store.getState('turn_error') || null : null;
    return { turn: { status, error }, total: this.store.count(), compactor: this.compactor.stats(), usage: { turns: [...this.usage.turns], compactions: [...this.usage.compactions] }, signedOut: this.signedOut.list(), question: this.question ? redactKeysDeep(this.question) : null };
  }

  private wirePage(p: Page): { messages: WireMessage[]; hasMore: boolean; hasMoreAfter: boolean } {
    return { messages: p.messages.map((m) => redactKeysDeep(this.toWire(m))), hasMore: p.hasMore, hasMoreAfter: p.hasMoreAfter };
  }

  page(opts: { before?: number; limit: number; project: string | null }) { return this.wirePage(this.store.page(opts)); }
  around(i: number, limit: number, project: string | null) { return this.wirePage(this.store.around(i, limit, project)); }
  after(opts: { after: number; limit: number; project: string | null }) { return this.wirePage(this.store.after(opts)); }

  search(q: string, project: string | null, limit: number) {
    return this.store.search(q, { project, limit }).map((h) => redactKeysDeep({ ...h, projectName: this.projectName(h.project) }));
  }

  viewLines(): { lines: { name: string; l: number; i: number; text: string | null }[]; bytes: number; rendered: string } {
    return redactKeysDeep({ lines: this.views.lines(), bytes: this.views.bytes(), rendered: this.views.rendered() });
  }

  projects(): { projects: ProjectStatus[]; threads: PaneThread[]; truncated: boolean } {
    const pane = collectPaneThreads(this.o.db, { now: this.now(), timeZone: this.timeZone, question: (id) => this.waitingText(id), model: this.o.activeModel });
    return redactKeysDeep({ projects: collectProjects(this.o.db, this.store), ...pane });
  }

  zoom(id: number, n: number): { text: string; images: ZoomImage[] } {
    try { return redactKeysDeep(zoom(this.store, (pid) => this.projectName(pid), id, n)); }
    catch (err) { if (err instanceof RecallError) throw new UserError(err.message); throw err; }
  }

  date(id: number): string {
    try { return redactKeys(dateOf(this.store, id, this.timeZone)); }
    catch (err) { if (err instanceof RecallError) throw new UserError(err.message); throw err; }
  }

  threads(): { id: string; project: string; projectName: string; label: string; type: string; status: string; lastActivityAt: string | null }[] {
    return sessionsDb.list(this.o.db).flatMap((s) => terminalsDb.listBySession(this.o.db, s.id).map((t) => ({
      id: t.id, project: s.id, projectName: s.name, label: t.label, type: t.type, status: t.status, lastActivityAt: t.last_activity_at,
    })));
  }

  /**
   * One thread for Chat's read_thread and read_agent: a full id or a unique prefix, its row, and its newest
   * `tail` messages (thread-read.ts). Throws ThreadRefError for an unknown or ambiguous id.
   */
  async readThread(ref: string, tail?: number): Promise<Record<string, unknown>> {
    const id = resolveThreadRef(this.o.db, ref);
    const row = terminalsDb.getById(this.o.db, id)!;
    const project = sessionsDb.getById(this.o.db, row.session_id);
    const read = await readThreadMessages({ conversation: this.o.conversation, finalOutput: this.o.finalOutput }, id, tail);
    return redactKeysDeep({
      id, label: row.label, project: row.session_id, projectName: project?.name ?? null, type: row.type, status: row.status,
      lastActivityAt: row.last_activity_at, ...(row.archived_at ? { archived: true } : {}), ...read,
    });
  }

  /** Chat's list_threads: the threads that fit the filter, newest first (thread-read.ts filterThreads). */
  threadList(filter: ThreadFilter): ReturnType<typeof filterThreads> {
    return filterThreads(this.threads(), filter, this.o.now?.() ?? Date.now());
  }

  /** The absolute path of a saved image, or null (names only; no folders). */
  mediaFile(name: string): string | null {
    const base = path.basename(name);
    if (base !== name || base.startsWith('.')) return null;
    const file = path.join(this.mediaDir, base);
    return fs.existsSync(file) ? file : null;
  }
}

/** Daemon boot: a failed start logs and disables only the chat (its routes answer 503). */
export function startEndless(svc: EndlessService, port: number): boolean {
  try {
    svc.start(port);
    return true;
  } catch (err) {
    console.error('[endless] Chat is unavailable: start failed:', err);
    return false;
  }
}

/** The settings of Chat on the wire (GET/PUT /api/endless/settings, the `endless:settings` broadcast). */
export interface ChatSettingsWire {
  /** The harness that runs Chat's turns; compactions always run on Claude. */
  harness: ChatHarness;
  /** The harnesses this daemon can run Chat on. */
  harnesses: ChatHarness[];
  /** The model and effort of `harness` (each harness keeps its own). */
  model: string | null; effort: string | null;
  /** The model a null `model` runs: Claude's tier alias, or CODEX_DEFAULT_MODEL (Codex's own config default). */
  defaultModel: string;
  /** The Claude account of Claude turns and of every compaction. */
  accountId?: string | null;
  /** Fast mode (Settings > Chat, Off by default): the owner's switch, one for both harnesses. */
  fast: boolean;
  /** Whether the model in use has fast mode. False: the switch shows disabled with `fastReason`, and no turn asks for it. */
  fastAvailable: boolean;
  /** Why fast mode is not available, in plain words (only when `fastAvailable` is false). */
  fastReason?: string;
}

/** The reason Settings shows when the Claude model has no fast mode. */
export const FAST_UNSUPPORTED_REASON = 'Fast mode works only with Opus 5.5 and Fable 5.2. Pick one of them in the Chat model menu.';

/**
 * Chat's fast mode on the wire. Claude: only Opus 5.5 and Fable 5.2 have it (claude-args.ts claudeFastModel); a null
 * model is TURN_MODEL. Codex: every model asks for the fast tier, and Codex drops a tier a model does not offer.
 */
function chatFast(harness: ChatHarness, model: string | null, fast: boolean): Pick<ChatSettingsWire, 'fast' | 'fastAvailable' | 'fastReason'> {
  if (harness === 'codex') return { fast, fastAvailable: true };
  const ok = claudeFastModel(model ?? TURN_MODEL);
  return ok ? { fast, fastAvailable: true } : { fast, fastAvailable: false, fastReason: FAST_UNSUPPORTED_REASON };
}

/** `defaultModel` on Codex: the model Codex's own config names (Dispatch does not know it in advance). */
export const CODEX_DEFAULT_MODEL = 'default';

/** Where each harness keeps its model and effort. Claude keeps the keys it always had. */
function keysOf(h: ChatHarness): { model: string; effort: string } {
  return h === 'codex' ? { model: 'chat_codex_model', effort: 'chat_codex_effort' } : { model: 'chat_model', effort: 'chat_effort' };
}

/** One server entry of a Claude `--mcp-config` file. */
export interface ChatMcpServer { command: string; args: string[]; env?: Record<string, string>; alwaysLoad?: boolean }

/**
 * The tools file of a Chat turn the user starts (owner, 2026-11-13: "all tools should be given to
 * Chat"): the memory server first, then each server a thread gets from Dispatch, written the way
 * composeInjection writes a thread's file. A spec cannot replace the memory server. A spec that reads
 * the thread key gets a reference to the variable, never a literal (the turn's env holds Chat's key).
 */
export function chatToolsConfig(memory: ChatMcpServer, specs: McpServerSpec[]): { mcpServers: Record<string, ChatMcpServer> } {
  const mcpServers: Record<string, ChatMcpServer> = { memory };
  for (const s of specs) {
    if (!s?.name || s.name === 'memory' || mcpServers[s.name]) continue;
    const env = s.authEnv ? { ...(s.env ?? {}), DISPATCH_AUTH: '${DISPATCH_AUTH}' } : s.env;
    mcpServers[s.name] = { command: s.command, args: s.args, ...(env ? { env } : {}) };
  }
  return { mcpServers };
}

