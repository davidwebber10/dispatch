// The viewer prompt pipeline (spec "Daemon", hardened by the security review of 2026-12-01):
// mode check → name check → (filter) Haiku screen / (ask) the owner → queue → delivery at an idle
// turn boundary with a per-turn nonce → the tool gate for exactly that turn.
//
// Turn boundary (review item 2): a viewer prompt goes in ONLY when the thread is idle. Its turn is
// written (turns.ts: SQLite + the marker file) BEFORE the text reaches the thread. A CLI turn opens
// at the UserPromptSubmit that carries its nonce; a Pretty turn opens at the send (the echo is
// synchronous). It closes only at that turn's end: Stop or StopFailure, or the process's exit or
// restart. While it runs, the owner's own input to the thread is held (service.ts).
import crypto from 'node:crypto';
import { cleanName, type PromptState, type ShareMode } from './protocol.js';
import type { Verdict, ScreenContext } from './screen.js';
import type { TurnPhase, ViewerTurn } from './tool-gate.js';
import { cleanViewerText } from './viewer-prefix.js';

/**
 * How a viewer prompt gets in (owner request 2026-12-01):
 *   ask    — the owner approves every prompt (no screen);
 *   filter — Haiku screens; a clean prompt goes in, a flagged one waits for the owner (the default);
 *   allow  — every prompt goes in (no screen, no approval). The tool gate still applies.
 */
export type ApprovalMode = 'ask' | 'filter' | 'allow';
export const APPROVAL_MODES: readonly ApprovalMode[] = ['ask', 'filter', 'allow'];
export const DEFAULT_APPROVAL: ApprovalMode = 'filter';

/** Prompts approved and waiting for an idle thread, per share. One more is blocked. */
export const QUEUE_MAX_PER_SHARE = 5;

/** The reasons a viewer sees: short and generic, never the screen model's own words. */
export const VIEWER_REASONS = {
  viewOnly: 'This share is view only.',
  badName: 'That name is not allowed.',
  busyViewer: 'Your last message is still being checked.',
  queueFull: 'Too many messages are waiting. Try again later.',
  waiting: 'The owner will review it.',
  declined: 'The owner declined it.',
  blocked: 'Blocked by the safety check.',
  failed: 'It could not be delivered.',
} as const;

/** Which path let a prompt in, for the daemon log (never with the prompt text). */
export interface DeliveryPath { approval: ApprovalMode; verdict: 'ok' | 'flag' | 'none'; by: 'screen' | 'owner' | 'allow' }

export interface PipelineShare {
  id: string;
  approval: ApprovalMode;
  terminalId: string;
  mode: ShareMode;
  tools: string[];
  /** False for a thread that has no tool gate (not Claude): its share is view only. */
  interactAllowed: boolean;
  /** The owner's display name: viewers may not use it. */
  ownerName?: string;
}

export interface ViewerPrompt { pid: string; vid: string; name: string; text: string }
/** A prompt that waits for the owner. `reason` is the screen's own words: for the owner only. */
export interface PendingPrompt extends ViewerPrompt {
  reason: string; at: number; verdict?: 'flag' | 'none';
  /** The full length of `text` in characters (security review 2, M5): the card says how much it holds. */
  length: number;
}

/** The turn store, as the pipeline uses it (turns.ts TurnStore; a test passes a fake). */
export interface TurnsLike {
  get(terminalId: string): ViewerTurn | null;
  has(terminalId: string): boolean;
  begin(terminalId: string, turn: Omit<ViewerTurn, 'phase'>, phase: 'pending' | 'open'): void;
  setPhase(terminalId: string, phase: TurnPhase): void;
  end(terminalId: string): void;
}

export interface PipelineDeps {
  turns: TurnsLike;
  screen(text: string, context: ScreenContext[]): Promise<Verdict>;
  /** The last thread messages, for the screen. */
  context?(terminalId: string): ScreenContext[];
  /** Put the viewer's message (already wrapped with the nonce) in the thread. Throws when it cannot. */
  deliver(terminalId: string, name: string, nonce: string, text: string): void;
  /** 'open' for a thread whose turn starts at the send (Pretty); 'pending' for one that confirms it (CLI). */
  startPhase(terminalId: string): 'pending' | 'open';
  /** The thread's working directory: the file tools' limit. */
  cwd(terminalId: string): string | null;
  /** True while the thread runs a turn (the owner's or a viewer's). */
  isBusy(terminalId: string): boolean;
  /** The live share, or null when it ended. */
  share(shareId: string): PipelineShare | null;
  /** To the viewer who wrote the prompt only. `reason` is one of VIEWER_REASONS. */
  sendState(shareId: string, pid: string, state: PromptState, reason?: string): void;
  /** A prompt waits for the owner: the push alert. */
  notifyFlagged(share: PipelineShare, prompt: PendingPrompt): void;
  /** The share's state changed (pending list): the `share:changed` event. */
  changed(terminalId: string): void;
  /** A viewer turn stopped holding the thread: the owner's held input may go now. */
  released?(terminalId: string): void;
  /** One line per delivered or failed prompt: the path, never the text. Default: console.log. */
  log?(line: string): void;
  now?(): number;
  nonce?(): string;
}

interface Queued { shareId: string; terminalId: string; pid: string; vid: string; name: string; text: string; path: DeliveryPath }

export class PromptPipeline {
  private readonly waiting = new Map<string, PendingPrompt[]>(); // by share id
  private readonly queue: Queued[] = [];
  /** Viewers with a prompt in the screen right now: `${shareId}/${vid}`. */
  private readonly checking = new Set<string>();

  constructor(private readonly deps: PipelineDeps) {}

  get turns(): TurnsLike { return this.deps.turns; }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private nonce(): string { return this.deps.nonce?.() ?? crypto.randomBytes(12).toString('hex'); }

  /** The prompts of a share that wait for the owner. */
  pending(shareId: string): PendingPrompt[] {
    return (this.waiting.get(shareId) ?? []).map((p) => ({ ...p }));
  }

  /** True while a viewer turn holds the thread (pending or open): the owner's input waits. */
  holding(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    return !!t && t.phase !== 'closed';
  }

  private busyViewer(shareId: string, vid: string): boolean {
    return this.checking.has(`${shareId}/${vid}`) || (this.waiting.get(shareId) ?? []).some((p) => p.vid === vid);
  }

  async onPrompt(shareId: string, raw: ViewerPrompt): Promise<void> {
    // What the owner approves is what the thread gets: hidden characters removed, long blank runs cut (M5).
    const prompt: ViewerPrompt = { ...raw, text: cleanViewerText(raw.text) };
    const share = this.deps.share(shareId);
    if (!share) return;
    if (share.mode !== 'interact' || !share.interactAllowed) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.viewOnly);
      return;
    }
    const name = cleanName(prompt.name, share.ownerName ? [share.ownerName] : []);
    if (!name || name !== prompt.name) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.badName);
      return;
    }
    if (this.busyViewer(shareId, prompt.vid)) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.busyViewer);
      return;
    }
    if (this.queue.filter((q) => q.shareId === shareId).length >= QUEUE_MAX_PER_SHARE) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.queueFull);
      return;
    }
    this.deps.sendState(shareId, prompt.pid, 'checking');
    if (share.approval === 'allow') {
      // No screen and no approval: the owner chose it. The tool gate still holds the turn.
      this.enqueue(share, prompt, { approval: 'allow', verdict: 'none', by: 'allow' });
      return;
    }
    let verdict: Verdict;
    if (share.approval === 'ask') {
      verdict = { verdict: 'flag', reason: 'The owner approves every message.' };
    } else {
      const key = `${shareId}/${prompt.vid}`;
      this.checking.add(key);
      try { verdict = await this.deps.screen(prompt.text, this.deps.context?.(share.terminalId) ?? []); } catch { verdict = { verdict: 'flag', reason: 'The check failed.' }; }
      finally { this.checking.delete(key); }
    }
    const still = this.deps.share(shareId);
    if (!still) return; // the share ended during the screen
    if (verdict.verdict === 'ok') {
      if (this.queue.filter((q) => q.shareId === shareId).length >= QUEUE_MAX_PER_SHARE) {
        this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.queueFull);
        return;
      }
      this.enqueue(still, prompt, { approval: share.approval, verdict: 'ok', by: 'screen' });
      return;
    }
    const pending: PendingPrompt = { ...prompt, reason: verdict.reason, at: this.now(), verdict: share.approval === 'ask' ? 'none' : 'flag', length: prompt.text.length };
    this.waiting.set(shareId, [...(this.waiting.get(shareId) ?? []), pending]);
    this.deps.sendState(shareId, prompt.pid, 'waiting', VIEWER_REASONS.waiting);
    try { this.deps.notifyFlagged(still, pending); } catch { /* a failed push never blocks the prompt */ }
    this.deps.changed(still.terminalId);
  }

  private take(shareId: string, pid: string): PendingPrompt | null {
    const list = this.waiting.get(shareId) ?? [];
    const i = list.findIndex((p) => p.pid === pid);
    if (i < 0) return null;
    const [p] = list.splice(i, 1);
    if (!list.length) this.waiting.delete(shareId);
    return p;
  }

  /** The owner approved a waiting prompt: it goes in. False when no such prompt waits. */
  approve(shareId: string, pid: string): boolean {
    const share = this.deps.share(shareId);
    if (!share) return false;
    const p = this.take(shareId, pid);
    if (!p) return false;
    this.deps.changed(share.terminalId);
    // The owner chose this one: the queue cap does not refuse it.
    this.enqueue(share, p, { approval: share.approval, verdict: p.verdict ?? 'flag', by: 'owner' });
    return true;
  }

  /** The owner declined a waiting prompt. False when no such prompt waits. */
  decline(shareId: string, pid: string): boolean {
    const share = this.deps.share(shareId);
    const p = this.take(shareId, pid);
    if (!p) return false;
    this.deps.sendState(shareId, pid, 'declined', VIEWER_REASONS.declined);
    if (share) this.deps.changed(share.terminalId);
    return true;
  }

  private enqueue(share: PipelineShare, p: ViewerPrompt, path: DeliveryPath): void {
    this.queue.push({ shareId: share.id, terminalId: share.terminalId, pid: p.pid, vid: p.vid, name: p.name, text: p.text, path });
    this.pump(share.terminalId);
  }

  /** The turn left the thread: drop it, let the owner's held input go, and move the queue on. */
  private finish(terminalId: string): void {
    this.deps.turns.end(terminalId);
    try { this.deps.released?.(terminalId); } catch { /* never block the turn end */ }
    this.pump(terminalId);
  }

  /**
   * A turn of the thread ended. `stop`: Stop, StopFailure, Pretty idle or failed. `exit`: the process
   * ended or restarted. A pending CLI turn ignores a stop (it is not its own end); an exit ends it.
   * A closed turn stays closed until the owner's next turn starts.
   */
  onTurnEnd(terminalId: string, why: 'stop' | 'exit' = 'stop'): void {
    const t = this.deps.turns.get(terminalId);
    if (!t) { this.pump(terminalId); return; }
    if (t.phase === 'open' || (t.phase === 'pending' && why === 'exit')) { this.finish(terminalId); return; }
    this.pump(terminalId);
  }

  /**
   * A CLI UserPromptSubmit. The prompt that carries the pending turn's nonce opens it. Any other prompt
   * is the owner's: it ends a closed turn; during a pending or open turn (which should hold the owner's
   * input) it closes the gate, so nothing unexpected runs with the viewer's tools.
   */
  onPromptSubmit(terminalId: string, prompt: unknown): void {
    const t = this.deps.turns.get(terminalId);
    if (!t) return;
    const text = typeof prompt === 'string' ? prompt : '';
    if (t.nonce && text.includes(t.nonce)) {
      if (t.phase === 'pending') this.deps.turns.setPhase(terminalId, 'open');
      return;
    }
    if (t.phase === 'closed') { this.finish(terminalId); return; }
    this.deps.turns.setPhase(terminalId, 'closed');
    try { this.deps.released?.(terminalId); } catch { /* best effort */ }
  }

  /** The owner sent a message to a Pretty thread (its own turn starts): a closed turn ends. */
  onOwnerTurn(terminalId: string): void {
    const t = this.deps.turns.get(terminalId);
    if (t?.phase === 'closed') this.finish(terminalId);
  }

  /** The owner stops a viewer turn: the gate denies every tool until the owner's next turn. */
  stopTurn(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    if (!t || t.phase === 'closed') return false;
    this.deps.turns.setPhase(terminalId, 'closed');
    try { this.deps.released?.(terminalId); } catch { /* best effort */ }
    return true;
  }

  /** The share ended: its waiting and queued prompts are forgotten (a running turn keeps its gate). */
  dropShare(shareId: string): void {
    this.waiting.delete(shareId);
    for (let i = this.queue.length - 1; i >= 0; i--) if (this.queue[i].shareId === shareId) this.queue.splice(i, 1);
  }

  private log(q: Queued, outcome: 'delivered' | 'failed'): void {
    const line = `[share] viewer prompt ${outcome}: share=${q.shareId} thread=${q.terminalId} pid=${q.pid} approval=${q.path.approval} verdict=${q.path.verdict} by=${q.path.by}`;
    try { (this.deps.log ?? console.log)(line); } catch { /* a log line never blocks */ }
  }

  private pump(terminalId: string): void {
    while (!this.deps.turns.has(terminalId) && !this.deps.isBusy(terminalId)) {
      const i = this.queue.findIndex((q) => q.terminalId === terminalId);
      if (i < 0) return;
      const [q] = this.queue.splice(i, 1);
      const share = this.deps.share(q.shareId);
      if (!share) continue;
      const nonce = this.nonce();
      // The gate first (row + marker), then the text: the thread never sees the prompt ungated.
      this.deps.turns.begin(terminalId, { shareId: share.id, nonce, name: q.name, tools: [...share.tools], cwd: this.deps.cwd(terminalId) }, this.deps.startPhase(terminalId));
      try {
        this.deps.deliver(terminalId, q.name, nonce, q.text);
        this.deps.sendState(q.shareId, q.pid, 'sent');
        this.log(q, 'delivered');
      } catch {
        this.deps.turns.end(terminalId);
        try { this.deps.released?.(terminalId); } catch { /* best effort */ }
        this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.failed);
        this.log(q, 'failed');
      }
    }
  }
}
