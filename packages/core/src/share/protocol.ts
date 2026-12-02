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
  | { t: 'snapshot'; kind: 'pretty'; title: string; busy: boolean; items: unknown[] }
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

/**
 * Shared open state (owner 2026-12-01: "if someone opens a tool call it should open it for everyone"). One
 * person opened or closed a toggle: `tool:<tool id>` (a tool call), `group:<first tool id>` (a run of the
 * same tool), `fold:<fold key>` (a step fold). Everyone applies it. No sender: nobody is named.
 */
export type OpenFrame = { t: 'open'; key: string; open: boolean };
/** Every known open state of the thread, oldest first: to a viewer after hello, to and from the host at its connect. */
export type OpensFrame = { t: 'opens'; state: Record<string, boolean> };

/** Frames the host (owner daemon) sends to the room. */
export type HostFrame =
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | PromptStateFrame
  | PresenceFrame
  | DraftFrame
  | OpenFrame
  | OpensFrame
  | { t: 'config'; config: ShareConfig }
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
  | OpenFrame
  | OpensFrame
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
  /** I opened or closed a tool call or a fold. Any viewer may (View only too): it changes no thread. */
  | OpenFrame
  | { t: 'presence'; cursor: Anchor | null; sel: Range | null };

/** Frames the room sends to a viewer. */
export type RoomToViewerFrame =
  | { t: 'hello'; vid: string; name: string; color: string; kind: ShareKind; config: ShareConfig; hostOnline: boolean; ownerName?: string }
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'config'; config: ShareConfig }
  | PresenceFrame
  | DraftFrame
  | OpenFrame
  | OpensFrame
  | { t: 'viewers'; list: Viewer[] }
  | { t: 'host'; online: boolean }
  | { t: 'prompt-ack'; pid: string; text: string }
  | PromptStateFrame
  | { t: 'error'; code: 'rate-limited' | 'view-only' | 'too-long' | 'host-offline' | 'not-editable'; message: string }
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
  /** Open and close toggles per sender per second; the rest are dropped. */
  openPerSecond: 10,
  /** The open states a room keeps (the oldest go first), and the longest key. */
  openKeysMax: 500,
  openKeyMaxChars: 160,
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
  if (v.t === 'open') return isOpenKey(v.key) && typeof v.open === 'boolean' ? { t: 'open', key: v.key, open: v.open } : null;
  if (v.t === 'presence') {
    const cursor = v.cursor === null || v.cursor === undefined ? null : isAnchor(v.cursor) ? cleanAnchor(v.cursor) : undefined;
    const sel = v.sel === null || v.sel === undefined ? null : isRange(v.sel) ? cleanRange(v.sel) : undefined;
    if (cursor === undefined || sel === undefined) return null;
    return { t: 'presence', cursor, sel };
  }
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

// ---- shared open state ------------------------------------------------------------------------

/** An open-state key: the anchor part alphabet, at most 160 characters. */
export function isOpenKey(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= LIMITS.openKeyMaxChars && PART_RE.test(v);
}

/** The state with one key set; the key becomes the newest, and the oldest go past the cap. A new object. */
export function setOpen(state: Record<string, boolean>, key: string, open: boolean): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  const keys = Object.keys(state).filter((k) => k !== key);
  for (const k of keys.slice(Math.max(0, keys.length - (LIMITS.openKeysMax - 1)))) out[k] = state[k];
  out[key] = open;
  return out;
}

/** A state from the wire: valid keys with boolean values only, the newest `openKeysMax`. Null when not an object. */
export function cleanOpens(v: unknown): Record<string, boolean> | null {
  if (!isObj(v)) return null;
  const ok = Object.entries(v).filter(([k, o]) => isOpenKey(k) && typeof o === 'boolean') as [string, boolean][];
  return Object.fromEntries(ok.slice(Math.max(0, ok.length - LIMITS.openKeysMax)));
}

/** `extra` fills the keys `base` does not know; a key both know keeps the base's value. */
export function mergeOpens(base: Record<string, boolean>, extra: Record<string, boolean>): Record<string, boolean> {
  let out: Record<string, boolean> = {};
  for (const [k, o] of Object.entries(extra)) if (!(k in base)) out = setOpen(out, k, o);
  for (const [k, o] of Object.entries(base)) out = setOpen(out, k, o);
  return out;
}

const HOST_TYPES = new Set(['snapshot', 'items', 'busy', 'pty', 'resize', 'prompt-state', 'presence', 'draft', 'open', 'opens', 'config', 'end']);

/** Light shape check of a host frame. The host holds the owner secret, so this guards bugs, not attacks. */
export function parseHostFrame(raw: string): HostFrame | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v) || typeof v.t !== 'string' || !HOST_TYPES.has(v.t)) return null;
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
    && typeof v.title === 'string' && v.title.length <= LIMITS.titleMaxChars;
}

/** Copy only the four config fields (an owner PATCH can never touch the PIN hash or the id). */
export function pickConfig(v: Partial<ShareConfig>, base: ShareConfig): ShareConfig {
  return {
    mode: v.mode ?? base.mode,
    tools: v.tools ?? base.tools,
    expiresAt: v.expiresAt === undefined ? base.expiresAt : v.expiresAt,
    title: v.title ?? base.title,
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
