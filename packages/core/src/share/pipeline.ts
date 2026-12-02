// The viewer prompt pipeline (spec "Daemon"): mode check → Haiku screen → (flagged) the owner's
// approval → delivery with source `viewer` → the tool gate for that turn.
//
// One viewer turn at a time per thread: a prompt waits while a viewer turn runs, and while the owner's
// own turn runs. The queue moves on at the thread's next turn end (`onTurnEnd`).
import type { PromptState, ShareMode } from './protocol.js';
import type { Verdict } from './screen.js';
import { ViewerTurns } from './tool-gate.js';

/**
 * How a viewer prompt gets in (owner request 2026-12-01):
 *   ask    — the owner approves every prompt (no screen);
 *   filter — Haiku screens; a clean prompt goes in, a flagged one waits for the owner (the default);
 *   allow  — every prompt goes in (no screen, no approval). The tool gate still applies.
 */
export type ApprovalMode = 'ask' | 'filter' | 'allow';
export const APPROVAL_MODES: readonly ApprovalMode[] = ['ask', 'filter', 'allow'];
export const DEFAULT_APPROVAL: ApprovalMode = 'filter';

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
}

export interface ViewerPrompt { pid: string; vid: string; name: string; text: string }
export interface PendingPrompt extends ViewerPrompt { reason: string; at: number; verdict?: 'flag' | 'none' }

export interface PipelineDeps {
  screen(text: string): Promise<Verdict>;
  /** Put the text in the thread. Throws when it cannot. */
  deliver(terminalId: string, name: string, text: string): void;
  /** True while the thread runs a turn (the owner's or a viewer's). */
  isBusy(terminalId: string): boolean;
  /** The live share, or null when it ended. */
  share(shareId: string): PipelineShare | null;
  sendState(shareId: string, pid: string, state: PromptState, reason?: string): void;
  /** A flagged prompt waits for the owner: the push alert. */
  notifyFlagged(share: PipelineShare, prompt: PendingPrompt): void;
  /** The share's state changed (pending list): the `share:changed` event. */
  changed(terminalId: string): void;
  /** One line per delivered or failed prompt: the path, never the text. Default: console.log. */
  log?(line: string): void;
  now?(): number;
}

interface Queued { shareId: string; terminalId: string; pid: string; name: string; text: string; path: DeliveryPath }

export class PromptPipeline {
  readonly turns = new ViewerTurns();
  private readonly waiting = new Map<string, PendingPrompt[]>(); // by share id
  private readonly queue: Queued[] = [];

  constructor(private readonly deps: PipelineDeps) {}

  private now(): number { return this.deps.now?.() ?? Date.now(); }

  /** The prompts of a share that wait for the owner. */
  pending(shareId: string): PendingPrompt[] {
    return (this.waiting.get(shareId) ?? []).map((p) => ({ ...p }));
  }

  async onPrompt(shareId: string, prompt: ViewerPrompt): Promise<void> {
    const share = this.deps.share(shareId);
    if (!share) return;
    if (share.mode !== 'interact' || !share.interactAllowed) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', 'This share is view only.');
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
      try { verdict = await this.deps.screen(prompt.text); } catch { verdict = { verdict: 'flag', reason: 'The check failed.' }; }
    }
    const still = this.deps.share(shareId);
    if (!still) return; // the share ended during the screen
    if (verdict.verdict === 'ok') {
      this.enqueue(still, prompt, { approval: share.approval, verdict: 'ok', by: 'screen' });
      return;
    }
    const pending: PendingPrompt = { ...prompt, reason: verdict.reason, at: this.now(), verdict: share.approval === 'ask' ? 'none' : 'flag' };
    this.waiting.set(shareId, [...(this.waiting.get(shareId) ?? []), pending]);
    this.deps.sendState(shareId, prompt.pid, 'waiting', verdict.reason);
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

  /** The owner approved a flagged prompt: it goes in. False when no such prompt waits. */
  approve(shareId: string, pid: string): boolean {
    const share = this.deps.share(shareId);
    if (!share) return false;
    const p = this.take(shareId, pid);
    if (!p) return false;
    this.deps.changed(share.terminalId);
    this.enqueue(share, p, { approval: share.approval, verdict: p.verdict ?? 'flag', by: 'owner' });
    return true;
  }

  /** The owner declined a flagged prompt. False when no such prompt waits. */
  decline(shareId: string, pid: string): boolean {
    const share = this.deps.share(shareId);
    const p = this.take(shareId, pid);
    if (!p) return false;
    this.deps.sendState(shareId, pid, 'declined');
    if (share) this.deps.changed(share.terminalId);
    return true;
  }

  private enqueue(share: PipelineShare, p: ViewerPrompt, path: DeliveryPath): void {
    this.queue.push({ shareId: share.id, terminalId: share.terminalId, pid: p.pid, name: p.name, text: p.text, path });
    this.pump(share.terminalId);
  }

  /** The thread's turn ended (Pretty `idle` and the other turn ends, the CLI `Stop` hook, an exit). */
  onTurnEnd(terminalId: string): void {
    this.turns.clear(terminalId);
    this.pump(terminalId);
  }

  /** The share ended: its waiting and queued prompts are forgotten. */
  dropShare(shareId: string): void {
    this.waiting.delete(shareId);
    for (let i = this.queue.length - 1; i >= 0; i--) if (this.queue[i].shareId === shareId) this.queue.splice(i, 1);
  }

  private log(q: Queued, outcome: 'delivered' | 'failed'): void {
    const line = `[share] viewer prompt ${outcome}: share=${q.shareId} thread=${q.terminalId} pid=${q.pid} approval=${q.path.approval} verdict=${q.path.verdict} by=${q.path.by}`;
    try { (this.deps.log ?? console.log)(line); } catch { /* a log line never blocks */ }
  }

  private pump(terminalId: string): void {
    while (!this.turns.has(terminalId) && !this.deps.isBusy(terminalId)) {
      const i = this.queue.findIndex((q) => q.terminalId === terminalId);
      if (i < 0) return;
      const [q] = this.queue.splice(i, 1);
      const share = this.deps.share(q.shareId);
      if (!share) continue;
      this.turns.set(terminalId, { tools: share.tools, name: q.name });
      try {
        this.deps.deliver(terminalId, q.name, q.text);
        this.deps.sendState(q.shareId, q.pid, 'sent');
        this.log(q, 'delivered');
      } catch (err) {
        this.turns.clear(terminalId);
        this.deps.sendState(q.shareId, q.pid, 'blocked', err instanceof Error ? err.message : String(err));
        this.log(q, 'failed');
      }
    }
  }
}
