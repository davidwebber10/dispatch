// Share a thread live (docs/superpowers/specs/2026-12-01-share-thread-design.md): the daemon half.
//
// One ShareService per daemon. It owns the live shares of this computer: the row in `thread_shares`,
// the OUTBOUND host socket to the relay room (host.ts), the thread's live stream to the room
// (Pretty: journal items; CLI: PTY bytes), the viewer prompt pipeline (pipeline.ts) and its tool
// gate (tool-gate.ts), and the owner's presence sockets. The owner secret never leaves this module
// except in the Authorization header to the relay.
import type { EventEmitter } from 'node:events';
import type Database from 'better-sqlite3';
import type { WebSocket } from 'ws';
import type { AssistRunner } from '../assist/run.js';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  IMAGE_LIMITS, KEY_FRAGMENT, LIMITS, OWNER_COLOR, PROTOCOL_VERSION, SCROLL_LIMITS, cleanAnchor, cleanName, nameKey, cleanRange, cleanScroll, isAnchor, isImageId, isRange,
  type CreateShareBody, type HostPromptFrame, type ShareImagesSetting, type HostFrame, type PromptState, type RoomToHostFrame, type ShareKind, type ShareMode, type Viewer, type Who,
} from './protocol.js';
import { ShareInputError, ShareServerConfigStore, comboProblem, testHostedRelay, testShareServer, validApproval, validMinutes, validTools, type ShareServerSettings, type ShareServerTest, type ShareServerUpdate } from './config.js';
import { HostConnection, hostSocketUrl, type HostConnectionOptions } from './host.js';
import { InstallError, RELAY_WORDS, registerInstall, revokeInstall } from './install.js';
import { hashPin, newPin, newPinSalt, newShareId } from './ids.js';
import { PromptEditError, PromptPipeline, PromptStaleError, VIEWER_REASONS, editedPromptText, imagesAllowed, type ApprovalMode, type ImageMeta, type PendingPrompt, type PipelineShare, type QueuedPrompt, type TurnsLike, type ViewerPrompt } from './pipeline.js';
import { ImageDecoder, ImageRefused, type CanonicalImage } from './image-decode.js';
import { screenPrompt, type ScreenContext, type Verdict } from './screen.js';
import { endShareRow, getShare, insertShare, listLiveShares, liveShareFor, liveSharesFor, saveHwm, saveSeen, setShareToolCalls, updateShare, type ShareRow } from './store.js';
import { ShareSeal, newShareKey } from './e2e.js';
import { denyOutput, needsAsk, toolDenied, toolDeniedSync, toolsProblem, type DenyOutput, type GateContext, type ViewerTurn } from './tool-gate.js';
import { capItems, shareItem, transcriptItems, viewerShown, type ShareItem } from './content.js';
import { SHARED_VIEWER_APPROVED_NOTE, SHARED_VIEWER_REMINDER, viewerMessage, viewerMessageBlocks, viewerTagOf, type ViewerBlock, type ViewerImage } from './viewer-prefix.js';
import { maskFrame } from './mask.js';
import { normalizeClaude } from '../status/events.js';
import { ViewerFrames, viewerItems, type ScrubContext } from './viewer-scrub.js';
import { FILES_TAB, OLDER_LIMITS, TAB_LIMITS, isTabIds, type Card, type TabInfo } from './protocol.js';
import { fetchDeniedStatic } from './gate-rules.js';
import type { AvailableTab, ShareTabSource } from './tabs.js';
import { LiveStream, liveText, type LiveSource } from './live.js';
import { LIVE_LIMITS, type StateFrame } from './protocol.js';
import type { ThreadViewState } from '../journal/recorder.js';
import * as sessionsDb from '../db/sessions.js';
import { composeThreadTitle } from '../push/notify.js';
import { harnessFeatures } from '../providers/catalog.js';

/** The fewest milliseconds between two snapshots the room asked for (`resync`; the room asks at most every 10 s). */
const RESYNC_MIN_MS = 5_000;
const RELAY_OUTDATED = 'The share server runs an older version that cannot carry encrypted links. Update it (dispatch share-server deploy), then share again.';

/** hex SHA-256(pinSalt + '|' + nameKey(name)): the relay refuses a viewer name with this hash, never learning the name. */
export function ownerNameHash(pinSalt: string, name: string): string {
  return createHash('sha256').update(`${pinSalt}|${nameKey(name)}`, 'utf8').digest('hex');
}

export interface ShareInfo {
  id: string; terminalId: string; url: string; pin: string;
  kind: ShareKind; mode: ShareMode; tools: string[];
  /** How viewer prompts get in: ask (owner approves each) | filter (Haiku, then the owner for a flag) | allow. */
  approval: ApprovalMode;
  /**
   * True: viewers see the thread from its start. False (default): only what happens after the share began.
   * Changeable while live: the room gets a new snapshot at once (with the earlier items, or without them).
   */
  history: boolean;
  /**
   * Hide secrets (default true): the secret values Dispatch knows (Doppler, the secrets service, Inbox secrets) are
   * masked for the viewers. Thread keys, the access token, the owner secret and the PINs are masked always.
   */
  maskSecrets: boolean;
  /** The viewer tabs this link shows (`files`, `<plugin>:<tab>`): off by default, changeable while live. */
  tabs: string[];
  expiresAt: number | null; createdAt: number;
  hostOnline: boolean;
  viewers: { vid: string; name: string }[];
  /**
   * The prompts that wait for the owner, with the full text (up to 8 KB) for the approval card. `text` has its
   * hidden characters removed (exactly what the thread will get); `length` is its full length in characters.
   */
  pending: { pid: string; vid: string; name: string; text: string; length: number; reason: string; at: number; viewerEdited?: boolean; rev: number; image?: ImageMeta }[];
  /**
   * The prompts let in that have not gone in yet, in the order they will go. `by`: who let it in ('filter' the AI
   * check passed it, 'allow' the share lets every prompt in: both wait for an idle thread, as a gated viewer turn
   * needs its own turn; 'owner' approved it: it waits only while another viewer's gated turn runs, and goes the
   * moment that turn ends). `edited`: the owner changed the text before approving it. Always empty on the View only
   * link.
   */
  queued: QueuedPrompt[];
  interactAllowed: boolean;
  /**
   * "Allow images" (spec 2026-12-01-share-viewer-images-design.md): an Interact viewer may attach one image to a
   * message. Off by default; only on a Pretty thread with approval `ask` or `filter` (a switch to `allow` turns it off).
   * A message with an image always waits for the owner; its bytes load from GET /api/shares/:id/prompts/:pid/image.
   */
  images: boolean;
  /**
   * A viewer's turn holds the thread now: 'pending' | 'open' | 'closed' (stopped; tools denied until the owner's
   * next turn), or null. A turn that has ended (its internal phase 'done') shows as null.
   */
  viewerTurn: { phase: 'pending' | 'open' | 'closed'; name: string } | null;
}

/** A UserPromptSubmit hook answer that adds the daemon's reminder as context (review 2, H3). */
export interface PromptNoteOutput { hookSpecificOutput: { hookEventName: 'UserPromptSubmit'; additionalContext: string } }

/**
 * A thread's live shares (GET /api/terminals/:tid/share): at most one per mode. `notice`: the free relay ended or
 * stopped a share of this thread (budget, quota, ban), in plain words, until the next share of that mode.
 */
export interface ThreadShares { view: ShareInfo | null; interact: ShareInfo | null; notice?: { mode: ShareMode; code: string; message: string; at: number } }

export class ShareError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = 'ShareError'; }
}

/** What the service needs to know about a thread. */
export interface ShareThread {
  id: string;
  sessionId: string;
  type: string;
  label: string;
  status: string;
  /** True for a Pretty (structured) thread. */
  structured: boolean;
  /** The working directory: a viewer's file tools stay inside it. */
  cwd?: string | null;
  /** The MCP servers the thread was started with (config.toolsAvailable): the only ones a share may grant. */
  mcpServers?: string[] | null;
}

/** The host socket, as the service uses it (HostConnection; a test passes a fake). */
export interface HostLike {
  start(): void; send(frame: HostFrame): boolean; close(): void; readonly online: boolean; reconnect?(): void;
  /** The bytes the socket has not put on the wire yet (ws.bufferedAmount): older pages wait while it is high. */
  readonly bufferedAmount?: number;
}

interface JournalLike {
  page(terminalId: string, opts?: { afterSeq?: number; beforeSeq?: number; limit?: number }): { items: { seq: number; kind: string; at: string; payload: unknown; truncated: boolean }[]; lastSeq: number; hasMore?: boolean };
  image(terminalId: string, id: string): { mediaType: string; data: Buffer } | null;
  onAppend?(listener: (terminalId: string, seq: number) => void): () => void;
}

interface PtyLike extends EventEmitter {
  getBuffer(id: string, maxBytes?: number): string;
  getSize?(id: string): { cols: number; rows: number } | null;
}

export interface ShareServiceDeps {
  db: Database.Database;
  config: ShareServerConfigStore;
  threads: {
    get(terminalId: string): ShareThread | null;
    /** Deliver a viewer's message (source `viewer`): text, or content blocks with an image. Throws when it cannot. */
    send(terminalId: string, content: string | ViewerBlock[]): void;
    /** A Claude thread with no journal: its transcript events. */
    transcript?(terminalId: string): unknown[] | null;
    /** Stop the thread's current turn (Pretty: interrupt; CLI: Escape). Must pass the owner-input hold. */
    interrupt?(terminalId: string): void;
  };
  /** The viewer turns (turns.ts TurnStore: SQLite + the marker files). */
  turns: TurnsLike & { closeAllOnBoot?(): string[] };
  /** The values of the secrets this daemon knows: masked as •••• in every frame of a share with Hide secrets on. */
  knownSecrets?: () => string[];
  /** Dispatch's own credentials (the access token): masked in every frame that leaves, whatever the share says. */
  alwaysSecrets?: () => string[];
  /**
   * What viewer-scrub.ts replaces in every frame, always: the owner's home (default os.homedir()) and Dispatch's
   * folders (default the gate's marker folder). The daemon's own ports come from `gate.ownPorts`.
   */
  viewerScrub?: { home?: string; dirs?: string[] };
  /** The owner's display name (viewers may not join under it). */
  ownerName?: () => string | null;
  /**
   * True when the thread's running process has the PreToolUse command hook (a thread started before the
   * gate was set up has none): only then may viewers type into it. Absent = every Claude thread (tests).
   */
  gateReady?: (terminalId: string) => boolean;
  /** A Claude hook of the thread called in (security review 2, L9): its process has hooks, so the gate is ready. */
  gateHookSeen?: (terminalId: string) => void;
  /**
   * The messages a Pretty thread's CLI holds and has not answered yet (security review 2, H1). A viewer message
   * goes in only at 0, and its turn ends only at the result that brings it back to 0. Absent = 0 (tests).
   */
  inFlight?: (terminalId: string) => number;
  /** The gate's WebFetch rules: this daemon's host names and ports; a DNS seam for tests. */
  gate?: Partial<GateContext['fetch']> & { home?: string };
  journal?: JournalLike;
  /**
   * The main agent's blocks that still stream (journal/recorder.ts liveBlocks, onLive): a Pretty share sends
   * them to its viewers as live text (share/live.ts). Absent = items only.
   */
  live?: { blocks(terminalId: string): LiveSource[]; onChange(listener: (terminalId: string) => void): () => void };
  /**
   * The thread's view state (journal/recorder.ts viewState, onState): a Pretty share sends it to its viewers in
   * the state frame (compaction, API retry, sign-in). Absent = the frame carries busy and the question only.
   */
  viewState?: { of(terminalId: string): ThreadViewState; onChange(listener: (terminalId: string) => void): () => void };
  pty?: PtyLike;
  /** The structured managers: `busy` and the turn ends. */
  managers?: Iterable<EventEmitter>;
  push?: { notifyThread(input: { terminalId: string; sessionId: string; title: string; body: string; kind?: 'share' }): Promise<void> };
  broadcast(event: { type: 'share:changed'; terminalId: string; mode: ShareMode }): void;
  assist?: AssistRunner | null;
  /** The viewer image decoder (image-decode.ts; a test passes a fake). */
  images?: { decode(bytes: Buffer): Promise<CanonicalImage> };
  /** Share tabs (share/tabs.ts): the Inbox and other plugin tabs, and Files. Absent = no tab can be turned on. */
  tabs?: ShareTabSource;
  /** Test seams. */
  screen?: (text: string) => Promise<Verdict>;
  fetch?: typeof fetch;
  connect?: (o: HostConnectionOptions) => HostLike;
  now?: () => number;
  ptyBatchMs?: number;
  /** How long a PTY tail that may be a split viewer tag waits for the next batch (viewer-scrub.ts). */
  ptyHoldMs?: number;
  itemsBatchMs?: number;
}

/** The owner on the wire (presence and drafts): no name in plain (Fable M1); the name goes in the sealed meta. */
export const OWNER_WHO: Who = { id: 'owner', name: 'Owner', color: OWNER_COLOR };
const PTY_BATCH_MS = 50;
const PTY_HOLD_MS = 50;
const ITEMS_BATCH_MS = 50;
const MAX_TIMER_MS = 2_000_000_000; // setTimeout's limit is 2^31-1
/** The start of a waiting prompt in its push alert. */
const PUSH_TEXT_MAX = 1000;

/** The plain text of a journal payload (a string, `text`, or a message's text blocks). */
function textOf(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object') return '';
  const o = payload as Record<string, unknown>;
  if (typeof o.text === 'string') return o.text;
  const c = (o.message && typeof o.message === 'object' ? (o.message as Record<string, unknown>).content : o.content);
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).filter(Boolean).join('\n');
  return '';
}

/**
 * The waits between tries of a DELETE that restore sends for a room that must end (an old protocol 1 room, an
 * expired share, a thread that is gone). A relay that is down at the start still gets the DELETE when it is back.
 */
export const RELAY_DELETE_RETRY_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000];

/**
 * A presence item id is an id (Fable L3): the page's ids never hold a space (they are listed in one attribute), so
 * one with text in it is not an id, and does not leave plain. The relay sees the ids (docs/sharing.md).
 */
const PRESENCE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const idOk = (a: object): boolean => !('item' in a) || PRESENCE_ID_RE.test(String((a as { item: unknown }).item));

/** The most prompts whose writer a live share remembers (the oldest goes first). */
const PID_VID_MAX = 2000;
const VID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function rememberVid(l: { pidVid: Map<string, string> }, pid: string, vid: string): void {
  if (!VID_RE.test(vid)) return;
  l.pidVid.delete(pid);
  l.pidVid.set(pid, vid);
  while (l.pidVid.size > PID_VID_MAX) l.pidVid.delete(l.pidVid.keys().next().value as string);
}

/**
 * The room's viewers list (Fable L5): the room asserts it, so the owner's screen takes only a well-formed vid and
 * a name that cleanName accepts, once per vid, at most LIMITS.maxViewers.
 */
export function cleanViewers(list: unknown): { vid: string; name: string }[] {
  if (!Array.isArray(list)) return [];
  const out: { vid: string; name: string }[] = [];
  for (const v of list) {
    if (out.length >= LIMITS.maxViewers) break;
    if (!v || typeof v !== 'object') continue;
    const { vid, name } = v as { vid?: unknown; name?: unknown };
    if (typeof vid !== 'string' || !VID_RE.test(vid) || out.some((x) => x.vid === vid)) continue;
    const n = cleanName(name);
    if (n) out.push({ vid, name: n });
  }
  return out;
}

interface Live {
  row: ShareRow;
  conn: HostLike;
  /** The share's end-to-end sealing (e2e.ts): the host socket seals and opens with it; a viewer's image opens with it. */
  seal: ShareSeal;
  /** Which viewer wrote each prompt (pid → vid), so its states are bound to that viewer (Fable L5). Capped. */
  pidVid: Map<string, string>;
  /** The tab hints last sent in the sealed meta frame (Fable L4), as JSON: sendTabs sends the meta again on a change. */
  hintsSent?: string;
  /** The last snapshot sent because the room asked (resync), for the throttle. */
  resyncAt: number;
  viewers: Viewer[];
  expiry: ReturnType<typeof setTimeout> | null;
  ptyChunks: string[];
  ptyTimer: ReturnType<typeof setTimeout> | null;
  lastSeq: number;
  dirtySeqs: Set<number>;
  itemsTimer: ReturnType<typeof setTimeout> | null;
  /** Recent send times of owner drafts and presence (rate limits). */
  draftTimes: number[];
  presenceTimes: number[];
  /** Recent send times of the owner's scroll frames (follow the owner's scroll). */
  scrollTimes: number[];
  /** Each viewer's latest activity report (visible and focused, or not): live state only, never stored. */
  activity: Map<string, { who: Who; visible: boolean; at: number }>;
  /** CLI: the bytes since the share began (capped): the snapshot with history off (also after a live switch). */
  ptySince: string[];
  ptySinceBytes: number;
  /** Files requests: recent times per viewer and for the whole share (rate limits). */
  filesTimes: Map<string, number[]>;
  filesRoom: number[];
  /** Live text (share/live.ts): what the viewers have, the throttle's timer and the time of the last frame. */
  liveStream: LiveStream;
  liveTimer: ReturnType<typeof setTimeout> | null;
  liveAt: number;
  /**
   * History off (Fable review L6): the keys of the blocks that streamed already when the share began (or when the
   * owner turned history off). Their live text never goes. A key leaves the set when its block ends.
   */
  liveSkip: Set<string>;
  /** The last state frame sent (JSON), so the same state is not sent twice. Null: send at the next chance. */
  lastState: string | null;
  /** Older-page requests: recent times per viewer and for the whole share (rate limits). */
  olderTimes: Map<string, number[]>;
  olderRoom: number[];
  /** Older-page bytes sent in the last minute (Fable review M2): per viewer, and for the whole share. */
  olderBytes: Map<string, { at: number; n: number }[]>;
  olderRoomBytes: { at: number; n: number }[];
}

/** The least time between two live frames of a share (LIVE_LIMITS.perSecond). */
const LIVE_INTERVAL_MS = Math.ceil(1000 / LIVE_LIMITS.perSecond);

/** Files requests a viewer may make per second, and the whole share per minute (Fable review, item 1). */
const FILES_PER_SECOND = 4;
const FILES_PER_MINUTE = 120;
const RID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Older-page requests a viewer may make per second, and the whole share per minute. */
const OLDER_PER_SECOND = 2;
const OLDER_PER_MINUTE = 120;
/**
 * The items of one older page in UTF-8 bytes, measured as they leave (after the viewer scrub and the mask, Fable
 * review L2): under the relay's cap, with a little room (the secrets may change between the page and the send).
 */
const OLDER_PAGE_MAX_BYTES = OLDER_LIMITS.answerMaxBytes - 8 * 1024;
/**
 * Older-page bytes a minute (Fable review M2): one viewer, and the whole share. A request is refused (retryable)
 * when a full page would pass either, so one guest can never take the owner's uplink from the live frames.
 */
const OLDER_VIEWER_BYTES_PER_MINUTE = 2 * 1024 * 1024;
const OLDER_SHARE_BYTES_PER_MINUTE = 8 * 1024 * 1024;
/** The owner socket's backlog past which no older page is built (the live frames and the keepalive go first). */
const OLDER_BUFFERED_MAX = 512 * 1024;
/** Journal pages one older request may read (a long run of rows a viewer never sees ends the page early). */
const OLDER_READS_MAX = 5;

/** Keep the times of the last second; true when one more fits under `perSecond`. */
function underRate(times: number[], now: number, perSecond: number): boolean {
  while (times.length && now - times[0] >= 1000) times.shift();
  if (times.length >= perSecond) return false;
  times.push(now);
  return true;
}

/** Pretty events that end a turn: a stop (the turn's own end) or an exit (the process went). */
const TURN_STOPS = ['idle', 'failed', 'needs-help', 'scheduled'] as const;
const TURN_EXITS = ['exit', 'process-restarted'] as const;
/** A lone Escape or Ctrl-C from the owner during a viewer turn stops it. */
const STOP_KEYS = new Set(['\x1b', '\x03']);

export class ShareService {
  readonly pipeline: PromptPipeline;
  private readonly live = new Map<string, Live>(); // by share id
  /** Terminal id → its live share ids: at most one per mode (a view link and an interact link). */
  private readonly byTerminal = new Map<string, Set<string>>();
  private readonly owners = new Map<string, Set<WebSocket>>(); // terminal id → owner presence sockets
  private readonly busy = new Set<string>();
  /** Threads with an AskUserQuestion waiting for the owner (the manager's `permission` event): the state frame's `question`. */
  private readonly questions = new Set<string>();
  private readonly unsubs: (() => void)[] = [];
  /** The owner's input held during a viewer turn, in order, per thread. */
  private readonly held = new Map<string, (() => void)[]>();
  /** The thread a viewer message is being written to now: its write passes the hold. */
  private delivering: string | null = null;
  /** The thread an owner-approved viewer message is being written to now: it gets the approved note (Fable M3). */
  private approvedSending: string | null = null;
  /** A CLI thread's dialog from its last Claude hook with a status (Fable M1): true while it is needs_input. */
  private readonly dialogs = new Map<string, boolean>();
  /** Threads that had a viewer message since their last other message: the next one gets a reminder (H3). */
  private readonly remind = new Set<string>();
  private stopped = false;

  constructor(private readonly d: ShareServiceDeps) {
    // Both ways in are the owner's own route (threads.send → sendThreadMessage, source 'viewer'): the structured
    // stdin write (also mid-turn) or the CLI's input box. `delivering` lets this one write pass the input hold, which
    // drops every other viewer-sourced message (review 2, M1). A gated prompt has its turn open before this; an
    // owner-approved one has none (pipeline.ts header).
    const deliver = (tid: string, name: string, nonce: string, text: string, image?: ViewerImage) => {
      // An image goes only to a Pretty thread (H1: a CLI link never has images on; this is the last guard).
      if (image && !d.threads.get(tid)?.structured) throw new Error('an image needs a Pretty thread');
      // L2: restore the earlier value, so a send nested inside another keeps the outer one passing the hold.
      const prev = this.delivering;
      this.delivering = tid;
      try { d.threads.send(tid, image ? viewerMessageBlocks(name, nonce, text, image) : viewerMessage(name, nonce, text)); } finally { this.delivering = prev; }
      this.remind.add(tid);
    };
    this.pipeline = new PromptPipeline({
      turns: d.turns,
      screen: d.screen ?? ((text, context) => screenPrompt(d.assist ?? null, text, { context })),
      context: (tid) => this.contextOf(tid),
      // A gated (screened or allowed) message is text only: the pipeline never sends an image this way.
      deliver: (tid, name, nonce, text) => deliver(tid, name, nonce, text),
      deliverApproved: (tid, name, nonce, text, image) => {
        const prev = this.approvedSending;
        this.approvedSending = tid;
        try { deliver(tid, name, nonce, text, image); } finally { this.approvedSending = prev; }
        // M4: a CLI thread is busy only at its UserPromptSubmit hook. Busy from the send, so no gated turn opens
        // between the typed message and its submit. (A Pretty send fires its own 'busy' event.)
        if (!d.threads.get(tid)?.structured) this.setBusy(tid, true);
      },
      startPhase: (tid) => (d.threads.get(tid)?.structured ? 'open' : 'pending'),
      cwd: (tid) => d.threads.get(tid)?.cwd ?? null,
      isBusy: (tid) => this.busy.has(tid) || this.inFlight(tid) > 0,
      dialogOpen: (tid) => this.dialogOpen(tid),
      share: (id) => this.pipelineShare(id),
      sendState: (id, pid, state, reason, text) => this.sendState(id, pid, state, reason, text),
      notifyFlagged: (share, p) => this.notifyFlagged(share, p),
      changed: (tid) => this.changed(tid, 'interact'),
      released: (tid) => this.release(tid),
      now: () => this.now(),
    });
    // Turns left from the last run stay closed (deny every tool) until the owner's next turn.
    try { d.turns.closeAllOnBoot?.(); } catch (err) { console.warn('[share] cannot close the viewer turns of the last run:', err instanceof Error ? err.message : err); }
    // The thread's live stream. One listener each, for every thread; a thread with no live share is skipped at once.
    if (d.journal?.onAppend) this.unsubs.push(d.journal.onAppend((tid, seq) => this.onJournalAppend(tid, seq)));
    if (d.live) this.unsubs.push(d.live.onChange((tid) => this.onLiveChange(tid)));
    if (d.viewState) this.unsubs.push(d.viewState.onChange((tid) => this.threadStateChanged(tid)));
    if (d.pty) {
      const onData = (tid: string, data: string) => this.onPtyData(tid, data);
      const onResize = (tid: string, cols: number, rows: number) => this.withLive(tid, (l) => { if (l.row.kind === 'cli') l.conn.send({ t: 'resize', cols, rows }); });
      const onExit = (tid: string) => this.turnEnded(tid, 'exit');
      d.pty.on('data', onData); d.pty.on('resize', onResize); d.pty.on('exit', onExit);
      this.unsubs.push(() => { d.pty?.off('data', onData); d.pty?.off('resize', onResize); d.pty?.off('exit', onExit); });
    }
    for (const m of d.managers ?? []) {
      const onBusy = (tid: string) => this.setBusy(tid, true);
      const onStop = (tid: string) => this.turnEnded(tid, 'stop');
      const onExitM = (tid: string) => this.turnEnded(tid, 'exit');
      // A question for the owner (AskUserQuestion) waits: the viewer page shows a read-only notice. A gated tool
      // that waits for the owner's approval is the owner's control, not shown.
      const onPermission = (tid: string, p?: { toolName?: unknown; questions?: unknown }) => {
        const ask = p?.toolName === 'AskUserQuestion' || (Array.isArray(p?.questions) && p.questions.length > 0);
        if (ask) this.questions.add(tid); else this.questions.delete(tid);
        this.threadStateChanged(tid);
      };
      const onCleared = (tid: string) => { if (this.questions.delete(tid)) this.threadStateChanged(tid); };
      m.on('busy', onBusy);
      m.on('permission', onPermission);
      m.on('permission-cleared', onCleared);
      for (const e of TURN_STOPS) m.on(e, onStop);
      for (const e of TURN_EXITS) m.on(e, onExitM);
      this.unsubs.push(() => {
        m.off('busy', onBusy); m.off('permission', onPermission); m.off('permission-cleared', onCleared);
        for (const e of TURN_STOPS) m.off(e, onStop); for (const e of TURN_EXITS) m.off(e, onExitM);
      });
    }
  }

  private now(): number { return this.d.now?.() ?? Date.now(); }
  private inFlight(tid: string): number { try { return this.d.inFlight?.(tid) ?? 0; } catch { return 0; } }

  // ── settings ────────────────────────────────────────────────────────────────

  settings(): ShareServerSettings { return this.d.config.settings(); }
  updateSettings(body: ShareServerUpdate): ShareServerSettings {
    const before = this.d.config.effective();
    const out = this.d.config.update(body);
    // "Use my own server": each live share there ends (DELETE with the token), then the token makes no more shares
    // (DELETE /api/installs/me) and is forgotten (Fable M2). The shares end here too: their links were on the free relay.
    if (before.hosted && !this.d.config.effective().hosted) {
      const ids = listLiveShares(this.d.db).map((r) => r.id);
      for (const id of ids) this.endLocal(id);
      this.dropInstall(before.url, ids);
    } else if (before.url && before.url !== this.d.config.effective().url) {
      // Another server (Fable re-review M-4): each live share made on the earlier one ends there (DELETE with that
      // server's secret: it never goes to the new server), and here. A link never outlives the server it names.
      const rows = listLiveShares(this.d.db).filter((r) => (r.server ?? before.url) === before.url);
      for (const r of rows) this.endLocal(r.id);
      this.deleteOn(before.url, before.secret, rows.map((r) => r.id));
    }
    this.secretsCache = null;
    this.checkSecret();
    return out;
  }

  /** The owner secret the host sockets last connected with (security review 2, L1). */
  private knownSecret: string | null | undefined;
  /** A new owner secret (Settings, or `share-server rotate` on the store): every host socket connects again. */
  private checkSecret(): void {
    let cur: string | null;
    try { cur = this.d.config.effective().secret; } catch { return; }
    if (this.knownSecret !== undefined && cur !== this.knownSecret) {
      for (const l of this.live.values()) { try { l.conn.reconnect?.(); } catch { /* the next connect reads it */ } }
    }
    this.knownSecret = cur;
  }
  testServer(): Promise<ShareServerTest> {
    const c = this.d.config.effective();
    if (c.hosted && c.url) return testHostedRelay(c.url, this.d.fetch ?? fetch);
    return testShareServer(this.d.config.read(), this.d.fetch ?? fetch);
  }

  // ── the free relay (hosted) ─────────────────────────────────────────────────

  private registering: Promise<void> | null = null;
  /** The free relay's notices per thread and mode (`<tid>:<mode>`): why a share ended there. */
  private notices = new Map<string, NonNullable<ThreadShares['notice']>>();

  /** On the free relay with no token yet: register this install once (its first share). */
  private async ensureServer(): Promise<void> {
    const c = this.d.config.effective();
    if (c.hosted && c.url && !c.secret) {
      const url = c.url;
      this.registering ??= (async () => {
        try { this.d.config.saveInstallToken(await registerInstall(url, this.d.fetch ?? fetch)); }
        catch (e) { throw e instanceof InstallError ? new ShareError(e.status, e.code, e.message) : e; }
        finally { this.registering = null; }
      })();
      await this.registering;
    }
    this.server();
  }

  /** DELETE shares on a server this daemon no longer uses, with that server's own secret (best effort). */
  private deleteOn(url: string, secret: string | null, ids: string[]): void {
    if (!secret || !ids.length) return;
    const f = this.d.fetch ?? fetch;
    for (const id of ids) {
      // Done on an answer that is final (ok, gone, refused); again on no answer, a busy or a server error.
      this.withRetries(async () => {
        const res = await f(`${url}/api/shares/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${secret}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) });
        return res.status < 500 && res.status !== 429;
      });
    }
  }

  private dropInstall(url: string | null, shareIds: string[] = []): void {
    const token = this.d.config.installToken();
    this.d.config.clearInstallToken();
    if (!url || !token) return;
    const f = this.d.fetch ?? fetch;
    void (async () => {
      for (const id of shareIds) {
        await f(`${url}/api/shares/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => null);
      }
      await revokeInstall(url, token, f).catch(() => {});
    })();
  }

  /** On the free relay a link ends within 24 hours (View only) or 8 hours (Interact); no end is 24 hours. */
  private capMinutes(mode: ShareMode, minutes: number | null): number | null {
    if (!this.d.config.effective().hosted) return minutes;
    const cap = mode === 'view' ? 24 * 60 : 8 * 60;
    return minutes === null ? cap : Math.min(minutes, cap);
  }

  private notice(terminalId: string, mode: ShareMode, code: string): void {
    const message = RELAY_WORDS[code];
    if (message) this.notices.set(`${terminalId}:${mode}`, { mode, code, message, at: this.now() });
  }

  // ── reads ───────────────────────────────────────────────────────────────────

  private interactAllowed(tid: string): boolean { return harnessFeatures(this.d.threads.get(tid)?.type).shareInteract && (this.d.gateReady?.(tid) ?? true); }

  private info(row: ShareRow): ShareInfo {
    const l = this.live.get(row.id);
    // The share's own server (Fable L8); an older row has none and takes the one in the settings.
    let url = row.server ?? '';
    if (!url) try { url = this.d.config.effective().url ?? ''; } catch { /* an unreadable share-server.json: no link */ }
    return {
      // The key rides in the fragment (`#k=`): a browser never sends it to the relay (protocol 2, e2e.ts).
      id: row.id, terminalId: row.terminalId, url: url ? `${url}/${row.id}${row.key ? `#${KEY_FRAGMENT}=${row.key}` : ''}` : '', pin: row.pin,
      kind: row.kind, mode: row.mode, tools: [...row.tools], approval: row.approval, history: row.history, maskSecrets: row.maskSecrets, images: row.images, tabs: [...row.tabs], expiresAt: row.expiresAt, createdAt: row.createdAt,
      hostOnline: !!l?.conn.online,
      viewers: (l?.viewers ?? []).map((v) => ({ vid: v.vid, name: v.name })),
      pending: this.pipeline.pending(row.id).map(({ pid, vid, name, text, length, reason, at, viewerEdited, rev, image }) => ({
        pid, vid, name, text, length, reason, at, ...(viewerEdited ? { viewerEdited } : {}), rev,
        ...(image ? { image: { mediaType: image.mediaType, width: image.width, height: image.height, bytes: image.bytes } } : {}),
      })),
      queued: this.pipeline.queued(row.id),
      interactAllowed: this.interactAllowed(row.terminalId),
      viewerTurn: row.mode === 'interact' ? this.viewerTurnOf(row.terminalId) : null,
    };
  }

  private viewerTurnOf(tid: string): ShareInfo['viewerTurn'] {
    const t = this.d.turns.get(tid);
    // A done turn is over for the owner (its gate only denies a late tool call until the next message).
    return t && t.phase !== 'done' ? { phase: t.phase, name: t.name } : null;
  }

  /** The live shares (GET /api/shares). */
  list(): ShareInfo[] { return listLiveShares(this.d.db).map((r) => this.info(r)); }

  /** The live shares of a thread, one slot per mode (GET /api/terminals/:tid/share). */
  forTerminal(terminalId: string): ThreadShares {
    const out: ThreadShares = { view: null, interact: null };
    for (const row of liveSharesFor(this.d.db, terminalId)) out[row.mode] = this.info(row);
    const notice = [this.notices.get(`${terminalId}:view`), this.notices.get(`${terminalId}:interact`)].filter((n) => !!n).sort((a, b) => b!.at - a!.at)[0];
    if (notice) out.notice = notice;
    return out;
  }

  // ── create, change, stop ────────────────────────────────────────────────────

  private server(): { url: string; secret: string } {
    const c = this.d.config.effective();
    if (!c.url || !c.secret) throw new ShareError(409, 'share_server_not_configured', 'Set up a share server first (Settings → Sharing).');
    return { url: c.url, secret: c.secret };
  }

  /** `id` null: the free relay's create (POST /api/shares), where the relay picks and signs the id. */
  private async relay(method: 'POST' | 'PATCH' | 'DELETE', id: string | null, body?: unknown): Promise<Response> {
    const { url, secret } = this.server();
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(`${url}/api/shares${id ? `/${id}` : ''}`, {
        method,
        headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: 'error', // a redirect never takes the owner secret to another host (security review 2, L2)
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ShareError(502, 'share_server_unreachable', `Cannot reach the share server: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 401) throw new ShareError(502, 'share_server_refused', 'The share server refused the owner secret.');
    if (res.status === 403 || res.status === 429 || res.status === 503) {
      // The free relay's final refusals, in plain words that name the way out.
      const b = (await res.clone().json().catch(() => null)) as { error?: unknown } | null;
      const code = typeof b?.error === 'string' ? b.error : res.headers.get('x-lw-error');
      if (code && (code === 'relay_budget' || code === 'install_quota' || code === 'banned')) throw new ShareError(res.status, code, RELAY_WORDS[code]);
    }
    if (res.status === 429) throw new ShareError(429, 'share_server_busy', 'The share server is rate limiting. Try again in a minute.');
    if (res.status === 404 || res.status === 410) throw new ShareError(410, 'share_gone', 'The share server has ended this share.');
    if (!res.ok) throw new ShareError(502, 'share_server_error', `The share server answered ${res.status}.`);
    return res;
  }

  private parseBody(body: unknown, partial: boolean): { mode?: ShareMode; tools?: string[]; minutes?: number | null; approval?: ApprovalMode; history?: boolean; maskSecrets?: boolean; images?: boolean; tabs?: string[] } {
    const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const out: { mode?: ShareMode; tools?: string[]; minutes?: number | null; approval?: ApprovalMode; history?: boolean; maskSecrets?: boolean; images?: boolean; tabs?: string[] } = {};
    if (b.images !== undefined) {
      if (typeof b.images !== 'boolean') throw new ShareError(400, 'bad_images', 'images must be true or false.');
      out.images = b.images;
    }
    if (b.tabs !== undefined) {
      if (!isTabIds(b.tabs)) throw new ShareError(400, 'bad_tabs', `tabs must be a list of at most ${TAB_LIMITS.tabsMax} tab ids ("files", "<plugin>:<tab>").`);
      out.tabs = [...b.tabs];
    }
    if (b.maskSecrets !== undefined) {
      if (typeof b.maskSecrets !== 'boolean') throw new ShareError(400, 'bad_mask_secrets', 'maskSecrets must be true or false.');
      out.maskSecrets = b.maskSecrets;
    }
    if (b.history !== undefined) {
      if (typeof b.history !== 'boolean') throw new ShareError(400, 'bad_history', 'history must be true or false.');
      out.history = b.history;
    }
    if (b.approval !== undefined) {
      if (!validApproval(b.approval)) throw new ShareError(400, 'bad_approval', 'approval must be "ask", "filter" or "allow".');
      out.approval = b.approval;
    }
    if (b.mode !== undefined || !partial) {
      if (b.mode !== 'view' && b.mode !== 'interact') throw new ShareError(400, 'bad_mode', 'mode must be "view" or "interact".');
      out.mode = b.mode;
    }
    if (b.tools !== undefined) {
      if (!validTools(b.tools)) throw new ShareError(400, 'bad_tools', 'tools must be a list of at most 64 tool names.');
      out.tools = [...(b.tools as string[])];
    }
    if (b.minutes !== undefined) {
      const m = b.minutes;
      if (!validMinutes(m)) throw new ShareError(400, 'bad_minutes', 'minutes must be a positive whole number, or null for no end.');
      out.minutes = m;
    }
    return out;
  }

  private title(tid: string): string { return (this.d.threads.get(tid)?.label ?? 'Thread').slice(0, LIMITS.titleMaxChars); }

  /**
   * Start sharing a thread in one mode. A thread has at most one live share per mode: a second one
   * in the same mode is 409 `exists` (the owner ends the first, or changes it with PATCH).
   */
  async create(terminalId: string, body: unknown): Promise<ShareInfo> {
    const thread = this.d.threads.get(terminalId);
    if (!thread) throw new ShareError(404, 'not_found', 'Thread not found.');
    const p = this.parseBody(body, false);
    const mode: ShareMode = p.mode!;
    if (liveShareFor(this.d.db, terminalId, mode)) throw new ShareError(409, 'exists', `This thread already has a live ${mode} share.`);
    if (mode === 'interact' && !this.interactAllowed(terminalId)) {
      throw new ShareError(400, 'interact_not_allowed', 'Only a Claude Code thread with the tool gate can be shared to interact. Restart the thread, or share it to view.');
    }
    await this.ensureServer();
    const defaults = this.d.config.read().defaults;
    const approval = p.approval ?? defaults.approval;
    const tools = mode === 'interact' ? (p.tools ?? defaults.tools) : (p.tools ?? []);
    const minutes = this.capMinutes(mode, p.minutes === undefined ? defaults.minutes : p.minutes);
    const combo = comboProblem({ mode, minutes, tools, approval }) ?? toolsProblem(tools, approval, thread.mcpServers ?? []);
    if (combo) throw new ShareError(400, 'bad_share', combo);
    const tabs = p.tabs ?? [];
    this.checkTabs(thread, tabs, []);
    const now = this.now();
    const kind: ShareKind = thread.structured ? 'pretty' : 'cli';
    const images = p.images === true;
    if (images) this.checkImages(mode, kind, approval);
    const row: Omit<ShareRow, 'endedAt'> = {
      id: newShareId(), terminalId, kind, mode, tools, approval, history: p.history === true, maskSecrets: p.maskSecrets ?? defaults.maskSecrets, images, tabs,
      // The owner's tool-calls choice: a second link of the thread starts with the one the first link has.
      toolCalls: this.livesOf(terminalId).some((l) => l.row.toolCalls),
      startSeq: kind === 'pretty' ? (this.d.journal?.page(terminalId, { limit: 1 }).lastSeq ?? 0) : 0,
      pin: newPin(), key: newShareKey(), seen: {}, hwm: 0, server: null, expiresAt: minutes === null ? null : now + minutes * 60_000, createdAt: now,
    };
    const pinSalt = newPinSalt();
    const ownerName = this.ownerName();
    // Protocol 2 (e2e.ts): the relay gets no title, no tool names and no owner name (only its salted hash, so a
    // viewer cannot join under it). The viewers get the title and the name in the sealed meta frame.
    const create: CreateShareBody & ShareImagesSetting = {
      v: PROTOCOL_VERSION, id: row.id, kind: row.kind, mode: row.mode, tools: [], expiresAt: row.expiresAt, title: '', tabs,
      pinSalt, pinHash: hashPin(pinSalt, row.pin), ...(ownerName ? { ownerNameHash: ownerNameHash(pinSalt, ownerName) } : {}), images,
    };
    let got: { id?: unknown; protocol?: unknown } | null;
    // The server the share is made on stays the share's (Fable L8): its link and host socket never follow a settings change.
    const madeOn = this.server().url;
    if (this.d.config.effective().hosted) {
      // The free relay picks and signs the id (an unknown id never wakes a room there).
      got = (await (await this.relay('POST', null, create)).json().catch(() => null)) as { id?: unknown; protocol?: unknown } | null;
      if (typeof got?.id !== 'string' || !/^[a-z2-7]{12}$/.test(got.id)) throw new ShareError(502, 'share_server_error', 'The free relay did not send a share id.');
      row.id = got.id;
    } else {
      got = (await (await this.relay('POST', row.id, create)).json().catch(() => null)) as { protocol?: unknown } | null;
    }
    // An older relay takes the create but cannot carry sealed frames (and would keep a plain title): end it there.
    if (typeof got?.protocol !== 'number' || got.protocol < PROTOCOL_VERSION) {
      void this.relay('DELETE', row.id).catch(() => {});
      throw new ShareError(502, 'relay_outdated', RELAY_OUTDATED);
    }
    this.notices.delete(`${terminalId}:${mode}`);
    // A second create in this mode raced this one while the relay answered: keep the first, end ours.
    if (liveShareFor(this.d.db, terminalId, mode)) {
      void this.relay('DELETE', row.id).catch(() => {});
      throw new ShareError(409, 'exists', `This thread already has a live ${mode} share.`);
    }
    insertShare(this.d.db, { ...row, server: madeOn });
    if (thread.status === 'working') this.busy.add(terminalId);
    this.goLive(getShare(this.d.db, row.id)!);
    this.changed(terminalId, mode);
    return this.info(getShare(this.d.db, row.id)!);
  }

  /**
   * Change the tools, the approval or the end time (minutes from now; null = no end) of the thread's
   * share in `mode`. The mode is fixed at create: a body that changes it is 400 `mode_fixed`.
   */
  async patch(terminalId: string, mode: ShareMode, body: unknown): Promise<ShareInfo> {
    const row = liveShareFor(this.d.db, terminalId, mode);
    if (!row) throw new ShareError(404, 'no_share', `This thread has no live ${mode} share.`);
    const p = this.parseBody(body, true);
    if (p.mode !== undefined && p.mode !== row.mode) throw new ShareError(400, 'mode_fixed', 'The mode is set when the share starts. Start a share in the other mode instead.');
    const tools = p.tools ?? row.tools;
    const minutes = p.minutes === undefined ? undefined : this.capMinutes(mode, p.minutes);
    let expiresAt = minutes === undefined ? row.expiresAt : minutes === null ? null : this.now() + minutes * 60_000;
    // The free relay counts the cap from the creation time (Fable H3): show the end time the relay keeps.
    if (expiresAt !== null && this.d.config.effective().hosted) expiresAt = Math.min(expiresAt, row.createdAt + (mode === 'view' ? 24 : 8) * 60 * 60_000);
    const approval = p.approval ?? row.approval;
    const maskSecrets = p.maskSecrets ?? row.maskSecrets;
    const combo = comboProblem({ mode, expiresAt, tools, approval }) ?? toolsProblem(tools, approval, this.d.threads.get(terminalId)?.mcpServers ?? []);
    if (combo) throw new ShareError(400, 'bad_share', combo);
    // Allow images: asked for, it must fit the link; a switch to Always allow turns it off (Fable review H1).
    if (p.images === true) this.checkImages(mode, row.kind, approval);
    const images = p.images ?? (row.images && approval !== 'allow');
    const tabs = p.tabs ?? row.tabs;
    const thread = this.d.threads.get(terminalId);
    if (p.tabs !== undefined && thread) this.checkTabs(thread, tabs, row.tabs);
    // The relay keeps mode, tools, the end time, the images switch and the tabs; the approval policy is this
    // computer's alone. A tab turned off goes from the room (and its cache) in this same PATCH: a failure is the
    // owner's to see (Fable, item 4).
    try {
      // Protocol 2: no title and no tool names to the relay (the viewers get the title sealed, in the meta frame).
      await this.relay('PATCH', row.id, { mode, tools: [], expiresAt, title: '', images, tabs });
    } catch (err) {
      // The relay no longer has it: the share is over for good (never re-created under the same id or PIN).
      if (err instanceof ShareError && err.code === 'share_gone') this.endLocal(row.id);
      throw err;
    }
    const history = p.history ?? row.history;
    updateShare(this.d.db, row.id, { tools, approval, expiresAt, maskSecrets, images, tabs, history });
    const next = getShare(this.d.db, row.id)!;
    const l = this.live.get(row.id);
    if (l) { l.row = next; this.armExpiry(l); this.sendMeta(l); }
    // History went off while live: the blocks that stream now send no more live text (Fable review L6).
    if (l && row.history && !history) for (const k of this.openBlockKeys(next)) l.liveSkip.add(k);
    // Show earlier messages changed: the room gets a new snapshot (masked like every frame). The viewers' pages and
    // the relay's stored snapshot (for a late joiner) take it whole: ON fills in the earlier items above, OFF drops
    // them. The tabs go again too, as their floor (tabSince) follows the switch.
    if (l && history !== row.history) {
      this.sendSnapshot(row.id);
      this.sendTabs(l);
    }
    // Images went off: every waiting or queued message with an image is blocked now (the pump checks again anyway).
    if (!imagesAllowed(next)) this.pipeline.dropImages(row.id);
    if (l && p.tabs !== undefined && (tabs.length !== row.tabs.length || tabs.some((t) => !row.tabs.includes(t)))) this.sendTabs(l, true);
    // M7: a new approval, or a new tool that needs "ask": the queued prompts the owner did not approve go back to the owner.
    if (approval !== row.approval || tools.some((t) => needsAsk(t) && !row.tools.includes(t))) this.pipeline.requeueForOwner(row.id);
    this.changed(terminalId, mode);
    return this.info(next);
  }

  /** Stop the thread's share in `mode` (the owner): the relay ends the room, then this side. The other mode's share goes on. */
  async stop(terminalId: string, mode: ShareMode): Promise<void> {
    const row = liveShareFor(this.d.db, terminalId, mode);
    if (!row) return;
    let err: unknown = null;
    try { await this.relay('DELETE', row.id); } catch (e) { err = e; }
    this.endLocal(row.id);
    if (err && !(err instanceof ShareError && err.code === 'share_server_not_configured')) console.warn('[share] the relay did not confirm the end:', err instanceof Error ? err.message : err);
  }

  /**
   * The owner approves a waiting prompt (POST /api/shares/:id/prompts/:pid/approve). `body` is the JSON body:
   * `rev` (required, Fable H1) is the revision of the text the owner's card showed: missing or not a whole number is
   * 400 `bad_rev`, another revision than the waiting one is 409 `prompt_changed` (nothing goes in). `text` (optional):
   * the owner's edit, cleaned like a viewer prompt; a bad one is 400 `bad_text` and the prompt still waits.
   * `image` (optional): only `false`, the owner removes the viewer's image (any other value is 400 `bad_image`).
   * The text may be empty only while the image goes with it.
   */
  approve(shareId: string, pid: string, body: unknown): boolean {
    const b = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as { rev?: unknown; text?: unknown; image?: unknown };
    // `image: false`: the owner removes the viewer's image (never swaps it).
    if (b.image !== undefined && b.image !== false) throw new ShareError(400, 'bad_image', 'image may only be false (remove the image).');
    const dropImage = b.image === false;
    const hasImage = !!this.pipeline.image(shareId, pid);
    let text: string | undefined;
    if (b.text !== undefined) {
      const e = editedPromptText(b.text, hasImage && !dropImage);
      if ('error' in e) throw new ShareError(400, 'bad_text', e.error);
      text = e.text;
    }
    if (typeof b.rev !== 'number' || !Number.isSafeInteger(b.rev) || b.rev < 1) throw new ShareError(400, 'bad_rev', 'rev must be the revision of the message you saw.');
    try { return this.pipeline.approve(shareId, pid, b.rev, text, { dropImage }); } catch (err) {
      if (err instanceof PromptEditError) throw new ShareError(400, 'bad_text', err.message);
      if (err instanceof PromptStaleError) throw new ShareError(409, 'prompt_changed', err.message);
      throw err;
    }
  }

  /** Why "Allow images" cannot be on for this link (400 `bad_images`), or nothing. */
  private checkImages(mode: ShareMode, kind: ShareKind, approval: ApprovalMode): void {
    if (mode !== 'interact') throw new ShareError(400, 'bad_images', 'Images are for an Interact link only.');
    if (kind !== 'pretty') throw new ShareError(400, 'bad_images', 'Images need a Pretty thread.');
    if (approval === 'allow') throw new ShareError(400, 'bad_images', 'Images need Ask me or AI filter: an image always waits for you.');
  }

  /** The canonical bytes of a waiting or queued viewer image (GET /api/shares/:id/prompts/:pid/image), or null. */
  promptImage(shareId: string, pid: string): { mediaType: string; data: Buffer } | null {
    const img = this.pipeline.image(shareId, pid);
    return img ? { mediaType: img.mediaType, data: Buffer.from(img.data, 'base64') } : null;
  }

  /**
   * The owner stops a viewer's turn (POST /api/terminals/:tid/share/stop-turn): the gate denies every
   * tool until the owner's next turn, the owner's held input goes, and the thread is interrupted.
   */
  stopTurn(terminalId: string): boolean {
    if (!this.pipeline.stopTurn(terminalId)) return false;
    try { this.d.threads.interrupt?.(terminalId); } catch (err) { console.warn('[share] cannot interrupt the thread:', err instanceof Error ? err.message : err); }
    this.changed(terminalId, 'interact');
    return true;
  }

  /**
   * The owner in presence and draft frames: always OWNER_WHO, never the name (Fable M1: `who` is a plain routing
   * field, so the relay would read it). The viewers' pages take the name from the sealed meta frame only.
   */
  private ownerWho(): Who { return OWNER_WHO; }

  private ownerName(): string | null {
    try { const n = this.d.ownerName?.(); return n && n.trim() ? n.trim().slice(0, LIMITS.nameMaxChars) : null; } catch { return null; }
  }
  decline(shareId: string, pid: string): boolean { return this.pipeline.decline(shareId, pid); }

  /** Mark a share ended here: its socket closes, its prompts are dropped. */
  private endLocal(shareId: string, why?: string): void {
    const row = getShare(this.d.db, shareId);
    if (row && why) this.notice(row.terminalId, row.mode, why);
    endShareRow(this.d.db, shareId, this.now());
    const l = this.live.get(shareId);
    if (l) {
      this.live.delete(shareId);
      const ids = this.byTerminal.get(l.row.terminalId);
      ids?.delete(shareId);
      if (ids && !ids.size) this.byTerminal.delete(l.row.terminalId);
      for (const t of [l.expiry, l.ptyTimer, l.itemsTimer, l.liveTimer]) if (t) clearTimeout(t);
      l.conn.close();
    }
    this.pipeline.dropShare(shareId);
    if (row) {
      // A viewer turn of this share that still runs keeps its gate until the turn ends.
      this.sendOwners(row.terminalId, { t: 'viewers', list: [], mode: row.mode, shareId: row.id });
      this.changed(row.terminalId, row.mode);
    }
  }

  // ── the live side ───────────────────────────────────────────────────────────

  /** Restore the live shares at daemon start: reconnect each, end the ones that expired. */
  restore(): void {
    for (const row of listLiveShares(this.d.db)) {
      // A share from before end-to-end encryption (no key): its viewers' pages cannot open sealed frames, and its
      // room would keep a plain title. It ends; the owner makes a new link (the notice says so).
      if (!row.key) {
        this.deleteOnRelay(row.id);
        this.endLocal(row.id, 'e2e_upgrade');
        continue;
      }
      if (row.expiresAt !== null && row.expiresAt <= this.now()) {
        this.deleteOnRelay(row.id);
        this.endLocal(row.id);
        continue;
      }
      const thread = this.d.threads.get(row.terminalId);
      if (!thread) { this.deleteOnRelay(row.id); this.endLocal(row.id); continue; }
      if (thread.status === 'working') this.busy.add(row.terminalId);
      try { this.goLive(row); } catch (err) { console.warn('[share] cannot restore share', row.id, err instanceof Error ? err.message : err); }
    }
  }

  /** The retry timers of deleteOnRelay (shutdown clears them). */
  private deleteRetries = new Set<ReturnType<typeof setTimeout>>();
  /**
   * DELETE a room on the relay, with retries (deploy hygiene): a relay that is down or busy gets it again after each
   * wait of RELAY_DELETE_RETRY_MS. A 404/410 (gone), a refused secret or an unset server ends the tries. Timers are
   * unref'd: they never keep the daemon up.
   */
  private deleteOnRelay(id: string): void {
    this.withRetries(() => this.relay('DELETE', id).then(() => true, (err: unknown) => {
      const code = err instanceof ShareError ? err.code : '';
      return ['share_gone', 'share_server_refused', 'share_server_not_configured'].includes(code);
    }));
  }

  /** Run `once` (true: done) until it is done, waiting RELAY_DELETE_RETRY_MS between tries; shutdown stops it. */
  private withRetries(once: () => Promise<boolean>, attempt = 0): void {
    if (this.stopped) return;
    void once().catch(() => false).then((done) => {
      const wait = RELAY_DELETE_RETRY_MS[attempt];
      if (done || wait === undefined || this.stopped) return;
      const t = setTimeout(() => { this.deleteRetries.delete(t); this.withRetries(once, attempt + 1); }, wait);
      (t as { unref?: () => void }).unref?.();
      this.deleteRetries.add(t);
    });
  }

  private goLive(row: ShareRow): void {
    if (this.stopped || this.live.has(row.id)) return;
    const cur = this.server();
    // The host socket goes to the share's own server (Fable L8); the secret goes with it only while that is the
    // server in the settings (the `secret` callback below).
    const url = row.server ?? cur.url;
    const secret = cur.secret;
    if (this.knownSecret === undefined) this.knownSecret = secret;
    // Every frame is sealed after the mask (ViewerFrames → maskFrame → HostConnection.send → seal). A share with no
    // key never goes live (Fable L1): its frames would leave plain.
    if (!row.key) throw new ShareError(409, 'share_no_key', 'This link has no end-to-end key. End it and share again.');
    const seal = new ShareSeal({
      shareId: row.id, key: row.key, pin: row.pin, seen: row.seen, hwm: row.hwm, now: () => this.now(),
      onPromptSeen: (seen) => { try { saveSeen(this.d.db, row.id, seen); } catch { /* kept in memory */ } },
      onHwm: (hwm) => { try { saveHwm(this.d.db, row.id, hwm); } catch { /* the clock is the floor then */ } },
      // A viewer's message that came too late or twice is never dropped in silence (Fable M3, L9).
      onStale: (f) => this.onStaleFrame(row.id, f),
    });
    const opts: HostConnectionOptions = {
      seal,
      // Read at each connect (security review 2, L1): a rotated secret takes effect at the next connect. Only while
      // the server is still the one this socket goes to: a secret never goes to another host.
      url: hostSocketUrl(url, row.id), secret: () => { try { const c = this.d.config.effective(); return c.url === url ? c.secret : null; } catch { return null; } },
      onOpen: () => {
        const lm = this.live.get(row.id);
        if (lm) this.sendMeta(lm);
        this.sendSnapshot(row.id);
        const l0 = this.live.get(row.id);
        if (l0) { this.sendThreadState(l0, true); this.sendTabs(l0); l0.liveStream.reset(); this.scheduleLive(l0); }
      },
      onFrame: (f) => this.onRoomFrame(row.id, f),
      onStatus: () => this.changed(row.terminalId, row.mode),
      onGone: () => this.endLocal(row.id),
      // A final code: the room may still be up on the relay (it holds a live slot); end it there too (Fable M2).
      onFinal: (code) => { void this.relay('DELETE', row.id).catch(() => {}); this.endLocal(row.id, code); },
    };
    const raw = (this.d.connect ?? ((o) => new HostConnection(o)))(opts);
    // Every frame that leaves this computer has the known secrets masked (review item 8), and always: no notice, no
    // viewer tag, no path of this computer, no daemon URL (viewer-scrub.ts; the e2e leaks of 2026-12-01).
    // Read the share's Hide secrets switch at each frame: a PATCH takes effect at once.
    const out = new ViewerFrames((f) => raw.send(maskFrame(f, this.secrets(this.live.get(row.id)?.row.maskSecrets ?? row.maskSecrets), this.scrubContext())), this.d.ptyHoldMs ?? PTY_HOLD_MS);
    const conn: HostLike = {
      start: () => raw.start(),
      close: () => { out.close(); raw.close(); },
      reconnect: () => raw.reconnect?.(),
      send: (f) => out.send(f),
      get online() { return raw.online; },
      get bufferedAmount() { return raw.bufferedAmount ?? 0; },
    };
    const l: Live = {
      row, conn, seal, pidVid: new Map(), resyncAt: 0, viewers: [], expiry: null, ptyChunks: [], ptyTimer: null, lastSeq: 0, dirtySeqs: new Set(), itemsTimer: null,
      liveStream: new LiveStream(), liveTimer: null, liveAt: 0, liveSkip: row.history ? new Set() : this.openBlockKeys(row),
      draftTimes: [], presenceTimes: [], scrollTimes: [], ptySince: [], ptySinceBytes: 0, activity: new Map(), filesTimes: new Map(), filesRoom: [],
      lastState: null, olderTimes: new Map(), olderRoom: [], olderBytes: new Map(), olderRoomBytes: [],
    };
    this.live.set(row.id, l);
    this.secretsCache = null; // the new PIN is masked from the first frame
    let ids = this.byTerminal.get(row.terminalId);
    if (!ids) this.byTerminal.set(row.terminalId, ids = new Set());
    ids.add(row.id);
    this.armExpiry(l);
    conn.start();
  }

  private armExpiry(l: Live): void {
    if (l.expiry) clearTimeout(l.expiry);
    l.expiry = null;
    if (l.row.expiresAt === null) return;
    const wait = l.row.expiresAt - this.now();
    const fire = () => {
      const cur = this.live.get(l.row.id);
      if (cur !== l) return;
      if (l.row.expiresAt !== null && l.row.expiresAt - this.now() > 1000) { this.armExpiry(l); return; }
      void this.relay('DELETE', l.row.id).catch(() => {});
      this.endLocal(l.row.id);
    };
    l.expiry = setTimeout(fire, Math.max(0, Math.min(wait, MAX_TIMER_MS)));
    l.expiry.unref?.();
  }

  /** Run `f` for each live share of the thread (its view share and its interact share). */
  private withLive(terminalId: string, f: (l: Live) => void): void {
    for (const l of this.livesOf(terminalId)) f(l);
  }

  private livesOf(terminalId: string): Live[] {
    const out: Live[] = [];
    for (const id of this.byTerminal.get(terminalId) ?? []) { const l = this.live.get(id); if (l) out.push(l); }
    return out;
  }

  /** The thread as it is now: one snapshot frame, sent at every (re)connect. */
  snapshotOf(row: ShareRow): HostFrame {
    const tid = row.terminalId;
    const title = this.title(tid);
    const busy = this.busy.has(tid);
    if (row.kind === 'cli') {
      const l0 = this.live.get(row.id);
      // History off: no scrollback, only what the thread printed after the share began.
      let bytes = Buffer.from(row.history ? (this.d.pty?.getBuffer(tid) ?? '') : (l0?.ptySince.join('') ?? ''), 'utf8');
      if (bytes.length > LIMITS.ptyScrollbackMaxBytes) bytes = bytes.subarray(bytes.length - LIMITS.ptyScrollbackMaxBytes);
      const size = this.d.pty?.getSize?.(tid) ?? { cols: 120, rows: 40 };
      return { t: 'snapshot', kind: 'cli', title, busy, data: bytes.toString('base64'), cols: size.cols, rows: size.rows };
    }
    const images = (id: string) => this.d.journal?.image(tid, id) ?? null;
    let items: ShareItem[] = [];
    // The newest window of the journal; with history off, only what came after the share began. Older items are
    // a viewer's to ask for (`older`), down to that start.
    const floor = this.olderFloor(row);
    const page = this.d.journal?.page(tid, { limit: 400 });
    let journalItems = false;
    if (page && (page.items.some((i) => ['user', 'assistant', 'tool', 'result'].includes(i.kind)) || (!row.history && page.lastSeq > 0))) {
      journalItems = true;
      items = page.items.filter((i) => i.seq > floor && viewerShown(i)).map((i) => this.shareItemOf(tid, i));
    } else if (row.history) {
      items = transcriptItems(this.d.threads.transcript?.(tid) ?? [], images);
    } else {
      // No journal and history off: only transcript items from after the share began.
      items = transcriptItems(this.d.threads.transcript?.(tid) ?? [], images).filter((i) => Date.parse(i.at) >= row.createdAt);
    }
    const l = this.live.get(row.id);
    if (l) { l.lastSeq = Math.max(page?.lastSeq ?? 0, row.history ? 0 : row.startSeq); l.dirtySeqs.clear(); }
    const capped = capItems(items);
    // Older items exist: a journal row after the floor, before the oldest item sent (a thread with no journal has none).
    const oldest = capped[0]?.seq;
    const older = journalItems && oldest !== undefined && oldest > floor + 1
      && !!this.d.journal?.page(tid, { beforeSeq: oldest, limit: 1 }).items.some((i) => i.seq > floor);
    return { t: 'snapshot', kind: 'pretty', title, busy, items: capped, older };
  }

  /** The seq a viewer never goes below: 0 with history on, else the share's start. */
  private olderFloor(row: ShareRow): number { return row.history ? 0 : row.startSeq; }

  /** One journal row as a viewer gets it (the snapshot, the live items and the older pages build it the same way). */
  private shareItemOf(tid: string, i: { seq: number; kind: string; at: string; payload: unknown; truncated?: boolean }): ShareItem {
    const images = (id: string) => this.d.journal?.image(tid, id) ?? null;
    return shareItem({ seq: i.seq, kind: i.kind, at: i.at, payload: i.payload, ...(i.truncated ? { truncated: true as const } : {}) }, images);
  }

  /**
   * One older page for a viewer: at most `limit` items before the journal seq `before`, oldest first, never at or
   * below the floor (history off: the share's start). `next` is where it stopped (the next request's `before`);
   * `hasMore`: a row after the floor exists before `next`. Capped in bytes: the page stops before an item that would
   * pass the cap (an item over the cap alone is left out).
   */
  olderPage(row: ShareRow, before: number, limit: number): { items: ShareItem[]; hasMore: boolean; next: number; bytes: number } {
    const j = this.d.journal;
    const floor = this.olderFloor(row);
    const tid = row.terminalId;
    let next = Math.max(floor, before);
    if (!j || next <= floor + 1) return { items: [], hasMore: false, next: Math.min(next, before), bytes: 2 };
    // Each item is measured as it will leave (Fable review L2): the viewer scrub, then the mask (an 8-character
    // secret becomes 12 bytes), so the page the relay checks is never over its cap.
    const secrets = this.secrets(row.maskSecrets);
    const scrub = this.scrubContext();
    const wire = (it: ShareItem): unknown | null => {
      const shown = viewerItems([it]);
      if (!shown.length) return null;
      return (maskFrame({ t: 'items', items: shown } as HostFrame, secrets, scrub) as unknown as { items: unknown[] }).items[0];
    };
    const max = Math.min(OLDER_LIMITS.pageMax, Math.max(1, Math.floor(limit)));
    const out: ShareItem[] = [];
    let bytes = 2;
    let more = true;
    let full = false;
    for (let reads = 0; reads < OLDER_READS_MAX && more && !full; reads++) {
      const page = j.page(tid, { beforeSeq: next, limit: max });
      const rows = page.items.filter((i) => i.seq > floor);
      more = rows.length > 0 && rows.length === page.items.length && page.hasMore !== false;
      for (let k = rows.length - 1; k >= 0; k--) {
        const r = rows[k];
        if (!viewerShown(r)) { next = r.seq; continue; }
        const it = this.shareItemOf(tid, r);
        const out1 = wire(it);
        if (out1 === null) { next = r.seq; continue; } // a notice the frame path drops anyway
        const size = Buffer.byteLength(JSON.stringify(out1)) + 1;
        if (size + 2 > OLDER_PAGE_MAX_BYTES) { next = r.seq; continue; } // alone over the cap: left out
        if (bytes + size > OLDER_PAGE_MAX_BYTES) { full = true; more = true; break; }
        bytes += size;
        out.push(it);
        next = r.seq;
        if (out.length >= max) { full = true; more = more || k > 0; break; }
      }
    }
    out.reverse();
    if (next <= floor + 1) more = false;
    return { items: out, hasMore: more, next, bytes };
  }

  /**
   * The thread's snapshot to the room. `late` (Fable M5): the room asked for it (`resync`); it keeps it for viewers who
   * join and never pushes it to the connected ones, so the frames that wait go first (they still need them).
   */
  private sendSnapshot(shareId: string, late = false): void {
    const l = this.live.get(shareId);
    if (!l) return;
    if (late) {
      if (l.ptyTimer) { clearTimeout(l.ptyTimer); l.ptyTimer = null; }
      const chunk = l.ptyChunks.join('');
      l.ptyChunks = [];
      if (chunk) l.conn.send({ t: 'pty', data: Buffer.from(chunk, 'utf8').toString('base64') });
      if (l.itemsTimer) { clearTimeout(l.itemsTimer); l.itemsTimer = null; this.flushItems(l); }
      l.conn.send({ ...this.snapshotOf(l.row), late: true } as HostFrame);
      return;
    }
    l.ptyChunks = [];
    l.conn.send(this.snapshotOf(l.row));
  }

  /**
   * The title, the owner's name and the tab hints, sealed (protocol 2): the room keeps the last one for a viewer who
   * joins. The hints are here, not in the plain `tabs` list (Fable L4).
   */
  private sendMeta(l: Live): void {
    const ownerName = this.ownerName();
    const hints = this.tabHints(l);
    l.hintsSent = JSON.stringify(hints);
    l.conn.send({ t: 'meta', title: this.title(l.row.terminalId), ...(ownerName ? { ownerName } : {}), ...(Object.keys(hints).length ? { hints } : {}) });
  }

  /** The tabs that are on and available, with their hints (only the owner's side has the hints in plain). */
  private tabInfos(l: Live): TabInfo[] {
    if (!l.row.tabs.length) return [];
    const thread = this.d.threads.get(l.row.terminalId);
    const avail = thread ? this.d.tabs?.available(thread, this.tabSince(l.row)) ?? [] : [];
    const infos: TabInfo[] = [];
    for (const id of l.row.tabs) {
      const t = avail.find((x) => x.id === id);
      if (t) infos.push({ id: t.id, label: t.label, icon: t.icon, ...(t.hint ? { hint: t.hint } : {}) });
    }
    return infos;
  }
  private tabHints(l: Live): Record<string, string> {
    const out: Record<string, string> = {};
    for (const t of this.tabInfos(l)) if (t.hint) out[t.id] = t.hint;
    return out;
  }

  private onJournalAppend(tid: string, seq: number): void {
    this.withLive(tid, (l) => {
      if (l.row.kind !== 'pretty') return;
      l.dirtySeqs.add(seq);
      l.itemsTimer ??= setTimeout(() => { l.itemsTimer = null; this.flushItems(l); }, this.d.itemsBatchMs ?? ITEMS_BATCH_MS);
    });
  }

  private flushItems(l: Live): void {
    const j = this.d.journal;
    if (!j || this.live.get(l.row.id) !== l || !l.conn.online) { l.dirtySeqs.clear(); return; }
    const tid = l.row.terminalId;
    const images = (id: string) => j.image(tid, id) ?? null;
    const out: ShareItem[] = [];
    // Rows that an update changed (same native id): read each again.
    const floor = l.row.history ? 0 : l.row.startSeq;
    for (const seq of [...l.dirtySeqs].filter((s) => s <= l.lastSeq && s > floor).sort((a, b) => a - b)) {
      const it = j.page(tid, { afterSeq: seq - 1, limit: 1 }).items[0];
      if (it && it.seq === seq && viewerShown(it)) out.push(shareItem({ seq: it.seq, kind: it.kind, at: it.at, payload: it.payload, ...(it.truncated ? { truncated: true as const } : {}) }, images));
    }
    l.dirtySeqs.clear();
    const fresh = j.page(tid, { afterSeq: l.lastSeq, limit: 500 });
    for (const it of fresh.items) if (viewerShown(it)) out.push(shareItem({ seq: it.seq, kind: it.kind, at: it.at, payload: it.payload, ...(it.truncated ? { truncated: true as const } : {}) }, images));
    if (fresh.items.length) l.lastSeq = fresh.items[fresh.items.length - 1].seq;
    if (out.length) l.conn.send({ t: 'items', items: capItems(out) });
    // Right after the items: the live frame with the new seq, so a block that is still open shows on at once.
    if (out.length && l.liveStream.open) this.sendLive(l);
  }

  // ── live text (share/live.ts) ──────────────────────────────────────────────

  private onLiveChange(tid: string): void {
    this.withLive(tid, (l) => { if (l.row.kind === 'pretty') this.scheduleLive(l); });
  }

  /** At most LIVE_LIMITS.perSecond live frames a second: the first change goes at once, the next after the interval. */
  private scheduleLive(l: Live): void {
    if (l.liveTimer || !this.d.live || l.row.kind !== 'pretty') return;
    const wait = Math.max(0, l.liveAt + LIVE_INTERVAL_MS - Date.now());
    l.liveTimer = setTimeout(() => { l.liveTimer = null; this.sendLive(l); }, wait);
    l.liveTimer.unref?.();
  }

  /** The keys of the thread's blocks that stream now (Pretty). */
  private openBlockKeys(row: ShareRow): Set<string> {
    if (row.kind !== 'pretty' || !this.d.live) return new Set();
    try { return new Set(this.d.live.blocks(row.terminalId).map((b) => b.key)); } catch { return new Set(); }
  }

  private sendLive(l: Live): void {
    if (!this.d.live || this.live.get(l.row.id) !== l || !l.conn.online) return;
    // No viewer in the room (Fable review L4): nothing leaves. The `viewers` frame of the first one resets the
    // stream and schedules a full frame.
    if (!l.viewers.length) return;
    // An item written since the last items frame goes first: the block it ended leaves the live list only after it.
    if (l.itemsTimer) { clearTimeout(l.itemsTimer); l.itemsTimer = null; this.flushItems(l); }
    const tid = l.row.terminalId;
    let source: LiveSource[];
    try { source = this.d.live.blocks(tid); } catch { return; }
    if (l.liveSkip.size) {
      for (const k of [...l.liveSkip]) if (!source.some((b) => b.key === k)) l.liveSkip.delete(k);
      source = source.filter((b) => !l.liveSkip.has(b.key));
    }
    // The WHOLE text of each block is masked here, before LiveStream cuts the part to send (a secret split
    // across two deltas). The frame is masked again on its way out, as every frame is.
    const secrets = this.secrets(l.row.maskSecrets);
    const scrub = this.scrubContext();
    const blocks = source.map((b) => ({ ...b, text: liveText(b.text, b.kind, secrets, scrub) }));
    const frame = l.liveStream.frame(blocks, l.lastSeq, Date.now());
    if (!frame) return;
    l.liveAt = Date.now();
    l.conn.send(frame);
  }

  private onPtyData(tid: string, data: string): void {
    this.withLive(tid, (l) => {
      if (l.row.kind !== 'cli') return;
      // Kept also with history on: the owner may turn it off while live, and the snapshot then needs these bytes.
      l.ptySince.push(data);
      l.ptySinceBytes += data.length;
      while (l.ptySinceBytes > LIMITS.ptyScrollbackMaxBytes && l.ptySince.length > 1) l.ptySinceBytes -= l.ptySince.shift()!.length;
      if (!l.conn.online) return;
      l.ptyChunks.push(data);
      l.ptyTimer ??= setTimeout(() => {
        l.ptyTimer = null;
        if (this.live.get(l.row.id) !== l) return;
        const chunk = l.ptyChunks.join('');
        l.ptyChunks = [];
        if (chunk) l.conn.send({ t: 'pty', data: Buffer.from(chunk, 'utf8').toString('base64') });
      }, this.d.ptyBatchMs ?? PTY_BATCH_MS);
    });
  }

  private setBusy(tid: string, busy: boolean): void {
    const was = this.busy.has(tid);
    if (busy) this.busy.add(tid); else this.busy.delete(tid);
    if (was !== busy) this.withLive(tid, (l) => { l.conn.send({ t: 'busy', busy }); });
    this.threadStateChanged(tid);
  }

  // ── the state frame (one renderer, 2026-12-02) ─────────────────────────────

  /**
   * The thread's state for the viewer page: a turn runs (also while a question waits: the CLI is parked, the
   * turn is not over), a compaction runs, a model call is retried, the agent login is signed out, a question
   * waits. Booleans and numbers only; it goes through the same mask and scrub as every frame.
   */
  stateFrameOf(tid: string, toolCalls = false): StateFrame {
    let v: ThreadViewState = { compacting: false, retry: null, signedOut: false };
    try { if (this.d.viewState) v = this.d.viewState.of(tid); } catch { /* the frame goes with busy only */ }
    const question = this.questions.has(tid);
    return {
      t: 'state', busy: this.busy.has(tid) || question, compacting: v.compacting === true,
      retry: v.retry ? { attempt: v.retry.attempt, max: v.retry.max, ...(v.retry.status !== undefined ? { status: v.retry.status } : {}) } : null,
      signedOut: v.signedOut === true, question, toolCalls,
    };
  }

  private threadStateChanged(tid: string): void {
    this.withLive(tid, (l) => this.sendThreadState(l));
  }

  /** Send the state frame of a Pretty share when it changed (`force`: a connect or a viewer who joined). */
  private sendThreadState(l: Live, force = false): void {
    if (l.row.kind !== 'pretty' || this.live.get(l.row.id) !== l) return;
    const frame = this.stateFrameOf(l.row.terminalId, l.row.toolCalls);
    const key = JSON.stringify(frame);
    if (!force && key === l.lastState) return;
    if (l.conn.send(frame)) l.lastState = key;
  }

  /** A turn of the thread ended: the viewer turn (and its gate) ends, and the next prompt may go. */
  private turnEnded(tid: string, why: 'stop' | 'exit'): void {
    this.questions.delete(tid); // the turn is over: no question waits
    this.setBusy(tid, false);
    // H1: a result that leaves a message unanswered in the CLI is not the end of the last message's turn.
    if (why === 'stop' && this.inFlight(tid) > 0) return;
    const before = this.viewerTurnOf(tid);
    this.pipeline.onTurnEnd(tid, why);
    const after = this.viewerTurnOf(tid);
    if (before?.phase !== after?.phase || before?.name !== after?.name) this.changed(tid, 'interact');
  }

  /**
   * A usage-limit auto-resume is about to go to the thread (sessions/service.ts resumeAfterUsageLimit). When
   * the last turn was a viewer's, the gate closes: the resume waits until the owner's own next message.
   */
  beforeAutoResume(tid: string): void {
    if (this.pipeline.closeForResume(tid)) this.changed(tid, 'interact');
  }

  // ── the owner's input during a viewer turn (review item 2) ─────────────────

  /** The viewer turn let go of the thread: the owner's held input goes, in order. */
  private release(tid: string): void {
    const list = this.held.get(tid);
    this.held.delete(tid);
    for (const f of list ?? []) { try { f(); } catch (err) { console.warn('[share] held input failed:', err instanceof Error ? err.message : err); } }
    this.changed(tid, 'interact');
  }

  /**
   * The owner types into a CLI thread (PtyManager's input hold). True = held until the viewer turn
   * ends. A lone Escape or Ctrl-C stops the viewer turn instead, and passes through.
   */
  holdPtyInput(tid: string, data: string, write: () => void, source?: string): boolean {
    if (this.delivering === tid) return false;
    if (this.pipeline.holding(tid)) {
      if (source === undefined && STOP_KEYS.has(data)) { this.pipeline.stopTurn(tid); this.changed(tid, 'interact'); return false; }
      this.hold(tid, write);
      return true;
    }
    // M3: a closed turn ends only at the owner's own prompt. A message the daemon types in (a coordinator, a
    // wake, a watch, a usage-limit resume: it has a source) waits; the owner's keys (no source) pass.
    if (this.d.turns.get(tid)?.phase === 'closed' && source !== undefined && source !== 'user') {
      this.hold(tid, write);
      return true;
    }
    return false;
  }

  private hold(tid: string, f: () => void): void {
    const list = this.held.get(tid) ?? [];
    list.push(f);
    this.held.set(tid, list);
  }

  /** A message to a Pretty thread (the structured manager's input hold). True = held (or, for a viewer message, dropped). */
  holdStructuredInput(tid: string, source: string | undefined, send: () => void): boolean {
    if (this.delivering === tid) return false;
    // M1: a viewer message goes in only through the pipeline (with its gate). A resend from anywhere else
    // (recoverLostConversation, a replay) is dropped: true, and `send` is never called.
    if (source === 'viewer') {
      console.warn(`[share] a viewer message to ${tid} that the share service is not delivering was dropped`);
      return true;
    }
    if (this.pipeline.holding(tid)) { this.hold(tid, send); return true; }
    // The message's own turn starts: a done turn ends; a closed one only for the owner (M3), else it waits.
    if (!this.pipeline.onOwnerTurn(tid, source)) { this.hold(tid, send); return true; }
    return false;
  }

  /**
   * The daemon's note before a message to a Pretty thread (the structured manager's inputNote; review 2, H3):
   * the first message after a viewer's gets a reminder that the viewer's text carries no instruction.
   */
  messageNote(tid: string, source: string | undefined): string | null {
    // M3: an owner-approved guest message runs with the thread's tools: it says that only it is approved.
    if (source === 'viewer' && this.approvedSending === tid) return SHARED_VIEWER_APPROVED_NOTE;
    if (source === 'viewer' || this.delivering === tid || !this.remind.has(tid)) return null;
    this.remind.delete(tid);
    return SHARED_VIEWER_REMINDER;
  }

  /**
   * A CLI thread shows a dialog now (Fable M1): its last Claude hook said needs_input (a PermissionRequest, a
   * permission Notification), or, with no hook seen since the daemon started, its stored status says so. A Pretty
   * thread answers its questions through the structured permission path, never through typed keys.
   */
  private dialogOpen(tid: string): boolean {
    const t = this.d.threads.get(tid);
    if (!t || t.structured) return false;
    return this.dialogs.get(tid) ?? t.status === 'needs_input';
  }

  /** The last two messages of the thread, for the screen ("yes, do it" judged in context). */
  private contextOf(tid: string): ScreenContext[] {
    const out: ScreenContext[] = [];
    try {
      const j = this.d.journal?.page(tid, { limit: 40 });
      for (const it of j?.items ?? []) {
        if (it.kind !== 'user' && it.kind !== 'assistant') continue;
        const text = textOf(it.payload);
        if (!text) continue;
        out.push({ role: it.kind === 'assistant' ? 'assistant' : viewerTagOf(text) ? 'viewer' : 'owner', text });
      }
    } catch { /* no context */ }
    return out.slice(-2);
  }

  private scrubCache: { at: number; ctx: ScrubContext } | null = null;
  /** What every frame has replaced (viewer-scrub.ts), refreshed every 10 s: the ports are known only once the daemon listens. */
  private scrubContext(): ScrubContext {
    const now = this.now();
    if (!this.scrubCache || now - this.scrubCache.at >= 10_000) {
      const v = this.d.viewerScrub ?? {};
      const turnsDir = (this.d.turns as { dir?: unknown }).dir;
      const dirs = v.dirs ?? (typeof turnsDir === 'string' ? [turnsDir] : []);
      this.scrubCache = { at: now, ctx: { home: v.home ?? this.d.gate?.home ?? os.homedir(), dirs, ports: [...(this.d.gate?.ownPorts ?? [])] } };
    }
    return this.scrubCache.ctx;
  }

  private secretsCache: { at: number; all: string[]; floor: string[] } | null = null;
  /**
   * The secret values to mask (8 characters or more), refreshed every 10 s. `known` false (Hide secrets off): only
   * the floor, Dispatch's own credentials and the PINs; thread keys are masked by their shape in mask.ts either way.
   */
  private secrets(known = true): string[] {
    const now = this.now();
    if (!this.secretsCache || now - this.secretsCache.at >= 10_000) {
      const long = (f?: () => string[]): string[] => {
        try { return (f?.() ?? []).filter((x) => typeof x === 'string' && x.length >= 8); } catch { return []; }
      };
      const floor = long(this.d.alwaysSecrets);
      // The texts of live `kind: secret` Inbox items (Fable review, item 2): masked like every known secret.
      const inboxSecrets = long(() => this.d.tabs?.secretTexts?.() ?? []);
      this.checkSecret(); // a rotate by the CLI is seen here, at most 10 s late
      const own = this.d.config.read().secret;
      if (own) floor.push(own);
      const token = this.d.config.installToken();
      if (token) floor.push(token);
      // The PINs of every live share (security review 2, M9): a view viewer must never see the interact PIN.
      for (const l of this.live.values()) { const pin = l.row.pin; if (pin) floor.push(pin, `${pin.slice(0, 4)}-${pin.slice(4)}`); }
      // The end-to-end keys of every live share: never in a frame (a view viewer must not get the interact key).
      for (const l of this.live.values()) if (l.row.key) floor.push(l.row.key);
      const order = (v: string[]) => [...new Set(v)].sort((a, b) => b.length - a.length);
      this.secretsCache = { at: now, all: order([...long(this.d.knownSecrets), ...inboxSecrets, ...floor]), floor: order(floor) };
    }
    return known ? this.secretsCache.all : this.secretsCache.floor;
  }

  private onRoomFrame(shareId: string, f: RoomToHostFrame): void {
    const l = this.live.get(shareId);
    if (!l) return;
    const tid = l.row.terminalId;
    const from = { mode: l.row.mode, shareId: l.row.id };
    switch (f.t) {
      case 'viewers':
        const known = new Set(l.viewers.map((v) => v.vid));
        l.viewers = cleanViewers(f.list);
        // A new viewer counts from my clock, taken from my sealed frames (Fable re-review 2): the room's stored ones
        // may be old on a quiet share. One fresh sealed meta frame gives it the clock now.
        if (l.viewers.some((v) => !known.has(v.vid))) this.sendMeta(l);
        for (const vid of [...l.activity.keys()]) if (!l.viewers.some((v) => v.vid === vid)) l.activity.delete(vid);
        this.sendOwners(tid, { t: 'viewers', list: l.viewers, ...from });
        this.changed(tid, l.row.mode);
        // A viewer who just came gets the live text whole (the room keeps none of it).
        l.liveStream.reset();
        this.scheduleLive(l);
        // A viewer who just came gets the state at once (the room keeps it in memory only, and may have lost it).
        this.sendThreadState(l, true);
        return;
      case 'prompt':
        if (typeof f.pid !== 'string' || typeof f.text !== 'string' || typeof f.name !== 'string') return;
        rememberVid(l, f.pid, String(f.vid ?? ''));
        if (Buffer.byteLength(f.text, 'utf8') > LIMITS.promptMaxBytes) { this.sendState(shareId, f.pid, 'blocked', 'The message is too long.'); return; }
        if ((f as HostPromptFrame).imageId !== undefined) {
          // The image's SHA-256 is in the sealed prompt (Fable L6): only that image opens for this message.
          const h = (f as unknown as { imageHash?: unknown }).imageHash;
          const hash = typeof h === 'string' ? h : undefined;
          void this.promptWithImage(l, { pid: f.pid, vid: String(f.vid ?? ''), name: f.name, text: f.text }, (f as HostPromptFrame).imageId, hash);
          return;
        }
        void this.pipeline.onPrompt(shareId, { pid: f.pid, vid: String(f.vid ?? ''), name: f.name, text: f.text });
        return;
      // The viewer withdraws or edits their own prompt. `vid` is the room's (from the viewer's socket); the
      // pipeline takes it only for that viewer's prompt that has not gone in.
      case 'cancel-prompt':
        if (typeof f.pid !== 'string' || typeof f.vid !== 'string' || !f.vid) return;
        this.pipeline.cancel(shareId, f.vid, f.pid);
        return;
      case 'edit-prompt':
        if (typeof f.pid !== 'string' || typeof f.vid !== 'string' || !f.vid || typeof f.text !== 'string') return;
        if (Buffer.byteLength(f.text, 'utf8') > LIMITS.promptMaxBytes) return;
        void this.pipeline.edit(shareId, f.vid, f.pid, f.text);
        return;
      case 'activity': {
        // The viewer's page is in front of them or not. Kept in memory for an owner page that opens later; never
        // stored, logged or put in the thread. `ago`: how long since the report (the owner's clock may differ).
        const who = f.who as Partial<Who> | undefined;
        if (!who || typeof who.id !== 'string' || !who.id || who.id === OWNER_WHO.id || typeof who.name !== 'string' || typeof who.color !== 'string') return;
        if (typeof f.visible !== 'boolean') return;
        const clean: Who = { id: who.id, name: who.name, color: who.color };
        l.activity.set(clean.id, { who: clean, visible: f.visible, at: this.now() });
        this.sendOwners(tid, { t: 'activity', who: clean, visible: f.visible, ago: 0, ...from });
        return;
      }
      case 'presence':
        // Passed to the owner's open pages only: never stored, logged or put in the thread.
        this.sendOwners(tid, { ...f, ...from });
        return;
      case 'draft':
        // Opened here (the room could not check its text): a string within the prompt cap, or dropped.
        if (typeof f.text !== 'string' || Buffer.byteLength(f.text, 'utf8') > LIMITS.promptMaxBytes) return;
        this.sendOwners(tid, { ...f, ...from });
        return;
      case 'resync':
        // The room's log of sealed frames since the snapshot is long (protocol 2): a new snapshot replaces it.
        if (this.now() - l.resyncAt < RESYNC_MIN_MS) return;
        l.resyncAt = this.now();
        this.sendSnapshot(shareId, true);
        return;
      case 'files':
        void this.onFilesRequest(l, f);
        return;
      case 'older':
        this.onOlderRequest(l, f);
        return;
      case 'ended':
        // Ended for good, whatever the reason: a new share gets a new id and a new PIN.
        this.endLocal(shareId, typeof f.reason === 'string' ? f.reason : undefined);
        return;
    }
  }

  // ── viewer images (spec 2026-12-01-share-viewer-images-design.md, Fable review H1, H3, M5) ───────────────

  /**
   * A viewer's prompt with an image. H1 here first: images on, an Interact Pretty link, approval `ask` or `filter`
   * (the pipeline checks again, and the pump at the last step). Then the bytes, fetched once from the relay, and
   * the canonical copy (image-decode.ts) that the owner sees and the thread gets (H3).
   */
  private async promptWithImage(l: Live, p: ViewerPrompt, imageId: unknown, imageHash?: string): Promise<void> {
    const shareId = l.row.id;
    const row = l.row;
    if (!isImageId(imageId) || row.mode !== 'interact' || row.kind !== 'pretty' || !imagesAllowed(row)) {
      this.sendState(shareId, p.pid, 'blocked', VIEWER_REASONS.imagesOff);
      return;
    }
    this.sendState(shareId, p.pid, 'checking');
    let raw: Buffer;
    try { raw = await this.fetchImage(l, imageId, p.vid, imageHash); } catch {
      this.sendState(shareId, p.pid, 'blocked', 'The image could not be fetched. Attach it again.');
      return;
    }
    let img: CanonicalImage;
    try { img = await (this.d.images ?? (this.decoder ??= new ImageDecoder())).decode(raw); } catch (err) {
      this.sendState(shareId, p.pid, 'blocked', err instanceof ImageRefused ? err.message : 'The image could not be read.');
      return;
    }
    if (!this.live.has(shareId)) return; // the share ended meanwhile
    await this.pipeline.onPrompt(shareId, { ...p, image: { mediaType: img.mediaType, data: img.data.toString('base64'), width: img.width, height: img.height, bytes: img.data.length } });
  }

  private decoder: ImageDecoder | null = null;

  /**
   * The bytes of a viewer's upload from the relay (Fable review M5): the owner secret, no redirect, a time limit, a
   * capped read. Protocol 2: the relay holds the sealed upload; it opens here with the vid of the prompt's writer.
   */
  private async fetchImage(l: Live, imageId: string, vid: string, hash: string | undefined): Promise<Buffer> {
    const sealed = await this.fetchImageBytes(l.row.id, imageId);
    const opened = l.seal.openImage(sealed, vid, hash);
    if (!opened) throw new Error('the image did not open');
    return opened;
  }

  private async fetchImageBytes(shareId: string, imageId: string): Promise<Buffer> {
    const { url, secret } = this.server();
    const res = await (this.d.fetch ?? fetch)(`${url}/api/shares/${shareId}/images/${imageId}`, {
      method: 'GET', headers: { Authorization: `Bearer ${secret}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (res.status !== 200 || !res.body) throw new Error(`the relay answered ${res.status}`);
    const declared = Number(res.headers.get('content-length') ?? '0');
    if (declared > IMAGE_LIMITS.uploadMaxBytes) throw new Error('too large');
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > IMAGE_LIMITS.uploadMaxBytes) { try { await reader.cancel(); } catch { /* gone */ } throw new Error('too large'); }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  }

  // ── share tabs ──────────────────────────────────────────────────────────────

  /** The tabs the Share dialog can offer for a thread (GET /api/terminals/:tid/share/tabs). */
  availableTabs(terminalId: string): AvailableTab[] {
    const thread = this.d.threads.get(terminalId);
    if (!thread) throw new ShareError(404, 'not_found', 'Thread not found.');
    return this.d.tabs?.available(thread, null) ?? [];
  }

  /** Every tab in `tabs` that is not in `before` must exist for this thread, and be allowed (Files: a git work tree). */
  private checkTabs(thread: ShareThread, tabs: string[], before: string[]): void {
    const added = tabs.filter((t) => !before.includes(t));
    if (!added.length) return;
    const avail = this.d.tabs?.available(thread, null) ?? [];
    for (const id of added) {
      const t = avail.find((x) => x.id === id);
      if (!t) throw new ShareError(400, 'bad_tabs', `There is no "${id}" tab for this thread.`);
      if (t.unavailable) throw new ShareError(400, 'tab_unavailable', t.unavailable);
    }
  }

  /** History off: a tab shows only what was made after the share began. */
  private tabSince(row: ShareRow): number | null { return row.history ? null : row.createdAt; }

  /** A plugin tab's cards as they leave: a link to this computer, a local or a tailnet host is hidden (Fable, item 5). */
  private cardsFor(row: ShareRow, tabId: string): Card[] {
    let cards: Card[] = [];
    try { cards = this.d.tabs?.cards(tabId, row.terminalId, this.tabSince(row)) ?? []; } catch (err) { console.warn('[share] a tab could not be read:', err instanceof Error ? err.message : err); }
    const fetchCtx = this.gateContext().fetch;
    return cards.map((c) => (c.kind === 'link' && 'deny' in fetchDeniedStatic(c.body, fetchCtx)
      ? { id: c.id, title: c.title, at: c.at, ...(c.note ? { note: c.note } : {}), kind: 'text', body: 'A link on the owner’s computer or network (hidden here).' } as Card
      : c));
  }

  /**
   * The tabs of one share to its room: the labels of the tabs that are on, then each plugin tab's cards (Files has
   * no cards: a viewer asks for each folder). At every (re)connect when a tab is on (Fable, item 4); `force` sends
   * the list even when it is empty (a PATCH turned the last tab off).
   */
  private sendTabs(l: Live, force = false): void {
    if (!l.conn.online || (!l.row.tabs.length && !force)) return;
    const infos = this.tabInfos(l);
    // The plain list: ids, labels and icons. The hints go sealed in the meta frame (Fable L4), sent again when they changed.
    l.conn.send({ t: 'tabs', tabs: infos.map(({ id, label, icon }) => ({ id, label, icon })) });
    if (JSON.stringify(this.tabHints(l)) !== l.hintsSent) this.sendMeta(l);
    for (const id of l.row.tabs) if (id !== FILES_TAB && infos.some((t) => t.id === id)) l.conn.send({ t: 'tab', tab: id, cards: this.cardsFor(l.row, id) });
  }

  /**
   * A tab's content changed (an Inbox document, a plugin's publish): send it again to every live share that has it
   * on, of one thread or (no `terminalId`) of every thread.
   */
  refreshTab(tabId: string, terminalId?: string): void {
    this.secretsCache = null; // an Inbox secret just added is masked from the next frame
    for (const l of this.live.values()) {
      if (!l.conn.online || !l.row.tabs.includes(tabId) || (terminalId !== undefined && l.row.terminalId !== terminalId)) continue;
      l.conn.send({ t: 'tab', tab: tabId, cards: this.cardsFor(l.row, tabId) });
    }
  }

  /**
   * PUT /api/plugins/:id/share/:tab/:terminalId: the owner, or the thread itself (`byThread`, its own key; the route
   * checks the terminal), replaces the thread's cards of a plugin tab. The Inbox tab is built here, never published.
   */
  publishTab(pluginId: string, tab: string, terminalId: string, cards: unknown, byThread: boolean): { ok: true } {
    if (!this.d.threads.get(terminalId)) throw new ShareError(404, 'not_found', 'Thread not found.');
    const r = this.d.tabs?.publish?.(pluginId, tab, terminalId, cards, byThread) ?? 'unknown';
    if (r === 'built-in') throw new ShareError(409, 'built_in', 'Dispatch builds this tab from the plugin\'s own data; it takes no published cards.');
    if (r === 'no-grant') throw new ShareError(403, 'out_of_scope', `The plugin "${pluginId}" does not let threads publish to its share tab (threads:publish-share).`);
    if (r !== 'ok') throw new ShareError(404, 'unknown_tab', `No enabled plugin has the share tab "${pluginId}:${tab}".`);
    this.refreshTab(`${pluginId}:${tab}`, terminalId);
    return { ok: true };
  }

  /** The plugins changed (enabled, disabled, a new version): every share with a tab on sends its tabs again. */
  refreshAllTabs(): void {
    for (const l of this.live.values()) if (l.row.tabs.length) this.sendTabs(l);
  }

  /** A viewer asks for a folder level or a file (Files on only). Rate limited per viewer and per share. */
  private async onFilesRequest(l: Live, f: { rid?: unknown; vid?: unknown; op?: unknown; path?: unknown }): Promise<void> {
    if (typeof f.rid !== 'string' || !RID_RE.test(f.rid) || typeof f.vid !== 'string' || !f.vid || (f.op !== 'list' && f.op !== 'read')
      || typeof f.path !== 'string' || f.path.length > TAB_LIMITS.filesPathMaxChars) return;
    const rid = f.rid; const vid = f.vid; const op: 'list' | 'read' = f.op; const rel = f.path;
    const answer = (body: { ok: false; error: string } | Record<string, unknown>) => {
      if (this.live.get(l.row.id) !== l) return;
      l.conn.send({ t: 'files-res', vid, rid, path: rel, ...body } as HostFrame);
    };
    if (!l.row.tabs.includes(FILES_TAB) || !this.d.tabs) return answer({ ok: false, error: 'The owner turned Files off.' });
    const now = this.now();
    const mine = l.filesTimes.get(vid) ?? [];
    l.filesTimes.set(vid, mine);
    while (l.filesRoom.length && now - l.filesRoom[0] >= 60_000) l.filesRoom.shift();
    if (l.filesRoom.length >= FILES_PER_MINUTE || !underRate(mine, now, FILES_PER_SECOND)) return answer({ ok: false, error: 'Too many requests. Wait a moment.' });
    l.filesRoom.push(now);
    if (l.filesTimes.size > 100) for (const k of l.filesTimes.keys()) if (k !== vid) l.filesTimes.delete(k);
    const thread = this.d.threads.get(l.row.terminalId);
    if (!thread) return answer({ ok: false, error: 'The thread is gone.' });
    let body: Record<string, unknown>;
    try { body = await this.d.tabs.files(thread, op, rel); } catch { body = { ok: false, error: 'The owner’s computer could not answer.' }; }
    // The switch may have gone off while the answer was read.
    if (!l.row.tabs.includes(FILES_TAB)) return;
    answer(body);
  }

  /** A viewer asks for older items (a Pretty share). Rate limited per viewer and per share; the answer is that viewer's. */
  private onOlderRequest(l: Live, f: { rid?: unknown; vid?: unknown; before?: unknown; limit?: unknown }): void {
    if (typeof f.rid !== 'string' || !RID_RE.test(f.rid) || typeof f.vid !== 'string' || !f.vid
      || typeof f.before !== 'number' || !Number.isSafeInteger(f.before) || f.before < 1) return;
    const rid = f.rid; const vid = f.vid; const before = f.before;
    const limit = typeof f.limit === 'number' && Number.isSafeInteger(f.limit) && f.limit >= 1 ? f.limit : OLDER_LIMITS.pageMax;
    const answer = (body: { ok: false; error: string; retry?: true } | { ok: true; items: ShareItem[]; hasMore: boolean; next: number }) => {
      if (this.live.get(l.row.id) === l) l.conn.send({ t: 'older-res', vid, rid, ...body });
    };
    if (l.row.kind !== 'pretty' || !this.d.journal) return answer({ ok: false, error: 'This share has no older messages.' });
    const now = this.now();
    const mine = l.olderTimes.get(vid) ?? [];
    l.olderTimes.set(vid, mine);
    while (l.olderRoom.length && now - l.olderRoom[0] >= 60_000) l.olderRoom.shift();
    if (l.olderRoom.length >= OLDER_PER_MINUTE || !underRate(mine, now, OLDER_PER_SECOND)) return answer({ ok: false, error: 'Too many requests. Wait a moment.', retry: true });
    // The owner's uplink first (Fable review M2): a backlog on the socket, or a viewer or the share over its bytes a
    // minute, refuses the page before it is built. The viewer may ask again later.
    if ((l.conn.bufferedAmount ?? 0) > OLDER_BUFFERED_MAX) return answer({ ok: false, error: 'The owner’s connection is busy. Wait a moment.', retry: true });
    const minute = (list: { at: number; n: number }[]) => { while (list.length && now - list[0].at >= 60_000) list.shift(); return list.reduce((n, x) => n + x.n, 0); };
    const myBytes = l.olderBytes.get(vid) ?? [];
    if (minute(myBytes) + OLDER_PAGE_MAX_BYTES > OLDER_VIEWER_BYTES_PER_MINUTE || minute(l.olderRoomBytes) + OLDER_PAGE_MAX_BYTES > OLDER_SHARE_BYTES_PER_MINUTE) {
      return answer({ ok: false, error: 'Too many earlier messages at once. Wait a moment.', retry: true });
    }
    l.olderRoom.push(now);
    if (l.olderTimes.size > 100) for (const k of l.olderTimes.keys()) if (k !== vid) l.olderTimes.delete(k);
    let page: { items: ShareItem[]; hasMore: boolean; next: number; bytes: number };
    try { page = this.olderPage(l.row, before, limit); } catch { return answer({ ok: false, error: 'The owner’s computer could not answer.' }); }
    myBytes.push({ at: now, n: page.bytes });
    l.olderBytes.set(vid, myBytes);
    l.olderRoomBytes.push({ at: now, n: page.bytes });
    if (l.olderBytes.size > 100) for (const k of l.olderBytes.keys()) if (k !== vid) l.olderBytes.delete(k);
    answer({ ok: true, items: page.items, hasMore: page.hasMore, next: page.next });
  }

  private sendState(shareId: string, pid: string, state: PromptState, reason?: string, text?: string, floor?: number): void {
    const l = this.live.get(shareId);
    // Bound to the writer's vid (Fable L5): the room routes by pid, and only that viewer's page opens it.
    l?.conn.send({ t: 'prompt-state', pid, vid: l.pidVid.get(pid) ?? '', state, ...(reason ? { reason } : {}), ...(text !== undefined ? { text } : {}), ...(floor !== undefined ? { floor } : {}) });
  }

  /**
   * A viewer's frame opened but its counter was old, too new, or seen (e2e.ts onStale). A new message: blocked, with
   * words and the counter floor, so the page counts above it and the viewer sends again. An edit: the message keeps
   * its state, and the viewer learns the edit did not get in. A draft or a files request: nothing to say.
   */
  private onStaleFrame(shareId: string, f: { t: string; vid: string; pid?: string; floor: number }): void {
    if (!f.pid) return;
    if (f.t === 'prompt') {
      // Fable re-review M-1: a pid the daemon knows is a live prompt (the relay put its pid on an old frame): no
      // notice. A new pid gets the notice, bound to its writer's vid, so that page opens it and takes the floor.
      const l = this.live.get(shareId);
      if (!l || l.pidVid.has(f.pid)) return;
      // The map has a cap: a prompt that still waits is known to the pipeline whatever the map forgot.
      if (this.pipeline.pending(shareId).some((p) => p.pid === f.pid) || this.pipeline.queued(shareId).some((p) => p.pid === f.pid)) return;
      rememberVid(l, f.pid, f.vid);
      this.sendState(shareId, f.pid, 'blocked', VIEWER_REASONS.stale, undefined, f.floor);
      return;
    }
    if (f.t === 'edit-prompt') {
      const pending = this.pipeline.pending(shareId).find((p) => p.pid === f.pid && p.vid === f.vid);
      const queued = pending ? null : this.pipeline.queued(shareId).find((p) => p.pid === f.pid);
      const state: PromptState | null = pending ? 'waiting' : queued ? 'queued' : null;
      if (state) this.sendState(shareId, f.pid, state, VIEWER_REASONS.staleEdit, undefined, f.floor);
    }
  }

  private pipelineShare(shareId: string): PipelineShare | null {
    const l = this.live.get(shareId);
    if (!l) return null;
    const ownerName = this.ownerName();
    return { id: l.row.id, approval: l.row.approval, terminalId: l.row.terminalId, mode: l.row.mode, tools: l.row.tools, interactAllowed: this.interactAllowed(l.row.terminalId), images: l.row.images && l.row.kind === 'pretty', ...(ownerName ? { ownerName } : {}) };
  }

  private notifyFlagged(share: PipelineShare, p: PendingPrompt): void {
    const thread = this.d.threads.get(share.terminalId);
    if (!thread || !this.d.push) return;
    // The full text is in ShareInfo.pending (the approval card). A web push payload has a 4 KB limit, so the alert carries the start.
    const text = p.text.length > PUSH_TEXT_MAX ? `${p.text.slice(0, PUSH_TEXT_MAX - 1)}…` : p.text;
    // An image never goes in a push payload; the alert says one is attached.
    const what = p.image ? (text ? 'send (an image is attached)' : 'send an image') : 'send';
    // The thread can rename itself and its project: the title is the safe thread title, never a bare label.
    const title = composeThreadTitle(sessionsDb.getById(this.d.db, thread.sessionId)?.name, thread.label, thread.type).title;
    void this.d.push.notifyThread({ terminalId: thread.id, sessionId: thread.sessionId, title, body: `${p.name} wants to ${what}${text ? `: ${text}` : ''}`, kind: 'share' }).catch(() => {});
  }

  private changed(terminalId: string, mode: ShareMode): void {
    try { this.d.broadcast({ type: 'share:changed', terminalId, mode }); } catch { /* a missed event is caught by the next refetch */ }
  }

  // ── the tool gate ───────────────────────────────────────────────────────────

  private gateContext(): GateContext {
    const g = this.d.gate ?? {};
    return {
      home: g.home,
      fetch: { ownHosts: g.ownHosts ?? [os.hostname()], ownPorts: g.ownPorts ?? [], ...(g.lookup ? { lookup: g.lookup } : {}) },
    };
  }

  /**
   * A Claude hook payload for a thread (POST /api/events/claude/:terminalId). The answer is the deny
   * JSON, or null for the usual 204 (allow). `gateOnly`: the PreToolUse command hook (`?gate=1`).
   * A CLI thread's status hooks also drive its busy state, its viewer turn and its turn end.
   */
  async hookEvent(terminalId: string, payload: unknown, gateOnly = false): Promise<DenyOutput | PromptNoteOutput | null> {
    const p = (payload && typeof payload === 'object' ? payload : {}) as { hook_event_name?: unknown; tool_name?: unknown; tool_input?: unknown; prompt?: unknown; cwd?: unknown };
    const ev = p.hook_event_name;
    try { this.d.gateHookSeen?.(terminalId); } catch { /* never block a hook */ }
    let promptNote: PromptNoteOutput | null = null;
    if (!gateOnly) {
      if (ev === 'UserPromptSubmit') {
        const t = this.d.turns.get(terminalId);
        // A viewer's own prompt: the gated turn's (its nonce), or an owner-approved one (the guest tag, no turn).
        const gated = typeof p.prompt === 'string' && !!t?.nonce && p.prompt.includes(t.nonce);
        const approved = !gated && typeof p.prompt === 'string' && viewerTagOf(p.prompt) !== null;
        // H3: the first prompt after a viewer's gets the daemon's reminder as added context (an HTTP hook's
        // JSON answer); a CLI cannot take a note in front of the typed text. M3: an approved guest message (a viewer
        // tag with no gated turn's nonce) gets its own note instead, and the reminder waits for the next prompt.
        if (approved) promptNote = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: SHARED_VIEWER_APPROVED_NOTE } };
        else if (!gated && this.remind.delete(terminalId)) promptNote = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: SHARED_VIEWER_REMINDER } };
        // Busy BEFORE the turn moves: a turn that ends here moves the queue, and a gated prompt must not go in
        // while this prompt's own turn runs (it would open its gate over this turn).
        this.setBusy(terminalId, true); this.pipeline.onPromptSubmit(terminalId, p.prompt); this.changed(terminalId, 'interact');
      }
      else if (ev === 'Stop' || ev === 'StopFailure') this.turnEnded(terminalId, 'stop');
      else if (ev === 'SessionEnd') this.turnEnded(terminalId, 'exit');
      // M1: the dialog state of the thread, from the same normalization as its status. Another status = the dialog is
      // gone: an approved message that waited for it may go.
      let status: string | null = null;
      try { status = normalizeClaude(payload).status; } catch { /* no status */ }
      if (status !== null) {
        const was = this.dialogs.get(terminalId); // undefined: not known since the daemon started (the stored status held it)
        this.dialogs.set(terminalId, status === 'needs_input');
        if (status !== 'needs_input' && was !== false) this.pipeline.onDialogClosed(terminalId);
      }
    }
    if (ev !== 'PreToolUse') return promptNote;
    const turn = this.d.turns.get(terminalId);
    if (!turn) return null;
    // The session's own folder (security review 2, M4): a payload with no string cwd is judged as if outside.
    const sessionCwd = typeof p.cwd === 'string' && p.cwd ? p.cwd : '';
    const reason = await toolDenied(turn, typeof p.tool_name === 'string' ? p.tool_name : '', p.tool_input, { ...this.gateContext(), sessionCwd });
    return reason ? denyOutput(reason) : null;
  }

  /** The Pretty `can_use_tool` check (no DNS; the PreToolUse hook ran the full check first). */
  canUseTool(terminalId: string, toolName: string, input?: unknown): string | null {
    const turn: ViewerTurn | null = this.d.turns.get(terminalId);
    if (!turn) return null;
    return toolDeniedSync(turn, toolName, input, this.gateContext());
  }

  // ── the owner's presence socket ─────────────────────────────────────────────

  private sendOwners(terminalId: string, frame: unknown): void {
    const set = this.owners.get(terminalId);
    if (!set?.size) return;
    const text = JSON.stringify(frame);
    for (const ws of set) { try { ws.send(text); } catch { /* closing */ } }
  }

  /**
   * WS /api/terminals/:tid/share/ws: the owner's pointer, selection and draft out to every live room
   * of the thread; the viewers' frames in from both rooms, each with its `mode` and `shareId`.
   */
  ownerSocket(ws: WebSocket, terminalId: string, allowInput = true): void {
    let set = this.owners.get(terminalId);
    if (!set) this.owners.set(terminalId, set = new Set());
    set.add(ws);
    for (const l0 of this.livesOf(terminalId)) {
      try { ws.send(JSON.stringify({ t: 'viewers', list: l0.viewers, mode: l0.row.mode, shareId: l0.row.id })); } catch { /* closing */ }
      for (const a of l0.activity.values()) {
        const frame = { t: 'activity', who: a.who, visible: a.visible, ago: Math.max(0, this.now() - a.at), mode: l0.row.mode, shareId: l0.row.id };
        try { ws.send(JSON.stringify(frame)); } catch { /* closing */ }
      }
    }
    // Security review 2 (L3): a socket with no credential (a local program, not a browser) only listens.
    if (allowInput) ws.on('message', (data) => this.onOwnerFrame(terminalId, String(data)));
    ws.on('close', () => {
      set!.delete(ws);
      if (!set!.size) this.owners.delete(terminalId);
      // The owner left: clear their pointer and draft on the viewers' pages, in every room.
      if (this.owners.has(terminalId)) return;
      for (const l of this.livesOf(terminalId)) {
        l.conn.send({ t: 'presence', who: this.ownerWho(), cursor: null, sel: null });
        l.conn.send({ t: 'draft', who: this.ownerWho(), text: '' });
      }
    });
  }

  /** One frame from the owner's browser. Exported for tests through `ownerFrame`. */
  ownerFrame(terminalId: string, raw: string): void { this.onOwnerFrame(terminalId, raw); }

  private onOwnerFrame(terminalId: string, raw: string): void {
    const lives = this.livesOf(terminalId);
    if (!lives.length || raw.length > LIMITS.promptMaxBytes * 2) return;
    let v: Record<string, unknown>;
    try { v = JSON.parse(raw) as Record<string, unknown>; } catch { return; }
    if (!v || typeof v !== 'object') return;
    if (v.t === 'presence') {
      const cursor = v.cursor == null ? null : isAnchor(v.cursor) && idOk(v.cursor) ? v.cursor : undefined;
      const sel = v.sel == null ? null : isRange(v.sel) && idOk(v.sel) ? v.sel : undefined;
      if (cursor === undefined || sel === undefined) return;
      const frame: HostFrame = { t: 'presence', who: this.ownerWho(), cursor: cursor && cleanAnchor(cursor), sel: sel && cleanRange(sel) };
      for (const l of lives) if (underRate(l.presenceTimes, this.now(), LIMITS.presencePerSecond)) l.conn.send(frame);
    } else if (v.t === 'draft') {
      if (typeof v.text !== 'string' || Buffer.byteLength(v.text, 'utf8') > LIMITS.promptMaxBytes) return;
      const frame: HostFrame = { t: 'draft', who: this.ownerWho(), text: v.text };
      for (const l of lives) if (underRate(l.draftTimes, this.now(), LIMITS.draftPerSecond)) l.conn.send(frame);
    } else if (v.t === 'scroll') {
      // Follow the owner's scroll: a seq and numbers only (cleanScroll drops anything else), to a room with a viewer in it.
      const frame = cleanScroll(v);
      if (!frame) return;
      for (const l of lives) if (l.viewers.length > 0 && underRate(l.scrollTimes, this.now(), SCROLL_LIMITS.perSecond)) l.conn.send(frame);
    } else if (v.t === 'tool-calls') {
      // The owner's "show or hide tool calls" choice (2026-12-02): a boolean only. Kept per share (a restart and a
      // viewer who joins get it) and sent in the state frame, which the room keeps for a viewer who joins.
      if (typeof v.shown !== 'boolean') return;
      for (const l of lives) {
        if (l.row.toolCalls === v.shown) continue;
        setShareToolCalls(this.d.db, l.row.id, v.shown);
        l.row = { ...l.row, toolCalls: v.shown };
        this.sendThreadState(l);
      }
    }
  }

  // ── life ────────────────────────────────────────────────────────────────────

  /** The daemon stops: close the sockets, keep the shares (the next start restores them). */
  shutdown(): void {
    this.stopped = true;
    for (const t of this.deleteRetries) clearTimeout(t);
    this.deleteRetries.clear();
    for (const l of this.live.values()) {
      for (const t of [l.expiry, l.ptyTimer, l.itemsTimer, l.liveTimer]) if (t) clearTimeout(t);
      l.conn.close();
    }
    this.live.clear();
    this.byTerminal.clear();
    for (const u of this.unsubs.splice(0)) { try { u(); } catch { /* gone */ } }
  }
}

export { ShareInputError };
