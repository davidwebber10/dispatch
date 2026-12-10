// End-to-end encryption of a share (protocol 2; protocol.ts "end-to-end encryption", Fable review items 6-10).
// The daemon side, with node crypto: synchronous, so the frames leave in the order the service sends them.
//
// Per share the daemon makes a 256-bit key (newShareKey). It is kept in the share row (the daemon's SQLite file,
// mode 0600, like the PIN), goes ONLY into the link's fragment (`#k=`), is masked in every frame that leaves (the
// mask floor), and is wiped when the share ends (store.ts endShareRow). A new link always gets a new key.
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import {
  E2E, ReplayGuard, STREAM_TYPES, aadOf, isPlainType, onlyKeys, routingKeys, sealSpec, isSealed, kdfInfo, kdfSaltText, nextCounter, padPlain, slotOf, splitFrame,
  type HostFrame, type RoomToHostFrame, type Sealed, type SealSpec,
} from './protocol.js';

export function newShareKey(): string { return randomBytes(E2E.keyBytes).toString('base64url'); }

/** The two subkeys of a share: 'h' (host → viewers) and 'v' (viewers → host). */
export function deriveKeys(shareId: string, key: string, pin: string): { h: Buffer; v: Buffer } {
  const ikm = Buffer.from(key, 'base64url');
  const salt = createHash('sha256').update(kdfSaltText(shareId, pin), 'utf8').digest();
  const sub = (d: 'h' | 'v') => Buffer.from(hkdfSync('sha256', ikm, salt, kdfInfo(d), 32));
  return { h: sub('h'), v: sub('v') };
}

/** AES-256-GCM with a fresh random IV; `ct` is the ciphertext then the 16-byte tag (as WebCrypto makes it). */
export function sealWith(key: Buffer, aad: string, plaintext: string): { iv: string; ct: string } {
  const iv = randomBytes(E2E.ivBytes);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final(), c.getAuthTag()]);
  return { iv: iv.toString('base64'), ct: ct.toString('base64') };
}

/** The plaintext, or null when the key, the AAD or a byte is wrong. */
export function openWith(key: Buffer, aad: string, iv: string, ct: string): string | null {
  try {
    const ivb = Buffer.from(iv, 'base64');
    const all = Buffer.from(ct, 'base64');
    if (ivb.length !== E2E.ivBytes || all.length < E2E.tagBytes) return null;
    const d = createDecipheriv('aes-256-gcm', key, ivb);
    d.setAAD(Buffer.from(aad, 'utf8'));
    d.setAuthTag(all.subarray(all.length - E2E.tagBytes));
    return Buffer.concat([d.update(all.subarray(0, all.length - E2E.tagBytes)), d.final()]).toString('utf8');
  } catch { return null; }
}

export interface ShareSealOptions {
  shareId: string;
  key: string;
  pin: string;
  /** The prompt counters per viewer from the last run (the share row), so a replayed old prompt is refused. */
  seen?: Record<string, number>;
  /** The prompt counters changed: store them (the share row). */
  onPromptSeen?: (seen: Record<string, number>) => void;
  /** The host counter's high-water mark from the last run (the share row): this run counts above it (Fable L9). */
  hwm?: number;
  /** A new high-water mark to store (the share row): about once a minute, before a counter passes the stored one. */
  onHwm?: (hwm: number) => void;
  /**
   * A viewer frame that opened (it is authentic) but came too late, too early or again (Fable M3, L9). `floor`: the
   * page's next counter must be above it. The service tells the writer of a prompt, so it is never dropped in silence.
   */
  onStale?: (f: { t: string; vid: string; pid?: string; floor: number }) => void;
  now?: () => number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One share's sealing: the host's counter, the subkeys, and the replay guard for the viewers' frames. */
export class ShareSeal {
  private readonly keys: { h: Buffer; v: Buffer };
  private n: number;
  private hwm: number;
  /** The counter of the last stream frame sent (Fable M3): the next one names it as `prev`. At start: the high-water mark. */
  private streamPrev = 0;
  private readonly guard: ReplayGuard;

  constructor(private readonly o: ShareSealOptions) {
    this.keys = deriveKeys(o.shareId, o.key, o.pin);
    this.guard = new ReplayGuard(o.seen, 'prompt');
    this.hwm = Number.isSafeInteger(o.hwm) && o.hwm! > 0 ? o.hwm! : 0;
    this.n = this.hwm; // never below the last run, whatever the clock says (Fable L9)
    // The chain starts at the high-water mark, not 0 (Fable re-review M-2): no frame of an earlier run names it.
    this.streamPrev = this.n;
  }

  private clock(): number { return this.o.now?.() ?? Date.now(); }

  private seal(t: string, spec: SealSpec, f: Record<string, unknown>): Record<string, unknown> {
    const { plain, secret } = splitFrame(f, spec);
    this.n = nextCounter(this.n, this.clock());
    const n = this.n;
    if (n >= this.hwm) {
      this.hwm = n + E2E.hwmStepMicros;
      try { this.o.onHwm?.(this.hwm); } catch { /* kept in memory: the clock is the floor then */ }
    }
    const { iv, ct } = sealWith(this.keys.h, aadOf(this.o.shareId, 'h', t, n, spec.aad.map((k) => f[k])), padPlain(JSON.stringify(secret)));
    const e: Sealed = { n, iv, ct };
    return { t, ...plain, e };
  }

  /**
   * A host frame as it goes on the wire: a content frame sealed (its routing fields plain), a frame of the plain list
   * (PLAIN_TYPES.host) as it is. Any other type is refused (null): closed by default (Fable L1).
   * A snapshot over the relay's cap loses its oldest items (Pretty) or the head of its bytes (CLI) until it fits.
   */
  sealHost(frame: HostFrame): Record<string, unknown> | null {
    const spec = sealSpec('h', frame.t);
    if (!spec) {
      if (!isPlainType('host', frame.t)) return null;
      // The owner's presence goes plain as "Owner" only (Fable M1, re-review L-5): never a name.
      if (frame.t === 'presence') {
        const who = (frame as { who?: { id?: unknown; name?: unknown } }).who;
        if (who?.id !== 'owner' || who.name !== 'Owner') return null;
      }
      return frame as unknown as Record<string, unknown>;
    }
    // The stream chain (Fable M3): a stream frame names the one before it, a snapshot the last one it holds.
    const stream = STREAM_TYPES.includes(frame.t);
    // Every sealed frame carries this computer's clock (ms, sealed): the page counts from it, not from the relay's
    // plain hello (Fable re-review L-2).
    const base: Record<string, unknown> = { ...(frame as unknown as Record<string, unknown>), now: this.clock() };
    const f: Record<string, unknown> = stream || frame.t === 'snapshot' ? { ...base, prev: this.streamPrev } : base;
    let out = this.seal(frame.t, spec, f);
    if (frame.t === 'snapshot') {
      let cur = f;
      for (let i = 0; i < 40 && ((out.e as Sealed).ct.length > spec.max); i++) {
        if (Array.isArray(cur.items) && cur.items.length) {
          const items = cur.items as unknown[];
          cur = { ...cur, items: items.slice(Math.max(1, Math.ceil(items.length / 4))), older: true };
        } else if (typeof cur.data === 'string' && cur.data.length > 4) {
          const b = Buffer.from(cur.data, 'base64');
          cur = { ...cur, data: b.subarray(Math.floor(b.length / 4)).toString('base64') };
        } else break;
        out = this.seal(frame.t, spec, cur);
      }
      if ((out.e as Sealed).ct.length > spec.max) return null;
    } else if ((out.e as Sealed).ct.length > spec.max) {
      return null; // the room would refuse it: never send it (and it is not in the chain)
    }
    if (stream) this.streamPrev = (out.e as Sealed).n;
    return out;
  }

  /**
   * A frame from the room as the service takes it: a viewer's sealed frame opened (its counter new, its vid the one
   * the room gave), a frame of the plain list (PLAIN_TYPES.roomToHost) as it is. Null: refused (wrong key, AAD, a
   * replay, plain content, a type no list names).
   */
  openRoom(frame: unknown): RoomToHostFrame | null {
    if (!isObj(frame) || typeof frame.t !== 'string') return null;
    const t = frame.t;
    // The room's own empty draft when a viewer leaves (it cannot seal one).
    if (t === 'draft' && frame.clear === true && frame.e === undefined) return { t: 'draft', who: frame.who, text: '' } as RoomToHostFrame;
    const spec = sealSpec('v', t);
    if (!spec) return isPlainType('roomToHost', t) ? frame as unknown as RoomToHostFrame : null;
    if (!isSealed(frame.e)) return null;
    // Only the routing keys the room may add (Fable H1): a frame with any other plain key is refused whole.
    const allowed = routingKeys('v', spec);
    if (!onlyKeys(frame, allowed)) return null;
    const vid = t === 'draft' ? (isObj(frame.who) ? frame.who.id : undefined) : frame.vid;
    if (typeof vid !== 'string' || !vid) return null;
    const e = frame.e;
    const slot = slotOf('v', { t });
    const route: Record<string, unknown> = { ...frame, vid };
    const plain = openWith(this.keys.v, aadOf(this.o.shareId, 'v', t, e.n, spec.aad.map((k) => route[k])), e.iv, e.ct);
    if (plain === null) return null;
    let body: unknown;
    try { body = JSON.parse(plain); } catch { return null; }
    if (!isObj(body)) return null;
    // Authentic; now new and fresh (Fable M3): a counter seen before, or one further than freshMs from this clock
    // (the relay held it, or kept it for after a restart), is refused, and said (a prompt's writer is told).
    if (!this.fresh(vid, slot, e.n)) {
      try { this.o.onStale?.({ t, vid, ...(typeof frame.pid === 'string' ? { pid: frame.pid } : {}), floor: this.floor(vid, slot) }); } catch { /* best effort */ }
      return null;
    }
    this.guard.commit(vid, slot, e.n);
    if (slot === 'prompt') { try { this.o.onPromptSeen?.(this.guard.dump('prompt')); } catch { /* kept in memory */ } }
    const routing: Record<string, unknown> = { t };
    for (const k of allowed) if (frame[k] !== undefined) routing[k] = frame[k];
    // The sealed fields first, then the routing fields: the plaintext can never change who sent it or what it answers.
    return { ...body, ...routing, ...(t === 'draft' ? {} : { vid }) } as unknown as RoomToHostFrame;
  }

  /** The counter is new for this sender and slot, and within freshMs of this clock (either way). */
  private fresh(vid: string, slot: string, n: number): boolean {
    return this.guard.fresh(vid, slot, n) && Math.abs(n / 1000 - this.clock()) <= E2E.freshMs;
  }

  /** The counter a page must pass to be taken again: above the last one taken, and at least this clock. */
  private floor(vid: string, slot: string): number {
    return Math.max(this.guard.lastOf(vid, slot) ?? 0, Math.floor(this.clock()) * 1000);
  }

  /**
   * A viewer's image upload (counter, IV, ciphertext), opened with that viewer's vid; null when it does not open.
   * Bound to its prompt (Fable L6): `hash` is the SHA-256 (hex) that the sealed prompt names; another image of the
   * same viewer does not pass. The counter is new and fresh (M3), so the relay cannot bring an old upload back.
   */
  openImage(env: Buffer, vid: string, hash: string | undefined): Buffer | null {
    if (env.length < 8 + E2E.ivBytes + E2E.tagBytes || typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return null;
    const n = Number(env.readBigUInt64BE(0));
    if (!Number.isSafeInteger(n) || !this.fresh(vid, 'image', n)) return null;
    try {
      const d = createDecipheriv('aes-256-gcm', this.keys.v, env.subarray(8, 8 + E2E.ivBytes));
      d.setAAD(Buffer.from(aadOf(this.o.shareId, 'v', 'image', n, [vid]), 'utf8'));
      d.setAuthTag(env.subarray(env.length - E2E.tagBytes));
      const out = Buffer.concat([d.update(env.subarray(8 + E2E.ivBytes, env.length - E2E.tagBytes)), d.final()]);
      if (createHash('sha256').update(out).digest('hex') !== hash) return null;
      this.guard.commit(vid, 'image', n);
      return out;
    } catch { return null; }
  }
}
