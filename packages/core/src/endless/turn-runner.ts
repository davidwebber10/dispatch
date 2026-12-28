/**
 * One Endless Chat turn (spec 2026-10-13 section 5; the gist section 6):
 *   wait (bounded) until every earlier message is summarized → render the view → log the
 *   message → spawn a fresh `claude -p --model opus` in the fixed folder → send
 *   [view][status][message] → log each reply, tool call and result as it arrives.
 * Messages sent while a turn runs reach the process between tool calls. Thinking is
 * streamed to the UI and never logged. Nothing carries over between turns but the log.
 */
import type { ContentBlock, IStructuredManager, PendingPermission, PermissionDecision, StructuredSpawnOpts } from '../structured/manager.js';
import type { ServerQuestion } from '../structured/elicitation.js';
import type { EndlessMessage, EndlessStore } from './store.js';
import type { ViewKeeper } from './view-keeper.js';
import type { Compactor } from './compactor.js';
import type { LogInput } from './log.js';
import type { ZoomImage } from './recall.js';
import { endlessClaudeArgs, TURN_ENV, TURN_MODEL } from './claude-args.js';
import { clipToolOutput, messageLine } from './text.js';
import { usageOf, type Usage, type UsageMeta } from './summarizer.js';
import { SYNTHETIC_MODEL } from '../analytics/frames.js';
import { claudeReportedFast } from '../providers/telemetry.js';
import type { KeyHandle, KeyRegistry } from '../auth/principals.js';
import { untrustedBlock } from '../security/untrusted-text.js';
import { CODEX_REPORT_TURN_NOTE, type ChatHarness } from './codex-turn.js';
import { REPORT_TURN_ALERT_NOTE } from './reports.js';
import { approvalTitle, inputDetail, type BlockedAction } from '../os/approvals.js';

export const TURN_WAIT_MS = 30_000;
/** After a `result`, wait this long for more events (a queued message starts a second turn). */
export const RESULT_GRACE_MS = 1_500;
/** A result that leaves a handed-off message unanswered waits this long for the next result. */
export const HANDOFF_RESULT_CEILING_MS = 120_000;

export interface UserInput {
  text: string; project: string | null; media: string[];
  /** The owner said this in voice mode (2026-11-28): its row carries the voice mark (`ref: 'voice'`). */
  voice?: boolean;
  /** The client's id for this send (4.22.0): its first user row carries it. */
  clientId?: string;
  /**
   * Why the owner sent it. `memory`: a question from the Memory view's "Ask your memory" (spec
   * 2026-11-17-memory-design.md, 5.5). The turn it starts runs as any Chat turn; only its usage is labelled.
   */
  purpose?: TurnPurpose;
}
/** The purposes of a send that the usage ledger labels. */
export type TurnPurpose = 'memory';
/** The `ref` of a user row that came from voice mode. A user row has no other use for `ref`. */
export const VOICE_REF = 'voice';
/**
 * What became of a message at the moment it was sent: it started a turn, joined the one that
 * starts or runs, or waits behind a report turn for a turn of its own. Voice mode reads it to know
 * which turn end carries the answer.
 */
export type SendDisposition = 'started' | 'joined' | 'deferred';

/** The line that names a message's non-image attachments for the model. */
export function attachedFilesLine(files: string[]): string {
  return `Attached file${files.length === 1 ? '' : 's'} (read with the Read tool):\n${files.map((f) => `- ${f}`).join('\n')}`;
}
/** A message already in the log that a turn must answer: a thread's report (spec section 6.4). */
export interface LoggedInput {
  i: number; kind: 'work'; text: string; project: string | null;
  /** The thread that reported. Its turn alerts the owner when it still waits for an answer at the end; a turn with a line that no thread sent always alerts (TurnDone.quiet). */
  thread?: string;
  /** How many log rows the message takes (a text over 30,000 characters is split over several rows); default 1. */
  rows?: number;
  /** The daemon wrote this line itself (the usage-limit wake-up), not a thread: no data block, and the full tool set. */
  trusted?: boolean;
  /** With `trusted`: the turn it resumes was a report turn, so this one keeps the reduced tool set too. */
  reduced?: boolean;
}
/** A report, or a wake-up of a report turn: the turn it starts or joins has the reduced tool set. */
const isReduced = (i: LoggedInput): boolean => !i.trusted || !!i.reduced;
const rowsOf = (i: LoggedInput): number[] => Array.from({ length: Math.max(1, i.rows ?? 1) }, (_, k) => i.i + k);
type Pending = { logged: false; input: UserInput; at?: number[] } | { logged: true; input: LoggedInput };
export type TurnStatus = 'idle' | 'waiting' | 'running' | 'failed' | 'interrupted';
/**
 * What a Chat turn waits for, as the card sees it: a server's question (`question`), or, with no `question`, a tool
 * that Claude Code's auto mode wants a person for (allow once, or deny).
 */
export interface ChatQuestion { requestId: string; toolName: string; input: unknown; question?: ServerQuestion }

/** The `ref` of the two `note` rows about approvals (a `note` with no ref is an imported memory). */
export const APPROVAL_NOTE = 'approval';
export const BLOCKED_NOTE = 'blocked';

/** What the model reads when the person says no on the card. */
const DENIED = 'The person denied this. Do not try it again; ask them what to do instead.';

/** The row a waiting approval leaves in the conversation: every client shows it, also one with no card. */
export function approvalNote(toolName: string, input: unknown): string {
  const detail = inputDetail(input);
  return `Chat waits for your approval. It ${approvalTitle(toolName, input).replace(/^W/, 'w')}.${detail ? `\n\n${detail}` : ''}\n\nAnswer on the card in Chat on the Dispatch web page.`;
}

/** The row a blocked call leaves: auto mode tells the model only, so the person would not know. */
export function blockedNote(b: BlockedAction): string {
  const what = b.title.replace(/^Wants to /, '');
  return `Auto mode blocked an action: ${what}.${b.detail ? `\n\n${b.detail}` : ''}${b.reason ? `\n\nReason: ${b.reason}` : ''}\n\nTo allow it, tell Chat to do it.`;
}

export type EndlessEvent =
  | { type: 'endless:delta'; kind: 'text' | 'thinking'; text: string }
  | { type: 'endless:turn'; status: TurnStatus; error?: string }
  | { type: 'endless:question'; question: ChatQuestion | null };

/**
 * How a turn ended. `stopped`: the owner pressed Stop (then `error` is absent). `error`: the turn failed.
 * `reply`: the last `unii` row that the turn logged (`i` is its first row, `text` the whole text), or null.
 * `quiet`: a thread sent everything the turn answered (no owner message, no line of the daemon such as the wake-up
 * after a usage limit), and nothing said that Chat needs the owner (`needsUser()`, or a thread of this turn that
 * still waits for an answer). The push service sends no notification for its reply while the owner's switch
 * `chatReportAlerts` is off.
 */
export interface TurnDone { stopped: boolean; error?: string; reply: { i: number; text: string } | null; quiet?: true }

export interface TurnDeps {
  store: EndlessStore;
  views: ViewKeeper;
  compactor: Compactor;
  manager: IStructuredManager;
  chatDir: string;
  /** The memory-only server file: compactions and turns that a thread report starts (SEC-07). */
  mcpConfigPath: string;
  /**
   * The tools file of a turn the user starts (2026-11-13): memory, Doppler and every Dispatch
   * integration, written fresh for the turn. Absent: the memory-only file, as before.
   */
  toolsMcpConfigPath?: () => string;
  systemPrompt: () => string;
  statusBlock: (project: string | null) => string;
  projectName: (id: string | null) => string | null;
  log: (input: LogInput) => EndlessMessage[];
  emit: (e: EndlessEvent) => void;
  readImage: (file: string) => ZoomImage | null;
  /** `meta` is for the usage ledger only; the Usage is what it always was. */
  onUsage?: (u: Usage, meta?: UsageMeta) => void;
  /**
   * An MCP server's question to the person is open in the running turn (structured/elicitation.ts), or a tool that
   * waits for their approval, or none is any more (null). The person answers it on a card (answerQuestion());
   * every other request is refused.
   */
  onQuestion?: (q: ChatQuestion | null) => void;
  waitMs?: number;
  graceMs?: number;
  handoffCeilingMs?: number;
  command?: string;
  commandArgs?: string[];
  /** The daemon's key registry, read at each turn (it can be set after construction). */
  keys?: () => KeyRegistry | undefined;
  /** The login of Chat's account, as environment variables, for the process of this id. None in a test: the process inherits. */
  loginEnv?: (processId: string) => Record<string, string>;
  /** The owner's Chat-wide model, effort (slash menu) and fast mode (Settings > Chat), read at each turn: every turn is a new process. */
  settings?: () => { model?: string; effort?: string; fast?: boolean };
  /** The clock of the timing marks (ms). Default: performance.now. */
  now?: () => number;
  /** Receives each turn's timing marks when the turn ends. Default: one `[endless] turn timing` log line. */
  onTiming?: (t: TurnTiming) => void;
  /**
   * A turn that spawned a process has ended, not by a Stop: its process id, its harness and its error
   * (none: it worked). Chat's sign-in record reads it (signed-out.ts). Called before the `endless:turn` emit.
   */
  onTurnEnded?: (t: { processId: string; harness: ChatHarness; error?: string }) => void;
  /**
   * Each turn has ended, for any reason: a stop and a failure before the process started included (the
   * "Chat replied" notification, design 6.2 rule 1). Called before the `endless:turn` emit; a throw is logged.
   */
  onTurnDone?: (t: TurnDone) => void;
  /** The owner's switch `chatReportAlerts`, read at each report turn: off, the turn is told how to alert. Absent: on. */
  reportAlerts?: () => boolean;
  /** True while this thread waits for an answer (a question card, or it said that it needs the user). Absent: never. */
  threadWaits?: (terminalId: string) => boolean;
  /** The harness that runs the next turn (the Chat setting), read at each turn. Absent: Claude. */
  harness?: () => ChatHarness;
  /**
   * Chat's own Codex manager and the spawn options of one Codex turn (codex-turn.ts). Absent: every
   * turn runs on Claude, whatever `harness` says. Compactions never use it (they stay on Claude Haiku).
   */
  codex?: {
    manager: IStructuredManager;
    spawn: (o: { reportTurn: boolean; key: string | null; model?: string; effort?: string; fast?: boolean; systemPrompt: string }) => StructuredSpawnOpts;
  };
}

/**
 * Where a turn's time went, in ms from the message's arrival (review 2026-11-28). `settled`: the compactor
 * wait ended (`settleTimedOut` when it gave up). `spawned`: the CLI process was started. `init`: the CLI's
 * system init event (its MCP servers are connected). `firstOutput`: the first model event after it. A
 * mark the turn never reached (a stop, a failure) is absent.
 */
export interface TurnTiming {
  settled?: number;
  settleTimedOut?: boolean;
  spawned?: number;
  init?: number;
  firstOutput?: number;
  ended: number;
  reduced: boolean;
  failed: boolean;
}

/** One log line: `[endless] turn timing: settle 12 ms, spawn 15 ms, init 4210 ms, first output 6400 ms, end 9100 ms`. */
export function formatTurnTiming(t: TurnTiming): string {
  const ms = (v: number | undefined) => (v === undefined ? '-' : `${Math.round(v)} ms`);
  return `[endless] turn timing: settle ${ms(t.settled)}${t.settleTimedOut ? ' (timed out)' : ''}, spawn ${ms(t.spawned)}, ` +
    `init ${ms(t.init)}, first output ${ms(t.firstOutput)}, end ${ms(t.ended)}${t.reduced ? ', report turn' : ''}${t.failed ? ', failed' : ''}`;
}

/** The marks of the running turn, as absolute clock values. */
interface TimingMarks { arrived: number; settled?: number; settleTimedOut?: boolean; spawned?: number; init?: number; firstOutput?: number }

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : b?.type === 'image' ? '[image]' : ''))
    .filter(Boolean)
    .join('\n');
}

/** A tool-call id for the `ref` column (pairs a call with its result); null if the CLI gave none. */
const idOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/**
 * Said once, to the model, at the top of a turn that a thread report started (outside the marked
 * block, so the report cannot forge or remove it). The tool set is fixed when the process starts.
 */
export const REPORT_TURN_NOTE =
  'This turn was started by a thread report, not by the user. You have no shell, no file writes, no web fetch, ' +
  "no tools that reach other sessions or the cloud, and no tools from the user's own servers or connectors in " +
  'this turn; the Dispatch memory, thread and ledger tools and file reads work as usual. If the report needs ' +
  'one of the missing tools, tell the user ' +
  'what you need in your reply and end the turn: the next message from the user runs it.';

export class TurnRunner {
  private state: 'idle' | 'waiting' | 'running' = 'idle';
  private queued: Pending[] = [];
  /**
   * The running turn was started by a thread report: it has the reduced tool set (REPORT_TURN_NOTE).
   * A report never joins a turn that has the full set; it waits in `deferred` and starts its own turn.
   */
  private turnReduced = false;
  /** The purpose of the message that started the running turn: its usage gets that label (UsageMeta.purpose). */
  private turnPurpose: TurnPurpose | undefined;
  private lastReduced: boolean | null = null;
  private deferred: LoggedInput[] = [];
  /** User messages that came in during a report turn (it has no shell): logged at once, they start their own full turn after it. */
  private deferredUsers: { input: UserInput; at: number[] }[] = [];
  private turnId: string | null = null;
  /** The manager of the running turn: Claude's, or Codex's when the turn runs on Codex. */
  private m: IStructuredManager;
  /** The running turn runs on Codex. */
  private onCodex = false;
  private turnProject: string | null = null;
  private n = 0;
  private done: Promise<void> | null = null;
  /** A handed-off message has had no assistant or tool_result event since: its result is still owed. */
  private handoffPending = false;
  /** Set by watch(): lets a hand-off in the grace window switch to waiting for the next result. */
  private afterHandOff: (() => void) | null = null;
  /** Set by stop(): ends the current turn at once, in the wait or while the process runs. */
  private stopTurn: (() => void) | null = null;
  /** The last reply row that this turn logged (TurnDone.reply). Cleared when a turn starts. */
  private lastReply: { i: number; text: string } | null = null;
  /** The threads whose reports this turn answers, and whether it alerts whatever they do: `needsUser()`, or a message that no thread sent (TurnDone.quiet). */
  private readonly turnThreads = new Set<string>();
  private turnAlerts = false;
  /** The timing marks of the running turn (null between turns). */
  private marks: TimingMarks | null = null;
  /** The server question in front of the person in the running turn (onQuestion). */
  private openQuestion: { id: string; requestId: string; tool?: true } | null = null;

  constructor(private readonly d: TurnDeps) { this.m = d.manager; }

  private setQuestion(open: { id: string; requestId: string; tool?: true } | null, q?: ChatQuestion): void {
    this.openQuestion = open;
    this.d.onQuestion?.(open && q ? q : null);
  }

  /** The person's answer to the open card. False when it is gone or the answer does not fit. */
  answerQuestion(requestId: string, decision: PermissionDecision): boolean {
    const open = this.openQuestion;
    if (!open || open.requestId !== requestId) return false;
    // A tool's card is allow once or deny: `always` and `content` belong to a server's question only.
    const answer: PermissionDecision = !open.tool ? decision : decision.behavior === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: DENIED };
    if (!this.m.answerPermission(open.id, requestId, answer)) return false;
    // The manager may put the next waiting card in front at once (onPermission sets it again).
    if (this.openQuestion === open) this.setQuestion(null);
    return true;
  }

  private now(): number { return (this.d.now ?? performance.now.bind(performance))(); }

  private mark(k: 'spawned' | 'init' | 'firstOutput'): void {
    if (this.marks && this.marks[k] === undefined) this.marks[k] = this.now();
  }

  /** Hand the running turn's marks to onTiming (or the log). A timing failure never fails the turn. */
  private reportTiming(failed: boolean): void {
    const m = this.marks;
    this.marks = null;
    if (!m) return;
    try {
      const rel = (v: number | undefined) => (v === undefined ? undefined : v - m.arrived);
      const t: TurnTiming = {
        settled: rel(m.settled), ...(m.settleTimedOut ? { settleTimedOut: true } : {}),
        spawned: rel(m.spawned), init: rel(m.init), firstOutput: rel(m.firstOutput),
        ended: this.now() - m.arrived, reduced: this.turnReduced, failed,
      };
      if (this.d.onTiming) this.d.onTiming(t);
      else console.info(formatTurnTiming(t));
    } catch { /* timing is a diagnostic only */ }
  }

  get status(): 'idle' | 'waiting' | 'running' { return this.state; }

  /** The latest turn to start was a report turn (a usage-limit wake-up resumes it with the same tools). */
  get lastTurnReduced(): boolean {
    // Saved with the log, so a daemon restart during a usage-limit pause keeps it. Unknown counts as reduced: the safe value.
    return this.lastReduced ?? this.d.store.getState('last_turn_reduced') !== '0';
  }

  whenIdle(): Promise<void> { return this.done ?? Promise.resolve(); }

  send(input: UserInput): SendDisposition { return this.accept({ logged: false, input }); }

  /**
   * A message the service already logged (a thread report). It starts a turn when Chat is idle,
   * joins a turn that is starting, or reaches the running process between tool calls. It is
   * never logged again.
   */
  deliver(input: LoggedInput): void { this.accept({ logged: true, input }); }

  private accept(p: Pending): SendDisposition {
    // A report must not reach a process that has the user's shell and connectors. It is already
    // in the log; it waits here and starts its own (reduced) turn when this one ends.
    if (this.state !== 'idle' && p.logged && isReduced(p.input) && !this.turnReduced) { this.deferred.push(p.input); return 'deferred'; }
    // The mirror rule: a user message must not run in the reduced turn. It waits for its own full turn.
    if (this.state !== 'idle' && !p.logged && this.turnReduced) { this.deferredUsers.push({ input: p.input, at: this.logUserRows(p.input) }); return 'deferred'; }
    if (this.state === 'running' && this.turnId) { this.handOff(p); return 'joined'; }
    if (this.state === 'waiting') { this.queued.push(p); return 'joined'; }
    this.start(p, true);
    return 'started';
  }

  /**
   * Stop the turn that is waiting or running (the user's Stop button). The process is
   * killed; what it already said stays in the log. A message sent while it ran is logged
   * and not answered. Returns false when no turn runs.
   */
  stop(): boolean {
    if (this.state === 'idle' || !this.stopTurn) return false;
    this.stopTurn();
    return true;
  }

  /** Chat said in the running turn that it needs the owner (it added a ledger item): the turn's reply alerts. */
  needsUser(): void { this.turnAlerts = true; }

  /**
   * The turn that ends now only answered thread reports and needs nothing from the owner (TurnDone.quiet).
   * A failed look at a thread is not quiet: one alert too many is better than a question that nobody sees.
   */
  private isQuiet(): boolean {
    if (this.turnAlerts) return false;
    try { return ![...this.turnThreads].some((id) => this.d.threadWaits?.(id)); }
    catch (err) { console.warn('[endless] could not read whether a thread waits:', err instanceof Error ? err.message : String(err)); return false; }
  }

  private reportAlertsOff(): boolean {
    try { return this.d.reportAlerts?.() === false; } catch { return false; }
  }

  /** Run the last user message again (it is already logged; it is not logged twice). */
  retry(): boolean {
    if (this.state !== 'idle') return false;
    const run = this.d.store.lastUserRun();
    if (!run.length) return false;
    this.start({ logged: false, input: { text: run.map((m) => m.text).join(''), project: run[0].project, media: run.flatMap((m) => m.media) } }, false);
    return true;
  }

  private start(first: Pending, logIt: boolean): void {
    this.state = 'waiting';
    this.marks = { arrived: this.now() };
    this.turnReduced = first.logged && isReduced(first.input);
    this.turnPurpose = first.logged ? undefined : first.input.purpose;
    this.turnAlerts = false;
    this.turnThreads.clear();
    this.noteSender(first);
    this.lastReduced = this.turnReduced;
    try { this.d.store.setState('last_turn_reduced', this.turnReduced ? '1' : '0'); } catch { /* the flag is a safety net; the turn goes on */ }
    this.turnProject = first.input.project;
    this.handoffPending = false;
    this.d.emit({ type: 'endless:turn', status: 'waiting' });
    const done: Promise<void> = this.run(first, logIt).finally(() => { if (this.done === done) this.done = null; });
    this.done = done;
  }

  /** Note who sent a message of this turn, for `isQuiet()`. */
  private noteSender(p: Pending): void {
    if (p.logged && p.input.thread) this.turnThreads.add(p.input.thread);
    else this.turnAlerts = true;
  }

  private content(p: Pending, before: string[]): ContentBlock[] {
    const blocks: ContentBlock[] = before.map((text) => ({ type: 'text', text }));
    // A thread's report is text that a hostile page or pull request may have shaped: it goes to the model as data.
    const text = p.logged && !p.input.trusted ? untrustedBlock('a thread report', p.input.text) : p.input.text;
    blocks.push({ type: 'text', text: messageLine(p.logged ? p.input.kind : 'user', text, this.d.projectName(p.input.project)) });
    if (!p.logged) {
      // An image goes to the model as a block it can see. Any other attachment (a PDF, a text
      // file) is named by its path, and the model reads it with the Read tool.
      const files: string[] = [];
      for (const file of p.input.media) {
        const img = this.d.readImage(file);
        if (img) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType, data: img.data } });
        else files.push(file);
      }
      if (files.length) blocks.push({ type: 'text', text: attachedFilesLine(files) });
    }
    return blocks;
  }

  /** Log a user message; returns the index of its first row. */
  private logUser(input: UserInput): number {
    return this.logUserRows(input)[0];
  }

  /** Log a user message; returns the index of every row it takes. */
  private logUserRows(input: UserInput): number[] {
    const rows = this.d.log({ kind: 'user', text: input.text, project: input.project, media: input.media, ...(input.voice ? { ref: VOICE_REF } : {}), ...(input.clientId ? { clientId: input.clientId } : {}) }).map((m) => m.i);
    return rows.length ? rows : [this.d.store.count()];
  }

  /** Send a message to the running process. `logIt` false: the caller already logged it. */
  private handOff(p: Pending, logIt = true): void {
    if (logIt && !p.logged && !p.at) this.logUser(p.input);
    this.noteSender(p);
    this.handoffPending = true;
    this.afterHandOff?.();
    this.m.sendMessage(this.turnId!, this.content(p, []));
  }

  private async run(first: Pending, logIt: boolean): Promise<void> {
    const d = this.d;
    this.lastReply = null;
    let error: string | undefined;
    let cancel: (() => void) | null = null;
    let stopped = false;
    let keyHandle: KeyHandle | null = null;
    let onStop!: () => void;
    const stopSignal = new Promise<void>((r) => { onStop = r; });
    this.stopTurn = () => { stopped = true; onStop(); };
    try {
      const upTo = first.logged ? first.input.i : d.store.count();
      const settled = await Promise.race([d.compactor.waitForSettled(upTo, d.waitMs ?? TURN_WAIT_MS), stopSignal.then(() => true)]);
      if (this.marks) { this.marks.settled = this.now(); if (!settled) this.marks.settleTimedOut = true; }
      if (stopped) {
        // Stopped before the message was logged: log it, so that it is not lost.
        if (logIt && !first.logged) this.logUser(first.input);
        return;
      }
      // The reports this turn answers (the first, the queued ones, and those that waited behind an earlier turn) are
      // its messages, not view lines. Every other row is in the view, so a report that waited still sees the turn before it.
      const own = [
        ...(first.logged ? rowsOf(first.input) : first.at ?? []),
        ...this.queued.flatMap((q) => (q.logged ? rowsOf(q.input) : q.at ?? [])),
        ...this.deferred.flatMap(rowsOf),
        ...this.deferredUsers.flatMap((u) => u.at),
      ];
      const view = d.views.turnBlocks(undefined, own, !this.turnReduced);
      const status = d.statusBlock(first.input.project);
      // … then log every user message of this turn, so that each message has its log index.
      // The model receives the messages in log order: a report logged during the wait comes
      // before a user message that is logged now. A retried message is already logged (-1: first).
      const order: { p: Pending; at: number }[] = [];
      order.push({ p: first, at: first.logged ? first.input.i : first.at ? first.at[0] : logIt ? this.logUser(first.input) : -1 });
      while (this.queued.length) {
        const q = this.queued[0];
        const at = q.logged ? q.input.i : q.at ? q.at[0] : this.logUser(q.input);
        this.queued.shift(); // only after it is logged: a failed log leaves it for `finally`
        order.push({ p: q, at });
      }
      order.sort((a, b) => a.at - b.at);
      const id = `endless-turn-${++this.n}-${Date.now()}`;
      this.turnId = id;
      // The harness is fixed for the whole turn: a change of the setting applies from the next one.
      this.onCodex = !!d.codex && d.harness?.() === 'codex';
      this.m = this.onCodex ? d.codex!.manager : d.manager;
      const w = this.watch(id);
      cancel = w.cancel;
      const keys = d.keys?.();
      const minted = keys?.mint({ kind: 'chat', startedBy: first.logged ? 'report' : 'user', process: id });
      if (minted) keyHandle = minted.handle;
      const settings = d.settings?.() ?? {};
      if (this.onCodex) {
        // Codex: the key rides the thread config (the app-server env is shared); Codex runs on its CLI login.
        this.m.spawn(id, { ...d.codex!.spawn({ reportTurn: this.turnReduced, key: minted?.key ?? null, model: settings.model, effort: settings.effort, fast: settings.fast, systemPrompt: d.systemPrompt() }), askServerQuestions: true });
      } else {
        this.m.spawn(id, {
          command: d.command ?? 'claude',
          args: [...(d.commandArgs ?? []), ...endlessClaudeArgs({ model: settings.model ?? TURN_MODEL, effort: settings.effort, systemPrompt: d.systemPrompt(), mcpConfigPath: this.turnReduced ? d.mcpConfigPath : (d.toolsMcpConfigPath?.() ?? d.mcpConfigPath), userTools: true, reportTurn: this.turnReduced, fast: settings.fast })],
          workDir: d.chatDir,
          // Claude Code's auto mode: a call it does not decide by itself comes here and goes to the person (onPermission).
          approvals: 'smart',
          // A server's own question always goes to the person.
          askServerQuestions: true,
          // The login of Chat's account (its own, else the default one), read at each turn.
          env: { ...TURN_ENV, ...(d.loginEnv?.(id) ?? {}), ...(minted ? { DISPATCH_AUTH: minted.key } : {}) },
        });
      }
      this.mark('spawned');
      this.state = 'running';
      d.emit({ type: 'endless:turn', status: 'running' });
      // The alert note is true only where the turn can be quiet: every message of it came from a thread.
      const alertNote = this.reportAlertsOff() && order.every((o) => o.p.logged && o.p.input.thread) ? REPORT_TURN_ALERT_NOTE : '';
      const note = this.turnReduced ? [(this.onCodex ? CODEX_REPORT_TURN_NOTE : REPORT_TURN_NOTE) + alertNote] : [];
      this.m.sendMessage(id, this.content(order[0].p, [...view, status, ...note]));
      for (const o of order.slice(1)) this.handOff(o.p, false);
      const result = await Promise.race([w.ended, stopSignal.then(() => null)]);
      if (result) error = result.error;
    } catch (err) {
      if (!stopped) error = err instanceof Error ? err.message : String(err);
    } finally {
      this.stopTurn = null;
      cancel?.();
      const id = this.turnId;
      try {
        if (id && this.m.isAlive(id)) this.m.kill(id);
      } catch { /* the process is gone or unkillable; the turn still ends */ }
      if (keyHandle) d.keys?.()?.revoke(keyHandle);
      try {
        // User messages that never reached the log are logged so that they are not lost.
        // Reports are already in the log; the next turn sees them in its view (no auto-retry).
        for (const q of this.queued.splice(0)) if (!q.logged && !q.at) this.logUser(q.input);
      } catch (err) {
        error ??= err instanceof Error ? err.message : String(err);
      }
      this.turnId = null;
      this.handoffPending = false;
      this.state = 'idle';
      if (stopped) error = undefined; // a stop is not a failure, even when the kill makes the process fail
      if (id && !stopped) {
        try { d.onTurnEnded?.({ processId: id, harness: this.onCodex ? 'codex' : 'claude', ...(error ? { error } : {}) }); }
        catch (err) { console.warn('[endless] a turn-end listener failed:', err); }
      }
      const reply = this.lastReply;
      this.lastReply = null;
      try { d.onTurnDone?.({ stopped, ...(error ? { error } : {}), reply, ...(this.isQuiet() ? { quiet: true as const } : {}) }); }
      catch (err) { console.warn('[endless] a turn-done listener failed:', err instanceof Error ? err.message : String(err)); }
      this.reportTiming(!!error);
      d.emit(error ? { type: 'endless:turn', status: 'failed', error } : { type: 'endless:turn', status: 'idle' });
      this.startDeferred(stopped);
    }
  }

  /**
   * What waited behind the turn that just ended starts now: user messages sent during a report turn
   * (a full turn), or reports that came in during a full turn (a reduced turn). After a Stop the reports
   * stay in the log only (the next turn's view shows them), and the user messages are logged and not run.
   */
  private startDeferred(stopped: boolean): void {
    const reports = this.deferred.splice(0);
    const users = this.deferredUsers.splice(0);
    try {
      if (stopped) return; // the waiting user messages are already in the log
      if (this.state !== 'idle') return;
      if (users.length) {
        this.start({ logged: false, input: users[0].input, at: users[0].at }, false);
        for (const u of users.slice(1)) this.queued.push({ logged: false, input: u.input, at: u.at });
      } else if (reports.length) {
        this.start({ logged: true, input: reports[0] }, true);
        for (const input of reports.slice(1)) this.queued.push({ logged: true, input });
      }
    } catch (err) {
      console.warn('[endless] a message that waited could not start its turn:', err);
    }
  }

  /**
   * Follow one turn process until it is done. `ended` resolves at a `result` plus the grace
   * window, or when the process exits or fails. `cancel` detaches every listener and timer
   * (the run calls it in `finally`, so a throw after watch() leaks nothing).
   *
   * A message handed off after the turn's last assistant / tool_result event may run as a
   * second CLI turn after the first `result`, and its first event can come later than the
   * grace window. So a `result` with such a hand-off pending waits for the next `result`
   * (up to HANDOFF_RESULT_CEILING_MS) instead of starting the grace window.
   */
  private watch(id: string): { ended: Promise<{ error?: string }>; cancel: () => void } {
    const d = this.d;
    const m = this.m;
    const codex = this.onCodex;
    /** Codex: the turn's billable usage, the sum of its usage frames (the `result` carries only the last call, with no cache split). */
    let codexUsage: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
    let codexModel: string | undefined;
    /** For the usage ledger: the model of Claude's reply, whether a subagent ran, and when this work began. */
    let claudeModel: string | undefined;
    let sawSubagent = false;
    let workSince = Date.now();
    const usageMeta = (ev: any, extra: UsageMeta): UsageMeta => {
      const purpose = this.turnPurpose;
      const meta: UsageMeta = { ...(typeof ev?.uuid === 'string' && ev.uuid ? { id: ev.uuid } : {}), durationMs: Math.max(0, Date.now() - workSince), ...(ev?.is_error ? { error: true } : {}), ...(purpose ? { purpose } : {}), ...extra };
      workSince = Date.now(); sawSubagent = false;
      return meta;
    };
    /** The reason a Codex thread could not start (its spawn_error), for the failure line. */
    let startError: string | undefined;
    let timer: NodeJS.Timeout | null = null;
    let phase: 'working' | 'grace' | 'ceiling' = 'working';
    let sawResult = false;
    let failure: string | undefined;
    let settled = false;
    let resolve!: (v: { error?: string }) => void;
    const ended = new Promise<{ error?: string }>((r) => { resolve = r; });
    const ceilingMs = d.handoffCeilingMs ?? HANDOFF_RESULT_CEILING_MS;
    const clear = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const detach = () => {
      clear();
      m.off('event', onEvent);
      m.off('exit', onExit);
      m.off('failed', onFailed);
      m.off('permission', onPermission);
      m.off('resolved', onCleared);
      m.off('permission-cleared', onCleared);
      if (this.afterHandOff === onHandOff) this.afterHandOff = null;
      if (this.openQuestion?.id === id) this.setQuestion(null);
    };
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      detach();
      resolve({ error });
    };
    const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
    const waitForNextResult = () => {
      clear();
      this.handoffPending = false; // this wait now covers it
      phase = 'ceiling';
      timer = setTimeout(() => finish(`no reply to a message sent during the turn within ${Math.round(ceilingMs / 1000)} s`), ceilingMs);
    };
    const onHandOff = () => { if (phase !== 'working') waitForNextResult(); };
    const onEvent = (tid: string, ev: any) => {
      if (tid !== id || settled) return;
      try {
        const toolResult = ev?.type === 'user' && Array.isArray(ev.message?.content) && ev.message.content.some((b: any) => b?.type === 'tool_result');
        // Our own user-message echo is not progress: it must not cancel the grace or ceiling timer.
        const echo = ev?.type === 'user' && !toolResult;
        if (!echo) { clear(); phase = 'working'; }
        if (ev?.type === 'system' && ev?.subtype === 'init') this.mark('init');
        else if (!echo && ev?.type !== 'system') this.mark('firstOutput');
        if (codex && ev?.type === 'assistant' && ev.subtype === 'usage_delta') {
          // Sub-thread calls are billed too, so they count (parent_tool_use_id or not).
          const u = usageOf(ev.message?.usage);
          if (u) codexUsage = { input: codexUsage.input + u.input, cacheRead: codexUsage.cacheRead + u.cacheRead, cacheWrite: codexUsage.cacheWrite + u.cacheWrite, output: codexUsage.output + u.output };
          if (typeof ev.message?.model === 'string' && ev.message.model) codexModel = ev.message.model;
        }
        if (!codex && ev?.type === 'assistant') {
          if (ev.parent_tool_use_id != null) sawSubagent = true;
          else if (typeof ev.message?.model === 'string' && ev.message.model && ev.message.model !== SYNTHETIC_MODEL) claudeModel = ev.message.model;
        }
        if (ev?.type === 'system' && ev.subtype === 'spawn_error' && typeof ev.message === 'string') startError = ev.message;
        this.record(ev);
        if (ev?.parent_tool_use_id == null && (ev?.type === 'assistant' || toolResult)) this.handoffPending = false;
        // A sub-thread's `result` (parent_tool_use_id) is never this turn's end (final review N8).
        if (ev?.type === 'result' && ev?.parent_tool_use_id == null) {
          sawResult = true;
          failure = ev.is_error ? String(ev.result || ev.subtype || 'the turn failed') : undefined;
          if (codex) {
            d.onUsage?.({ ...codexUsage, harness: 'codex', ...(codexModel ? { model: codexModel } : {}) }, usageMeta(ev, {}));
            codexUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
          } else {
            const u = usageOf(ev.usage);
            // The usage of a Claude result is the main agent's: with a subagent in the turn it is partial.
            const fast = claudeReportedFast(ev);
            if (u) d.onUsage?.({ ...u, harness: 'claude' }, usageMeta(ev, { ...(claudeModel ? { model: claudeModel } : {}), ...(sawSubagent ? { partial: true } : {}), ...(fast !== null ? { fast } : {}) }));
          }
          if (this.handoffPending) waitForNextResult();
          else { phase = 'grace'; timer = setTimeout(() => finish(failure), d.graceMs ?? RESULT_GRACE_MS); }
        }
      } catch (err) {
        finish(`the turn could not record an event: ${message(err)}`);
      }
    };
    const onExit = (tid: string, code: number) => {
      if (tid !== id) return;
      if (phase === 'ceiling' || this.handoffPending) finish(`the turn process exited (code ${code}) before it answered a message sent during the turn`);
      else finish(sawResult ? failure : `the turn process exited (code ${code}) before it finished`);
    };
    const onFailed = (tid: string) => { if (tid === id && !sawResult) finish(startError ?? 'the turn process failed'); };
    const onPermission = (tid: string, p: PendingPermission) => {
      if (tid !== id || settled) return;
      // A server's question goes to the person, on its card (owner decision 2026-12-17: "Card is fine").
      if (p.question) {
        this.setQuestion({ id, requestId: p.requestId }, { requestId: p.requestId, toolName: p.toolName, input: p.input, question: p.question });
        return;
      }
      try {
        // Claude's auto mode wants a person for this call: its card, never an answer of the daemon's own. The turn
        // waits, so it alerts whatever started it (isQuiet).
        if (!codex && !p.questions && p.toolName !== 'AskUserQuestion') {
          this.turnAlerts = true;
          this.setQuestion({ id, requestId: p.requestId, tool: true }, { requestId: p.requestId, toolName: p.toolName, input: p.input });
          d.log({ kind: 'note', ref: APPROVAL_NOTE, text: approvalNote(p.toolName, p.input), project: this.turnProject });
          return;
        }
        m.answerPermission(id, p.requestId, { behavior: 'deny', message: 'Ask the user in your reply instead, then end your turn.' });
      } catch (err) {
        finish(`the turn could not answer a permission request: ${message(err)}`);
      }
    };
    m.on('event', onEvent);
    m.on('exit', onExit);
    m.on('failed', onFailed);
    // The card goes when the manager answered it by itself (no answer in time, the turn ended).
    const onCleared = (tid: string) => {
      if (tid !== id || !this.openQuestion || this.openQuestion.id !== id) return;
      if (m.getPending(id)?.requestId !== this.openQuestion.requestId) this.setQuestion(null);
    };
    m.on('permission', onPermission);
    m.on('resolved', onCleared);
    m.on('permission-cleared', onCleared);
    this.afterHandOff = onHandOff;
    return { ended, cancel: () => { if (!settled) { settled = true; detach(); } } };
  }

  /** Keep the last reply of this turn for `onTurnDone`: the first row of its pieces, and the whole text. */
  private noteReply(rows: EndlessMessage[], text: string): void {
    if (rows.length) this.lastReply = { i: rows[0].i, text };
  }

  private record(ev: any): void {
    const d = this.d;
    if (ev?.parent_tool_use_id != null) return; // a sub-agent's own steps stay out of the log
    const project = this.turnProject;
    if (ev?.type === 'system' && ev.subtype === 'permission_blocked' && ev.block) {
      d.log({ kind: 'note', ref: BLOCKED_NOTE, text: blockedNote(ev.block), project });
      return;
    }
    if (ev?.type === 'stream_event') {
      // Codex sends no whole assistant text: a reply is whole at its block's stop (codex-translate.ts, final_text).
      if (this.onCodex && ev.event?.type === 'content_block_stop' && typeof ev.event.final_text === 'string') {
        if (ev.event.final_text.trim()) this.noteReply(d.log({ kind: 'unii', text: ev.event.final_text, project }), ev.event.final_text);
        return;
      }
      const delta = ev.event?.type === 'content_block_delta' ? ev.event.delta : null;
      if (delta?.type === 'text_delta' && delta.text) d.emit({ type: 'endless:delta', kind: 'text', text: delta.text });
      if (delta?.type === 'thinking_delta' && delta.thinking) d.emit({ type: 'endless:delta', kind: 'thinking', text: delta.thinking });
      return;
    }
    if (ev?.type === 'assistant' && Array.isArray(ev.message?.content)) {
      // The CLI's own error notices (login expired, rate limit) come as assistant messages
      // from the model "<synthetic>". They are not Dispatch's words: the turn's failure
      // shows them, and the log stays clean for the summaries.
      if (ev.isApiErrorMessage || ev.message?.model === '<synthetic>') return;
      for (const b of ev.message.content) {
        if (b?.type === 'text' && String(b.text ?? '').trim()) this.noteReply(d.log({ kind: 'unii', text: b.text, project }), String(b.text));
        else if (b?.type === 'tool_use') d.log({ kind: 'tool', text: `${b.name} ${JSON.stringify(b.input ?? {})}`, project, ref: idOrNull(b.id) });
        // thinking blocks: streamed above, never logged
      }
      return;
    }
    if (ev?.type === 'user' && Array.isArray(ev.message?.content)) {
      for (const b of ev.message.content) {
        // The error flag rides along (owner 2026-11-28): a failed tool-server call has no text sign, only is_error.
        if (b?.type === 'tool_result') d.log({ kind: 'echo', text: clipToolOutput(toolResultText(b.content)), project, ref: idOrNull(b.tool_use_id), ...(b.is_error === true ? { isError: true } : {}) });
      }
    }
  }
}
