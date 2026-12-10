// packages/core/src/structured/agy-translate.ts
//
// Translates the stream-json lines of the Antigravity CLI into the Claude-shaped events that the
// chat consumes (the same job as codex-translate.ts and grok-translate.ts).
//
// The lines, as documented (https://antigravity.google/docs/cli/headless/):
//
//   {"event":"init","conversation_id":"…","init":{"cwd":"…","tools":[…],"permission_mode":"…"}}
//   {"event":"step_update","step_update":{"conversation_id":"…","step_index":2,"state":"ACTIVE"|"DONE",
//     "step_type":"user_input"|"agent_response"|"tool"|"checkpoint","text_delta":"…",
//     "tool_info":{"name":"…","parameters":{…},"output":"…","error":{"type":"…","message":"…"}},
//     "usage":{…}}}
//   {"event":"result","result":{"conversation_id":"…","status":"SUCCESS"|"ERROR"|…,"response":"…",
//     "error":"…","num_turns":1,"usage":{…}}}
//
// A DONE step carries only the LAST text fragment, so every fragment is appended.
//
// `result.usage` is CUMULATIVE over the process, so each turn bills the difference. In the
// documented example total_tokens = input_tokens + output_tokens, so the cache tokens are part of
// input_tokens and the thinking tokens are part of output_tokens.
//
// One translator lives for one `agy` process.

import { randomUUID } from 'node:crypto';
import { looksLikeQuestion } from '../status/question.js';
import type { SettleAction } from './shared/settle-turn.js';

export type AgyAction =
  | { kind: 'event'; event: unknown }
  | { kind: 'session'; sessionId: string }
  | { kind: 'turn-end'; settle: SettleAction | { kind: 'failed' } };

interface Usage { input: number; output: number; cacheRead: number }
const NO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0 };

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

function usageOf(raw: any): Usage | null { // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
  if (!raw || typeof raw !== 'object') return null;
  return { input: num(raw.input_tokens), output: num(raw.output_tokens), cacheRead: num(raw.cache_read_tokens) };
}

const event = (e: unknown): AgyAction => ({ kind: 'event', event: e });

export class AgyTranslator {
  private readonly idPrefix = `agy-${randomUUID().slice(0, 8)}`;
  private messageStarted = false;
  private nextBlockIndex = 0;
  private openBlock: number | null = null;
  private textAcc = '';
  private lastText = '';
  private turnTexts: string[] = [];
  private endedTurnTexts: string[] = [];
  /** step_index values whose tool_use and tool_result went out. */
  private toolStarted = new Set<number>();
  private toolEnded = new Set<number>();
  /** The cumulative usage at the last turn end. */
  private billed: Usage = NO_USAGE;
  private results = 0;
  /** The usage of the last model response step: how full the context is. */
  private contextUsage: Usage | null = null;

  /** `resumed`: the process continues an earlier conversation. */
  constructor(private model?: string, private readonly resumed = false) {}

  lastTurnTexts(): string[] { return [...this.endedTurnTexts]; }

  translate(line: unknown): AgyAction[] {
    const frame = line as any; // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
    if (!frame || typeof frame !== 'object') return [];
    if (frame.event === 'init') return this.init(frame);
    if (frame.event === 'step_update') return this.step(frame.step_update ?? {});
    if (frame.event === 'result') return this.result(frame.result ?? {});
    return [];
  }

  private init(frame: any): AgyAction[] { // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
    const out: AgyAction[] = [];
    if (typeof frame.conversation_id === 'string' && frame.conversation_id) out.push({ kind: 'session', sessionId: frame.conversation_id });
    if (typeof frame.init?.model === 'string' && frame.init.model) this.model = frame.init.model;
    out.push(event({ type: 'system', subtype: 'init', ...(this.model ? { model: this.model } : {}) }));
    return out;
  }

  private step(step: any): AgyAction[] { // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
    const out: AgyAction[] = [];
    if (typeof step.conversation_id === 'string' && step.conversation_id) out.push({ kind: 'session', sessionId: step.conversation_id });
    const done = step.state !== 'ACTIVE';
    if (step.step_type === 'agent_response') {
      if (typeof step.text_delta === 'string' && step.text_delta) this.text(step.text_delta, out);
      if (done) {
        this.closeBlock(out);
        this.contextUsage = usageOf(step.usage) ?? this.contextUsage;
      }
    } else if (step.step_type === 'tool') {
      this.tool(step, done, out);
    }
    return out; // user_input is echoed by the manager; checkpoint has nothing to show
  }

  private text(text: string, out: AgyAction[]): void {
    if (!this.messageStarted) {
      this.messageStarted = true;
      out.push(event({ type: 'stream_event', event: { type: 'message_start' } }));
    }
    if (this.openBlock === null) {
      this.openBlock = this.nextBlockIndex++;
      out.push(event({ type: 'stream_event', event: { type: 'content_block_start', index: this.openBlock, content_block: { type: 'text', text: '' } } }));
    }
    out.push(event({ type: 'stream_event', event: { type: 'content_block_delta', index: this.openBlock, delta: { type: 'text_delta', text } } }));
    this.textAcc += text;
  }

  private closeBlock(out: AgyAction[]): void {
    if (this.openBlock === null) return;
    out.push(event({ type: 'stream_event', event: { type: 'content_block_stop', index: this.openBlock } }));
    if (this.textAcc.trim()) {
      this.lastText = this.textAcc;
      this.turnTexts.push(this.textAcc);
    }
    this.textAcc = '';
    this.openBlock = null;
  }

  private tool(step: any, done: boolean, out: AgyAction[]): void { // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
    const index: number = typeof step.step_index === 'number' ? step.step_index : -1;
    const info = step.tool_info ?? {};
    const id = `${this.idPrefix}-${index}`;
    this.closeBlock(out); // a tool call ends the prose; later prose starts a new block
    // An ACTIVE step may not have its parameters yet: wait for them, or for the end of the step.
    if (!this.toolStarted.has(index) && (done || info.parameters)) {
      this.toolStarted.add(index);
      out.push(event({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: String(info.name ?? step.tool_name ?? 'tool'), input: info.parameters ?? {} }] } }));
    }
    if (!done || this.toolEnded.has(index)) return;
    this.toolEnded.add(index);
    const error = info.error;
    const content = error ? String(error.message ?? error.type ?? 'The tool failed') : typeof info.output === 'string' ? info.output : info.output === undefined ? '' : JSON.stringify(info.output);
    out.push(event({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: !!error }] } }));
  }

  private result(result: any): AgyAction[] { // eslint-disable-line @typescript-eslint/no-explicit-any -- a wire payload
    const out: AgyAction[] = [];
    if (typeof result.conversation_id === 'string' && result.conversation_id) out.push({ kind: 'session', sessionId: result.conversation_id });
    const isError = result.status === 'ERROR' || result.status === 'INVALID';
    // No text was streamed this turn, but the result has the answer: show it.
    if (!isError && !this.turnTexts.length && this.openBlock === null && typeof result.response === 'string' && result.response.trim()) {
      this.text(result.response, out);
    }
    this.closeBlock(out);
    this.results += 1;
    const total = usageOf(result.usage);
    let turn: Usage | null = null;
    if (total) {
      // The first result of a resumed process can include the earlier turns (the documents do not
      // say). num_turns above 1 shows that it does: record the baseline and bill nothing.
      const includesHistory = this.resumed && this.results === 1 && num(result.num_turns) > 1;
      if (!includesHistory) {
        const less = (now: number, before: number) => (now >= before ? now - before : now);
        turn = { input: less(total.input, this.billed.input), output: less(total.output, this.billed.output), cacheRead: less(total.cacheRead, this.billed.cacheRead) };
      }
      this.billed = total;
    }
    const model = this.model ? { model: this.model } : {};
    if (turn && (turn.input || turn.output)) {
      // `telemetry.eventId` names this bill in the usage ledger (analytics/normalize.ts): the turn is
      // booked as reported, and the same frame seen again is the same fact. Without an id every
      // Antigravity turn was booked as partial, and a frame seen twice was booked twice.
      out.push(event({
        type: 'assistant',
        message: { role: 'assistant', ...model, content: [], usage: { input_tokens: Math.max(0, turn.input - turn.cacheRead), cache_read_input_tokens: turn.cacheRead, output_tokens: turn.output } },
        telemetry: { eventId: `${this.idPrefix}-result-${this.results}`, ...(typeof result.conversation_id === 'string' && result.conversation_id ? { sessionId: result.conversation_id } : {}) },
      }));
    }
    // After the bill, so the context bar keeps the size of the LAST model call. The
    // `context_fill` tag keeps analytics from counting it (analytics/frames.ts).
    if (this.contextUsage?.input) {
      out.push(event({
        type: 'assistant', subtype: 'context_fill',
        message: { role: 'assistant', ...model, content: [], usage: { input_tokens: this.contextUsage.input, output_tokens: 0 } },
      }));
    }
    const errorText = isError ? String(result.error || result.response || `Antigravity reported ${result.status}`) : '';
    out.push(event({
      type: 'result', subtype: 'agy_turn', is_error: isError,
      ...(errorText ? { result: errorText } : {}),
      ...(turn ? { usage: { input_tokens: turn.input, output_tokens: turn.output } } : {}),
    }));
    out.push({ kind: 'turn-end', settle: isError ? { kind: 'failed' } : this.settleAction() });
    this.endTurn();
    return out;
  }

  /** The turn ended with no result line (a Stop, or the process died): close what is open. */
  abort(): AgyAction[] {
    const out: AgyAction[] = [];
    this.closeBlock(out);
    this.endTurn();
    return out;
  }

  private settleAction(): SettleAction {
    const text = this.lastText;
    return looksLikeQuestion(text) ? { kind: 'needs-help', ask: text, summary: text } : { kind: 'idle', summary: text };
  }

  private endTurn(): void {
    this.endedTurnTexts = this.turnTexts;
    this.turnTexts = [];
    this.lastText = '';
    this.messageStarted = false;
    this.nextBlockIndex = 0;
    this.contextUsage = null;
  }
}
