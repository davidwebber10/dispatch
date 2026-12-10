// packages/core/src/journal/recorder.ts
//
// Writes the message journal from the events of a structured session (engineering program W3-D).
//
// Each manager (Claude, Codex, ACP) gives the replay ring of a session to `JournalRecorder.attach`.
// The recorder takes the ring's `onCommit` hook (W2-D), so it sees each event in the moment the
// manager pushes it, before the manager emits it to the viewers. It folds the events into FINISHED
// items and writes each item once:
//
//   - a `user` event (the daemon's echo of a message, or a tool result),
//   - a whole `assistant` event (Claude sends each content block again as a whole frame; Codex and
//     ACP send a tool call this way),
//   - a streamed block that closed (Codex and ACP send no whole frame for prose: the recorder adds
//     the deltas up and writes one whole frame at the block's stop),
//   - a `result` (the footer of a turn),
//   - a notice (a model switch, a refused setting, a start failure).
//
// Stream deltas are never written. The event that FINISHED an item gets the item's `seq` set on
// it, so the event that the manager emits next, and the same event in the ring, carry the sequence.
//
// What is not finished (a block that still streams) stays in memory here: `openEvents` gives it to
// a viewer that connects in the middle of a message.
//
// A journal failure never stops a session: `commit` logs once and goes on.

import { classifyUserText, isHarnessContext, SENT_MARK } from '../conversation/task-notification.js';
import type { JournalKind, MessageJournal } from './journal.js';
import { createJournalReplay, type JournalReplay, type JournalReplayOptions, type JournalReplaySource } from './replay.js';

type Frame = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- an untyped wire event

export interface AttachOptions {
  /**
   * True for a harness that sends each streamed block again as a whole `assistant` frame (Claude):
   * the whole frame is the item, and a streamed block is written from its deltas only when its
   * whole frame never came (the message was cut off). False for Codex and ACP: the deltas are the
   * message, and a block is written at its stop.
   */
  wholeFrames: boolean;
  /** The history that the manager seeds the ring with at a resume (the Claude transcript backfill). */
  seeds?: unknown[];
  /**
   * The external session whose history the agent will replay at this spawn (an ACP resume with
   * `session/load`). The journal takes that history when it has no import mark for the session.
   * See ThreadRecorder.beginReplay and loadEnded.
   */
  replaySession?: string;
}

interface OpenBlock {
  parent: string;
  index: number;
  /** A number of its own (per recorder): the block's key on a share's live frame. */
  serial: number;
  type: 'text' | 'thinking' | 'tool_use';
  text: string;
  toolId?: string;
  toolName?: string;
}

/**
 * The message that one stream (the lead agent, or a sub-agent by its parent tool id) sends now.
 * `wholes`: how many whole frames of the message came already. Claude sends each block again as a
 * whole frame of ONE block, so the stream index of the block in the next whole frame is `wholes`.
 * `open`: the message started and neither its `message_stop` nor the turn end came.
 */
interface StreamState { messageId?: string; wholes: number; open: boolean }

/**
 * An open block of the main agent as a share shows it while it streams (share/live.ts): the text so far,
 * and for a tool its name and call id. `key` is new for each block.
 */
export interface LiveSourceBlock { key: string; kind: 'text' | 'thinking' | 'tool'; text: string; name?: string; id?: string }

/**
 * The thread's state that a share viewer draws and no journal item holds (one renderer, 2026-12-02): a running
 * compaction, a model call the agent retries now, a standing sign-in notice. Booleans and numbers only.
 */
export interface ThreadViewState { compacting: boolean; retry: { attempt: number; max: number; status?: number } | null; signedOut: boolean }

const EMPTY_VIEW_STATE: ThreadViewState = { compacting: false, retry: null, signedOut: false };

/** The ring's hook. EventRing has it; a test can pass any object with the field. */
export interface CommitSource { onCommit?: (event: unknown) => void }

/** Set on an event that an agent replayed at a resume and the journal ignored (it has the item already). */
export const REPLAYED_MARK = 'journal_replayed';

function isFrame(v: unknown): v is Frame { return typeof v === 'object' && v !== null && !Array.isArray(v); }

/** Set (true) on a `user` item that is harness context only, with `isMeta` (journal kind `context`). */
export const CONTEXT_MARK = 'dispatch_context';

/**
 * The user event without the text blocks that are WHOLLY harness context (Claude Code sends a reminder
 * as its own block next to the person's), or the same event when it has none. Text inside a block is
 * never cut: a person's pasted block stays as written. A copy: the event the manager emits keeps its blocks.
 */
function withoutContextBlocks(e: Frame): Frame {
  const content = e.message?.content;
  if (!Array.isArray(content)) return e;
  const blocks = content.filter((b) => !(isFrame(b) && b.type === 'text' && typeof b.text === 'string' && isHarnessContext(b.text)));
  return blocks.length === content.length ? e : { ...e, message: { ...e.message, content: blocks } };
}

function streamFrame(event: Frame, parent: string): Frame {
  return parent ? { type: 'stream_event', event, parent_tool_use_id: parent } : { type: 'stream_event', event };
}

/** The words of an event, for the match of a daemon echo with its transcript line (see importSeeds). */
function fingerprint(event: unknown): string {
  if (!isFrame(event)) return '';
  const content = event.message?.content;
  const parts: string[] = [];
  if (typeof content === 'string') parts.push(content);
  else if (Array.isArray(content)) {
    for (const b of content) {
      if (!isFrame(b)) continue;
      if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
      else if (b.type === 'thinking' && typeof b.thinking === 'string') parts.push(b.thinking);
      else if (b.type === 'tool_use') parts.push(`tool_use:${String(b.id)}`);
      else if (b.type === 'tool_result') parts.push(`tool_result:${String(b.tool_use_id)}`);
      else parts.push(String(b.type));
    }
  }
  return `${String(event.type)}|${parts.join('\n').replace(/\s+/g, ' ').trim()}`;
}

/** The recorder of one live session. */
export class ThreadRecorder {
  private blocks = new Map<string, OpenBlock>();
  private serial = 0;
  /** Called after each event that can change the open blocks (JournalRecorder.onLive). */
  onChange: (() => void) | null = null;
  private streams = new Map<string, StreamState>();
  private replaying = false;
  /** True while a replayed history is taken into the journal: the journal has no import mark for the session. */
  private importing = false;
  /** A write of the import failed: no mark is written, so the next load completes it. */
  private importBroken = false;
  /**
   * What the journal had before this import, when it was not empty (an earlier load failed after a
   * part of the history, or the thread got rows with no import): for each fingerprint, the
   * sequences of the rows that have it, oldest first. A replayed item that matches takes a row
   * and is not written again. Built at the first replayed event; null when not needed.
   */
  private existing: Map<string, number[]> | null = null;
  private existingRead = false;
  private warned = false;
  private usage: Frame | null = null;
  private auth: unknown = null;
  private compacting: unknown = null;
  /** A model call the main agent retries now (`system/api_retry`), until the call goes through or the turn ends. */
  private retry: ThreadViewState['retry'] = null;
  /** Called after an event that changed viewState() (JournalRecorder.onState). */
  onStateChange: (() => void) | null = null;

  /** Live events held until the replayed history is in (see loadEnded). */
  private held: unknown[] = [];
  private awaitingReplay = false;

  constructor(private readonly journal: MessageJournal, private readonly terminalId: string, private readonly wholeFrames: boolean, private readonly replaySession?: string) {
    if (!replaySession) return;
    this.awaitingReplay = true;
    // Decided now, before any event of this session, and by the mark, not by "the journal is empty":
    // a load that failed leaves rows (its notice, a part of the history) and no mark, and the next
    // load must still take the history. When the mark cannot be read, nothing is imported.
    try { this.importing = !this.journal.hasImport(this.terminalId, replaySession); } catch (err) { this.warn(err); }
  }

  /** The ring's `onCommit`. Never throws. */
  commit(event: unknown): void {
    // Only an event that can change the view state is compared (not each stream delta while no retry runs).
    const type = isFrame(event) ? event.type : undefined;
    const watch = this.onStateChange && (type === 'system' || type === 'result' || (this.retry !== null && (type === 'stream_event' || type === 'assistant')));
    const before = watch ? this.viewStateKey() : '';
    try { this.fold(event); } catch (err) {
      if (this.importing) this.importBroken = true;
      this.warn(err);
    }
    if (this.onChange && isFrame(event) && (event.type === 'stream_event' || event.type === 'assistant' || event.type === 'result')) this.changed();
    if (watch && this.viewStateKey() !== before) {
      try { this.onStateChange?.(); } catch (err) { this.warn(err); }
    }
  }

  private changed(): void {
    try { this.onChange?.(); } catch (err) { this.warn(err); }
  }

  /** The main agent's blocks that stream now, in the order they started (a helper agent's are not here). */
  liveBlocks(): LiveSourceBlock[] {
    const out: LiveSourceBlock[] = [];
    for (const b of this.blocks.values()) {
      if (b.parent) continue;
      const key = `b${b.serial}`;
      if (b.type === 'tool_use') out.push({ key, kind: 'tool', text: b.text, name: b.toolName ?? 'tool', id: b.toolId ?? '' });
      else out.push({ key, kind: b.type === 'thinking' ? 'thinking' : 'text', text: b.text });
    }
    return out;
  }

  /** The state a share viewer draws (see ThreadViewState). */
  viewState(): ThreadViewState {
    return { compacting: this.compacting !== null, retry: this.retry ? { ...this.retry } : null, signedOut: this.auth !== null };
  }

  private viewStateKey(): string {
    const r = this.retry;
    return `${this.compacting !== null}|${this.auth !== null}|${r ? `${r.attempt}/${r.max}/${r.status ?? ''}` : ''}`;
  }

  /**
   * The agent replays history (ACP `session/load`, the Codex resume backfill): the events between
   * `beginReplay` and `endReplay` come from a replayed frame. When the journal has the history
   * already they are ignored, and marked so that a journal client does not get them again. A
   * session with no import mark (a thread from before the journal, or a load that failed) takes
   * them: that is how its history gets in. See loadEnded.
   */
  beginReplay(): void { this.replaying = true; }
  endReplay(): void { this.replaying = false; }

  /**
   * A new session started under this recorder (ACP `session/new`): the journal has each of its
   * items from the first one, so a later replay of the session is never imported.
   */
  sessionStarted(sessionId: string): void {
    try { if (sessionId) this.journal.markImported(this.terminalId, sessionId); } catch (err) { this.warn(err); }
  }

  /**
   * The load of a resumed session ended. `ok`: the agent answered the load with no error, so the
   * replay was the whole history. Only then the import mark of the session is written; after a
   * load that failed, the next load imports again and completes what this one left.
   *
   * A live event that came while the history was still on its way (the echo of a message sent
   * right after the resume) was held, so the history is first: it is written now.
   */
  loadEnded(ok: boolean): void {
    this.awaitingReplay = false;
    const held = this.held;
    this.held = [];
    try {
      if (this.importing) {
        this.flush();
        if (ok && !this.importBroken && this.replaySession) this.journal.markImported(this.terminalId, this.replaySession);
      }
    } catch (err) { this.warn(err); }
    this.importing = false;
    this.existing = null;
    try { for (const event of held) this.fold(event); } catch (err) { this.warn(err); }
  }

  /**
   * Compare the history that a resume read from the transcript with the journal, and add what the
   * journal lacks. The transcript is the durable record of a Claude thread; the journal lacks an
   * item when the thread ran outside the structured transport (in the CLI), or is from before the
   * journal. The newest seed that the journal has is the join: the seeds after it are added.
   * With no join and a journal that is not empty, a gap mark goes first (the journal may lack
   * items between its rows and the seeds; a page stops at the mark).
   */
  importSeeds(seeds: unknown[]): void {
    try {
      const frames = seeds.filter((s): s is Frame => isFrame(s) && (s.type === 'user' || s.type === 'assistant'));
      if (!frames.length) return;
      if (this.journal.lastSeq(this.terminalId) === 0) { for (const f of frames) this.fold(f); return; }
      let join = -1;
      let joinSeq = 0;
      for (let i = frames.length - 1; i >= 0 && join < 0; i--) {
        const uuid = frames[i].uuid;
        if (typeof uuid !== 'string' || !uuid) continue;
        const seq = this.journal.seqOfNative(this.terminalId, uuid);
        if (seq) { join = i; joinSeq = seq; }
      }
      if (join < 0) {
        this.journal.markGap(this.terminalId);
        for (const f of frames) this.fold(f);
        return;
      }
      const missing = frames.slice(join + 1);
      if (!missing.length) return;
      // Rows after the join with no native id: the daemon's own echo of a message, or the text of a
      // message that was cut off. The transcript line of the same item takes the row.
      const anonymous = this.journal.page(this.terminalId, { afterSeq: joinSeq, limit: 500 }).items.filter((r) => !r.nativeId);
      const used = new Set<number>();
      for (const f of missing) {
        const uuid = f.uuid;
        if (typeof uuid !== 'string' || !uuid) continue; // no identity: it could be added again at each resume
        const want = fingerprint(f);
        const row = anonymous.find((r) => !used.has(r.seq) && fingerprint(r.payload) === want);
        if (row && isFrame(row.payload)) {
          used.add(row.seq);
          if (this.journal.setNative(this.terminalId, row.seq, uuid, { ...row.payload, uuid })) { f.seq = row.seq; continue; }
        }
        this.fold(f);
      }
    } catch (err) { this.warn(err); }
  }

  /**
   * The session ended (a kill, a process exit, a daemon stop) or is replaced: what streamed and
   * was not finished is written as it is. The manager calls it when the session ends; a second
   * call (the next attach) finds nothing open and writes nothing.
   */
  close(): void {
    const had = this.blocks.size > 0;
    try { this.flush(); } catch (err) { this.warn(err); }
    if (had) this.changed();
  }

  /**
   * The blocks that stream now, as events a client folds: a message start, then for each block
   * its start and one delta with the text so far. Empty when nothing is in flight.
   *
   * The message start carries the id of the lead agent's message and `wholes`, the count of whole
   * frames that the message had already. A client needs both to know which streamed block a later
   * whole frame finishes: the position of a block in a Claude whole frame is always 0, its stream
   * index is not. So the start is sent between two blocks of a message too, when no block is open.
   */
  openEvents(): unknown[] {
    const lead = this.streams.get('');
    const id = lead?.messageId;
    if (!this.blocks.size && !(id && lead.open)) return [];
    const out: unknown[] = [streamFrame(id ? { type: 'message_start', message: { id }, wholes: lead.wholes } : { type: 'message_start' }, '')];
    for (const b of this.blocks.values()) {
      const content_block = b.type === 'text' ? { type: 'text', text: '' }
        : b.type === 'thinking' ? { type: 'thinking', thinking: '' }
          : { type: 'tool_use', id: b.toolId, name: b.toolName, input: {} };
      out.push(streamFrame({ type: 'content_block_start', index: b.index, content_block }, b.parent));
      if (!b.text) continue;
      const delta = b.type === 'text' ? { type: 'text_delta', text: b.text }
        : b.type === 'thinking' ? { type: 'thinking_delta', thinking: b.text }
          : { type: 'input_json_delta', partial_json: b.text };
      out.push(streamFrame({ type: 'content_block_delta', index: b.index, delta }, b.parent));
    }
    return out;
  }

  /** The state a viewer needs and no journal item holds: the last context usage, a standing sign-in notice, a running compaction. */
  stateEvents(): unknown[] {
    return [this.usage, this.auth, this.compacting].filter((e) => e !== null);
  }

  // --- the fold ----------------------------------------------------------------------------------

  private fold(event: unknown): void {
    if (!isFrame(event)) return;
    if (this.replaying) {
      // History that the journal has already. The mark tells the structured socket not to send it to
      // a client that got the journal frame (it would show the history twice).
      if (!this.importing) { event[REPLAYED_MARK] = true; return; }
      // An import into a journal that has rows: an item that a row holds already takes that row.
      const seq = this.takeExisting(event);
      if (seq) { event.seq = seq; event[REPLAYED_MARK] = true; return; }
    }
    else if (this.awaitingReplay && this.importing) { this.held.push(event); return; }
    switch (event.type) {
      case 'user': this.user(event); return;
      case 'assistant': this.assistant(event); return;
      case 'stream_event': this.stream(event); return;
      case 'result': this.result(event); return;
      case 'system': this.system(event); return;
      default: return;
    }
  }

  /**
   * The sequence of the journal row that holds this replayed item already, or 0. Only text items
   * are matched by their words: a tool call and a tool result have a native id, and `append`
   * keeps their row. The same words two times are two items: each match uses up one row.
   */
  private takeExisting(event: Frame): number {
    if (event.type !== 'user' && event.type !== 'assistant') return 0;
    if (!this.existingRead) {
      this.existingRead = true;
      if (this.journal.lastSeq(this.terminalId) > 0) {
        const existing = new Map<string, number[]>();
        this.journal.eachAnonymous(this.terminalId, (seq, payload) => {
          const key = fingerprint(payload);
          const seqs = existing.get(key);
          if (seqs) seqs.push(seq); else existing.set(key, [seq]);
        });
        this.existing = existing;
      }
    }
    return this.existing?.get(fingerprint(event))?.shift() ?? 0;
  }

  private user(e: Frame): void {
    // Injected context is not the human's turn and no client renders it (see the chat fold).
    if (e.isSynthetic || e.isMeta || !isFrame(e.message)) return;
    const content = e.message.content;
    const uuid = typeof e.uuid === 'string' && e.uuid ? e.uuid : undefined;
    const texts: string[] = [];
    let results = 0;
    let other = 0;
    let firstResultId: unknown;
    if (typeof content === 'string') texts.push(content);
    else if (Array.isArray(content)) {
      for (const b of content) {
        if (!isFrame(b)) continue;
        if (b.type === 'tool_result') { if (!results) firstResultId = b.tool_use_id; results += 1; }
        else if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
        else if (b.type === 'image') other += 1;
      }
    } else return;
    // A message someone sent (the person, a peer, an automation) is the sender's words, shown as written:
    // no classification can turn it into context, a notice or a tool result, whatever its blocks look like.
    if (e[SENT_MARK] === true) { this.write('user', uuid, e, e); return; }
    if (results) {
      const native = uuid ?? (results === 1 && typeof firstResultId === 'string' ? `tr:${firstResultId}` : undefined);
      this.write('tool', native, e, e);
      return;
    }
    const classes = texts.filter((t) => t.trim()).map((t) => classifyUserText(t).kind);
    const shown = classes.filter((k) => k !== 'drop' && k !== 'context');
    if (!shown.length && !other) {
      // Harness context only (a system reminder, Codex's environment or AGENTS.md block): a `context`
      // item, marked `isMeta` so no client folds it into a bubble. The mark is set on the event itself,
      // before the manager emits it, so a live viewer skips it the same way.
      if (classes.includes('context')) {
        e.isMeta = true;
        e[CONTEXT_MARK] = true;
        this.write('context', uuid, e, e);
      }
      return; // otherwise nothing a client renders
    }
    // A turn input the daemon started by itself (meta.internal: the subagent results it hands to the main
    // agent, structured/codex-manager.ts deliverAgentResults) is never the person's message.
    const internal = isFrame(e.meta) && e.meta.internal === true;
    const kind: JournalKind = !internal && (shown.includes('user') || other) ? 'user' : 'notice';
    // A harness item with a reminder block next to the person's block: the reminder block is not kept.
    this.write(kind, uuid, kind === 'user' ? withoutContextBlocks(e) : e, e);
  }

  private assistant(e: Frame): void {
    const content = e.message?.content;
    if (!Array.isArray(content)) return;
    const parent = typeof e.parent_tool_use_id === 'string' ? e.parent_tool_use_id : '';
    if (!parent) this.retry = null; // the main agent's call went through
    if (!parent && isFrame(e.message.usage)) {
      this.usage = {
        type: 'assistant',
        message: { role: 'assistant', content: [], usage: e.message.usage, ...(typeof e.message.model === 'string' ? { model: e.message.model } : {}) },
        ...(typeof e.context_window === 'number' ? { context_window: e.context_window } : {}),
      };
    }
    // The whole frames of a message cover its streamed blocks, in order: those are not written from their deltas.
    const stream = this.streams.get(parent);
    if (this.wholeFrames && stream?.messageId && e.message.id === stream.messageId) {
      for (let i = 0; i < content.length; i++) this.blocks.delete(`${parent}|${stream.wholes + i}`);
      stream.wholes += content.length;
    }
    let tools = 0;
    let shown = 0;
    let firstToolId: unknown;
    for (const b of content) {
      if (!isFrame(b)) continue;
      if (b.type === 'tool_use') { if (!tools) firstToolId = b.id; tools += 1; shown += 1; }
      else if (b.type === 'thinking' || b.type === 'image') shown += 1;
      else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) shown += 1;
    }
    if (!shown) return; // a usage frame, or blank text
    const uuid = typeof e.uuid === 'string' && e.uuid ? e.uuid : undefined;
    const native = uuid ?? (tools === 1 && content.length === 1 && typeof firstToolId === 'string' ? `tu:${firstToolId}` : undefined);
    this.write(tools === shown ? 'tool' : 'assistant', native, e, e);
  }

  private stream(e: Frame): void {
    const se = e.event;
    if (!isFrame(se)) return;
    const parent = typeof e.parent_tool_use_id === 'string' ? e.parent_tool_use_id : '';
    if (!parent) this.retry = null; // the main agent's call went through
    if (se.type === 'message_start') {
      this.flush(parent); // what the last message of this stream left open
      const messageId = se.message?.id;
      this.streams.set(parent, { messageId: typeof messageId === 'string' && messageId ? messageId : undefined, wholes: 0, open: true });
      return;
    }
    if (se.type === 'message_stop') {
      const stream = this.streams.get(parent);
      if (stream) stream.open = false;
      return;
    }
    const index: unknown = se.index;
    if (typeof index !== 'number') return;
    const key = `${parent}|${index}`;
    if (se.type === 'content_block_start') {
      // With whole frames and no message id there is nothing to match the whole frames on: the
      // blocks of that message are left to their whole frames.
      if (this.wholeFrames && !this.streams.get(parent)?.messageId) return;
      const cb = isFrame(se.content_block) ? se.content_block : {};
      const serial = ++this.serial;
      if (cb.type === 'text' || cb.type === 'thinking') this.blocks.set(key, { parent, index, serial, type: cb.type, text: '' });
      else if (cb.type === 'tool_use') this.blocks.set(key, { parent, index, serial, type: 'tool_use', text: '', toolId: String(cb.id ?? ''), toolName: String(cb.name ?? 'tool') });
      return;
    }
    const block = this.blocks.get(key);
    if (!block) return;
    if (se.type === 'content_block_delta') {
      const d = isFrame(se.delta) ? se.delta : {};
      if (d.type === 'text_delta' && block.type === 'text' && typeof d.text === 'string') block.text += d.text;
      else if (d.type === 'thinking_delta' && block.type === 'thinking' && typeof d.thinking === 'string') block.text += d.thinking;
      else if (d.type === 'input_json_delta' && block.type === 'tool_use' && typeof d.partial_json === 'string') block.text += d.partial_json;
      return;
    }
    if (se.type === 'content_block_stop') {
      if (typeof se.final_text === 'string' && block.type === 'text') block.text = se.final_text; // Codex: the whole text
      if (this.wholeFrames) return; // the whole frame is the item; the block waits for it
      this.blocks.delete(key);
      this.finish(block, e, false);
    }
  }

  private result(e: Frame): void {
    // A subagent's turn end (a Codex sub-thread, subagents-v1) closes only that subagent's stream: the
    // main agent and the other subagents stream on.
    const parent = typeof e.parent_tool_use_id === 'string' && e.parent_tool_use_id ? e.parent_tool_use_id : '';
    if (parent) {
      this.flush(parent);
      const stream = this.streams.get(parent);
      if (stream) stream.open = false;
      this.write('result', undefined, e, e);
      return;
    }
    this.flush(); // a turn end closes every block; their rows come before the footer
    for (const stream of this.streams.values()) stream.open = false; // and every message
    this.compacting = null;
    this.retry = null; // the turn is over: it recovered, or gave up with this result
    if (e.subtype === 'backfill') return; // the settle that the daemon adds; no client renders it
    if (e.is_error !== true) this.auth = null; // a turn that worked proves the login works
    this.write('result', undefined, e, e);
  }

  private system(e: Frame): void {
    if (e.subtype === 'auth_required') { this.auth = e; return; }
    if (e.subtype === 'status') { this.compacting = e.status === 'compacting' ? e : null; return; }
    if (e.subtype === 'api_retry') {
      if (typeof e.parent_tool_use_id === 'string' && e.parent_tool_use_id) return; // a helper agent's call
      const whole = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? Math.min(v, 1000) : 0);
      const status = typeof e.error_status === 'number' && Number.isInteger(e.error_status) && e.error_status >= 100 && e.error_status <= 599 ? e.error_status : undefined;
      this.retry = { attempt: whole(e.attempt), max: whole(e.max_retries), ...(status !== undefined ? { status } : {}) };
      return;
    }
    // A daemon warning in the thread (an MCP server or tool the workspace did not give, a refused
    // action) is kept: after a reload or a restart the person still sees it.
    // A subagent's state change (subagents-v1) is kept: the agent list of a thread is read from it after a restart.
    if ((e.subtype === 'model' && e.switched === true) || e.subtype === 'settings_refused' || e.subtype === 'spawn_error'
      || (e.subtype === 'dispatch_notice' && e.level === 'warning') || e.subtype === 'subagent'
      // An MCP server that did not start (thread.mcp.failed): a client that loads the thread later still sees it.
      || e.subtype === 'mcp_failed'
      // The daemon's own answer to a question, or refusal of a gated tool, in an automation run
      // (sessions/thread-origin.ts): kept for the record, and the host reads the refusals from here.
      || e.subtype === 'automation_answer' || e.subtype === 'automation_refused'
      // 4.18.0: a line of a voice talk with this thread (voice/targets/thread.ts record()).
      || e.subtype === 'voice') {
      this.write('notice', undefined, e, e);
    }
  }

  /** Write the open blocks of one stream (or of all) from their deltas, and forget them. */
  private flush(parent?: string): void {
    for (const [key, block] of [...this.blocks]) {
      if (parent !== undefined && block.parent !== parent) continue;
      this.blocks.delete(key);
      // With whole frames, a block that is still here got none: its message was cut off.
      this.finish(block, undefined, this.wholeFrames);
    }
  }

  private finish(block: OpenBlock, stamp: Frame | undefined, partial: boolean): void {
    const extra = { ...(block.parent ? { parent_tool_use_id: block.parent } : {}), ...(partial ? { partial: true } : {}) };
    if (block.type === 'tool_use') {
      if (!block.toolId) return;
      let input: unknown = {};
      try { input = block.text ? JSON.parse(block.text) : {}; } catch { input = {}; }
      const payload = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: block.toolId, name: block.toolName, input }] }, ...extra };
      this.write('tool', `tu:${block.toolId}`, payload, stamp);
      return;
    }
    if (!block.text.trim()) return;
    const content = block.type === 'text' ? { type: 'text', text: block.text } : { type: 'thinking', thinking: block.text };
    this.write('assistant', undefined, { type: 'assistant', message: { role: 'assistant', content: [content] }, ...extra }, stamp);
  }

  private write(kind: JournalKind, nativeId: string | undefined, payload: unknown, stamp: Frame | undefined): void {
    const seq = this.journal.append(this.terminalId, { kind, nativeId, payload });
    // After the append, so the stored payload has no `seq` of its own: the column is the sequence.
    if (stamp) stamp.seq = seq;
  }

  private warn(err: unknown): void {
    if (this.warned) return;
    this.warned = true;
    console.warn(`[journal] could not write an item of thread ${this.terminalId}; the thread goes on without it:`, err instanceof Error ? err.message : err);
  }
}

/** The recorders of the live sessions, by thread. One for the daemon; the three managers share it. */
export class JournalRecorder implements JournalReplaySource {
  private threads = new Map<string, ThreadRecorder>();
  private readonly source: JournalReplaySource;
  private readonly liveListeners = new Set<(terminalId: string) => void>();
  private readonly stateListeners = new Set<(terminalId: string) => void>();

  constructor(readonly journal: MessageJournal) {
    this.source = createJournalReplay(journal, this);
  }

  /** The replay of a thread for a viewer that connects (see replay.ts), or null when the journal cannot serve it. */
  replay(terminalId: string, opts: JournalReplayOptions): JournalReplay | null {
    return this.source.replay(terminalId, opts);
  }

  /**
   * Record the session behind `ring` from now on. A manager calls this in `spawn`, right after it
   * made the ring and before the first event. A recorder of an earlier session of the thread is
   * closed first (what it streamed and never finished is written).
   */
  attach(terminalId: string, ring: CommitSource, opts: AttachOptions): ThreadRecorder {
    const prev = this.threads.get(terminalId);
    prev?.close();
    const thread = new ThreadRecorder(this.journal, terminalId, opts.wholeFrames, opts.replaySession || undefined);
    thread.onChange = () => { for (const l of this.liveListeners) l(terminalId); };
    thread.onStateChange = () => this.stateChanged(terminalId);
    this.threads.set(terminalId, thread);
    // The new session starts with no compaction, retry or sign-in notice: a viewer that drew the old one's hears it.
    if (prev) { const was = prev.viewState(); if (was.compacting || was.retry || was.signedOut) this.stateChanged(terminalId); }
    if (opts.seeds?.length) thread.importSeeds(opts.seeds);
    ring.onCommit = (event) => thread.commit(event);
    return thread;
  }

  /** The thread was deleted: forget its recorder. */
  forget(terminalId: string): void { this.threads.delete(terminalId); }

  openEvents(terminalId: string): unknown[] { return this.threads.get(terminalId)?.openEvents() ?? []; }

  /** The main agent's blocks that stream now (a share's live text). */
  liveBlocks(terminalId: string): LiveSourceBlock[] { return this.threads.get(terminalId)?.liveBlocks() ?? []; }

  /** Tell `listener` after each event that can change a thread's open blocks. Returns the unsubscribe. */
  onLive(listener: (terminalId: string) => void): () => void {
    this.liveListeners.add(listener);
    return () => { this.liveListeners.delete(listener); };
  }
  stateEvents(terminalId: string): unknown[] { return this.threads.get(terminalId)?.stateEvents() ?? []; }

  /** The state a share viewer draws (compaction, API retry, sign-in); empty for a thread with no live session. */
  viewState(terminalId: string): ThreadViewState { return this.threads.get(terminalId)?.viewState() ?? { ...EMPTY_VIEW_STATE }; }

  /** Tell `listener` when a thread's viewState() changed. Returns the unsubscribe. */
  onState(listener: (terminalId: string) => void): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener); };
  }

  private stateChanged(terminalId: string): void {
    for (const l of this.stateListeners) { try { l(terminalId); } catch (err) { console.warn('[journal] a state listener failed:', err instanceof Error ? err.message : err); } }
  }
}
