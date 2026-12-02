// Share-thread wire protocol, version 1.
//
// SOURCE OF TRUTH. Copies live at packages/core/src/share/protocol.ts and
// packages/web/src/share/protocol.ts; a test in each package fails when a copy differs from this file.
// This file must stay dependency-free so the three builds (Worker, daemon, web) can each compile it.

export const PROTOCOL_VERSION = 1;

export type ShareMode = 'view' | 'interact';
export type ShareKind = 'pretty' | 'cli';
export type PromptState = 'checking' | 'waiting' | 'sent' | 'declined' | 'blocked';
export type EndReason = 'revoked' | 'expired' | 'pin-abuse';

/** Pretty: an item id + fractions of the item's box. CLI: a buffer cell. */
export type Anchor = { item: string; fx: number; fy: number } | { col: number; row: number };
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
  pinHash: string; // hex SHA-256(salt + pin)
  pinSalt: string; // hex, 16 bytes
}

// ---- frames -----------------------------------------------------------------------------------

export type SnapshotFrame =
  | { t: 'snapshot'; kind: 'pretty'; title: string; busy: boolean; items: unknown[] }
  | { t: 'snapshot'; kind: 'cli'; title: string; busy: boolean; data: string; cols: number; rows: number };

export type PresenceFrame = { t: 'presence'; who: Who; cursor: Anchor | null; sel: Range | null };

/** A live draft (text being typed, not sent). Empty text = the draft was cleared. Never stored. */
export type DraftFrame = { t: 'draft'; who: Who; text: string };

/** Frames the host (owner daemon) sends to the room. */
export type HostFrame =
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'prompt-state'; pid: string; state: PromptState; reason?: string }
  | PresenceFrame
  | DraftFrame
  | { t: 'config'; config: ShareConfig }
  | { t: 'end' };

/** Frames the room sends to the host. */
export type RoomToHostFrame =
  | { t: 'viewers'; list: Viewer[] }
  | { t: 'prompt'; pid: string; vid: string; name: string; text: string }
  | PresenceFrame
  | DraftFrame
  | { t: 'ended'; reason: EndReason };

/** Frames a viewer sends to the room. */
export type ViewerFrame =
  | { t: 'prompt'; text: string }
  | { t: 'draft'; text: string }
  | { t: 'presence'; cursor: Anchor | null; sel: Range | null };

/** Frames the room sends to a viewer. */
export type RoomToViewerFrame =
  | { t: 'hello'; vid: string; name: string; color: string; kind: ShareKind; config: ShareConfig; hostOnline: boolean }
  | SnapshotFrame
  | { t: 'items'; items: unknown[] }
  | { t: 'busy'; busy: boolean }
  | { t: 'pty'; data: string }
  | { t: 'resize'; cols: number; rows: number }
  | { t: 'config'; config: ShareConfig }
  | PresenceFrame
  | DraftFrame
  | { t: 'viewers'; list: Viewer[] }
  | { t: 'host'; online: boolean }
  | { t: 'prompt-ack'; pid: string; text: string }
  | { t: 'prompt-state'; pid: string; state: PromptState; reason?: string }
  | { t: 'error'; code: 'rate-limited' | 'view-only' | 'too-long' | 'host-offline'; message: string }
  | { t: 'ended'; reason: EndReason };

// ---- limits -----------------------------------------------------------------------------------

export const LIMITS = {
  promptMaxBytes: 8 * 1024,
  promptMinIntervalMs: 3000,
  nameMaxChars: 40,
  titleMaxChars: 200,
  toolsMax: 64,
  presencePerSecond: 20,
  draftPerSecond: 10,
  snapshotMaxBytes: 2 * 1024 * 1024,
  ptyScrollbackMaxBytes: 512 * 1024,
  pinWrongPerWindow: 5,
  pinWindowMs: 10 * 60 * 1000,
  pinLockMs: 10 * 60 * 1000,
  pinWrongTotal: 25,
} as const;

export const DURATION_CHOICES_MIN = [30, 60, 120, 480, 1440, 10080] as const;
export const DEFAULT_DURATION_MIN = 120;

// ---- validation (shared so every side rejects the same frames) ---------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isFrac = (v: unknown): v is number => isNum(v) && v >= -0.5 && v <= 1.5;
const isCell = (v: unknown): v is { col: number; row: number } =>
  isObj(v) && Number.isInteger(v.col) && Number.isInteger(v.row) && (v.col as number) >= 0 && (v.col as number) < 10000;
const isItemId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;

export function isAnchor(v: unknown): v is Anchor {
  if (!isObj(v)) return false;
  if ('item' in v) return isItemId(v.item) && isFrac(v.fx) && isFrac(v.fy);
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
  if (v.t === 'draft') {
    return typeof v.text === 'string' && v.text.length <= LIMITS.promptMaxBytes ? { t: 'draft', text: v.text } : null;
  }
  if (v.t === 'presence') {
    const cursor = v.cursor === null || v.cursor === undefined ? null : isAnchor(v.cursor) ? v.cursor : undefined;
    const sel = v.sel === null || v.sel === undefined ? null : isRange(v.sel) ? v.sel : undefined;
    if (cursor === undefined || sel === undefined) return null;
    return { t: 'presence', cursor, sel };
  }
  return null;
}

const HOST_TYPES = new Set(['snapshot', 'items', 'busy', 'pty', 'resize', 'prompt-state', 'presence', 'draft', 'config', 'end']);

/** Light shape check of a host frame. The host holds the owner secret, so this guards bugs, not attacks. */
export function parseHostFrame(raw: string): HostFrame | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isObj(v) || typeof v.t !== 'string' || !HOST_TYPES.has(v.t)) return null;
  return v as unknown as HostFrame;
}

export function cleanName(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const n = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, LIMITS.nameMaxChars);
  return n.length > 0 ? n : null;
}

export function isShareConfig(v: unknown): v is ShareConfig {
  return isObj(v)
    && (v.mode === 'view' || v.mode === 'interact')
    && Array.isArray(v.tools) && v.tools.length <= LIMITS.toolsMax && v.tools.every((t) => typeof t === 'string' && t.length <= 200)
    && (v.expiresAt === null || isNum(v.expiresAt))
    && typeof v.title === 'string' && v.title.length <= LIMITS.titleMaxChars;
}

export const SHARE_ID_RE = /^[a-z2-7]{12}$/;

/** Stable pleasant colours for pointers, picked by a hash of the id. */
export const PRESENCE_COLORS = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#0090ff', '#6e56cf', '#d6409f'];
export function colorFor(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return PRESENCE_COLORS[h % PRESENCE_COLORS.length];
}
