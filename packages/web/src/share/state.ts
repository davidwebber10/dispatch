import {
  LIMITS, OWNER_COLOR, isAnchor, isRange, cleanAnchor as cleanWireAnchor, applyLive, cleanLive, type LiveText, cleanScroll, cleanState,
  type Anchor, type RetryState, type EndReason, type PresenceFrame, type PromptState, type Range, type RoomToViewerFrame, type RoomToViewerImageFrame, type ShareConfig, type ShareKind, type Viewer, type Who,
} from './protocol';
import { foldItems, isShareItem, prependItems, upsertItems } from './items';
import { viewerColorOf } from './colors';

// The viewer's state, folded from the room's frames (a pure reducer, so every frame is testable).
// CLI bytes (snapshot data, pty) are not state: the socket hands them to the terminal (cliFeed.ts).

/** One message this viewer sent, from Send to the owner's answer. */
export interface MyPrompt {
  localId: string;
  text: string;
  pid?: string;
  /** `sending`: not acknowledged by the room yet. `failed`: the room refused it (see `error`). */
  state: 'sending' | PromptState | 'failed';
  reason?: string;
  error?: string;
  at: number;
  /** The image I attached: the local preview of the copy I uploaded (an object URL), and its size. */
  image?: PromptImagePreview;
}

export interface PromptImagePreview { url: string; width: number; height: number }

export interface PeerState extends PresenceFrame { at: number }

/** Someone's live draft (text typed, not sent yet). */
export interface DraftState { who: Who; text: string; at: number }

/**
 * The thread's state that no journal item holds (the room's `state` frame, one renderer 2026-12-02): a running
 * compaction, a model call the agent retries, the owner's agent login signed out, a question for the owner.
 */
export interface ThreadState {
  compacting: boolean; retry: RetryState | null; signedOut: boolean; question: boolean;
  /** The owner shows tool calls in this thread (their "show or hide tool calls" choice). Absent or false: Hidden. */
  toolCalls?: boolean;
}

export interface ShareState {
  connected: boolean;
  ended: EndReason | null;
  me: Who | null;
  kind: ShareKind | null;
  config: ShareConfig | null;
  hostOnline: boolean;
  busy: boolean;
  title: string;
  items: unknown[];
  cliSize: { cols: number; rows: number } | null;
  viewers: Viewer[];
  peers: Record<string, PeerState>;
  /** The owner's name, learned from their presence frames (the room does not send it otherwise). */
  ownerName: string | null;
  prompts: MyPrompt[];
  /** Other people's live drafts by person id (the owner's and other viewers'). */
  drafts: Record<string, DraftState>;
  /** This viewer opened the share in another tab (close code 4002): this tab waits for "Use here". */
  replaced: boolean;
  /** A room error that is not about a prompt this viewer is sending. */
  notice: string | null;
  /** "Allow images" is on for this link (the room's `images` frame); off until the room says so. */
  images: boolean;
  /**
   * The main agent's blocks that still stream (`live` frames, 2026-12-02), and the last journal seq the host had
   * sent before the latest one. liveItems.ts shows them only while no item is newer than `liveSeq`.
   */
  live: LiveText[];
  liveSeq: number;
  /** Where the owner's chat is scrolled to (follow the owner's scroll), the room's last `scroll` frame. */
  ownerScroll: { item: string | null; fy: number; bottom: boolean } | null;
  /** The last state frame; null until one comes (an older daemon or relay sends none) and after the host goes. */
  thread: ThreadState | null;
  /** Older pages (Pretty): the owner's "load earlier" paging, asked of the host through the room. */
  older: OlderState;
}

/**
 * `next`: the journal seq to ask before (the oldest item, then each answer's `next`); `rid`: the request that
 * waits (an answer with another rid is ignored); `hasMore`: older items exist (the snapshot's flag, then each answer).
 * `fails`: refusals in a row for this cursor (OLDER_FAILS_MAX stops paging); `wait`: no request before this time
 * (a retryable refusal: the owner is busy or the viewer is over a limit).
 */
export interface OlderState { hasMore: boolean; loading: boolean; rid: string | null; next: number | null; fails: number; wait: number }
const NO_OLDER: OlderState = { hasMore: false, loading: false, rid: null, next: null, fails: 0, wait: 0 };

/** Refusals for the same cursor before the page stops asking (Fable review L2: a page the relay refuses each time). */
export const OLDER_FAILS_MAX = 3;
/** After a retryable refusal, the next request waits this long (Fable review M2). */
export const OLDER_RETRY_MS = 3000;
/** The items the page keeps (Fable review L7): an older page past it drops the oldest, and paging stops. */
export const OLDER_ITEMS_MAX = 2000;

/** The smallest journal seq among the items, or null. */
function oldestSeq(items: unknown[]): number | null {
  let min: number | null = null;
  for (const it of items) {
    if (!isShareItem(it)) continue;
    const seq = typeof it.seq === 'number' ? it.seq : Number(it.id);
    if (Number.isSafeInteger(seq) && seq > 0 && (min === null || seq < min)) min = seq;
  }
  return min;
}

export const initialState: ShareState = {
  connected: false, ended: null, me: null, kind: null, config: null, hostOnline: false, busy: false, title: '',
  live: [], liveSeq: 0,
  items: [], cliSize: null, viewers: [], peers: {}, ownerName: null, prompts: [], drafts: {}, replaced: false, notice: null, images: false, ownerScroll: null, thread: null,
  older: NO_OLDER,
};

export type ShareAction =
  | { type: 'frame'; frame: RoomToViewerFrame | RoomToViewerImageFrame; now: number }
  | { type: 'socket'; open: boolean }
  | { type: 'send'; localId: string; text: string; now: number; image?: PromptImagePreview }
  | { type: 'local-error'; localId: string; error: string }
  | { type: 'dismiss'; localId: string }
  | { type: 'ended'; reason: EndReason }
  | { type: 'replaced'; on: boolean }
  /** An older page was asked for (`rid`), or will be in a moment. */
  | { type: 'older-start'; rid: string }
  /** That request got no answer (not sent, or none in time); `stop`: ask no more until the next snapshot. */
  | { type: 'older-end'; rid: string; stop?: boolean };

// ---- untrusted input: every frame field is checked and copied, unknown keys are dropped -----------

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const ROW_LIMIT = 1_000_000;

/**
 * A person from a frame: a plain-text name (40 characters) and their colour. The owner is always the
 * owner's blue; a viewer always has the one viewer colour (share/colors.ts): a frame cannot paint a
 * viewer another colour, so a viewer looks the same here as on the owner's screen.
 */
export function cleanWho(w: unknown): Who | null {
  if (!w || typeof w !== 'object') return null;
  const o = w as Record<string, unknown>;
  if (typeof o.id !== 'string' || !o.id || o.id.length > 64) return null;
  // eslint-disable-next-line no-control-regex
  const name = typeof o.name === 'string' ? o.name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, LIMITS.nameMaxChars) : '';
  const color = o.id === 'owner' ? OWNER_COLOR : viewerColorOf(o.id, o.color);
  return { id: o.id, name: name || 'Someone', color };
}

/** An anchor from a frame, clamped (fractions to -0.5..1.5, cells to the buffer range), or null. */
export function cleanAnchor(a: unknown): Anchor | null {
  if (!isAnchor(a)) return null;
  if ('item' in a) return { ...cleanWireAnchor(a), fx: clamp(a.fx, -0.5, 1.5), fy: clamp(a.fy, -0.5, 1.5) } as Anchor;
  return { col: clamp(a.col, 0, 9999), row: clamp(a.row, -ROW_LIMIT, ROW_LIMIT) };
}

export function cleanRange(r: unknown): Range | null {
  if (!isRange(r)) return null;
  if ('item' in r) return { item: r.item, start: r.start, end: r.end };
  const cell = (c: { col: number; row: number }) => ({ col: clamp(c.col, 0, 9999), row: clamp(c.row, -ROW_LIMIT, ROW_LIMIT) });
  return { start: cell(r.start), end: cell(r.end) };
}

const PROMPT_ERRORS = new Set(['rate-limited', 'view-only', 'too-long', 'host-offline', 'image']);

function patchPrompt(list: MyPrompt[], match: (p: MyPrompt) => boolean, patch: Partial<MyPrompt>): MyPrompt[] {
  const i = list.findIndex(match);
  if (i < 0) return list;
  const out = list.slice();
  out[i] = { ...out[i], ...patch };
  return out;
}

export function shareReducer(s: ShareState, a: ShareAction): ShareState {
  switch (a.type) {
    case 'socket': return { ...s, connected: a.open };
    case 'ended': return { ...s, ended: a.reason, connected: false };
    case 'replaced': return { ...s, replaced: a.on, connected: a.on ? false : s.connected };
    case 'send': return { ...s, prompts: [...s.prompts, { localId: a.localId, text: a.text, state: 'sending', at: a.now, ...(a.image ? { image: a.image } : {}) }] };
    case 'local-error': return { ...s, prompts: patchPrompt(s.prompts, (p) => p.localId === a.localId, { state: 'failed', error: a.error }) };
    case 'dismiss': return { ...s, prompts: s.prompts.filter((p) => p.localId !== a.localId) };
    case 'frame': return onFrame(s, a.frame, a.now);
    case 'older-start': return { ...s, older: { ...s.older, loading: true, rid: a.rid } };
    case 'older-end':
      if (s.older.rid !== a.rid) return s;
      return { ...s, older: { ...s.older, loading: false, rid: null, ...(a.stop ? { hasMore: false } : {}) } };
  }
}

/** An older page (untrusted, from the room): prepended without duplicates; the cursor only goes back. */
function onOlder(s: ShareState, f: Record<string, unknown>, now: number): ShareState {
  if (typeof f.rid !== 'string' || f.rid !== s.older.rid) return s;
  if (f.ok !== true) {
    // Busy or over a limit: ask again later, not counted. Any other refusal counts; OLDER_FAILS_MAX in a row stop.
    if (f.retry === true) return { ...s, older: { ...s.older, loading: false, rid: null, wait: now + OLDER_RETRY_MS } };
    const fails = s.older.fails + 1;
    return { ...s, older: { ...s.older, loading: false, rid: null, fails, ...(fails >= OLDER_FAILS_MAX ? { hasMore: false } : {}) } };
  }
  const cur = s.older.next;
  const next = typeof f.next === 'number' && Number.isSafeInteger(f.next) ? f.next : null;
  const items = Array.isArray(f.items) ? f.items.filter((it) => isShareItem(it) && (cur === null || Number(it.seq) < cur)) : [];
  // A cursor that does not go back would ask for the same page forever: stop.
  const moved = next !== null && cur !== null && next < cur;
  let all = items.length ? prependItems(s.items, items) : s.items;
  // At most OLDER_ITEMS_MAX items: the oldest go, and nothing older is asked for.
  const capped = all.length > OLDER_ITEMS_MAX;
  if (capped) all = all.slice(all.length - OLDER_ITEMS_MAX);
  return {
    ...s,
    items: all,
    older: { hasMore: !capped && moved && f.hasMore === true && next > 1, loading: false, rid: null, next: capped ? oldestSeq(all) : moved ? next : cur, fails: moved ? 0 : s.older.fails, wait: 0 },
  };
}

function onFrame(s: ShareState, f: RoomToViewerFrame | RoomToViewerImageFrame, now: number): ShareState {
  switch (f.t) {
    case 'images':
      return { ...s, images: f.on === true };
    case 'live': {
      const live = cleanLive(f);
      return live ? { ...s, live: applyLive(s.live, live), liveSeq: live.seq } : s;
    }
    case 'hello':
      // A hello starts every connection, a reconnect too: the page becomes what a refresh would show. The room
      // sends the rest again (snapshot, viewers, scroll); the live text, cursors and drafts come with the next
      // frames. Stale live text kept a step "running" after a relay restart (2026-12-02).
      return {
        ...s, live: [], liveSeq: 0, peers: {}, drafts: {}, ownerScroll: null,
        connected: true, me: cleanWho({ id: f.vid, name: f.name, color: f.color }), kind: f.kind, config: f.config,
        hostOnline: f.hostOnline, title: f.config.title || s.title, notice: null,
        ownerName: typeof f.ownerName === 'string' && f.ownerName ? f.ownerName : s.ownerName,
      };
    case 'meta':
      // The title and the owner's name, sealed (protocol 2): the relay keeps neither in plain.
      return { ...s, title: f.title || s.title, ownerName: f.ownerName ? f.ownerName : s.ownerName };
    case 'snapshot':
      if (f.kind === 'pretty') {
        const items = Array.isArray(f.items) ? f.items : [];
        const next = oldestSeq(items);
        // A new window: a request in flight belongs to the old one. No flag (an older daemon): no paging.
        return { ...s, kind: 'pretty', title: f.title || s.title, busy: f.busy, items, older: { hasMore: f.older === true && next !== null && next > 1, loading: false, rid: null, next, fails: 0, wait: 0 } };
      }
      return { ...s, kind: 'cli', title: f.title || s.title, busy: f.busy, cliSize: { cols: f.cols, rows: f.rows } };
    case 'items': {
      const incoming = Array.isArray(f.items) ? f.items : [];
      return { ...s, items: upsertItems(s.items, incoming), drafts: draftsAfterMessages(s.drafts, incoming) };
    }
    case 'scroll': {
      const sc = cleanScroll(f);
      return sc ? { ...s, ownerScroll: { item: sc.item, fy: sc.fy, bottom: sc.bottom } } : s;
    }
    case 'draft': {
      const who = cleanWho(f.who);
      if (!who || (s.me && who.id === s.me.id)) return s;
      const text = typeof f.text === 'string' ? f.text.slice(0, LIMITS.promptMaxBytes) : '';
      const drafts = { ...s.drafts };
      if (!text) delete drafts[who.id];
      else drafts[who.id] = { who, text, at: now };
      return { ...s, drafts, ownerName: who.id === 'owner' ? who.name : s.ownerName };
    }
    case 'busy':
      return { ...s, busy: f.busy };
    case 'state': {
      // Untrusted: checked and copied (booleans and whole numbers only), else ignored.
      const st = cleanState(f);
      if (!st) return s;
      return { ...s, busy: st.busy, thread: { compacting: st.compacting, retry: st.retry, signedOut: st.signedOut, question: st.question, toolCalls: st.toolCalls === true } };
    }
    case 'pty':
      return s;
    case 'resize':
      return { ...s, cliSize: { cols: f.cols, rows: f.rows } };
    case 'config':
      return { ...s, config: f.config, title: f.config.title || s.title };
    case 'presence': {
      const who = cleanWho(f.who);
      if (!who || (s.me && who.id === s.me.id)) return s;
      const cursor = cleanAnchor(f.cursor);
      const sel = cleanRange(f.sel);
      const peers = { ...s.peers };
      if (cursor === null && sel === null) delete peers[who.id];
      else peers[who.id] = { t: 'presence', who, cursor, sel, at: now };
      return { ...s, peers, ownerName: who.id === 'owner' ? who.name : s.ownerName };
    }
    case 'viewers': {
      const ids = new Set(f.list.map((v) => v.vid));
      const peers: Record<string, PeerState> = {};
      for (const [id, p] of Object.entries(s.peers)) if (id === 'owner' || ids.has(id)) peers[id] = p;
      const drafts: Record<string, DraftState> = {};
      for (const [id, d] of Object.entries(s.drafts)) if (id === 'owner' || ids.has(id)) drafts[id] = d;
      return { ...s, viewers: f.list, peers, drafts };
    }
    case 'host':
      return { ...s, hostOnline: f.online, ...(f.online ? {} : { busy: false, live: [], thread: null }) };
    case 'prompt-ack': {
      // The room acknowledges sends in order; match the same text first, then the oldest unacknowledged.
      const waiting = (p: MyPrompt) => p.state === 'sending' && !p.pid;
      let prompts = patchPrompt(s.prompts, (p) => waiting(p) && p.text.trim() === f.text, { pid: f.pid, state: 'checking' });
      if (prompts === s.prompts) prompts = patchPrompt(s.prompts, waiting, { pid: f.pid, state: 'checking', text: f.text });
      return { ...s, prompts };
    }
    case 'prompt-state': {
      // `text`: the daemon took my edit; it is the text the thread will get (cleaned). Anything else is ignored.
      const text = typeof f.text === 'string' && f.text.trim() ? { text: f.text.slice(0, LIMITS.promptMaxBytes) } : {};
      return { ...s, prompts: patchPrompt(s.prompts, (p) => p.pid === f.pid, { state: f.state, reason: f.reason, ...text }) };
    }
    case 'error': {
      if (PROMPT_ERRORS.has(f.code as string)) {
        const prompts = patchPrompt(s.prompts, (p) => p.state === 'sending' && !p.pid, { state: 'failed', error: f.message });
        if (prompts !== s.prompts) return { ...s, prompts };
      }
      return { ...s, notice: f.message };
    }
    case 'ended':
      return { ...s, ended: f.reason, connected: false, busy: false, live: [], thread: null };
    // Share tabs: their own reducer (tabs/state.ts) keeps them.
    case 'tabs':
    case 'tab':
    case 'files-res':
      return s;
    case 'older-res':
      return onOlder(s, f as unknown as Record<string, unknown>, now);
    default:
      // A frame this page does not know (a newer room): the state stays as it is.
      return s;
  }
}

/**
 * A real message ends its sender's draft: a viewer's message (it names the viewer) clears the drafts
 * of viewers with that name; any other user message clears the owner's draft.
 */
export function draftsAfterMessages(drafts: Record<string, DraftState>, incoming: unknown[]): Record<string, DraftState> {
  if (Object.keys(drafts).length === 0) return drafts;
  let out = drafts;
  for (const g of foldItems(incoming).groups) {
    for (const r of g.rows) {
      if (r.kind !== 'user') continue;
      for (const [id, d] of Object.entries(out)) {
        const hit = r.viewerName ? id !== 'owner' && d.who.name === r.viewerName : id === 'owner';
        if (hit) { if (out === drafts) out = { ...drafts }; delete out[id]; }
      }
    }
  }
  return out;
}

/** Drafts to show: updated in the last 5 s, oldest first (the newest is at the bottom). */
export const DRAFT_TTL_MS = 5000;
export function liveDrafts(drafts: Record<string, DraftState>, now: number): DraftState[] {
  return Object.values(drafts).filter((d) => d.text && now - d.at <= DRAFT_TTL_MS).sort((a, b) => a.at - b.at);
}

/** My message may still change (Edit, Withdraw): it waits for the owner or for the thread, and the room knows it. */
export function canChange(p: MyPrompt): boolean {
  return !!p.pid && (p.state === 'waiting' || p.state === 'queued');
}

/** The words for a prompt state (Checking → Waiting for the owner → Sent / Declined / Blocked). */
export function promptLabel(p: MyPrompt): string {
  switch (p.state) {
    case 'sending': return 'Sending';
    case 'checking': return 'Checking';
    case 'waiting': return 'Waiting for the owner';
    case 'queued': return 'Next, after this turn';
    case 'cancelled': return 'Withdrawn';
    case 'sent': return 'Sent';
    case 'declined': return p.reason ? `Declined: ${p.reason}` : 'Declined';
    case 'blocked': return p.reason ? `Blocked: ${p.reason}` : 'Blocked';
    case 'failed': return p.error ?? 'Not sent';
  }
}

/** "1 h 52 min left", "12 min left", "Less than a minute left"; null for a share with no end. */
export function timeLeft(expiresAt: number | null | undefined, now: number): string | null {
  if (expiresAt === null || expiresAt === undefined) return null;
  const ms = expiresAt - now;
  if (ms <= 60_000) return 'Less than a minute left';
  const min = Math.floor(ms / 60_000);
  const d = Math.floor(min / 1440);
  if (d >= 1) return `${d} d ${Math.floor((min % 1440) / 60)} h left`;
  const h = Math.floor(min / 60);
  return h >= 1 ? `${h} h ${min % 60} min left` : `${min} min left`;
}

/** The hosted relay's end reasons (not in the protocol's EndReason): the budget meter's top level, the operator. */
export const HOSTED_ENDED_COPY: Record<string, string> = {
  budget: 'The free relay is full today. Ask the owner to share again tomorrow.',
  banned: 'The relay operator stopped this share.',
};
/** The words for an end reason, or undefined for one this page does not know. */
export function endedCopy(reason: string): string | undefined {
  return (ENDED_COPY as Record<string, string>)[reason] ?? HOSTED_ENDED_COPY[reason];
}

export const ENDED_COPY: Record<EndReason, string> = {
  revoked: 'The owner stopped sharing this thread.',
  expired: 'This share has expired.',
  'pin-abuse': 'This share ended after too many wrong PINs.',
};
