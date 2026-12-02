// Share-thread wire protocol, version 1.
//
// SOURCE OF TRUTH. Copies live at packages/core/src/share/protocol.ts and
// packages/web/src/share/protocol.ts; a test in each package fails when a copy differs from this file.
// This file must stay dependency-free so the three builds (Worker, daemon, web) can each compile it.

export const PROTOCOL_VERSION = 1;

export type ShareMode = 'view' | 'interact';
export type ShareKind = 'pretty' | 'cli';
/**
 * checking → waiting (the owner reviews it) → queued (let in; it waits for the thread to finish its turn) → sent.
 * declined, blocked, cancelled (the viewer withdrew it) and sent are final.
 */
export type PromptState = 'checking' | 'waiting' | 'queued' | 'sent' | 'declined' | 'blocked' | 'cancelled';
export type EndReason = 'revoked' | 'expired' | 'pin-abuse';

/**
 * Optional precision for a Pretty anchor (2026-12-01). Old fields stay the fallback: a side that does
 * not know these keys, or cannot find what they name, uses the item and its fractions.
 *   path    the nested parts inside the item, outermost first (`data-share-part` names such as
 *           `tool:<id>` then `tool:<id>:output`, or `md:<m>.<n>`: block n of the item's m-th Markdown)
 *   px, py  fractions of the box of the deepest part in `path` (or of the item when there is no path)
 *   ch      the character under the pointer: an offset in that part's rendered text
 *   dx, dy  the pointer's pixel offset from that character's box (top-left)
 */
export interface AnchorDetail { path?: string[]; px?: number; py?: number; ch?: number; dx?: number; dy?: number }
/** Pretty: an item id + fractions of the item's box (+ AnchorDetail). CLI: a buffer cell. */
export type Anchor = ({ item: string; fx: number; fy: number } & AnchorDetail) | { col: number; row: number };
/** Pretty: text offsets inside one item's rendered text. CLI: two buffer cells. */
export type Range =
  | { item: string; start: number; end: number }
  | { start: { col: number; row: number }; end: { col: number; row: number } };

export interface Who { id: string; name: string; color: string }
export interface Viewer { vid: string; name: string }

export interface ShareConfig {
  mode: ShareMode;
  tools: string[];
  expiresAt: number | null;
  title: string;
  /** Share tabs on for this link (`files`, `<plugin>:<tab>`; see the share tabs block at the end). Absent = none. */
  tabs?: string[];
}

/** Body of POST /api/shares (owner). */
export interface CreateShareBody extends ShareConfig {
  id: string;
  kind: ShareKind;
  pinHash: string; // hex SHA-256(salt + normalizePin(pin))
  pinSalt: string; // hex, 16 bytes
  /** The owner's display name; viewers may not join under it. */
  ownerName?: string;
}

// ---- frames -----------------------------------------------------------------------------------

export type SnapshotFrame =
  /** `older`: items older than these exist and a viewer may ask for them (`older`, below). Absent: an older host that cannot answer. */
  | { t: 'snapshot'; kind: 'pretty'; title: string; busy: boolean; items: unknown[]; older?: boolean }
  | { t: 'snapshot'; kind: 'cli'; title: string; busy: boolean; data: string; cols: number; rows: number };

export type PresenceFrame = { t: 'presence'; who: Who; cursor: Anchor | null; sel: Range | null };

/** A live draft (text being typed, not sent). Empty text = the draft was cleared. Never stored. */
export type DraftFrame = { t: 'draft'; who: Who; text: string };

/**
 * A viewer's page is in front of them (the tab is visible and focused) or not. To the host only, so the owner can
 * show "Viewing now" or "Last active". Never stored, never sent to other viewers.
 */
export type ActivityFrame = { t: 'activity'; who: Who; visible: boolean };

/**
 * The state of one prompt, to the viewer who wrote it only. `text`: the prompt's text now, sent after the viewer's
 * edit was taken (cleaned the way the thread gets it); the viewer shows it in place of the old text.
 */
export type PromptStateFrame = { t: 'prompt-state'; pid: string; state: PromptState; reason?: string; text?: string };

/** A model call that the agent retries now: the attempt, the most it tries, the HTTP status of the last error. */
export interface RetryState { attempt: number; max: number; status?: number }

/**
 * The thread's state that no journal item holds (one renderer, 2026-12-02): a turn runs, a context compaction
 * runs, a model call is being retried, the owner's agent login is signed out, a question waits for the owner.
 * Booleans and whole numbers only (no usage, cost, text or path). The room keeps the latest one in memory for
 * a viewer who joins, and forgets it when the host goes. The `busy` frame stays for older pages.
 */
export type StateFrame = {
  t: 'state'; busy: boolean; compacting: boolean; retry: RetryState | null; signedOut: boolean; question: boolean;
  /** The owner's "show or hide tool calls" choice for the thread (true: shown). Absent from an older daemon: hidden. */
  toolCalls?: boolean;
};

/** Frames the host (owner daemon) sends to the room. */
export type HostFrame =
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | StateFrame
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | PromptStateFrame
  | PresenceFrame
  | DraftFrame
  | { t: 'config'; config: ShareConfig }
  | TabsFrame | TabFrame | FilesAnswerHostFrame
  | OlderAnswerHostFrame
  | LiveFrame
  | ScrollFrame
  | { t: 'end' };

/** Frames the room sends to the host. */
export type RoomToHostFrame =
  | { t: 'viewers'; list: Viewer[] }
  | { t: 'prompt'; pid: string; vid: string; name: string; text: string }
  /** The viewer withdraws or edits a prompt that has not gone in. `vid` is the room's, from the viewer's socket. */
  | { t: 'cancel-prompt'; pid: string; vid: string }
  | { t: 'edit-prompt'; pid: string; vid: string; text: string }
  | PresenceFrame
  | DraftFrame
  | ActivityFrame
  | FilesRequestFrame
  | OlderRequestFrame
  | { t: 'ended'; reason: EndReason };

/** Frames a viewer sends to the room. */
export type ViewerFrame =
  | { t: 'prompt'; text: string }
  /** Withdraw (cancel) or change (edit) my prompt while it waits for the owner or for the thread. */
  | { t: 'cancel-prompt'; pid: string }
  | { t: 'edit-prompt'; pid: string; text: string }
  | { t: 'draft'; text: string }
  /** My page is visible and focused (true) or not (false). Sent on a change, at most 2 a second. */
  | { t: 'activity'; visible: boolean }
  | { t: 'presence'; cursor: Anchor | null; sel: Range | null }
  | ViewerFilesFrame
  | ViewerOlderFrame;

/** Frames the room sends to a viewer. */
export type RoomToViewerFrame =
  | { t: 'hello'; vid: string; name: string; color: string; kind: ShareKind; config: ShareConfig; hostOnline: boolean; ownerName?: string }
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | StateFrame
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'config'; config: ShareConfig }
  | PresenceFrame
  | DraftFrame
  | { t: 'viewers'; list: Viewer[] }
  | { t: 'host'; online: boolean }
  | { t: 'prompt-ack'; pid: string; text: string }
  | PromptStateFrame
  | { t: 'error'; code: 'rate-limited' | 'view-only' | 'too-long' | 'host-offline' | 'not-editable'; message: string }
  | TabsFrame | TabFrame | FilesAnswerFrame
  | OlderAnswerFrame
  | LiveFrame
  | ScrollFrame
  | { t: 'ended'; reason: EndReason };

// ---- limits -----------------------------------------------------------------------------------

export const LIMITS = {
  promptMaxBytes: 8 * 1024,
  /** A viewer frame above this closes the socket (1009). */
  frameMaxBytes: 16 * 1024,
  /** Prompts per minute for the whole room, across every viewer. */
  roomPromptsPerMinute: 12,
  maxViewers: 12,
  maxTokens: 60,
  promptMinIntervalMs: 3000,
  nameMaxChars: 40,
  titleMaxChars: 200,
  toolsMax: 64,
  presencePerSecond: 20,
  /** A precise Pretty anchor: at most this many nested parts, each at most this many characters. */
  anchorPathMax: 6,
  anchorPartMaxChars: 160,
  /** The largest pixel offset from a character's box (dx, dy). */
  anchorOffsetMaxPx: 512,
  draftPerSecond: 10,
  /** Activity frames (visible / not) per viewer per second; the room drops the rest. */
  activityPerSecond: 2,
  snapshotMaxBytes: 2 * 1024 * 1024,
  ptyScrollbackMaxBytes: 512 * 1024,
  /** Wrong PINs from one IP within the window lock that IP. */
  pinWrongPerWindow: 5,
  pinWindowMs: 10 * 60 * 1000,
  pinLockMs: 10 * 60 * 1000,
  /** Wrong PINs from all IPs within the window lock the share for everyone (backstop). An IP that was
   *  locked once no longer counts here, so one IP cannot lock the share alone. */
  pinWrongGlobalPerWindow: 30,
  /** Wrong PINs in total end the share. */
  pinWrongTotal: 100,
  maxRow: 10_000_000,
} as const;

// ---- keepalive (2026-12-02) ---------------------------------------------------------------------
//
// A socket can die with no close event: a relay deploy that leaves the connection hanging, a phone that slept,
// a network change. The page and the daemon then wait forever on a socket that carries nothing (the viewer
// froze on old content until a refresh). So each side sends `ping` on its socket; the room's runtime answers
// `pong` at once, without waking the room (setWebSocketAutoResponse). A ping with no answer in `timeoutMs`
// means the socket is dead: the side drops it and reconnects, and the reconnect brings a fresh snapshot.
// A side counts on the answer only after the first pong on that socket: an older relay never answers.

export const KEEPALIVE = {
  ping: '{"t":"ping"}',
  pong: '{"t":"pong"}',
  /** A ping this often while the socket is open. */
  everyMs: 20_000,
  /** No pong this long after a ping: the socket is dead. */
  timeoutMs: 10_000,
} as const;

// ---- PIN: 8 characters, letters and digits, no look-alikes; shown as XXXX-XXXX ----------------

export const PIN_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const PIN_LENGTH = 8;
/** Upper-case, drop spaces and dashes, map look-alikes (O→0 is not in the alphabet, so it stays invalid). */
export function normalizePin(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]/g, '');
}
export function isValidPin(pin: string): boolean {
  if (pin.length !== PIN_LENGTH) return false;
  for (const c of pin) if (!PIN_ALPHABET.includes(c)) return false;
  return true;
}
export function formatPin(pin: string): string {
  return `${pin.slice(0, 4)}-${pin.slice(4)}`;
}

export const DURATION_CHOICES_MIN = [30, 60, 120, 480, 1440, 10080] as const;
export const DEFAULT_DURATION_MIN = 120;

// ---- validation (shared so every side rejects the same frames) ---------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFrac = (v: unknown): v is number => isNum(v) && v >= -0.5 && v <= 1.5;
const isCell = (v: unknown): v is { col: number; row: number } =>
  isObj(v) && Number.isInteger(v.col) && Number.isInteger(v.row) && (v.col as number) >= 0 && (v.col as number) < 10000
  && (v.row as number) >= -LIMITS.maxRow && (v.row as number) <= LIMITS.maxRow;
/** A prompt id as the room makes it (randomId): short letters and digits. */
const isPid = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const isItemId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

const PART_RE = /^[A-Za-z0-9_.:-]+$/;
const isPart = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= LIMITS.anchorPartMaxChars && PART_RE.test(v);
const isOffsetPx = (v: unknown): v is number => isNum(v) && Math.abs(v) <= LIMITS.anchorOffsetMaxPx;
const opt = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || ok(v);

/** The optional precision fields of a Pretty anchor: each one absent or valid. */
function isAnchorDetail(v: Record<string, unknown>): boolean {
  return opt(v.path, (p) => Array.isArray(p) && p.length <= LIMITS.anchorPathMax && p.every(isPart))
    && opt(v.px, isFrac) && opt(v.py, isFrac)
    && opt(v.ch, (c) => Number.isInteger(c) && (c as number) >= 0 && (c as number) <= 1_000_000)
    && opt(v.dx, isOffsetPx) && opt(v.dy, isOffsetPx);
}

export function isAnchor(v: unknown): v is Anchor {
  if (!isObj(v)) return false;
  if ('item' in v) return isItemId(v.item) && isFrac(v.fx) && isFrac(v.fy) && isAnchorDetail(v);
  return isCell(v);
}

export function isRange(v: unknown): v is Range {
  if (!isObj(v)) return false;
  if ('item' in v) {
    return isItemId(v.item) && Number.isInteger(v.start) && Number.isInteger(v.end)
      && (v.start as number) >= 0 && (v.end as number) >= (v.start as number) && (v.end as number) <= 1_000_000;
  }
  return isCell(v.start) && isCell(v.end);
}

/** Parse one viewer frame; returns null for anything malformed (the room drops it). */
export function parseViewerFrame(raw: string): ViewerFrame | null {
  if (raw.length > LIMITS.promptMaxBytes * 2) return null;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v)) return null;
  if (v.t === 'prompt') return typeof v.text === 'string' ? { t: 'prompt', text: v.text } : null;
  if (v.t === 'cancel-prompt') return isPid(v.pid) ? { t: 'cancel-prompt', pid: v.pid } : null;
  if (v.t === 'edit-prompt') return isPid(v.pid) && typeof v.text === 'string' ? { t: 'edit-prompt', pid: v.pid, text: v.text } : null;
  if (v.t === 'draft') {
    return typeof v.text === 'string' && v.text.length <= LIMITS.promptMaxBytes ? { t: 'draft', text: v.text } : null;
  }
  if (v.t === 'activity') return typeof v.visible === 'boolean' ? { t: 'activity', visible: v.visible } : null;
  if (v.t === 'presence') {
    const cursor = v.cursor === null || v.cursor === undefined ? null : isAnchor(v.cursor) ? cleanAnchor(v.cursor) : undefined;
    const sel = v.sel === null || v.sel === undefined ? null : isRange(v.sel) ? cleanRange(v.sel) : undefined;
    if (cursor === undefined || sel === undefined) return null;
    return { t: 'presence', cursor, sel };
  }
  if (v.t === 'files') return parseFilesRequest(v);
  if (v.t === 'older') return parseOlderRequest(v);
  return null;
}

/** Copy only the known fields, so extra keys never travel on. */
export function cleanAnchor(a: Anchor): Anchor {
  if (!('item' in a)) return { col: a.col, row: a.row };
  const out: Anchor = { item: a.item, fx: a.fx, fy: a.fy };
  if (a.path && a.path.length) out.path = a.path.slice();
  for (const k of ['px', 'py', 'ch', 'dx', 'dy'] as const) if (a[k] !== undefined) out[k] = a[k];
  return out;
}
export function cleanRange(r: Range): Range {
  return 'item' in r
    ? { item: r.item, start: r.start, end: r.end }
    : { start: { col: r.start.col, row: r.start.row }, end: { col: r.end.col, row: r.end.row } };
}

const HOST_TYPES = new Set(['snapshot', 'items', 'busy', 'state', 'pty', 'resize', 'prompt-state', 'presence', 'draft', 'config', 'scroll', 'older-res', 'end']);

const RETRY_MAX = 1000;
const wholeIn = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/** A state frame checked and copied (only the known fields), or null when a field has the wrong type or range. */
export function cleanState(v: unknown): StateFrame | null {
  if (!isObj(v) || v.t !== 'state') return null;
  const flags = [v.busy, v.compacting, v.signedOut, v.question];
  if (!flags.every((f) => typeof f === 'boolean')) return null;
  let retry: RetryState | null = null;
  if (v.retry !== null) {
    const r = v.retry;
    if (!isObj(r) || !wholeIn(r.attempt, 0, RETRY_MAX) || !wholeIn(r.max, 0, RETRY_MAX)) return null;
    if (r.status !== undefined && !wholeIn(r.status, 100, 599)) return null;
    retry = { attempt: r.attempt, max: r.max, ...(r.status !== undefined ? { status: r.status } : {}) };
  }
  return {
    t: 'state', busy: v.busy as boolean, compacting: v.compacting as boolean, retry, signedOut: v.signedOut as boolean, question: v.question as boolean,
    ...(typeof v.toolCalls === 'boolean' ? { toolCalls: v.toolCalls } : {}),
  };
}

/** Light shape check of a host frame. The host holds the owner secret, so this guards bugs, not attacks. */
export function parseHostFrame(raw: string): HostFrame | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v) || typeof v.t !== 'string' || (!HOST_TYPES.has(v.t) && !TAB_HOST_TYPES.includes(v.t) && v.t !== 'live')) return null;
  return v as unknown as HostFrame;
}

/**
 * Names: letters (any script), digits, space, . - _ after NFKC; 1-40 chars. Refused: a name that
 * mixes scripts (a Cyrillic "а" in a Latin name reads like the Latin one), and a reserved name, also
 * with trailing punctuation or a leading "the " ("Owner.", "The owner"). The owner's name is reserved too.
 */
export const RESERVED_NAMES = ['owner', 'host', 'dispatch', 'system', 'admin', 'assistant', 'claude'];

/** The form two names are compared in: lower case, no leading "the ", no trailing . - _ or spaces. */
export function nameKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/ +/g, ' ').trim().replace(/^the /, '').replace(/[ ._-]+$/, '');
}

/** The writing systems a name may not mix. Han, kana and Hangul count as one (Japanese and Korean names use them together). */
const SCRIPTS: [string, RegExp][] = [
  ['latin', /\p{Script=Latin}/u], ['cyrillic', /\p{Script=Cyrillic}/u], ['greek', /\p{Script=Greek}/u],
  ['armenian', /\p{Script=Armenian}/u], ['georgian', /\p{Script=Georgian}/u], ['hebrew', /\p{Script=Hebrew}/u],
  ['arabic', /\p{Script=Arabic}/u], ['devanagari', /\p{Script=Devanagari}/u], ['thai', /\p{Script=Thai}/u],
  ['cjk', /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}]/u],
];
function mixesScripts(n: string): boolean {
  const seen = new Set<string>();
  for (const c of n) {
    if (!/\p{L}/u.test(c)) continue;
    seen.add(SCRIPTS.find(([, re]) => re.test(c))?.[0] ?? 'other');
    if (seen.size > 1) return true;
  }
  return false;
}

export function cleanName(name: unknown, reserved: string[] = []): string | null {
  if (typeof name !== 'string') return null;
  const n = name.normalize('NFKC').replace(/ +/g, ' ').replace(/^ +| +$/g, '');
  if (n.length < 1 || n.length > LIMITS.nameMaxChars) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(n)) return null;
  if (mixesScripts(n)) return null;
  const key = nameKey(n);
  if (!key || [...RESERVED_NAMES, ...reserved.map(nameKey)].includes(key)) return null;
  return n;
}

export function isShareConfig(v: unknown): v is ShareConfig {
  return isObj(v)
    && (v.mode === 'view' || v.mode === 'interact')
    && Array.isArray(v.tools) && v.tools.length <= LIMITS.toolsMax && v.tools.every((t) => typeof t === 'string' && t.length <= 200)
    && (v.expiresAt === null || isNum(v.expiresAt))
    && typeof v.title === 'string' && v.title.length <= LIMITS.titleMaxChars
    && (v.tabs === undefined || isTabIds(v.tabs));
}

/** Copy only the config fields (an owner PATCH can never touch the PIN hash or the id). */
export function pickConfig(v: Partial<ShareConfig>, base: ShareConfig): ShareConfig {
  const tabs = v.tabs ?? base.tabs;
  return {
    mode: v.mode ?? base.mode,
    tools: v.tools ?? base.tools,
    expiresAt: v.expiresAt === undefined ? base.expiresAt : v.expiresAt,
    title: v.title ?? base.title,
    ...(tabs !== undefined ? { tabs } : {}),
  };
}

export const SHARE_ID_RE = /^[a-z2-7]{12}$/;

/** Stable pleasant colours for pointers, picked by a hash of the id. */
/** The owner's pointer color; never given to a viewer. */
export const OWNER_COLOR = '#0090ff';
export const PRESENCE_COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#6e56cf', '#d6409f', '#8e4ec6'];
export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
}

// ---- viewer images (docs/superpowers/specs/2026-12-01-share-viewer-images-design.md, Fable review) ------
//
// A viewer of an Interact link with "Allow images" on attaches one image to a message. The page shrinks it
// on a canvas (fitImage) and re-encodes it as png or jpeg, then uploads it: POST /api/shares/:id/images with
// the viewer cookie, from the share's own origin. The room answers an `imageId` (128 bits) bound to that viewer,
// for one use, for 2 minutes. The prompt frame names it (`{ t: 'prompt', text, imageId }`, text may be empty).
// The host fetches the bytes once (owner GET /api/shares/:id/images/:imageId), re-encodes them, and the image
// ALWAYS waits for the owner (H1). The room keeps waiting images in memory only (M4).

export const IMAGE_LIMITS = {
  /** The largest upload; the Worker refuses a bigger Content-Length before the room sees it. */
  uploadMaxBytes: 1_572_864,
  /** The size the thread's model takes without scaling it again (H3): the long side and the pixel count. */
  maxSide: 1568,
  maxPixels: 1_150_000,
  /** An uploaded image that no prompt claimed is gone after this. */
  imageTtlMs: 120_000,
  /** Rates, counted at upload (M2): per viewer and per room. */
  perViewerInWindow: 6,
  perViewerWindowMs: 10 * 60 * 1000,
  perRoomInWindow: 30,
  perRoomWindowMs: 60 * 60 * 1000,
  /** Images held in the room's memory at once, per viewer and per room (M4). */
  waitingPerViewer: 3,
  waitingPerRoom: 10,
} as const;

export const IMAGE_TYPES = ['image/png', 'image/jpeg'] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];

/** An image id as the room makes it: 16 random bytes in lower-case hex. */
export const IMAGE_ID_RE = /^[0-9a-f]{32}$/;
export const isImageId = (v: unknown): v is string => typeof v === 'string' && IMAGE_ID_RE.test(v);

/** Png or jpeg by the first bytes, or null (the name and the declared type count for nothing). */
export function sniffImageType(b: Uint8Array): ImageType | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  return null;
}

/**
 * The `imageId` of a viewer's prompt frame: the id, undefined when the frame has none (or is not a prompt), or
 * null when it has a malformed one (the room drops the frame).
 */
export function promptImageId(raw: string): string | null | undefined {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return undefined; }
  if (!isObj(v) || v.t !== 'prompt' || v.imageId === undefined) return undefined;
  return isImageId(v.imageId) ? v.imageId : null;
}

/** The size a viewer page shrinks an image to: the long side and the pixel count within IMAGE_LIMITS. */
export function fitImage(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, IMAGE_LIMITS.maxSide / Math.max(width, height), Math.sqrt(IMAGE_LIMITS.maxPixels / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/** Owner → room: "Allow images" in the create body and in a PATCH. The room keeps it off for a CLI link. */
export interface ShareImagesSetting { images?: boolean }
/** Room → host: a prompt with an image. */
export type HostPromptFrame = Extract<RoomToHostFrame, { t: 'prompt' }> & { imageId?: string };
/** Room → viewer: images on or off for this link (after hello, and at each change), and a refused image. */
export type ImagesFrame = { t: 'images'; on: boolean };
export type ImageErrorFrame = { t: 'error'; code: 'image'; message: string };
export type RoomToViewerImageFrame = RoomToViewerFrame | ImagesFrame | ImageErrorFrame;
/** The upload's refusals (JSON `{ error }`). */
export type ImageUploadError =
  | 'bad_origin' | 'length_required' | 'too_large' | 'unauthorized' | 'view_only' | 'images_off' | 'host_offline'
  | 'too_many_waiting' | 'rate_limited' | 'bad_type' | 'not_found';

// ---- share tabs (2026-12-02) ---------------------------------------------------------------------
//
// docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md (with its Fable review). The viewer page
// shows tabs next to the transcript: `files` (built in, read only) and `<plugin>:<tab>` (a plugin's cards,
// drawn by the page's own renderers; no plugin code runs on the viewer page). A link's `config.tabs` names
// the tabs that are on. The room keeps the last `tab` frame of each tab that is on, for a late viewer, and
// drops it the moment the tab goes off. A Files answer goes to the asking viewer only and is never kept.

export const TAB_LIMITS = {
  tabsMax: 8,
  labelMaxChars: 24,
  hintMaxChars: 160,
  cardsMax: 200,
  /** One tab's cards as JSON, in UTF-8 bytes. Larger lists lose their oldest cards. */
  tabMaxBytes: 512 * 1024,
  /** One inline image in a card, in base64 characters: well under the tab cap, so one image never fills a tab. */
  cardImageMaxChars: 128 * 1024,
  cardIdMaxChars: 100,
  cardTitleMaxChars: 200,
  cardNoteMaxChars: 1000,
  cardTextMaxChars: 64 * 1024,
  cardListMax: 50,
  cardItemMaxChars: 4000,
  tableRowsMax: 200,
  tableColsMax: 20,
  tableCellMaxChars: 500,
  urlMaxChars: 2048,
  filesPathMaxChars: 1024,
  filesNameMaxChars: 255,
  /** One folder level lists at most this many entries (`more: true` past it). */
  filesEntriesMax: 500,
  /** The text of one file, in UTF-8 bytes. */
  filesTextMaxBytes: 256 * 1024,
  /** Files requests per viewer per second at the room (the daemon has its own limits too). */
  filesPerSecond: 2,
  /** Files requests per minute for the whole room. */
  filesRoomPerMinute: 120,
} as const;

/** The built-in Files tab. A plugin's tab is `<plugin id>:<tab id>`. */
export const FILES_TAB = 'files';
const TAB_ID_RE = /^(?:files|[a-z0-9][a-z0-9-]{0,63}:[a-z0-9][a-z0-9-]{0,31})$/;
export function isTabId(v: unknown): v is string { return typeof v === 'string' && TAB_ID_RE.test(v); }
export function isTabIds(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= TAB_LIMITS.tabsMax && v.every(isTabId) && new Set(v).size === v.length;
}

/** The icons a tab may name (Phosphor names; the viewer page draws each one). Anything else shows as squares-four. */
export const TAB_ICONS = [
  'tray', 'folder', 'file-text', 'list-checks', 'note', 'link', 'code', 'image', 'table', 'chart-bar', 'terminal',
  'info', 'star', 'lightbulb', 'bell', 'check-circle', 'clipboard-text', 'book-open', 'squares-four',
] as const;
export type TabIcon = typeof TAB_ICONS[number];
export interface TabInfo { id: string; label: string; icon: TabIcon; hint?: string }

export const CARD_KINDS = ['markdown', 'text', 'command', 'code', 'link', 'steps', 'table', 'diff', 'image'] as const;
export type CardKind = typeof CARD_KINDS[number];
/** Images a card may carry inline (never svg: it can hold script). */
export const CARD_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export interface CardStep { text: string; command?: string }
export interface CardImage { mediaType: typeof CARD_IMAGE_TYPES[number]; data: string }
/** One card of a plugin tab. `at` is an ISO time; the list is oldest first. */
export type Card = { id: string; title: string; at: string; note?: string } & (
  | { kind: 'markdown' | 'text' | 'diff' | 'link'; body: string }
  | { kind: 'code'; body: string; lang?: string }
  | { kind: 'command'; body: string[] }
  | { kind: 'steps'; body: CardStep[] }
  | { kind: 'table'; body: string[][] }
  | { kind: 'image'; body: CardImage }
);

/** Owner → room → viewers: the tabs that are on, with their labels. */
export type TabsFrame = { t: 'tabs'; tabs: TabInfo[] };
/** Owner → room → viewers: one tab's whole card list (a full replace). */
export type TabFrame = { t: 'tab'; tab: string; cards: Card[] };

export interface FilesEntry { name: string; dir: boolean; size?: number }
export type FilesAnswer = { rid: string; path: string } & (
  | { ok: true; entries: FilesEntry[]; more?: boolean }
  | { ok: true; file: { name: string; text: string; size: number } }
  | { ok: false; error: string }
);
/** A viewer asks for one folder level (`list`) or one file's text (`read`); `path` is relative to the thread's folder. */
export type ViewerFilesFrame = { t: 'files'; rid: string; op: 'list' | 'read'; path: string };
/** Room → owner: the request, with the room's vid of the asker. */
export type FilesRequestFrame = ViewerFilesFrame & { vid: string };
/** Owner → room: the answer, for that vid only. */
export type FilesAnswerHostFrame = { t: 'files-res'; vid: string } & FilesAnswer;
/** Room → the asking viewer. */
export type FilesAnswerFrame = { t: 'files-res' } & FilesAnswer;

const TAB_HOST_TYPES: string[] = ['tabs', 'tab', 'files-res'];

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const cut = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** An http(s) URL with no user name or password. */
export function isSafeLink(v: unknown): v is string {
  if (!isStr(v, TAB_LIMITS.urlMaxChars)) return false;
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
}

/** The tabs of a `tabs` frame that are on (`on`), each with a label, a known icon and a short hint; nothing else. */
export function cleanTabs(v: unknown, on: readonly string[]): TabInfo[] {
  if (!Array.isArray(v)) return [];
  const out: TabInfo[] = [];
  for (const t of v.slice(0, TAB_LIMITS.tabsMax * 2)) {
    if (!isObj(t) || !isTabId(t.id) || !on.includes(t.id) || out.some((x) => x.id === t.id)) continue;
    const label = cut(t.label, TAB_LIMITS.labelMaxChars).trim();
    if (!label) continue;
    const icon = (TAB_ICONS as readonly string[]).includes(t.icon as string) ? t.icon as TabIcon : 'squares-four';
    const hint = cut(t.hint, TAB_LIMITS.hintMaxChars).trim();
    out.push({ id: t.id, label, icon, ...(hint ? { hint } : {}) });
  }
  return out.slice(0, TAB_LIMITS.tabsMax);
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** One card with only its known fields, or null when it is malformed. */
export function cleanCard(v: unknown): Card | null {
  if (!isObj(v) || !isStr(v.id, TAB_LIMITS.cardIdMaxChars) || !v.id || !isStr(v.title, TAB_LIMITS.cardTitleMaxChars) || !isStr(v.at, 40)) return null;
  if (v.note !== undefined && !isStr(v.note, TAB_LIMITS.cardNoteMaxChars)) return null;
  const head = { id: v.id, title: v.title, at: v.at, ...(typeof v.note === 'string' && v.note ? { note: v.note } : {}) };
  const b = v.body;
  const text = (x: unknown): x is string => isStr(x, TAB_LIMITS.cardTextMaxChars);
  const item = (x: unknown): x is string => isStr(x, TAB_LIMITS.cardItemMaxChars);
  switch (v.kind) {
    case 'markdown': case 'text': case 'diff':
      return text(b) ? { ...head, kind: v.kind, body: b } : null;
    case 'link':
      return isSafeLink(b) ? { ...head, kind: 'link', body: b } : null;
    case 'code': {
      if (!text(b)) return null;
      if (v.lang !== undefined && !(isStr(v.lang, 40) && /^[A-Za-z0-9+#._-]*$/.test(v.lang))) return null;
      return { ...head, kind: 'code', body: b, ...(typeof v.lang === 'string' && v.lang ? { lang: v.lang } : {}) };
    }
    case 'command':
      return Array.isArray(b) && b.length <= TAB_LIMITS.cardListMax && b.every(item) ? { ...head, kind: 'command', body: b.slice() } : null;
    case 'steps': {
      if (!Array.isArray(b) || b.length > TAB_LIMITS.cardListMax) return null;
      const steps: CardStep[] = [];
      for (const s of b) {
        if (!isObj(s) || !item(s.text) || (s.command !== undefined && !item(s.command))) return null;
        steps.push({ text: s.text, ...(typeof s.command === 'string' && s.command ? { command: s.command } : {}) });
      }
      return { ...head, kind: 'steps', body: steps };
    }
    case 'table': {
      if (!Array.isArray(b) || b.length > TAB_LIMITS.tableRowsMax) return null;
      const rows: string[][] = [];
      for (const r of b) {
        if (!Array.isArray(r) || r.length > TAB_LIMITS.tableColsMax || !r.every((c) => isStr(c, TAB_LIMITS.tableCellMaxChars))) return null;
        rows.push(r.slice() as string[]);
      }
      return { ...head, kind: 'table', body: rows };
    }
    case 'image': {
      if (!isObj(b) || !(CARD_IMAGE_TYPES as readonly string[]).includes(b.mediaType as string)) return null;
      if (!isStr(b.data, TAB_LIMITS.cardImageMaxChars) || !b.data || b.data.length % 4 !== 0 || !B64_RE.test(b.data)) return null;
      return { ...head, kind: 'image', body: { mediaType: b.mediaType as CardImage['mediaType'], data: b.data } };
    }
    default:
      return null;
  }
}

/** A card list: bad cards dropped, then the oldest dropped past the count cap and the byte cap. */
export function cleanCards(v: unknown): Card[] {
  if (!Array.isArray(v)) return [];
  let cards = v.map(cleanCard).filter((c): c is Card => c !== null);
  if (cards.length > TAB_LIMITS.cardsMax) cards = cards.slice(cards.length - TAB_LIMITS.cardsMax);
  const enc = new TextEncoder();
  const sizes = cards.map((c) => enc.encode(JSON.stringify(c)).length + 1);
  let total = sizes.reduce((a, n) => a + n, 2);
  let drop = 0;
  while (total > TAB_LIMITS.tabMaxBytes && drop < cards.length) { total -= sizes[drop]; drop += 1; }
  return drop ? cards.slice(drop) : cards;
}

function parseFilesRequest(v: Record<string, unknown>): ViewerFilesFrame | null {
  if (!isPid(v.rid) || (v.op !== 'list' && v.op !== 'read') || !isStr(v.path, TAB_LIMITS.filesPathMaxChars)) return null;
  return { t: 'files', rid: v.rid, op: v.op, path: v.path };
}

/** A Files answer with only its known fields (no vid), or null. */
export function cleanFilesAnswer(v: unknown): FilesAnswer | null {
  if (!isObj(v) || !isPid(v.rid) || !isStr(v.path, TAB_LIMITS.filesPathMaxChars)) return null;
  const head = { rid: v.rid, path: v.path };
  if (v.ok === false) return isStr(v.error, 500) ? { ...head, ok: false, error: v.error } : null;
  if (v.ok !== true) return null;
  if (Array.isArray(v.entries)) {
    if (v.entries.length > TAB_LIMITS.filesEntriesMax) return null;
    const entries: FilesEntry[] = [];
    for (const e of v.entries) {
      if (!isObj(e) || !isStr(e.name, TAB_LIMITS.filesNameMaxChars) || !e.name || typeof e.dir !== 'boolean') return null;
      entries.push({ name: e.name, dir: e.dir, ...(isNum(e.size) && e.size >= 0 ? { size: e.size } : {}) });
    }
    return { ...head, ok: true, entries, ...(v.more === true ? { more: true } : {}) };
  }
  const f = v.file;
  if (!isObj(f) || !isStr(f.name, TAB_LIMITS.filesNameMaxChars) || typeof f.text !== 'string' || !isNum(f.size)) return null;
  if (new TextEncoder().encode(f.text).length > TAB_LIMITS.filesTextMaxBytes) return null;
  return { ...head, ok: true, file: { name: f.name, text: f.text, size: f.size } };
}

// ---- older pages (2026-12-02) ---------------------------------------------------------------------
//
// "Load previous doesn't exist on the relay": a Pretty viewer gets a bounded snapshot, then asks for older items,
// one page at a time, as the owner's chat pages its history. The viewer names the item before which it wants
// items (`before`, a journal seq: the oldest it has, or the last answer's `next`). The room passes the request to
// the host with the room's vid of the asker; the host builds the page the way it builds the snapshot (the same
// filters, the same mask) and answers that vid only. The room checks the answer, sends it to the asker, and never
// keeps it (the snapshot it stores stays the live window). With history off, the host never goes before the
// share's start. A CLI share has no older pages.

export const OLDER_LIMITS = {
  /** Items in one page at most (the host cuts a larger `limit`; the room refuses one). */
  pageMax: 100,
  /**
   * One page's items as JSON, in UTF-8 bytes, as they leave the host (after the viewer scrub and the mask). A larger
   * page is cut by the host and refused by the room. Small (Fable review M2): one guest's pages share the owner's
   * uplink with the live frames and the keepalive.
   */
  answerMaxBytes: 256 * 1024,
  /** Older-page requests per viewer per second at the room (the host has its own limits too). */
  perSecond: 2,
  /** Older-page requests per minute for the whole room. */
  roomPerMinute: 120,
} as const;

/** A viewer asks for at most `limit` items before the journal seq `before` (the newest of them, oldest first). */
export type ViewerOlderFrame = { t: 'older'; rid: string; before: number; limit: number };
/** Room → owner: the request, with the room's vid of the asker. */
export type OlderRequestFrame = ViewerOlderFrame & { vid: string };
/**
 * A page: `items` oldest first; `next` is the `before` of the next request (where this page stopped); `hasMore`:
 * older items exist past `next`. Or a refusal with a short reason.
 */
export type OlderAnswer = { rid: string } & (
  | { ok: true; items: unknown[]; hasMore: boolean; next: number }
  /** `retry`: the host is busy or the asker is over a limit (Fable review M2): the same request may go again later. */
  | { ok: false; error: string; retry?: true }
);
/** Owner → room: the answer, for that vid only. */
export type OlderAnswerHostFrame = { t: 'older-res'; vid: string } & OlderAnswer;
/** Room → the asking viewer. */
export type OlderAnswerFrame = { t: 'older-res' } & OlderAnswer;

const isSeq = (v: unknown, lo: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= lo;

function parseOlderRequest(v: Record<string, unknown>): ViewerOlderFrame | null {
  if (!isPid(v.rid) || !isSeq(v.before, 1) || !isSeq(v.limit, 1) || (v.limit as number) > OLDER_LIMITS.pageMax) return null;
  return { t: 'older', rid: v.rid, before: v.before as number, limit: v.limit as number };
}

/** An older page with only its known fields (no vid), or null: too many items, too many bytes, an item with no id. */
export function cleanOlderAnswer(v: unknown): OlderAnswer | null {
  if (!isObj(v) || !isPid(v.rid)) return null;
  if (v.ok === false) return isStr(v.error, 500) ? { rid: v.rid, ok: false, error: v.error, ...(v.retry === true ? { retry: true as const } : {}) } : null;
  if (v.ok !== true || !Array.isArray(v.items) || v.items.length > OLDER_LIMITS.pageMax) return null;
  if (typeof v.hasMore !== 'boolean' || !isSeq(v.next, 0)) return null;
  if (!v.items.every((it) => isObj(it) && isItemId(it.id))) return null;
  if (new TextEncoder().encode(JSON.stringify(v.items)).length > OLDER_LIMITS.answerMaxBytes) return null;
  return { rid: v.rid, ok: true, items: v.items, hasMore: v.hasMore, next: v.next as number };
}

// ---- live text (2026-12-02) ----------------------------------------------------------------------
//
// The journal writes a block of the thread only when it ends, so a long paragraph reached a viewer all at
// once. A `live` frame carries the text of the MAIN agent's blocks that still stream (prose, thinking, a
// tool's input as it is typed), up to LIVE_LIMITS.perSecond times a second. Host → room → viewers only; the
// room never stores it and a late viewer gets no copy (the host sends the whole text again at a new viewer,
// and every 2 s). The host masks the WHOLE text of a block before it cuts a part to send, and holds back the
// word that is not finished, so a secret split across two frames is masked like any other.
//
// `blocks` is every open block, in order: a block not in the list has ended (its journal item is on its
// way). A block's `text` replaces the block's text from offset `at` (in UTF-16 units) to its end; `at` is
// usually the length the viewer has (an append). `full`: the viewer may start the block at `at` even when it
// has less than that (a late viewer: the head of a long block is not sent; the page shows "…" first).
// `seq`: the last journal seq the host sent before this frame. The page shows the live blocks only while it
// has no item with a higher seq: the item that ends a block replaces its live row, with no duplicate.

export const LIVE_LIMITS = {
  /** Live frames per share per second (the host's throttle; the room drops more). */
  perSecond: 10,
  /** The most text of one block a frame carries; a longer block sends its tail. */
  blockMaxChars: 8000,
  blocksMax: 4,
  /** A larger live frame (UTF-8 bytes) is dropped by the room. */
  frameMaxBytes: 128 * 1024,
  keyMaxChars: 64,
  nameMaxChars: 200,
} as const;

export type LiveKind = 'text' | 'thinking' | 'tool';
export interface LiveBlock {
  key: string;
  kind: LiveKind;
  at: number;
  text: string;
  full?: true;
  /** A tool block: the tool's name and its call id. */
  name?: string;
  id?: string;
}
export type LiveFrame = { t: 'live'; seq: number; blocks: LiveBlock[] };

const LIVE_KINDS: string[] = ['text', 'thinking', 'tool'];

/** A live frame with only its known fields, or null when it is malformed or past a limit. */
export function cleanLive(v: unknown): LiveFrame | null {
  if (!isObj(v) || v.t !== 'live' || !Number.isSafeInteger(v.seq) || (v.seq as number) < 0) return null;
  if (!Array.isArray(v.blocks) || v.blocks.length > LIVE_LIMITS.blocksMax) return null;
  const blocks: LiveBlock[] = [];
  for (const b of v.blocks) {
    if (!isObj(b) || !isStr(b.key, LIVE_LIMITS.keyMaxChars) || !b.key || !LIVE_KINDS.includes(b.kind as string)) return null;
    if (!Number.isSafeInteger(b.at) || (b.at as number) < 0 || !isStr(b.text, LIVE_LIMITS.blockMaxChars)) return null;
    if (b.name !== undefined && !isStr(b.name, LIVE_LIMITS.nameMaxChars)) return null;
    if (b.id !== undefined && !isStr(b.id, LIVE_LIMITS.nameMaxChars)) return null;
    blocks.push({
      key: b.key, kind: b.kind as LiveKind, at: b.at as number, text: b.text,
      ...(b.full === true ? { full: true as const } : {}),
      ...(typeof b.name === 'string' ? { name: b.name } : {}), ...(typeof b.id === 'string' ? { id: b.id } : {}),
    });
  }
  return { t: 'live', seq: v.seq as number, blocks };
}

/** A block as a page holds it: its text from `base` (base > 0: the head was never sent). */
export interface LiveText { key: string; kind: LiveKind; base: number; text: string; name?: string; id?: string }

/** The page's live blocks after a frame: each listed block patched (or started), every other one gone. */
export function applyLive(prev: readonly LiveText[], f: LiveFrame): LiveText[] {
  const out: LiveText[] = [];
  for (const b of f.blocks) {
    const had = prev.find((p) => p.key === b.key && p.kind === b.kind);
    const meta = { ...(b.name !== undefined ? { name: b.name } : had?.name !== undefined ? { name: had.name } : {}), ...(b.id !== undefined ? { id: b.id } : had?.id !== undefined ? { id: had.id } : {}) };
    if (had && b.at >= had.base && b.at <= had.base + had.text.length) {
      out.push({ key: b.key, kind: b.kind, base: had.base, text: had.text.slice(0, b.at - had.base) + b.text, ...meta });
    } else if (!had && b.at === 0) {
      out.push({ key: b.key, kind: b.kind, base: 0, text: b.text, ...meta });
    } else if (b.full) {
      out.push({ key: b.key, kind: b.kind, base: b.at, text: b.text, ...meta });
    } else if (had) {
      out.push(had); // a part the page cannot place (it missed a frame): the next full frame mends it
    }
  }
  return out;
}

// ---- follow the owner's scroll (2026-12-02) ------------------------------------------------------
//
// A viewer can tick "Follow David's scroll": their Pretty transcript then goes where the owner's goes. The
// owner's page sends where its chat is scrolled, by CONTENT, not pixels (the two pages have other widths):
// the journal seq of the top item in view (the same item ids as presence) and how far down that item the
// view's top edge is, as a fraction of the item's height. `bottom`: the owner is at the end (following new
// output), and the viewer pins to the end too. Seqs and numbers only, no text. Owner → daemon → room → every
// viewer, at most 10 a second, only while a viewer is in the room. The room never stores it (memory only:
// the latest one goes to a viewer who joins late).

export type ScrollFrame = { t: 'scroll'; item: string | null; fy: number; bottom: boolean };

export const SCROLL_LIMITS = {
  /** Scroll frames per second from the owner (the owner page, the daemon and the room each hold to it). */
  perSecond: 10,
} as const;

/** A journal seq as an item id: digits only (so the frame can carry no text). */
const SEQ_ID_RE = /^[0-9]{1,15}$/;

/** A scroll frame with only its known fields, `fy` clamped to -0.5..1.5, or null when it is malformed. */
export function cleanScroll(v: unknown): ScrollFrame | null {
  if (!isObj(v) || typeof v.bottom !== 'boolean' || !isNum(v.fy)) return null;
  if (v.item !== null && !(typeof v.item === 'string' && SEQ_ID_RE.test(v.item))) return null;
  return { t: 'scroll', item: v.item, fy: Math.min(1.5, Math.max(-0.5, v.fy)), bottom: v.bottom };
}
