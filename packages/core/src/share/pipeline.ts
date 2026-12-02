// The viewer prompt pipeline (spec "Daemon", hardened by the security review of 2026-12-01):
// mode check → name check → (filter) Haiku screen / (ask) the owner → one of two ways in:
//
//  1. The AI check passed it (`by: 'screen'`) or the share lets every prompt in (`by: 'allow'`):
//     queue → delivery at an idle turn boundary with a per-turn nonce → the tool gate for exactly
//     that turn. Nobody read the text, so the share's tools are all it gets.
//  2. The owner approved it (`by: 'owner'`, with or without an edit; owner decision 2026-12-01: "if i
//     approve someones message it should go in just like mine do"): it goes in AT ONCE, through the
//     same route as the owner's own message, also while the thread is busy (Pretty: the stdin write
//     the owner's chat uses mid-turn; CLI: typed into the input box, where the CLI queues it like the
//     owner's own typing). No viewer turn, no tool gate: the owner read the exact text, so it runs with
//     the thread's own tools. It is still wrapped as a guest message (<shared-viewer name nonce>, source
//     'viewer'), so the model and the transcript know who wrote it. The one exception: while a GATED
//     viewer turn holds the thread (pending or open), it never goes into that turn (it would get the
//     share's tools and break the gate's accounting). It waits at the head of the queue and goes the
//     moment that turn ends, busy or not, ahead of every screened or allowed prompt. It also waits while a CLI
//     thread shows a dialog (Fable M1: its Enter would answer the dialog). The owner approves only the text they
//     saw: each waiting prompt has a revision, bumped at every viewer edit, and approve must name it (Fable H1).
//
// A viewer's image (spec 2026-12-01-share-viewer-images-design.md) always waits for the owner, so way 2 is its only
// way in: the canonical bytes decoded when the prompt arrived (the ones the owner's card showed) go with the text as
// content blocks inside the guest tag. Way 1 refuses any prompt with an image.
//
// Turn boundary (review item 2) for way 1: a viewer prompt goes in ONLY when the thread is idle. Its
// turn is written (turns.ts: SQLite + the marker file) BEFORE the text reaches the thread. A CLI turn
// opens at the UserPromptSubmit that carries its nonce; a Pretty turn opens at the send (the echo is
// synchronous). It closes only at that turn's end: Stop or StopFailure, or the process's exit or
// restart. While it runs, the owner's own input to the thread is held (service.ts).
import crypto from 'node:crypto';
import { LIMITS, cleanName, type PromptState, type ShareMode } from './protocol.js';
import type { Verdict, ScreenContext } from './screen.js';
import type { TurnPhase, ViewerTurn } from './tool-gate.js';
import { cleanViewerText, type ViewerImage } from './viewer-prefix.js';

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
  /** The daemon refused the sealed message for its counter: it came too late or twice (Fable M3, L9). */
  stale: 'This message arrived too late. Send it again.',
  staleEdit: 'Your edit arrived too late. Edit the message again.',
  badName: 'That name is not allowed.',
  busyViewer: 'Your last message is still being checked.',
  queueFull: 'Too many messages are waiting. Try again later.',
  waiting: 'The owner will review it.',
  queued: 'It goes in when the thread finishes its turn.',
  /** An approved prompt that waits for a gated viewer turn (the only time an approved prompt waits). */
  afterViewerTurn: 'It goes in when the current viewer message finishes.',
  /** An approved prompt that waits for a CLI dialog to close (Fable M1): its Enter would answer the dialog. */
  afterQuestion: "It goes in when the thread's open question is answered.",
  cancelled: 'You cancelled it.',
  cancelOnly: 'This share lets every message in, so it cannot change now. You can cancel it.',
  emptyEdit: 'The edit is empty. The message did not change.',
  declined: 'The owner declined it.',
  blocked: 'Blocked by the safety check.',
  failed: 'It could not be delivered.',
  imagesOff: 'Images are off for this link.',
} as const;

/** The owner's reason on a waiting message with an image (Fable review H1: the AI filter cannot see images). */
export const IMAGE_WAITS_REASON = 'Images always wait for you.';

/** An image may go in only with "Allow images" on and the owner reviewing: approval `ask` or `filter` (H1). */
export const imagesAllowed = (s: Pick<PipelineShare, 'images' | 'approval'>): boolean => s.images === true && (s.approval === 'ask' || s.approval === 'filter');

/** An image as the owner's lists name it: no bytes (the card loads them from the owner's image route). */
export type ImageMeta = Omit<ViewerImage, 'data'>;
const metaOf = (i: ViewerImage): ImageMeta => ({ mediaType: i.mediaType, width: i.width, height: i.height, bytes: i.bytes });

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
  /** "Allow images" on this link. */
  images?: boolean;
}

/** `image`: the canonical copy of the viewer's image (image-decode.ts), when they attached one. */
export interface ViewerPrompt { pid: string; vid: string; name: string; text: string; image?: ViewerImage }
/** A prompt that waits for the owner. `reason` is the screen's own words: for the owner only. */
export interface PendingPrompt extends ViewerPrompt {
  reason: string; at: number; verdict?: 'flag' | 'none';
  /** The full length of `text` in characters (security review 2, M5): the card says how much it holds. */
  length: number;
  /** The viewer changed the text after sending it (the owner sees the new text only). */
  viewerEdited?: boolean;
  /**
   * The text's revision (Fable H1): 1 when it arrives, one more at each viewer edit. The owner's approve carries the
   * revision the card showed; another one is refused (PromptStaleError), so the owner never approves unseen text.
   */
  rev: number;
}

/** Who let a queued prompt in: the owner (approved, maybe edited), the AI check (filter), or the allow setting. */
export type QueuedBy = 'owner' | 'filter' | 'allow';
/**
 * A prompt that is let in and waits for an idle thread (owner report 2026-12-01: an approved prompt "didn't go
 * anywhere" while the thread was busy). `edited`: the owner changed the text before approving it.
 */
export interface QueuedPrompt {
  pid: string; vid: string; name: string; text: string; at: number; by: QueuedBy; edited: boolean;
  /** An approved prompt (by 'owner') waits only for: a gated viewer turn, or a CLI dialog (Fable M1). */
  after?: 'viewer-turn' | 'question';
  /** Only on an owner-approved prompt: an image never goes in a gated (screened or allowed) turn. */
  image?: ImageMeta;
}

/** The owner approved a revision of the text that is not the waiting one (the viewer edited it). The route answers 409. */
export class PromptStaleError extends Error {
  constructor() { super('The message changed. Read it again before you approve.'); this.name = 'PromptStaleError'; }
}

/** An owner's edit that cannot go in (empty, too long, not text). The route answers 400. */
export class PromptEditError extends Error {
  constructor(message: string) { super(message); this.name = 'PromptEditError'; }
}

/**
 * The owner's edit of a viewer prompt, cleaned exactly like a viewer's own prompt (cleanViewerText: hidden
 * characters removed, long blank runs cut) and held to the same size limit. `{ error }` when it cannot go in.
 */
export function editedPromptText(raw: unknown, allowEmpty = false): { text: string } | { error: string } {
  if (typeof raw !== 'string') return { error: 'The text must be a string.' };
  const text = cleanViewerText(raw);
  if (!text.trim() && !allowEmpty) return { error: 'The message is empty.' };
  if (Buffer.byteLength(text, 'utf8') > LIMITS.promptMaxBytes) return { error: 'The message is too long.' };
  return { text };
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
  /**
   * Put a screened or allowed viewer message (already wrapped with the nonce) in the thread, in its gated turn.
   * Text only: an image never goes this way (it always waits for the owner). Throws when it cannot.
   */
  deliver(terminalId: string, name: string, nonce: string, text: string): void;
  /**
   * Put an owner-approved viewer message in the thread NOW, through the owner's own route (busy or not), wrapped
   * as a guest message with `nonce`, with its image (the canonical bytes the owner's card showed) when it has one.
   * No viewer turn is open for it. Throws when it cannot (an image to a thread that is not Pretty, too).
   */
  deliverApproved(terminalId: string, name: string, nonce: string, text: string, image?: ViewerImage): void;
  /** 'open' for a thread whose turn starts at the send (Pretty); 'pending' for one that confirms it (CLI). */
  startPhase(terminalId: string): 'pending' | 'open';
  /** The thread's working directory: the file tools' limit. */
  cwd(terminalId: string): string | null;
  /** True while the thread runs a turn (the owner's or a viewer's). */
  isBusy(terminalId: string): boolean;
  /**
   * True while a CLI thread shows a dialog (a permission or plan question; Fable M1). An approved message is typed
   * in and ends with Enter, which would answer it, so it waits. Absent = never (a Pretty thread has no typed dialog).
   */
  dialogOpen?(terminalId: string): boolean;
  /** The live share, or null when it ended. */
  share(shareId: string): PipelineShare | null;
  /** To the viewer who wrote the prompt only. `reason` is one of VIEWER_REASONS. `text`: the prompt's text after the viewer's edit. */
  sendState(shareId: string, pid: string, state: PromptState, reason?: string, text?: string): void;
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

interface Queued { shareId: string; terminalId: string; pid: string; vid: string; name: string; text: string; path: DeliveryPath; at: number; edited: boolean; shown?: boolean; rev: number; after?: 'viewer-turn' | 'question'; image?: ViewerImage }

/** An owner-approved prompt in the queue: it waits only for a gated viewer turn to end, never for idle. */
const isApproved = (q: Queued): boolean => q.path.by === 'owner';

export class PromptPipeline {
  private readonly waiting = new Map<string, PendingPrompt[]>(); // by share id
  private readonly queue: Queued[] = [];
  /** Viewers with a prompt in the screen right now: `${shareId}/${vid}`. */
  private readonly checking = new Set<string>();
  /** Prompts in the screen now, by `${shareId}/${pid}` (Fable L3: a pid is held from the moment it arrives). */
  private readonly screening = new Set<string>();
  /** Viewer edits in the screen now, by `${shareId}/${pid}`: the writer's vid, and whether a cancel came meanwhile. */
  private readonly editing = new Map<string, { vid: string; cancelled: boolean }>();

  constructor(private readonly deps: PipelineDeps) {}

  get turns(): TurnsLike { return this.deps.turns; }
  private now(): number { return this.deps.now?.() ?? Date.now(); }
  private nonce(): string { return this.deps.nonce?.() ?? crypto.randomBytes(12).toString('hex'); }

  /** The prompts of a share that wait for the owner. */
  pending(shareId: string): PendingPrompt[] {
    return (this.waiting.get(shareId) ?? []).map((p) => ({ ...p }));
  }

  /** The prompts of a share that are let in and wait for an idle thread, oldest first. */
  queued(shareId: string): QueuedPrompt[] {
    return this.queue.filter((q) => q.shareId === shareId).map((q) => ({
      pid: q.pid, vid: q.vid, name: q.name, text: q.text, at: q.at, edited: q.edited,
      by: q.path.by === 'owner' ? 'owner' : q.path.by === 'allow' ? 'allow' : 'filter',
      ...(q.after ? { after: q.after } : {}),
      ...(q.image ? { image: metaOf(q.image) } : {}),
    }));
  }

  /** The canonical image of a waiting or queued prompt (the owner's card loads it), or null. */
  image(shareId: string, pid: string): ViewerImage | null {
    return (this.waiting.get(shareId) ?? []).find((p) => p.pid === pid)?.image
      ?? this.queue.find((q) => q.shareId === shareId && q.pid === pid)?.image ?? null;
  }

  /** True while a viewer turn holds the thread (pending or open): the owner's input waits. */
  holding(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    return !!t && (t.phase === 'pending' || t.phase === 'open');
  }

  /** True when a new viewer turn may begin: no turn, or a done one (the queue may replace it). */
  private free(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    return !t || t.phase === 'done';
  }

  private dialogOpen(terminalId: string): boolean {
    try { return this.deps.dialogOpen?.(terminalId) ?? false; } catch { return true; } // unsure: wait, never answer a dialog
  }

  /** The CLI's dialog may have closed (a hook with another status came in): an approved prompt that waited may go. */
  onDialogClosed(terminalId: string): void { this.pump(terminalId); }

  /** True when the pipeline already holds a prompt with this pid in this share: in the screen, waiting or queued. */
  private holdsPid(shareId: string, pid: string): boolean {
    const key = `${shareId}/${pid}`;
    return this.screening.has(key) || this.editing.has(key)
      || (this.waiting.get(shareId) ?? []).some((p) => p.pid === pid)
      || this.queue.some((q) => q.shareId === shareId && q.pid === pid);
  }

  private busyViewer(shareId: string, vid: string): boolean {
    return this.checking.has(`${shareId}/${vid}`) || (this.waiting.get(shareId) ?? []).some((p) => p.vid === vid);
  }

  async onPrompt(shareId: string, raw: ViewerPrompt): Promise<void> {
    // What the owner approves is what the thread gets: hidden characters removed, long blank runs cut (M5).
    const prompt: ViewerPrompt = { ...raw, text: cleanViewerText(raw.text) };
    const share = this.deps.share(shareId);
    if (!share) return;
    // L3: a second prompt with a pid the pipeline holds is a copy or a swap attempt: dropped, with no state frame
    // (that would change the first prompt's state on the viewer's page), and logged without its text.
    if (this.holdsPid(shareId, prompt.pid)) {
      try { (this.deps.log ?? console.log)(`[share] viewer prompt with a duplicate pid refused: share=${shareId} thread=${share.terminalId} pid=${prompt.pid}`); } catch { /* a log line never blocks */ }
      return;
    }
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
    if (prompt.image && !imagesAllowed(share)) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.imagesOff);
      return;
    }
    if (this.queue.filter((q) => q.shareId === shareId).length >= QUEUE_MAX_PER_SHARE) {
      this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.queueFull);
      return;
    }
    this.deps.sendState(shareId, prompt.pid, 'checking');
    if (share.approval === 'allow') {
      // No screen and no approval: the owner chose it. The tool gate still holds the turn.
      this.enqueue(share, prompt, { approval: 'allow', verdict: 'none', by: 'allow' }, false, 1);
      return;
    }
    await this.admit(share, prompt, false, 1);
  }

  /** The 'ask' or 'filter' path of a prompt (a new one, or one the viewer edited): screen, then queue or the owner. */
  private async admit(share: PipelineShare, prompt: ViewerPrompt, viewerEdited: boolean, rev: number): Promise<void> {
    const shareId = share.id;
    let verdict: Verdict;
    if (share.approval === 'ask') {
      verdict = { verdict: 'flag', reason: 'The owner approves every message.' };
    } else if (prompt.image) {
      // H1: the AI filter cannot see an image, so a message with one always waits for the owner.
      verdict = { verdict: 'flag', reason: IMAGE_WAITS_REASON };
    } else {
      const key = `${shareId}/${prompt.vid}`;
      const pidKey = `${shareId}/${prompt.pid}`;
      this.checking.add(key);
      if (!viewerEdited) this.screening.add(pidKey);
      try { verdict = await this.deps.screen(prompt.text, this.deps.context?.(share.terminalId) ?? []); } catch { verdict = { verdict: 'flag', reason: 'The check failed.' }; }
      finally { this.checking.delete(key); if (!viewerEdited) this.screening.delete(pidKey); }
    }
    const still = this.deps.share(shareId);
    if (!still) return; // the share ended during the screen
    if (viewerEdited) {
      const key = `${shareId}/${prompt.pid}`;
      const e = this.editing.get(key);
      this.editing.delete(key);
      if (e?.cancelled) return; // the viewer cancelled it during the screen (cancel() told them)
    }
    if (verdict.verdict === 'ok') {
      if (this.queue.filter((q) => q.shareId === shareId).length >= QUEUE_MAX_PER_SHARE) {
        this.deps.sendState(shareId, prompt.pid, 'blocked', VIEWER_REASONS.queueFull);
        return;
      }
      this.enqueue(still, prompt, { approval: share.approval, verdict: 'ok', by: 'screen' }, false, rev);
      return;
    }
    const pending: PendingPrompt = { ...prompt, reason: verdict.reason, at: this.now(), verdict: share.approval === 'ask' ? 'none' : 'flag', length: prompt.text.length, ...(viewerEdited ? { viewerEdited: true } : {}), rev };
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

  /**
   * The owner approved a waiting prompt: it goes in at once, like the owner's own message (see the header). False
   * when no such prompt waits. `edit`: the owner's own text in place of the viewer's (cleaned like a viewer prompt;
   * PromptEditError when it cannot go in, and the prompt still waits). It still goes in as the viewer's message
   * (the guest tag), but with no viewer turn and so the thread's own tools. During a gated viewer turn it waits for
   * that turn's end, at the head of the queue. `rev`: the revision the owner's card showed (Fable H1); another one
   * throws PromptStaleError and the prompt still waits.
   */
  approve(shareId: string, pid: string, rev: number, edit?: string, opts: { dropImage?: boolean } = {}): boolean {
    const share = this.deps.share(shareId);
    if (!share) return false;
    const found = (this.waiting.get(shareId) ?? []).find((x) => x.pid === pid);
    if (!found) return false;
    // H1: only the revision the owner's card showed (a viewer edit since then bumped it). Checked first: an edit of
    // text the owner never saw is not taken either.
    if (found.rev !== rev) throw new PromptStaleError();
    // The owner may remove the image (never swap it). The text may be empty only while an image goes with it.
    const keepImage = !!found.image && !opts.dropImage;
    let text: string | undefined;
    if (edit !== undefined || (opts.dropImage && found.image)) {
      const e = editedPromptText(edit ?? found.text, keepImage);
      if ('error' in e) throw new PromptEditError(e.error);
      text = e.text;
    }
    const p = this.take(shareId, pid)!;
    if (!keepImage) delete p.image;
    const edited = (text !== undefined && text !== p.text) || (!!found.image && !keepImage);
    if (edited) {
      try { (this.deps.log ?? console.log)(`[share] viewer prompt edited by the owner: share=${shareId} thread=${share.terminalId} pid=${pid}`); } catch { /* a log line never blocks */ }
    }
    this.deps.changed(share.terminalId);
    const tid = share.terminalId;
    // The image is the canonical copy decoded when the prompt arrived (the one the owner's card showed): never fetched again.
    const item: Queued = { shareId, terminalId: tid, pid: p.pid, vid: p.vid, name: p.name, text: text ?? p.text, path: { approval: share.approval, verdict: p.verdict ?? 'flag', by: 'owner' }, at: this.now(), edited, rev: p.rev, ...(p.image ? { image: p.image } : {}) };
    const gated = this.holding(tid);
    if (gated || this.dialogOpen(tid)) {
      // A gated viewer turn runs (never into it), or a CLI dialog is open (Enter would answer it). Next in line,
      // after the approved ones already waiting. The owner chose this one: the queue cap does not refuse it.
      let at = 0;
      while (at < this.queue.length && (this.queue[at].terminalId !== tid || isApproved(this.queue[at]))) at++;
      item.after = gated ? 'viewer-turn' : 'question';
      this.queue.splice(at, 0, item);
      item.shown = true;
      this.deps.sendState(shareId, p.pid, 'queued', gated ? VIEWER_REASONS.afterViewerTurn : VIEWER_REASONS.afterQuestion);
      this.deps.changed(tid);
      return true;
    }
    this.deliverApproved(item);
    return true;
  }

  /**
   * An owner-approved prompt goes in now (no viewer turn, no gate). A Pretty thread's done or closed turn ends
   * first, exactly as at the owner's own message (onOwnerTurn): the structured send bypasses that hold. A CLI
   * thread's ends at this message's own UserPromptSubmit (onPromptSubmit), as at the owner's own typing, so a late
   * tool call of the viewer's turn stays denied until the CLI really starts this message.
   */
  private deliverApproved(q: Queued): void {
    const share = this.deps.share(q.shareId);
    if (!share) return;
    if (share.mode !== 'interact' || !share.interactAllowed) {
      this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.failed);
      this.log(q, 'failed');
      return;
    }
    // H1, checked again at the last step: an image goes in only with images on and the owner reviewing.
    if (q.image && !imagesAllowed(share)) {
      this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.imagesOff);
      this.log(q, 'failed');
      return;
    }
    const tid = q.terminalId;
    const t = this.deps.turns.get(tid);
    if (t && (t.phase === 'done' || t.phase === 'closed') && this.deps.startPhase(tid) === 'open') {
      // No pump here: a gated prompt must never slip in ahead of this one.
      this.deps.turns.end(tid);
      try { this.deps.released?.(tid); } catch { /* best effort */ }
    }
    try {
      this.deps.deliverApproved(tid, q.name, this.nonce(), q.text, q.image);
      this.deps.sendState(q.shareId, q.pid, 'sent');
      this.log(q, 'delivered');
    } catch {
      this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.failed);
      this.log(q, 'failed');
    }
  }

  /** The viewer's own prompt that has not gone in: waiting for the owner, or in the queue. Null for any other. */
  private own(shareId: string, vid: string, pid: string): { where: 'waiting'; p: PendingPrompt } | { where: 'queue'; q: Queued } | null {
    const p = (this.waiting.get(shareId) ?? []).find((x) => x.pid === pid);
    if (p) return p.vid === vid ? { where: 'waiting', p } : null;
    const q = this.queue.find((x) => x.shareId === shareId && x.pid === pid);
    return q && q.vid === vid ? { where: 'queue', q } : null;
  }

  /** Take the viewer's own prompt out of the owner's list or the queue. */
  private remove(shareId: string, found: NonNullable<ReturnType<PromptPipeline['own']>>): void {
    if (found.where === 'waiting') this.take(shareId, found.p.pid);
    else this.queue.splice(this.queue.indexOf(found.q), 1);
  }

  private logViewerChange(shareId: string, terminalId: string, pid: string, what: 'cancelled' | 'edited'): void {
    try { (this.deps.log ?? console.log)(`[share] viewer prompt ${what} by the viewer: share=${shareId} thread=${terminalId} pid=${pid}`); } catch { /* a log line never blocks */ }
  }

  /**
   * The viewer withdraws their own prompt before it goes in (the room's `cancel-prompt`; `vid` is the room's, from
   * the viewer's socket). False when it is not theirs, or it already went in, or it is gone.
   */
  cancel(shareId: string, vid: string, pid: string): boolean {
    const share = this.deps.share(shareId);
    const edit = this.editing.get(`${shareId}/${pid}`);
    let ok = false;
    if (edit && edit.vid === vid && !edit.cancelled) { edit.cancelled = true; ok = true; }
    const found = this.own(shareId, vid, pid);
    if (found) { this.remove(shareId, found); ok = true; }
    if (!ok) return false;
    this.deps.sendState(shareId, pid, 'cancelled', VIEWER_REASONS.cancelled);
    if (share) { this.logViewerChange(shareId, share.terminalId, pid, 'cancelled'); this.deps.changed(share.terminalId); }
    return true;
  }

  /**
   * The viewer changes their own prompt before it goes in (the room's `edit-prompt`). The new text is cleaned like a
   * new prompt and takes the approval path again: 'ask' waits for the owner (a queued one, which the owner approved
   * with the old text, goes back to the owner); 'filter' is screened again. 'allow' lets nothing wait for the owner,
   * so the viewer may only cancel. False when the edit is not taken; the viewer is told why when it is theirs.
   */
  async edit(shareId: string, vid: string, pid: string, raw: string): Promise<boolean> {
    const share = this.deps.share(shareId);
    if (!share) return false;
    const found = this.own(shareId, vid, pid);
    if (!found) return false;
    const state: PromptState = found.where === 'waiting' ? 'waiting' : 'queued';
    if (share.approval === 'allow') { this.deps.sendState(shareId, pid, state, VIEWER_REASONS.cancelOnly); return false; }
    const e = editedPromptText(raw);
    if ('error' in e) { this.deps.sendState(shareId, pid, state, VIEWER_REASONS.emptyEdit); return false; }
    const name = found.where === 'waiting' ? found.p.name : found.q.name;
    // The viewer cannot remove their image by an edit: it stays with the new text (the owner may remove it).
    const image = found.where === 'waiting' ? found.p.image : found.q.image;
    const rev = (found.where === 'waiting' ? found.p.rev : found.q.rev) + 1;
    this.remove(shareId, found);
    this.logViewerChange(shareId, share.terminalId, pid, 'edited');
    this.deps.changed(share.terminalId);
    this.deps.sendState(shareId, pid, 'checking', undefined, e.text);
    const key = `${shareId}/${pid}`;
    this.editing.set(key, { vid, cancelled: false });
    try { await this.admit(share, { pid, vid, name, text: e.text, ...(image ? { image } : {}) }, true, rev); } finally { this.editing.delete(key); }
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

  /** A screened or allowed prompt waits for an idle thread and its own gated turn. Never one with an image. */
  private enqueue(share: PipelineShare, p: ViewerPrompt, path: DeliveryPath, edited: boolean, rev: number): void {
    // H1: an image always waits for the owner, so only owner approval lets one in. The callers never get here with
    // one; this guard keeps it so if a path changes.
    if (p.image) {
      this.deps.sendState(share.id, p.pid, 'blocked', VIEWER_REASONS.imagesOff);
      try { (this.deps.log ?? console.log)(`[share] viewer prompt with an image refused on the gated path: share=${share.id} thread=${share.terminalId} pid=${p.pid}`); } catch { /* a log line never blocks */ }
      return;
    }
    const item: Queued = { shareId: share.id, terminalId: share.terminalId, pid: p.pid, vid: p.vid, name: p.name, text: p.text, path, at: this.now(), edited, rev };
    this.queue.push(item);
    this.pump(share.terminalId);
    // Still in the queue: the thread is busy. The viewer and the owner see that it waits for the thread.
    if (this.queue.includes(item)) {
      item.shown = true;
      this.deps.sendState(share.id, p.pid, 'queued', VIEWER_REASONS.queued);
      this.deps.changed(share.terminalId);
    }
  }

  /** The turn left the thread: drop it, let the owner's held input go, and move the queue on. */
  private finish(terminalId: string): void {
    this.deps.turns.end(terminalId);
    try { this.deps.released?.(terminalId); } catch { /* never block the turn end */ }
    this.pump(terminalId);
  }

  /**
   * A turn of the thread ended. `stop`: Stop, StopFailure, Pretty idle or failed (the service calls it only
   * at the result of the last message in the CLI: security review 2, H1). `exit`: the process ended or
   * restarted. An open turn becomes `done` (every tool denied until the next message, M2); a pending CLI turn
   * ignores a stop (it is not its own end); an exit ends every turn but a closed one, which stays closed
   * until the owner's next message.
   */
  onTurnEnd(terminalId: string, why: 'stop' | 'exit' = 'stop'): void {
    const t = this.deps.turns.get(terminalId);
    if (!t) { this.pump(terminalId); return; }
    if (why === 'exit') {
      if (t.phase !== 'closed') { this.finish(terminalId); return; }
    } else if (t.phase === 'open') {
      this.deps.turns.setPhase(terminalId, 'done');
      try { this.deps.released?.(terminalId); } catch { /* never block the turn end */ }
    }
    this.pump(terminalId);
  }

  /**
   * A CLI UserPromptSubmit. The prompt that carries the pending turn's nonce opens it. Any other prompt
   * starts a turn that is not the viewer's: it ends a done or a closed turn (only the owner's prompt gets this
   * far while closed: service.ts holds every other sender); during a pending or open turn (which should hold
   * the owner's input) it closes the gate, so nothing unexpected runs with the viewer's tools.
   */
  onPromptSubmit(terminalId: string, prompt: unknown): void {
    const t = this.deps.turns.get(terminalId);
    if (!t) return;
    const text = typeof prompt === 'string' ? prompt : '';
    if (t.nonce && text.includes(t.nonce)) {
      if (t.phase === 'pending') this.deps.turns.setPhase(terminalId, 'open');
      return;
    }
    if (t.phase === 'closed' || t.phase === 'done') { this.finish(terminalId); return; }
    this.deps.turns.setPhase(terminalId, 'closed');
    try { this.deps.released?.(terminalId); } catch { /* best effort */ }
  }

  /**
   * A message is about to go to a Pretty thread (its own turn starts). A done turn ends; a closed turn ends
   * only for the owner's own message (security review 2, M3). False: a closed turn holds this sender.
   */
  onOwnerTurn(terminalId: string, source?: string): boolean {
    const t = this.deps.turns.get(terminalId);
    if (t?.phase === 'closed' && source !== 'user') return false;
    if (t?.phase === 'closed' || t?.phase === 'done') this.finish(terminalId);
    return true;
  }

  /** The owner stops a viewer turn: the gate denies every tool until the owner's next turn. */
  stopTurn(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    if (!t || t.phase === 'closed' || t.phase === 'done') return false;
    this.deps.turns.setPhase(terminalId, 'closed');
    try { this.deps.released?.(terminalId); } catch { /* best effort */ }
    return true;
  }

  /**
   * A usage-limit auto-resume is about to go to the thread (security review 2, M2). When the last turn was a
   * viewer's, the gate closes first, so the resume waits for the owner and never goes on with the viewer's work.
   */
  closeForResume(terminalId: string): boolean {
    const t = this.deps.turns.get(terminalId);
    if (!t || t.phase === 'closed') return false;
    this.deps.turns.setPhase(terminalId, 'closed');
    try { this.deps.released?.(terminalId); } catch { /* best effort */ }
    return true;
  }

  /**
   * The owner changed the share's policy (security review 2, M7): the queued prompts that the owner did not
   * approve go back to the owner, so none runs with tools the owner did not see it with.
   */
  requeueForOwner(shareId: string): number {
    const share = this.deps.share(shareId);
    if (!share) return 0;
    let n = 0;
    for (let i = 0; i < this.queue.length; i++) {
      const q = this.queue[i];
      if (q.shareId !== shareId || q.path.by === 'owner') continue;
      this.queue.splice(i--, 1);
      const pending: PendingPrompt = { pid: q.pid, vid: q.vid, name: q.name, text: q.text, reason: 'The share changed: the owner approves the waiting messages again.', at: this.now(), verdict: q.path.verdict === 'ok' ? 'none' : q.path.verdict, length: q.text.length, rev: q.rev, ...(q.image ? { image: q.image } : {}) };
      this.waiting.set(shareId, [...(this.waiting.get(shareId) ?? []), pending]);
      this.deps.sendState(shareId, q.pid, 'waiting', VIEWER_REASONS.waiting);
      try { this.deps.notifyFlagged(share, pending); } catch { /* a failed push never blocks */ }
      n++;
    }
    if (n) this.deps.changed(share.terminalId);
    return n;
  }

  /**
   * Images went off for a live link (the owner turned off "Allow images", or picked Always allow): every waiting
   * or queued message with an image is blocked now. Returns how many.
   */
  dropImages(shareId: string): number {
    const share = this.deps.share(shareId);
    const out: string[] = [];
    const list = this.waiting.get(shareId) ?? [];
    for (let i = list.length - 1; i >= 0; i--) if (list[i].image) out.push(list.splice(i, 1)[0].pid);
    if (!list.length) this.waiting.delete(shareId);
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i];
      if (q.shareId === shareId && q.image) { this.queue.splice(i, 1); out.push(q.pid); }
    }
    for (const pid of out) this.deps.sendState(shareId, pid, 'blocked', VIEWER_REASONS.imagesOff);
    if (out.length && share) this.deps.changed(share.terminalId);
    return out.length;
  }

  /** The share ended: its waiting and queued prompts are forgotten (a running turn keeps its gate). */
  dropShare(shareId: string): void {
    this.waiting.delete(shareId);
    for (let i = this.queue.length - 1; i >= 0; i--) if (this.queue[i].shareId === shareId) this.queue.splice(i, 1);
  }

  private log(q: Queued, outcome: 'delivered' | 'failed'): void {
    const line = `[share] viewer prompt ${outcome}: share=${q.shareId} thread=${q.terminalId} pid=${q.pid} approval=${q.path.approval} verdict=${q.path.verdict} by=${q.path.by}${isApproved(q) ? ' gate=none' : ''}${q.edited ? ' edited=yes' : ''}${q.image ? ' image=yes' : ''}`;
    try { (this.deps.log ?? console.log)(line); } catch { /* a log line never blocks */ }
  }

  private pump(terminalId: string): void {
    let moved = false;
    try { this.pumpQueue(terminalId, (q) => { if (q.shown) moved = true; }); } finally {
      // A prompt the owner saw in the queue left it (delivered or failed): the owner's list changes.
      if (moved) this.deps.changed(terminalId);
    }
  }

  private pumpQueue(terminalId: string, moved: (q: Queued) => void): void {
    // Owner-approved prompts that waited for a gated viewer turn: they go as soon as no viewer turn holds the
    // thread, busy or not (the owner's own messages do not wait for idle either).
    let approved = false;
    while (!this.holding(terminalId) && !this.dialogOpen(terminalId)) {
      const i = this.queue.findIndex((q) => q.terminalId === terminalId && isApproved(q));
      if (i < 0) break;
      const [q] = this.queue.splice(i, 1);
      moved(q);
      this.deliverApproved(q);
      approved = true;
    }
    // A CLI thread is busy only at its UserPromptSubmit hook: a gated prompt never goes in the same pump as an
    // approved one (it would open its gated turn while the approved message runs). Its turn's end moves the queue.
    // Nor while an approved one still waits (for a dialog): it goes first.
    if (approved || this.queue.some((q) => q.terminalId === terminalId && isApproved(q))) return;
    while (this.free(terminalId) && !this.deps.isBusy(terminalId)) {
      const i = this.queue.findIndex((q) => q.terminalId === terminalId);
      if (i < 0) return;
      const [q] = this.queue.splice(i, 1);
      moved(q);
      const share = this.deps.share(q.shareId);
      if (!share) continue;
      // The thread lost its gate since the prompt was queued (security review 2, L9: a new process whose hooks
      // have not called in): refused, never delivered.
      if (share.mode !== 'interact' || !share.interactAllowed) {
        this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.failed);
        this.log(q, 'failed');
        continue;
      }
      // H1, checked again at the last step: an image goes in only by the owner's approval, never in a gated turn.
      if (q.image) {
        this.deps.sendState(q.shareId, q.pid, 'blocked', VIEWER_REASONS.imagesOff);
        this.log(q, 'failed');
        continue;
      }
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
