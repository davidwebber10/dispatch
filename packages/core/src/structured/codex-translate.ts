// packages/core/src/structured/codex-translate.ts
//
// The ONE place Codex `app-server` v2 JSON-RPC frames become the Claude-shaped event
// stream the ChatView + structured ws already consume (see useStructuredChat.ts). Keep
// ALL Codex⇄Claude mapping here so a protocol bump is a single-file fix — the manager
// (codex-manager.ts) is pure JSON-RPC plumbing and never inspects a Codex payload shape.
//
// Direction 1 (server → UI): `translate()` turns a Codex notification / ServerRequest into
//   an ordered list of TranslatedAction the manager enacts (push a Claude event to the ring,
//   emit 'session'/'busy'/'idle', or surface/auto-answer an approval).
// Direction 2 (UI → server): `buildApprovalResponse()` turns a Claude PermissionDecision back
//   into the Codex ReviewDecision-style response envelope the blocked ServerRequest awaits.
//
// Streaming: assistant text and reasoning are re-emitted as Anthropic `stream_event` frames
// (message_start / content_block_start|delta|stop) so the chat reveals tokens incrementally,
// exactly like the Claude structured path. An agentMessage's content_block_stop also carries the
// message's whole text (`final_text`), so a view that missed the deltas still shows the reply
// (see itemCompleted). Tool calls (command/file/mcp/…) are re-emitted as
// whole `assistant` tool_use + `user` tool_result pairs (the streaming reducer appends any
// tool it never saw start), and each turn ends with a synthetic `result` footer + 'idle'.

import { randomUUID } from 'node:crypto';
import { detectCodexLimit, type UsageLimit } from '../limits/detect.js';
import type { PendingPermission, PermissionDecision } from './manager.js';
import { looksLikeQuestion } from '../status/question.js';
import { refusedModelMessage } from '../providers/catalog.js';
import { formStructure, questionAnswer, questionTool, serverQuestion, stableJson, titleFits } from './elicitation.js';

/** The ServerRequest approval methods this layer understands (spec mapping table). An
 *  `mcpServer/elicitation/request` is Codex's own MCP tool-call approval, or a server's question to the
 *  person (structured/elicitation.ts); a question Dispatch cannot draw yields no action and the manager declines it. */
export type ApprovalMethod =
  | 'item/commandExecution/requestApproval'
  | 'item/fileChange/requestApproval'
  | 'item/permissions/requestApproval'
  | 'item/tool/requestUserInput'
  | 'mcpServer/elicitation/request';

export const APPROVAL_METHODS: ReadonlySet<string> = new Set<ApprovalMethod>([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
]);

/** A Codex JSON-RPC frame the translator accepts (notification OR server→client request). */
export interface CodexFrame {
  method: string;
  params?: any;
  /** Present ⇒ a server→client request (must be answered); absent ⇒ a notification. */
  id?: string | number;
}

/** An action the manager enacts. Everything the translator wants to happen is expressed here
 *  so the manager stays protocol-agnostic. */
export type TranslatedAction =
  | { kind: 'event'; event: unknown } // push to the ring + emit 'event'
  | { kind: 'session'; sessionId: string } // emit 'session' (persist as terminal.external_id)
  | { kind: 'busy' }
  | { kind: 'failed' } // emit 'busy' (a turn started)
  | { kind: 'usage-limit'; limit: UsageLimit } // a usage/rate limit ended the turn: a pause, not a failure
  | { kind: 'idle'; summary?: string } // emit 'idle' (turn boundary). `summary`, when present, is
  // the last completed agentMessage's own text — see CodexTranslator.lastAgentText — so the
  // manager/server can persist a REAL outcome line instead of walking the Claude-shaped event
  // ring (which on Codex holds either nothing or stale text backfilled from a prior resume).
  | {
      // Turn boundary: the closing agent prose reads as a question (see looksLikeQuestion).
      // ALWAYS inferred at this layer — the translator has no report_status/declared awareness
      // at all (that lives on CodexSession in codex-manager.ts); codex-manager applies the
      // declared-status precedence chain against this before deciding the final emission.
      kind: 'needs-help';
      ask: string;
      summary: string;
    }
  | {
      // A gated approval ServerRequest. The manager applies the escalate/auto-allow membrane:
      // surface it (set pending + emit 'permission') when supervised or `alwaysSurface`, else
      // auto-answer with `autoApprove`. Answering later runs through buildApprovalResponse.
      kind: 'approval';
      method: ApprovalMethod;
      requestId: string | number;
      pending: PendingPermission;
      alwaysSurface: boolean;
      autoApprove: unknown;
      /** A server's question: every open call it may be about (the manager's policy checks each one). */
      candidates?: FormCall[];
      /** Codex's own approval for exactly one running MCP call: the person's yes may answer that call's question. */
      exactItem?: boolean;
      /** Codex's own approval for an MCP call: the running calls it may be for (item ids). More than one: Dispatch cannot tell. */
      calls?: string[];
      /** The turn of those calls: an item ID can come back in a later turn as another call. */
      turn?: unknown;
      /** Codex's own approval for an MCP call: the one of those calls with the tool and the arguments that the policy judges. */
      judged?: string;
      /** A server's question about calls that its title or Codex's approvals do not tell apart: the tool is not known, the person answers, and no rule answers it or is saved. */
      askPerson?: boolean;
      form?: string;
    };

/** An open MCP call an approval form may be about. */
export interface FormCall { id: string; toolName: string; input: unknown }

/** Claude-shaped tool names for the Codex item variants (drives the tool card header). */
function toolNameForItem(item: any): string {
  switch (item?.type) {
    case 'commandExecution': return 'Shell';
    case 'fileChange': return 'ApplyPatch';
    case 'mcpToolCall': return `mcp:${item.server ?? '?'}/${item.tool ?? '?'}`;
    case 'dynamicToolCall': return String(item.tool ?? 'tool');
    case 'webSearch': return 'WebSearch';
    case 'imageGeneration': return 'ImageGeneration';
    default: return String(item?.type ?? 'tool');
  }
}

/** The tool_use `input` for an item — a readable summary the ToolCard renders. `file_path`
 *  is surfaced when known so the card shows a file chip (mirrors Claude's Read/Edit input). */
function toolInputForItem(item: any): Record<string, unknown> {
  switch (item?.type) {
    case 'commandExecution':
      return { command: item.command, cwd: item.cwd };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      const first = changes[0]?.path;
      return { ...(first ? { file_path: first } : {}), changes: changes.map((c: any) => ({ path: c.path, kind: c.kind?.type ?? c.kind, diff: c.diff })) };
    }
    case 'mcpToolCall': return { server: item.server, tool: item.tool, arguments: item.arguments };
    case 'dynamicToolCall': return { tool: item.tool, arguments: item.arguments };
    // Its query and action arrive only at item/completed (item/started has an empty query).
    case 'webSearch': return { query: item.query, ...(item.action != null ? { action: item.action } : {}) };
    case 'imageGeneration': return { ...(item.revisedPrompt != null ? { prompt: item.revisedPrompt } : {}), ...(item.inputImages != null ? { inputImages: item.inputImages } : {}) };
    default: {
      // The call's own fields, without what describes how it went (that is the result's).
      const { id, type, status, result, results, error, failure, durationMs, success, contentItems, agentsStates, aggregatedOutput, exitCode, processId, savedPath, ...rest } = item ?? {};
      return rest;
    }
  }
}

/** The tool_result body (stdout / applied-diff summary / mcp output) for a completed item. */
function toolOutputForItem(item: any): string {
  switch (item?.type) {
    case 'commandExecution':
      return typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : '';
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      return changes.map((c: any) => `${c.kind?.type ?? 'change'} ${c.path}\n${c.diff ?? ''}`).join('\n').trim() || 'Applied file change';
    }
    case 'mcpToolCall':
      if (item.error) return typeof item.error === 'string' ? item.error : JSON.stringify(item.error);
      return item.result != null ? JSON.stringify(item.result) : '';
    default:
      return '';
  }
}

/** Whether a completed item's status reads as a failure (drives tool_result.is_error). */
function itemIsError(item: any): boolean {
  const s = item?.status;
  if (typeof s === 'string') return /fail|declin|error|cancel/i.test(s);
  return item?.error != null || item?.success === false;
}

/** Item types handled as prose (streamed as stream_events) or synthesized elsewhere — NOT
 *  rendered as tool_use/tool_result pairs. */
const NON_TOOL_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'hookPrompt', 'plan', 'contextCompaction', 'enteredReviewMode', 'exitedReviewMode']);

/**
 * A Codex MCP approval that still waits for the person: the calls (item ids) it may be for, and their turn. Stale: its
 * turn or a call with one of its IDs started again, or its call ended. A frame that came twice looks the same as an ID
 * that came back, so what it waits for is not known. While an agent has one, no approval of that agent takes a call out
 * of the running ones, and Dispatch answers no question with yes: the policy may refuse it, else the person is asked.
 */
export type WaitingApproval = { calls: readonly string[]; turn?: unknown; stale?: boolean };

/** The calls (item ids) of this turn that each waiting approval may be for. An item ID can come back in a later turn as another call. */
const callsIn = (waiting: readonly WaitingApproval[], turn: unknown): string[][] => waiting.map((w) => (w.turn === turn ? [...w.calls] : []));

/** The calls (item ids) of this turn that surely wait: an approval that fits one call is for that call. */
const sureWaits = (waiting: readonly WaitingApproval[], turn: unknown): Set<string> => new Set(callsIn(waiting, turn).flatMap((calls) => (calls.length === 1 ? calls : [])));

/**
 * Stateful per-thread translator. One instance per Codex terminal (the streaming block
 * indexing is per-turn state, so it can't be a free function). The manager owns the
 * instance and feeds it every inbound frame for that thread.
 */
export class CodexTranslator {
  /** `thread`: the Dispatch thread this one translates for. */
  constructor(private readonly thread?: string) {}
  private messageStarted = false; // stream_event message_start emitted for the current turn
  private nextBlockIndex = 0; // next Anthropic content-block index within the current turn
  private msgBlock = new Map<string, number>(); // agentMessage itemId → content-block index
  private reasoningBlock = new Map<string, number>(); // reasoning "itemId:contentIndex" → block index
  private turnCount = 0; // monotonic — only used to keep block keys unique across turns
  /** Item details cached from item/started so an approval ServerRequest (whose params omit
   *  the command/diff) can still show what's being approved. Keyed by Codex itemId. */
  private itemDetails = new Map<string, any>();
  /** The turn each item started in: a Google form is about a call of its own turn only. */
  private itemTurn = new Map<string, unknown>();
  /** The turn that started last: a form whose turnId is null (the app-server could not tie it to a turn) is about this one. */
  private currentTurn: string | undefined;
  /** A turn runs now (turn/started until turn/completed): a Google form is about a call of the running turn only. */
  private turnOpen = false;
  private model: string | undefined;
  private usageActive = false;
  /** A usage limit already ended this turn; the failed `turn/completed` after it adds no failure. */
  private limitThisTurn = false;
  private usageTotal: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | null = null;
  private lastUsage: any = null; // most recent thread/tokenUsage/updated → result footer
  /**
   * The full prose of the most recently COMPLETED agentMessage item this turn — the ONLY
   * reliable source of "what did the agent just say" on Codex. A live turn's `assistant`
   * ring events carry only streamed deltas (see item/agentMessage/delta) or tool_use blocks,
   * never a whole text block the Claude-side `lastAssistantText` ring-walk would find; the
   * one place the full text ever lands is here, at item/completed. Written on every completed
   * agentMessage (so it always holds the CURRENT turn's latest, even across multiple agent
   * messages in one turn) and consumed + cleared at the turn boundary (turnCompleted) so it
   * can never leak into the next turn's heuristic.
   */
  private lastAgentText = '';
  /**
   * The full text of every completed agentMessage of the running turn, in order (reset at
   * turn/started), and of the last ENDED turn (set at turn/completed). An agent can write its
   * report, call a tool (report_status), and say a last short line: all of them are here, which
   * `lastAgentText` (the closing line only) cannot give. Read by lastTurnTexts.
   */
  private turnTexts: string[] = [];
  private endedTurnTexts: string[] = [];

  /** The complete agent texts of the last ended turn, oldest first (IStructuredManager.getTurnTexts). */
  lastTurnTexts(): string[] {
    return [...this.endedTurnTexts];
  }

  /** Emit a Claude `system/init` carrying the model, so the chat header shows it (parity with
   *  Claude's system/init). Called by the manager once thread/start|resume resolves. */
  init(model?: string): TranslatedAction[] {
    this.model = model;
    this.usageActive = false;
    this.usageTotal = null;
    return [{ kind: 'event', event: { type: 'system', subtype: 'init', model } }];
  }

  /** A model switch (CodexStructuredSessionManager.setModel): later usage frames carry the new
   *  id. Unlike init, the usage baseline is kept — the thread did not restart. */
  setModel(model: string): void { this.model = model; }

  /** The turn a request is about when it is the turn that runs now (a null turnId means that one), else undefined. */
  private liveTurn(turnId: unknown): string | undefined {
    const turn = turnId ?? this.currentTurn;
    return this.turnOpen && turn === this.currentTurn ? this.currentTurn : undefined;
  }

  /**
   * Translate one inbound Codex frame into Claude-shaped actions. Unknown/noise frames → [].
   * `waiting`: the `calls` of each Codex approval of this agent that still waits for the person. An approval with one
   * call is for that call: it has not run, so a server's question is never about it. With more, any of them may wait.
   */
  translate(frame: CodexFrame, waiting: readonly WaitingApproval[] = []): TranslatedAction[] {
    if (frame.id !== undefined && APPROVAL_METHODS.has(frame.method)) {
      return this.approval(frame.method as ApprovalMethod, frame.id, frame.params ?? {}, waiting);
    }
    switch (frame.method) {
      case 'thread/started': return this.threadStarted(frame.params);
      case 'turn/started':
        if (typeof frame.params?.turn?.id === 'string') this.currentTurn = frame.params.turn.id;
        this.turnOpen = true;
        return this.turnStarted();
      case 'turn/completed':
        this.turnOpen = false;
        return this.turnCompleted(frame.params);
      case 'item/agentMessage/delta': return this.agentDelta(frame.params);
      case 'item/reasoning/textDelta': return this.reasoningDelta(frame.params, `${frame.params?.itemId}:c${frame.params?.contentIndex ?? 0}`);
      case 'item/reasoning/summaryTextDelta': return this.reasoningDelta(frame.params, `${frame.params?.itemId}:s${frame.params?.summaryIndex ?? 0}`);
      case 'item/started':
        if (typeof frame.params?.item?.id === 'string') this.itemTurn.set(frame.params.item.id, frame.params?.turnId);
        return this.itemStarted(frame.params?.item);
      case 'item/completed': return this.itemCompleted(frame.params?.item);
      case 'item/fileChange/patchUpdated': return this.patchUpdated(frame.params);
      case 'thread/tokenUsage/updated': return this.tokenUsage(frame.params);
      case 'error': return this.errorNotif(frame.params);
      default: return []; // account/*, mcpServer/*, skills/*, thread/status, turn/diff, … — ignored
    }
  }

  // --- server → UI -------------------------------------------------------------------------

  private threadStarted(params: any): TranslatedAction[] {
    const id = params?.thread?.id;
    return typeof id === 'string' && id ? [{ kind: 'session', sessionId: id }] : [];
  }

  private turnStarted(): TranslatedAction[] {
    this.usageActive = true;
    this.lastUsage = null;
    // Reset per-turn streaming bookkeeping. message_start is emitted lazily at the first
    // streamed prose block (a tool-only turn needs none).
    this.messageStarted = false;
    this.nextBlockIndex = 0;
    this.msgBlock.clear();
    this.reasoningBlock.clear();
    this.turnTexts = [];
    this.limitThisTurn = false;
    return [{ kind: 'busy' }];
  }

  private turnCompleted(params: any): TranslatedAction[] {
    this.usageActive = false;
    const turn = params?.turn ?? {};
    const usage = this.lastUsage?.last ?? this.lastUsage?.total;
    const result: Record<string, unknown> = {
      type: 'result',
      subtype: 'codex_turn',
      is_error: turn.status === 'failed',
      duration_ms: typeof turn.durationMs === 'number' ? turn.durationMs : undefined,
      usage: usage ? { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } : undefined,
    };
    // Read the closing text ONCE, then clear it — a value leaking into the next turn would
    // let a stale question fire the heuristic again (or a stale non-question mask a real one).
    // Mirrors the Claude manager's `result` handler clearing session.declared/lastToolUse.
    const text = this.lastAgentText;
    this.lastAgentText = '';
    this.endedTurnTexts = this.turnTexts;
    this.turnTexts = [];
    // Always carry `summary`, even when text is '' (no completed agentMessage this turn — a
    // failed turn, an interrupt before any prose, a tool-only turn): its PRESENCE, not its
    // truthiness, is what tells server.ts's listener "Codex answered for this turn" (possibly
    // with nothing) vs. "no summary at all" (the Claude path, which never sets this field).
    // See the server.ts listener's comment for the fallback this distinction guards against.
    const limited = this.limitThisTurn && turn.status === 'failed';
    this.limitThisTurn = false;
    const boundary: TranslatedAction | null = limited ? null : turn.status === 'failed' ? { kind: 'failed' } : looksLikeQuestion(text)
      ? { kind: 'needs-help', ask: text, summary: text }
      : { kind: 'idle', summary: text };
    return boundary ? [{ kind: 'event', event: result }, boundary] : [{ kind: 'event', event: result }];
  }

  /** Emit message_start once per turn (bumps the reducer's turn counter → fresh block keys). */
  private ensureMessageStart(out: TranslatedAction[]): void {
    if (this.messageStarted) return;
    this.messageStarted = true;
    this.turnCount += 1;
    out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'message_start' } } });
  }

  private agentDelta(params: any): TranslatedAction[] {
    const itemId = params?.itemId;
    const delta = params?.delta;
    if (typeof itemId !== 'string' || typeof delta !== 'string') return [];
    const out: TranslatedAction[] = [];
    this.ensureMessageStart(out);
    let index = this.msgBlock.get(itemId);
    if (index === undefined) {
      index = this.nextBlockIndex++;
      this.msgBlock.set(itemId, index);
      out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'text', text: '' } } } });
    }
    out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'text_delta', text: delta } } } });
    return out;
  }

  private reasoningDelta(params: any, key: string): TranslatedAction[] {
    const delta = params?.delta;
    if (typeof delta !== 'string') return [];
    const out: TranslatedAction[] = [];
    this.ensureMessageStart(out);
    let index = this.reasoningBlock.get(key);
    if (index === undefined) {
      index = this.nextBlockIndex++;
      this.reasoningBlock.set(key, index);
      out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } } } });
    }
    out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: delta } } } });
    return out;
  }

  private itemStarted(item: any): TranslatedAction[] {
    if (!item || typeof item.id !== 'string') return [];
    this.itemDetails.set(item.id, item); // remembered for a later approval ServerRequest
    if (NON_TOOL_ITEMS.has(item.type)) return []; // prose/echo handled via deltas / synthetic echo
    // A tool call: emit a whole `assistant` tool_use block. The streaming reducer appends any
    // tool whose id it hasn't seen (see useStructuredChat's whole-`assistant` handler).
    return [{
      kind: 'event',
      event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: toolNameForItem(item), input: toolInputForItem(item) }] } },
    }];
  }

  /** A fileChange's change list can change after item/started (codex-cli 0.156+). Keep the
   *  cached item's `changes` current, because a later approval checks the coordinator policy
   *  against exactly this cache — a stale list could omit a path the patch now writes. Renders
   *  nothing (the tool_use block from item/started already shows the call). */
  private patchUpdated(params: any): TranslatedAction[] {
    const itemId = params?.itemId;
    if (typeof itemId !== 'string' || !Array.isArray(params?.changes)) return [];
    const cached = this.itemDetails.get(itemId);
    this.itemDetails.set(itemId, { ...(cached ?? { type: 'fileChange', id: itemId }), changes: params.changes });
    return [];
  }

  private itemCompleted(item: any): TranslatedAction[] {
    // Stash the closing prose BEFORE the id guard below — it's read at the turn boundary
    // regardless of whether this item is otherwise well-formed enough to render.
    if (item?.type === 'agentMessage' && typeof item.text === 'string') {
      this.lastAgentText = item.text;
      if (item.text.trim()) this.turnTexts.push(item.text);
    }
    if (!item || typeof item.id !== 'string') return [];
    if (item.type === 'agentMessage') {
      // Close the text block and carry the WHOLE text on the stop (`final_text`, 2026-10-12). The
      // ring holds deltas only, so a view that missed them (its socket reconnected, or the reader
      // came back to the thread mid-reply) had no way to get this message until a reload. The
      // reducer uses it to fill or add the bubble. Not a whole `assistant` text event: the streaming
      // reducer ignores those, and the Claude ring walk (turnTextsFromEvents) must keep finding none.
      const text = typeof item.text === 'string' ? item.text : '';
      let index = this.msgBlock.get(item.id);
      const out: TranslatedAction[] = [];
      if (index === undefined) {
        // A message that never streamed (no delta reached us): the stop alone, on a fresh index.
        // No start or delta — the reducer's no-block path adds it, after checking that the turn does
        // not already show it (a REST page can hold a message that completed before the page).
        if (!text.trim()) return [];
        this.ensureMessageStart(out);
        index = this.nextBlockIndex++;
        this.msgBlock.set(item.id, index);
      }
      out.push({ kind: 'event', event: { type: 'stream_event', event: { type: 'content_block_stop', index, final_text: text } } });
      return out;
    }
    if (NON_TOOL_ITEMS.has(item.type)) return [];
    const started = this.itemDetails.get(item.id);
    this.itemDetails.set(item.id, item);
    const out: TranslatedAction[] = [];
    // Some items carry their details only at completion (webSearch: the query and the action; a
    // fileChange's final change list): the tool_use sent at item/started showed an empty or older input.
    // Send the call again, whole, with the same id: a view and the journal replace the input by id.
    const input = toolInputForItem(item);
    if (!started || JSON.stringify(toolInputForItem(started)) !== JSON.stringify(input)) {
      out.push({ kind: 'event', event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: item.id, name: toolNameForItem(item), input }] } } });
    }
    // Tool finished → emit the tool_result the reducer pairs with the tool_use above by id.
    out.push({
      kind: 'event',
      event: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: item.id, content: toolOutputForItem(item), is_error: itemIsError(item) }] } },
    });
    return out;
  }

  private tokenUsage(params: any): TranslatedAction[] {
    const tu = params?.tokenUsage;
    if (!tu) return [];
    this.lastUsage = tu;
    const last = tu.last ?? tu.total;
    if (!last) return [];
    // Upstream TokenUsageInfo::append_last_usage adds each response to total;
    // last is only the most recent response and may be repeated in notifications.
    // Keep the context gauge separate from additive billable usage.
    const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
    const read = (u: any) => ({ inputTokens: count(u.inputTokens), cachedInputTokens: count(u.cachedInputTokens), outputTokens: count(u.outputTokens) });
    const total = tu.total ? read(tu.total) : null;
    const prior = this.usageTotal;
    if (total) this.usageTotal = total;
    let delta = null;
    if (this.usageActive && total) {
      // With no observed baseline, count only the explicitly reported last call,
      // never the resumed thread's entire history. A reset seeds a new baseline.
      if (!prior) delta = tu.last ? read(tu.last) : null;
      else if (total.inputTokens >= prior.inputTokens && total.cachedInputTokens >= prior.cachedInputTokens && total.outputTokens >= prior.outputTokens) {
        delta = {
          inputTokens: total.inputTokens - prior.inputTokens,
          cachedInputTokens: total.cachedInputTokens - prior.cachedInputTokens,
          outputTokens: total.outputTokens - prior.outputTokens,
        };
      }
    }
    const frame = (u: ReturnType<typeof read>, subtype: string): TranslatedAction => ({
      kind: 'event', event: { type: 'assistant', subtype, message: {
        role: 'assistant', model: this.model, content: [], usage: {
          input_tokens: Math.max(0, u.inputTokens - u.cachedInputTokens),
          cache_read_input_tokens: u.cachedInputTokens,
          output_tokens: u.outputTokens,
        },
      } },
    });
    const out: TranslatedAction[] = [];
    if (delta && (delta.inputTokens || delta.cachedInputTokens || delta.outputTokens)) {
      const display = frame(delta, 'usage_delta') as any;
      display.event.telemetry = { displayOnly: true };
      out.push(display);
    }
    // Last so the chat context bar displays the current call, not a billing delta.
    const gauge = frame(read(last), 'context_fill') as any;
    if (total) gauge.event.telemetry = {
      sessionId: params.threadId,
      turnId: params.turnId,
      counter: { key: 'codex-tokens', baselineOnly: !this.usageActive, totals: {
        input: Math.max(0, total.inputTokens - total.cachedInputTokens),
        output: total.outputTokens, cacheRead: total.cachedInputTokens, cacheCreate: 0,
      } },
    };
    out.push(gauge);
    return out;
  }

  private errorNotif(params: any): TranslatedAction[] {
    const err = params?.error ?? params;
    const raw = typeof err?.message === 'string' ? err.message : (typeof params === 'string' ? params : 'Codex error');
    // A model the account cannot use: Codex labels it (codexErrorInfo `modelNotFound`, seen live on codex-cli
    // 0.167.2 with a ChatGPT sign-in). Said in plain words with what to do; Codex's own words stay in `detail`.
    const notFound = err?.codexErrorInfo === 'modelNotFound';
    const named = notFound ? (/'([^']{1,120})' model/.exec(raw)?.[1] ?? this.model) : undefined;
    const message = notFound && named ? refusedModelMessage(named) : raw;
    const event = { kind: 'event' as const, event: { type: 'result', subtype: 'error', is_error: true, result: message, ...(message !== raw ? { detail: raw } : {}) } };
    const limit = params?.willRetry === true ? null : detectCodexLimit({ message: raw, codexErrorInfo: err?.codexErrorInfo }, Date.now());
    if (limit) {
      this.limitThisTurn = true;
      return [event, { kind: 'usage-limit', limit }];
    }
    return [event, { kind: 'failed' }];
  }

  private approval(method: ApprovalMethod, requestId: string | number, params: any, waiting: readonly WaitingApproval[]): TranslatedAction[] {
    const itemId = typeof params?.itemId === 'string' ? params.itemId : String(requestId);
    const cached = this.itemDetails.get(itemId);
    let pending: PendingPermission;
    let alwaysSurface = false;
    let autoApprove: unknown;
    switch (method) {
      case 'item/commandExecution/requestApproval':
        pending = { requestId: itemId, toolName: 'Shell', toolUseId: itemId, input: { command: params.command ?? cached?.command, cwd: params.cwd ?? cached?.cwd, reason: params.reason ?? undefined } };
        autoApprove = { decision: 'accept' };
        break;
      case 'item/fileChange/requestApproval': {
        const changes = Array.isArray(cached?.changes) ? cached.changes : [];
        const first = changes[0]?.path;
        pending = { requestId: itemId, toolName: 'ApplyPatch', toolUseId: itemId, input: { ...(first ? { file_path: first } : {}), reason: params.reason ?? undefined, changes: changes.map((c: any) => ({ path: c.path, dest: c.kind?.move_path ?? c.kind?.dest ?? c.move_path ?? undefined, kind: c.kind?.type ?? c.kind, diff: c.diff })) } };
        autoApprove = { decision: 'accept' };
        break;
      }
      case 'item/permissions/requestApproval':
        pending = { requestId: itemId, toolName: 'Permissions', toolUseId: itemId, input: { reason: params.reason ?? undefined, permissions: params.permissions, cwd: params.cwd } };
        autoApprove = { permissions: params.permissions ?? {}, scope: 'turn' };
        break;
      case 'mcpServer/elicitation/request': {
        // Under approvalPolicy 'on-request', Codex gates EVERY MCP tool call behind this request,
        // tagged `_meta.codex_approval_kind: 'mcp_tool_call'` (live-verified, codex-cli 0.156.1).
        // Treat it like any other tool approval so the membrane decides — an unanswered/errored
        // request is "user rejected MCP tool call", which cut a Codex coordinator off from
        // spawn_agent entirely. Any OTHER elicitation is a real form asking for data that
        // Dispatch cannot fill in: no action, so the manager refuses it as before.
        if (params?._meta?.codex_approval_kind !== 'mcp_tool_call') {
          // A server's question to the person, from any server (structured/elicitation.ts): always a card. It may
          // be about the open calls of that server in the turn that runs now (an interrupted call stays "inProgress"
          // forever). turnId is `string | null` (codex-cli 0.172 schema): null means the turn that runs now.
          const server = typeof params?.serverName === 'string' ? params.serverName : '';
          const turn = this.liveTurn(params.turnId);
          const running = turn == null ? [] : [...this.itemDetails.values()]
            .filter((it: any) => it?.type === 'mcpToolCall' && it.status === 'inProgress' && typeof it.tool === 'string' && typeof it.id === 'string' && this.itemTurn.get(it.id) === turn);
          const open = running.filter((it: any) => server && it.server === server);
          const stale = waiting.some((w) => w.stale);
          const sure = stale ? new Set<string>() : sureWaits(waiting, turn);
          const may = open.filter((it: any) => !sure.has(it.id));
          const unclear = new Set(callsIn(waiting, turn).flat());
          const prefix = `mcp__${server}__`;
          const names = (items: any[]) => items.map((it: any) => `${prefix}${it.tool}`);
          const toolOf = (items: any[]) => questionTool(params, prefix, names(items));
          // Which of the unclear calls wait is not known. The tool is known only when it is the same with all of them and
          // with none: then it is the same for any of them. (Calls of one tool need no check, one of them asks.)
          const named = toolOf(may);
          const fitsOther = new Set([named, ...titleFits(params, prefix, names(may))].filter(Boolean)).size > 1;
          const tool = fitsOther ? null : new Set(may.map((it: any) => it.tool)).size === 1 || toolOf(may.filter((it: any) => !unclear.has(it.id))) === named ? named : null;
          const built = server ? serverQuestion(params, server, tool) : null;
          if (!built) return [];
          // An approval that fits no running call of this turn (one of an older turn, or of a call Dispatch did not see)
          // may still be for one of them, or for the call that had its ID before. Nothing tells which, so as with a stale
          // one the person is asked. The policy still checks the same calls.
          const live = new Set(running.map((it: any) => it.id));
          const untied = waiting.some((w) => w.turn !== turn || !w.calls.some((id) => live.has(id)));
          const askPerson = stale || untied || fitsOther || (!tool && may.some((it: any) => unclear.has(it.id)));
          const calls: FormCall[] = may.filter((it: any) => !tool || it.tool === tool).map((it: any) => ({ id: it.id as string, toolName: `${prefix}${it.tool}`, input: it.arguments ?? {} }));
          const one = calls.length === 1 ? calls[0] : null;
          // The card's own ID, never the request's: a new app-server after a crash counts its requests from 1 again.
          pending = {
            requestId: `form:${randomUUID()}`, toolName: tool ? `${prefix}${tool}` : `${prefix}*`,
            input: one ? one.input : calls.length ? { calls: calls.map((c) => ({ tool: c.toolName, input: c.input })) } : {},
            question: built.question, overlap: true,
            ...(built.approval ? { elicitation: built.approval } : {}),
            ...(one ? { toolUseId: one.id } : {}),
          };
          autoApprove = { ...questionAnswer(built.question, built.approval, true, {}), _meta: null };
          return [{ kind: 'approval', method, requestId, pending, alwaysSurface: true, autoApprove, candidates: calls, turn, ...(askPerson ? { askPerson } : {}), form: formStructure(params) }];
        }
        const server = typeof params.serverName === 'string' ? params.serverName : 'unknown';
        // The request names no item; Codex's own message names the tool ('run tool "update_doc"'). Pair it
        // with the newest in-progress mcpToolCall of this server (item/started arrives first): of that tool,
        // with the same arguments when one has them. No call of that tool: the newest of the server, as before.
        const msgTool = typeof params.message === 'string' ? params.message.match(/run tool "([^"]+)"/)?.[1] : undefined;
        const args = stableJson(params._meta.tool_params ?? {});
        // A call of an ended turn (an interrupted call stays "inProgress") is never paired while a turn runs.
        // A message that names a tool no running call has gets no item: the card and the policy see that
        // tool, never another call's.
        const live = this.liveTurn(params.turnId);
        const ofServer = [...this.itemDetails.values()].reverse()
          .filter((it: any) => it?.type === 'mcpToolCall' && it.server === server && it.status === 'inProgress' && (live == null || this.itemTurn.get(it.id) === live));
        const pool = msgTool ? ofServer.filter((it: any) => it.tool === msgTool) : ofServer;
        const exact = pool.filter((it: any) => stableJson(it.arguments ?? {}) === args);
        const item = exact[0] ?? pool[0];
        const tool = typeof item?.tool === 'string' ? item.tool : msgTool ?? 'unknown';
        // Arguments that are missing tell nothing: every call of the pool fits. A late approval of another turn is for
        // no call of the turn that runs.
        const fits = (params._meta.tool_params != null && exact.length ? exact : pool).map((it: any) => it.id as string)
          .filter((id) => params.turnId == null || this.itemTurn.get(id) === params.turnId);
        // Two identical calls can run together, and each may ask first. A call that surely waits on an approval of its
        // own is not this one; with more than one left, Dispatch cannot tell. The card then has an id of its own and
        // names no call: the end of the other call would take it away while Codex still waits. While a stale approval
        // waits, no call is surely taken, so each one that fits is kept; a call that has a card already gets no second one.
        const callsTurn = params.turnId ?? this.currentTurn;
        const sure = sureWaits(waiting, callsTurn);
        const left = waiting.some((w) => w.stale) ? fits : fits.filter((id) => !sure.has(id));
        const one = left.length === 1 && !sure.has(left[0]);
        // The card answers this request: an ID of its own, never the call's (a call of a later turn can have it too) and
        // never the request's (a new app-server after a crash counts its requests from 1 again).
        const own = `mcp-approval-${randomUUID()}`;
        const id = one ? left[0] : own;
        // The newest one that fits waits on another approval: keep them all, so that none of them is sure.
        const calls = !left.length || left.includes(item?.id) ? left : fits;
        pending = { requestId: own, toolName: `mcp__${server}__${tool}`, ...(one || !item ? { toolUseId: id } : {}), input: params._meta.tool_params ?? item?.arguments ?? {} };
        const input = stableJson(pending.input);
        const judged = left.find((id) => { const it: any = this.itemDetails.get(id); return it.tool === tool && stableJson(it.arguments ?? {}) === input; });
        autoApprove = { action: 'accept', content: {}, _meta: null };
        // The person's yes to this approval may also answer the call's server question later, but only when the
        // request names exactly one running call (same server, tool, turn and arguments) and that call is the item.
        let exactItem = false;
        if (item) {
          const turn = this.liveTurn(params.turnId);
          const same = turn == null ? [] : [...this.itemDetails.values()].filter((it: any) => it?.type === 'mcpToolCall' && it.server === server && it.tool === tool && it.status === 'inProgress'
            && this.itemTurn.get(it.id) === turn && stableJson(it.arguments ?? {}) === args);
          exactItem = same.length === 1 && same[0].id === pending.toolUseId;
        }
        return [{ kind: 'approval', method, requestId, pending, alwaysSurface, autoApprove, calls, turn: callsTurn, ...(judged ? { judged } : {}), ...(exactItem ? { exactItem } : {}) }];
      }
      case 'item/tool/requestUserInput': {
        // The AskUserQuestion analogue — ALWAYS surfaces (can't be auto-answered; needs a real
        // choice). Questions are Claude-shaped (header/question/options) with the Codex option
        // `id` stashed so buildApprovalResponse can map the chosen text back to a Codex id.
        const questions = (Array.isArray(params.questions) ? params.questions : []).map((q: any) => ({
          id: q.id,
          header: q.header,
          question: q.question,
          options: Array.isArray(q.options) ? q.options.map((o: any) => (typeof o === 'string' ? o : o.label)) : undefined,
        }));
        pending = { requestId: itemId, toolName: 'AskUserQuestion', toolUseId: itemId, input: { questions }, questions };
        alwaysSurface = true;
        autoApprove = { answers: {} };
        break;
      }
    }
    return [{ kind: 'approval', method, requestId, pending, alwaysSurface, autoApprove }];
  }
}

/**
 * Direction 2: turn a Claude PermissionDecision (the shape the service/UI produce) back into
 * the Codex response envelope the blocked ServerRequest awaits. Kept here so BOTH directions
 * of the mapping live in one file. `pending` carries the surfaced questions (with stashed
 * Codex option ids) for the requestUserInput answer mapping.
 */
export function buildApprovalResponse(method: ApprovalMethod, decision: PermissionDecision, pending: PendingPermission | null): unknown {
  const allow = decision.behavior === 'allow';
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return { decision: allow ? 'accept' : 'decline' };
    case 'item/fileChange/requestApproval':
      return { decision: allow ? 'accept' : 'decline' };
    case 'mcpServer/elicitation/request':
      // A server's question: its own answer (structured/elicitation.ts), never an "always" value. A form with
      // wrong values gets null: the manager does not answer, the card stays.
      if (pending?.question) {
        const answer = questionAnswer(pending.question, pending.elicitation, allow, allow && decision.behavior === 'allow' ? decision.content : undefined);
        return answer ? { ...answer, _meta: null } : null;
      }
      // Codex's own MCP tool-call approval.
      return allow ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null };
    case 'item/permissions/requestApproval':
      // No "decline" variant exists — denial grants an empty profile (nothing extra).
      return allow ? { permissions: (pending?.input as any)?.permissions ?? {}, scope: 'turn' } : { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput': {
      if (!allow) return { answers: {} };
      const answersByText = (decision.updatedInput as any)?.answers ?? {};
      const questions = Array.isArray(pending?.questions) ? pending!.questions : [];
      const out: Record<string, { answers: string[] }> = {};
      for (const q of questions as any[]) {
        const value = answersByText[q?.question];
        if (q?.id && typeof value === 'string' && value) out[q.id] = { answers: [value] };
      }
      return { answers: out };
    }
  }
}
