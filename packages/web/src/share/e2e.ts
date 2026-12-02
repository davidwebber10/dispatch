// The viewer page's end-to-end encryption (protocol 2; protocol.ts "end-to-end encryption", Fable review items
// 6-10), with WebCrypto. The daemon's side is packages/core/src/share/e2e.ts; e2e.test.ts runs one against the other.
//
// The page has the key from the link's `#k=` (linkKey.ts) and the PIN the viewer typed (or the link's `#pin=`).
// Every content frame from the room is opened here, its counter checked (ReplayGuard), its fields checked again
// (the room can no longer check what it cannot read), and only then given to the reducer. A content frame that
// comes plain, or does not open, is dropped. The page's own prompts, edits, drafts and files requests leave sealed.
import {
  E2E, LIMITS, ReplayGuard, SEALED_VIEWER, STREAM_TYPES, aadOf, isPlainType, onlyKeys, routingKeys, sealSpec, cleanCards, cleanFilesAnswer, cleanLive, cleanOlderAnswer,
  isSealed, kdfInfo, kdfSaltText, nextCounter, padPlain, slotOf, splitFrame, type RoomToViewerFrame, type Sealed, type SealSpec,
} from './protocol';

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function unb64url(s: string): Uint8Array { return unb64(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)); }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** A frame the page sends, before sealing (OutgoingFrame in useShareSocket.ts). */
export type PlainOutgoing = { t: string } & Record<string, unknown>;

export class PageSeal {
  /** My vid, from the room's hello: my frames bind it, and answers routed to me are bound to it. */
  vid: string | null = null;
  /** Sealed frames that did not open (a wrong key or PIN, or a forged frame): the page tells the viewer. */
  failedOpens = 0;
  /**
   * The stream went wrong (Fable M3): a stream frame whose `prev` is not the last one I took (the relay dropped one),
   * or a snapshot older than one I took (a rewind). The socket says "Some updates were lost" and reconnects.
   */
  streamProblems = 0;
  private n = 0;
  /**
   * The daemon's clock minus mine (ms), from the `now` in its sealed frames (Fable L9, re-review L-2): my counters
   * follow the daemon's clock. The largest one seen wins: the relay can delay a frame (a smaller value), never
   * make a later one. Null until the first one: my own clock.
   */
  private clockOffset: number | null = null;
  private readonly guard = new ReplayGuard();
  /** The counter of the last snapshot and of the last stream frame I took in this page session (Fable M3). */
  private lastSnapshot: number | null = null;
  private lastStream: number | null = null;
  /** After a stream problem: the next snapshot is taken even when it is the same one again (a reconnect brings it). */
  private needSnapshot = false;
  /** My files requests' paths by rid: a refusal the room makes (it cannot read the path) gets its path back. */
  private readonly filesPaths = new Map<string, string>();

  private constructor(readonly shareId: string, readonly keyText: string, private readonly h: CryptoKey, private readonly v: CryptoKey) {}

  static async create(shareId: string, key: string, pin: string): Promise<PageSeal> {
    const ikm = await subtle().importKey('raw', unb64url(key) as BufferSource, 'HKDF', false, ['deriveKey']);
    const salt = new Uint8Array(await subtle().digest('SHA-256', enc.encode(kdfSaltText(shareId, pin))));
    const sub = (d: 'h' | 'v') => subtle().deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: enc.encode(kdfInfo(d)) as BufferSource },
      ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
    );
    return new PageSeal(shareId, key, await sub('h'), await sub('v'));
  }

  private nextN(): number { this.n = nextCounter(this.n, Date.now() + (this.clockOffset ?? 0)); return this.n; }

  /** The room's hello: my vid. (Its `now` is plain: the relay could set it. The clock comes sealed, below.) */
  private hello(raw: Record<string, unknown>): void {
    if (typeof raw.vid === 'string') this.vid = raw.vid;
  }

  private async open(key: CryptoKey, aad: string, e: Sealed): Promise<unknown> {
    try {
      const plain = await subtle().decrypt({ name: 'AES-GCM', iv: unb64(e.iv) as BufferSource, additionalData: enc.encode(aad) as BufferSource }, key, unb64(e.ct) as BufferSource);
      const v = JSON.parse(dec.decode(plain)) as unknown;
      return isObj(v) ? v : null;
    } catch { this.failedOpens++; return null; }
  }

  /**
   * A frame I send: a prompt, an edit, a draft or a files request sealed; a frame of the plain list
   * (PLAIN_TYPES.viewer) as it is. Any other type throws: it never leaves (Fable L1).
   */
  async sealViewer(f: PlainOutgoing): Promise<Record<string, unknown> & { e?: Sealed }> {
    const spec: SealSpec | undefined = sealSpec('v', f.t);
    if (!spec) {
      if (isPlainType('viewer', f.t)) return f;
      throw new Error(`refused: no plain frame type ${f.t}`);
    }
    if (f.t === 'files' && typeof f.rid === 'string' && typeof f.path === 'string') {
      this.filesPaths.set(f.rid, f.path);
      if (this.filesPaths.size > 200) this.filesPaths.delete(this.filesPaths.keys().next().value as string);
    }
    const { plain, secret } = splitFrame(f, spec);
    const n = this.nextN();
    const route: Record<string, unknown> = { ...plain, vid: this.vid ?? '' };
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(E2E.ivBytes));
    const aad = aadOf(this.shareId, 'v', f.t, n, spec.aad.map((k) => route[k]));
    const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: enc.encode(aad) as BufferSource }, this.v, enc.encode(padPlain(JSON.stringify(secret))) as BufferSource));
    return { t: f.t, ...plain, e: { n, iv: b64(iv), ct: b64(ct) } };
  }

  /** An image to upload: the counter (8 bytes), the IV, the ciphertext; bound to my vid. */
  async sealImage(bytes: Uint8Array): Promise<Uint8Array> {
    const n = this.nextN();
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(E2E.ivBytes));
    const aad = aadOf(this.shareId, 'v', 'image', n, [this.vid ?? '']);
    const ct = new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource, additionalData: enc.encode(aad) as BufferSource }, this.v, bytes as BufferSource));
    const out = new Uint8Array(8 + iv.length + ct.length);
    new DataView(out.buffer).setBigUint64(0, BigInt(n));
    out.set(iv, 8);
    out.set(ct, 8 + iv.length);
    return out;
  }

  /**
   * A frame that needs no opening, at once (no WebCrypto, so the socket keeps it in order with no wait): the frame as
   * the reducer takes it, null when it must be dropped (plain content), undefined when it is sealed (openRoom).
   */
  plainFrame(raw: unknown): RoomToViewerFrame | null | undefined {
    if (!isObj(raw) || typeof raw.t !== 'string') return null;
    const t = raw.t;
    if (t === 'hello') this.hello(raw);
    if (t === 'prompt-ack') return undefined;
    if (t === 'draft' && raw.e === undefined) {
      // The room's own empty draft when someone leaves.
      return raw.clear === true && isObj(raw.who) ? { t: 'draft', who: raw.who as never, text: '' } : null;
    }
    const spec = sealSpec('h', t);
    if (!spec) return isPlainType('roomToViewer', t) ? raw as unknown as RoomToViewerFrame : null;
    if (raw.e === undefined) {
      // Only a refusal the room makes itself may come plain (it has no content).
      if ((t === 'older-res' || t === 'files-res') && raw.ok === false && typeof raw.rid === 'string' && isStr(raw.error, 500)) {
        if (t === 'older-res') return { t, rid: raw.rid, ok: false, error: raw.error, ...(raw.retry === true ? { retry: true as const } : {}) };
        return { t, rid: raw.rid, path: this.filesPaths.get(raw.rid) ?? '', ok: false, error: raw.error };
      }
      return null;
    }
    return undefined;
  }

  /** A frame from the room, as the reducer takes it; null when it must be dropped. */
  async openRoom(raw: unknown): Promise<RoomToViewerFrame | null> {
    const now = this.plainFrame(raw);
    if (now !== undefined) return now;
    if (!isObj(raw) || typeof raw.t !== 'string') return null;
    const t = raw.t;
    if (t === 'prompt-ack') {
      // My own prompt, echoed: it opens with my key and my vid (no replay check: it is mine).
      if (!isSealed(raw.e) || typeof raw.pid !== 'string' || !onlyKeys(raw, ['pid', 'imageId'])) return null;
      const body = await this.open(this.v, aadOf(this.shareId, 'v', 'prompt', raw.e.n, [this.vid ?? '', raw.imageId]), raw.e);
      if (!isObj(body) || !isStr(body.text, LIMITS.promptMaxBytes * 2)) return null;
      return { t: 'prompt-ack', pid: raw.pid, text: body.text.trim() };
    }
    const spec = sealSpec('h', t);
    if (!spec || !isSealed(raw.e)) return null;
    // Only the plain routing keys of the type (Fable H1): the relay cannot add a field that the body lacks or replace
    // one it has. (An answer to me comes without its vid: the room takes it off; I bind my own.)
    if (!onlyKeys(raw, routingKeys('h', spec).filter((k) => k !== 'vid'))) return null;
    const e = raw.e;
    // A draft from another viewer is theirs (direction v, their vid); the owner's is the host's.
    const viewerDraft = t === 'draft' && isObj(raw.who) && raw.who.id !== 'owner';
    const sender = viewerDraft ? String((raw.who as { id: unknown }).id) : 'h';
    const useSpec = viewerDraft ? SEALED_VIEWER.draft : spec;
    const slot = slotOf(viewerDraft ? 'v' : 'h', raw as { t: string; tab?: unknown });
    // (A snapshot's order is checked after it opens, below: a rewind is said, not only dropped.)
    if (t !== 'snapshot' && !this.guard.fresh(sender, slot, e.n, useSpec.ge === true)) return null;
    const route: Record<string, unknown> = { ...raw, vid: viewerDraft ? sender : this.vid ?? '' };
    const aad = aadOf(this.shareId, viewerDraft ? 'v' : 'h', t, e.n, useSpec.aad.map((k) => route[k]));
    const body = await this.open(viewerDraft ? this.v : this.h, aad, e);
    if (!isObj(body)) return null;
    // The stream chain and the snapshot order (Fable M3), checked on the opened (authentic) counters.
    if (t === 'snapshot') {
      const last = this.lastSnapshot;
      if (last !== null && (e.n < last || (e.n === last && !this.needSnapshot))) {
        if (e.n < last) this.streamProblems++; // a rewind: said, never taken
        return null; // the same one again at a reconnect: I have it
      }
    } else if (STREAM_TYPES.includes(t)) {
      if (this.needSnapshot) return null; // the stream waits for the snapshot the reconnect brings
      if (this.lastStream !== null && body.prev !== this.lastStream) { this.problem(); return null; }
    }
    const plain: Record<string, unknown> = {};
    for (const k of spec.plain) if (k !== 'vid' && raw[k] !== undefined) plain[k] = raw[k];
    let out = checkBody(t, { ...body, ...plain, t });
    // A malformed answer to my request: I learn that it failed (else my request waits for ever).
    if (!out && t === 'older-res' && typeof raw.rid === 'string') out = { t, rid: raw.rid, ok: false, error: 'The older messages could not be shown.' };
    if (!out && t === 'files-res' && typeof raw.rid === 'string') out = { t, rid: raw.rid, path: this.filesPaths.get(raw.rid) ?? '', ok: false, error: 'The file could not be shown.' };
    if (!out) return null;
    this.guard.commit(sender, slot, e.n);
    if (!viewerDraft && typeof body.now === 'number' && Number.isFinite(body.now) && body.now > 0) {
      const off = body.now - Date.now();
      this.clockOffset = this.clockOffset === null ? off : Math.max(this.clockOffset, off);
    }
    if (t === 'snapshot') {
      // A snapshot starts the stream again at the last stream frame it holds: the frames after it (the room's log)
      // may come again at a reconnect, and they chain from there.
      const prev = typeof body.prev === 'number' && Number.isSafeInteger(body.prev) && body.prev >= 0 ? body.prev : 0;
      // The stream goes on above the snapshot's own counter (Fable re-review M-2): the frames of the room's log came
      // after it, and no frame from before it (an earlier daemon run) is taken again.
      this.guard.set('h', 'stream', Math.max(prev, e.n));
      this.lastSnapshot = e.n;
      this.lastStream = prev;
      this.needSnapshot = false;
    } else if (STREAM_TYPES.includes(t)) {
      this.lastStream = e.n;
    } else if (t === 'prompt-state' && typeof body.floor === 'number' && Number.isSafeInteger(body.floor)) {
      // The daemon refused my message for its counter (Fable L9): count above its floor from now on.
      this.n = Math.max(this.n, body.floor);
    }
    return out;
  }

  /** A stream frame is missing: wait for a snapshot (the socket reconnects, and the room sends its snapshot again). */
  private problem(): void {
    this.streamProblems++;
    this.needSnapshot = true;
  }
}

/** The fields of an opened frame checked again (the room could not), or null. */
function checkBody(t: string, f: Record<string, unknown>): RoomToViewerFrame | null {
  switch (t) {
    case 'snapshot':
      if (!isStr(f.title, LIMITS.titleMaxChars) || typeof f.busy !== 'boolean') return null;
      if (f.kind === 'pretty') return Array.isArray(f.items) ? { t: 'snapshot', kind: 'pretty', title: f.title, busy: f.busy, items: f.items, ...(typeof f.older === 'boolean' ? { older: f.older } : {}) } : null;
      if (f.kind === 'cli') return typeof f.data === 'string' && Number.isInteger(f.cols) && Number.isInteger(f.rows) ? { t: 'snapshot', kind: 'cli', title: f.title, busy: f.busy, data: f.data, cols: f.cols as number, rows: f.rows as number } : null;
      return null;
    case 'items': return Array.isArray(f.items) ? { t: 'items', items: f.items } : null;
    case 'pty': return typeof f.data === 'string' ? { t: 'pty', data: f.data } : null;
    case 'live': return cleanLive(f);
    case 'meta': return isStr(f.title, LIMITS.titleMaxChars) && (f.ownerName === undefined || isStr(f.ownerName, LIMITS.nameMaxChars))
      ? {
        t: 'meta', title: f.title, ...(typeof f.ownerName === 'string' && f.ownerName ? { ownerName: f.ownerName } : {}),
        // The tab hints (Fable L4): cleaned against the tabs that are on, in tabs/state.ts.
        ...(f.hints && typeof f.hints === 'object' && !Array.isArray(f.hints) ? { hints: f.hints as Record<string, string> } : {}),
      } : null;
    case 'tab': return typeof f.tab === 'string' ? { t: 'tab', tab: f.tab, cards: cleanCards(f.cards) } : null;
    case 'files-res': { const a = cleanFilesAnswer(f); return a ? { t: 'files-res', ...a } : null; }
    case 'older-res': { const a = cleanOlderAnswer(f); return a ? { t: 'older-res', ...a } : null; }
    case 'prompt-state':
      if (typeof f.pid !== 'string' || typeof f.state !== 'string') return null;
      return {
        t: 'prompt-state', pid: f.pid, state: f.state as never,
        ...(isStr(f.reason, 2000) ? { reason: f.reason } : {}), ...(isStr(f.text, LIMITS.promptMaxBytes * 2) ? { text: f.text } : {}),
      };
    case 'draft': return isObj(f.who) && isStr(f.text, LIMITS.promptMaxBytes * 2) ? { t: 'draft', who: f.who as never, text: f.text } : null;
    default: return null;
  }
}
