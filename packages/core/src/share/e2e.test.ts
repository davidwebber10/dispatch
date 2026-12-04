// End-to-end encryption on the daemon (protocol 2, Fable review items 6-10): node crypto, synchronous, so the
// frames leave in the order the service sends them.
import { describe, expect, test } from 'vitest';
import { createCipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { ShareSeal, deriveKeys, newShareKey, openWith, sealWith } from './e2e.js';
import { E2E, SEALED_HOST, aadOf, isShareKey, padPlain, type Sealed } from './protocol.js';

const ID = 'abcdefghjkmn';
const PIN = 'K7Q2M4XP';

/** A viewer page, as the tests play it: seals with the 'v' key and opens with the 'h' key. */
function page(key: string, pin = PIN) {
  const k = deriveKeys(ID, key, pin);
  let n = Date.now() * 1000;
  return {
    seal(t: string, aadFields: unknown[], body: unknown): Sealed {
      n += 1;
      const { iv, ct } = sealWith(k.v, aadOf(ID, 'v', t, n, aadFields), padPlain(JSON.stringify(body)));
      return { n, iv, ct };
    },
    open(t: string, e: Sealed, aadFields: unknown[]): unknown {
      const p = openWith(k.h, aadOf(ID, 'h', t, e.n, aadFields), e.iv, e.ct);
      return p === null ? null : JSON.parse(p);
    },
  };
}

describe('keys', () => {
  test('a share key is 32 random bytes in base64url, new every time', () => {
    const a = newShareKey();
    expect(isShareKey(a)).toBe(true);
    expect(Buffer.from(a, 'base64url').length).toBe(32);
    expect(newShareKey()).not.toBe(a);
  });

  test('the subkeys: HKDF-SHA256 of the key, salted with SHA-256 of the share id and the PIN, one per direction', () => {
    const key = newShareKey();
    const salt = createHash('sha256').update(`lookwith/2|${ID}|${PIN}`).digest();
    const want = Buffer.from(hkdfSync('sha256', Buffer.from(key, 'base64url'), salt, 'lookwith/2/h', 32));
    const k = deriveKeys(ID, key, PIN);
    expect(k.h.equals(want)).toBe(true);
    expect(k.v.equals(k.h)).toBe(false);
    // The PIN is mixed in (Fable 9): the link alone gives another key. The PIN is normalized first.
    expect(deriveKeys(ID, key, 'AAAAAAAA').h.equals(k.h)).toBe(false);
    expect(deriveKeys(ID, key, 'k7q2-m4xp').h.equals(k.h)).toBe(true);
  });

  test('AES-256-GCM with a fresh 12-byte IV each time; a changed AAD or byte fails', () => {
    const k = randomBytes(32);
    const a = sealWith(k, 'aad', 'hello');
    const b = sealWith(k, 'aad', 'hello');
    expect(a.iv).not.toBe(b.iv);
    expect(Buffer.from(a.iv, 'base64').length).toBe(E2E.ivBytes);
    expect(openWith(k, 'aad', a.iv, a.ct)).toBe('hello');
    expect(openWith(k, 'other', a.iv, a.ct)).toBeNull();
    const bad = Buffer.from(a.ct, 'base64'); bad[0] ^= 1;
    expect(openWith(k, 'aad', a.iv, bad.toString('base64'))).toBeNull();
    // The same cipher as WebCrypto: ciphertext then the 16-byte tag.
    const c = createCipheriv('aes-256-gcm', k, Buffer.from(a.iv, 'base64'));
    c.setAAD(Buffer.from('aad'));
    expect(Buffer.concat([c.update('hello'), c.final(), c.getAuthTag()]).toString('base64')).toBe(a.ct);
  });
});

describe('ShareSeal.sealHost', () => {
  test('a content frame leaves sealed: no text on the wire, the routing fields plain, the counter rising', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const w1 = s.sealHost({ t: 'items', items: [{ id: 'a', text: 'the secret plan' }] }) as { t: string; e: Sealed };
    expect(JSON.stringify(w1)).not.toContain('secret plan');
    expect(Object.keys(w1).sort()).toEqual(['e', 't']);
    expect(page(key).open('items', w1.e, [])).toMatchObject({ items: [{ id: 'a', text: 'the secret plan' }], prev: 0, now: expect.any(Number) });
    const w2 = s.sealHost({ t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [], hasMore: false, next: 3 }) as Record<string, unknown> & { e: Sealed };
    expect(w2).toMatchObject({ t: 'older-res', vid: 'v1', rid: 'r1' });
    expect(w2.e.n).toBeGreaterThan(w1.e.n);
    expect(page(key).open('older-res', w2.e, ['v1', 'r1'])).toEqual({ ok: true, items: [], hasMore: false, next: 3, now: expect.any(Number) });
    // Bound to its routing: another vid does not open it.
    expect(page(key).open('older-res', w2.e, ['v2', 'r1'])).toBeNull();
  });

  test('plain frames with no text go as they are (state, busy, presence, scroll, tabs, config)', () => {
    const s = new ShareSeal({ shareId: ID, key: newShareKey(), pin: PIN });
    const f = { t: 'busy', busy: true } as const;
    expect(s.sealHost(f)).toEqual(f);
    expect(s.sealHost({ t: 'scroll', item: '3', fy: 0, bottom: true })).toEqual({ t: 'scroll', item: '3', fy: 0, bottom: true });
  });

  test('a snapshot over the sealed cap drops its oldest items until it fits', () => {
    const s = new ShareSeal({ shareId: ID, key: newShareKey(), pin: PIN });
    const items = Array.from({ length: 40 }, (_, i) => ({ id: `i${i}`, text: 'x'.repeat(50_000) }));
    const w = s.sealHost({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items, older: false }) as { e: Sealed };
    expect(w.e.ct.length).toBeLessThanOrEqual(SEALED_HOST.snapshot.max);
  });
});

describe('ShareSeal.openRoom', () => {
  test('a viewer prompt opens with the vid the room gave; another vid, a replay or the host key does not', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const p = page(key);
    const e = p.seal('prompt', ['v1', undefined], { text: 'hello owner' });
    expect(s.openRoom({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', e })).toEqual({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'hello owner' });
    expect(s.openRoom({ t: 'prompt', pid: 'p2', vid: 'v1', name: 'Ana', e })).toBeNull(); // replay
    const e2 = p.seal('prompt', ['v1', undefined], { text: 'again' });
    expect(s.openRoom({ t: 'prompt', pid: 'p3', vid: 'v2', name: 'Bo', e: e2 })).toBeNull(); // the relay picked another author
    // A host frame reflected back as a prompt: the 'h' key never opens as 'v'.
    const h = s.sealHost({ t: 'draft', who: { id: 'owner', name: 'O', color: '#0090ff' }, text: 'x' }) as { e: Sealed };
    expect(s.openRoom({ t: 'draft', who: { id: 'v1', name: 'Ana', color: '#e5484d' }, e: h.e })).toBeNull();
  });

  test('drafts, edits and files requests open; the room-made draft clear is an empty draft', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const p = page(key);
    const who = { id: 'v1', name: 'Ana', color: '#e5484d' };
    expect(s.openRoom({ t: 'draft', who, e: p.seal('draft', ['v1'], { text: 'typ' }) })).toEqual({ t: 'draft', who, text: 'typ' });
    expect(s.openRoom({ t: 'draft', who, clear: true })).toEqual({ t: 'draft', who, text: '' });
    expect(s.openRoom({ t: 'edit-prompt', pid: 'p1', vid: 'v1', e: p.seal('edit-prompt', ['v1', 'p1'], { text: 'new' }) })).toEqual({ t: 'edit-prompt', pid: 'p1', vid: 'v1', text: 'new' });
    expect(s.openRoom({ t: 'files', rid: 'r1', vid: 'v1', e: p.seal('files', ['v1', 'r1'], { op: 'list', path: '' }) })).toEqual({ t: 'files', rid: 'r1', vid: 'v1', op: 'list', path: '' });
    // A plain prompt (an old relay, or a forged one) is refused.
    expect(s.openRoom({ t: 'prompt', pid: 'p9', vid: 'v1', name: 'Ana', text: 'plain' })).toBeNull();
    // Room frames with no text pass.
    expect(s.openRoom({ t: 'viewers', list: [] })).toEqual({ t: 'viewers', list: [] });
    expect(s.openRoom({ t: 'resync' })).toEqual({ t: 'resync' });
  });

  test('prompt counters survive a restart (the seen map is stored), so a replayed old prompt is refused', () => {
    const key = newShareKey();
    let stored: Record<string, number> = {};
    const s = new ShareSeal({ shareId: ID, key, pin: PIN, onPromptSeen: (m) => { stored = m; } });
    const p = page(key);
    const e = p.seal('prompt', ['v1', undefined], { text: 'once' });
    expect(s.openRoom({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', e })).not.toBeNull();
    const again = new ShareSeal({ shareId: ID, key, pin: PIN, seen: stored });
    expect(again.openRoom({ t: 'prompt', pid: 'p2', vid: 'v1', name: 'Ana', e })).toBeNull();
  });

  test('an image upload opens with its viewer only', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const k = deriveKeys(ID, key, PIN);
    const bytes = randomBytes(300);
    const env = imageEnv(k.v, bytes, Date.now() * 1000, 'v1');
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(s.openImage(env, 'v2', hash)).toBeNull();
    expect(s.openImage(env, 'v1', hash)?.equals(bytes)).toBe(true);
  });
});

describe('Fable L2: a frame type that names an Object.prototype key', () => {
  test('openRoom refuses it (no throw)', () => {
    const s = new ShareSeal({ shareId: ID, key: newShareKey(), pin: PIN });
    const e = { n: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(24) };
    for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(() => s.openRoom({ t, vid: 'x', e })).not.toThrow();
      expect(s.openRoom({ t, vid: 'x', e })).toBeNull();
    }
  });
});

describe('Fable L1: sealing is closed by default', () => {
  test('sealHost refuses a type that is neither sealed nor on the plain list; openRoom drops one that comes plain', () => {
    const s = new ShareSeal({ shareId: ID, key: newShareKey(), pin: PIN });
    expect(s.sealHost({ t: 'secret-notes', text: 'leak' } as never)).toBeNull();
    expect(s.sealHost({ t: 'constructor' } as never)).toBeNull();
    expect(s.sealHost({ t: 'busy', busy: true })).toEqual({ t: 'busy', busy: true });
    expect(s.openRoom({ t: 'whatever', text: 'from the relay' })).toBeNull();
    expect(s.openRoom({ t: 'resync' })).toEqual({ t: 'resync' });
  });
});

function imageEnv(key: Buffer, bytes: Buffer, n: number, vid: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aadOf(ID, 'v', 'image', n, [vid])));
  const head = Buffer.alloc(8); head.writeBigUInt64BE(BigInt(n));
  return Buffer.concat([head, iv, c.update(bytes), c.final(), c.getAuthTag()]);
}

describe('Fable M3: the stream chain', () => {
  test('each stream frame names the one before it; a snapshot names the last one it holds; a frame not sent does not count', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const open = (w: Record<string, unknown> | null, aad: unknown[] = []) => page(key).open(String(w!.t), w!.e as Sealed, aad) as Record<string, unknown>;
    const snap0 = s.sealHost({ t: 'snapshot', kind: 'cli', title: '', busy: false, data: '', cols: 80, rows: 24 });
    expect(open(snap0, ['cli', null]).prev).toBe(0);
    const a = s.sealHost({ t: 'pty', data: 'YQ==' })!;
    expect(open(a).prev).toBe(0);
    const b = s.sealHost({ t: 'items', items: [] })!;
    expect(open(b).prev).toBe((a.e as Sealed).n);
    expect(s.sealHost({ t: 'pty', data: 'A'.repeat(4 * 1024 * 1024) })).toBeNull(); // too big: never sent
    const c = s.sealHost({ t: 'pty', data: 'Yw==' })!;
    expect(open(c).prev).toBe((b.e as Sealed).n);
    const snap = s.sealHost({ t: 'snapshot', kind: 'cli', title: '', busy: false, data: '', cols: 80, rows: 24 });
    expect(open(snap, ['cli', null]).prev).toBe((c.e as Sealed).n);
    // Other frames are not in the chain.
    s.sealHost({ t: 'live', seq: 1, blocks: [] });
    expect(open(s.sealHost({ t: 'pty', data: 'ZA==' })).prev).toBe((c.e as Sealed).n);
  });
});

describe('Fable L9: the host counter never goes back, also after a restart with the clock behind', () => {
  test('the stored high-water mark starts the next run above every counter of the last one', () => {
    const key = newShareKey();
    let stored = 0;
    let now = Date.now();
    const s1 = new ShareSeal({ shareId: ID, key, pin: PIN, now: () => now, onHwm: (h) => { stored = h; } });
    const w1 = s1.sealHost({ t: 'items', items: [] })!;
    const n1 = (w1.e as Sealed).n;
    expect(stored).toBeGreaterThan(n1);
    const writes: number[] = [];
    const s1b = new ShareSeal({ shareId: ID, key, pin: PIN, now: () => now, hwm: stored, onHwm: (h) => writes.push(h) });
    for (let i = 0; i < 50; i++) s1b.sealHost({ t: 'busy', busy: true });
    for (let i = 0; i < 50; i++) s1b.sealHost({ t: 'items', items: [] });
    expect(writes.length).toBeLessThanOrEqual(1); // about one write a minute, not one a frame
    now -= 3_600_000; // the clock went back an hour; the daemon restarts
    const s2 = new ShareSeal({ shareId: ID, key, pin: PIN, now: () => now, hwm: stored });
    const n2 = (s2.sealHost({ t: 'items', items: [] })!.e as Sealed).n;
    expect(n2).toBeGreaterThan(n1);
  });
});

describe('Fable M3, L6: a viewer frame that is too old (or too new) for the daemon clock is refused, and said', () => {
  test('a prompt held for 3 minutes is refused; the stale callback names its pid and a floor', () => {
    const key = newShareKey();
    const stale: { t: string; vid: string; pid?: string; floor: number }[] = [];
    const s = new ShareSeal({ shareId: ID, key, pin: PIN, onStale: (f) => stale.push(f) });
    const k = deriveKeys(ID, key, PIN);
    const at = (n: number, text: string) => { const { iv, ct } = sealWith(k.v, aadOf(ID, 'v', 'prompt', n, ['v1', null]), padPlain(JSON.stringify({ text }))); return { n, iv, ct }; };
    const old = at((Date.now() - 180_000) * 1000, 'held');
    expect(s.openRoom({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', e: old })).toBeNull();
    expect(stale).toEqual([{ t: 'prompt', vid: 'v1', pid: 'p1', floor: expect.any(Number) }]);
    expect(stale[0].floor).toBeGreaterThanOrEqual((Date.now() - 1000) * 1000);
    expect(s.openRoom({ t: 'prompt', pid: 'p2', vid: 'v1', name: 'Ana', e: at((Date.now() + 180_000) * 1000, 'future') })).toBeNull();
    expect(s.openRoom({ t: 'prompt', pid: 'p3', vid: 'v1', name: 'Ana', e: at(Date.now() * 1000, 'now') })).toMatchObject({ text: 'now' });
    // A replay (counter not new) is said too, with the floor above it.
    const e = at(Date.now() * 1000 + 5, 'once');
    expect(s.openRoom({ t: 'prompt', pid: 'p4', vid: 'v1', name: 'Ana', e })).not.toBeNull();
    expect(s.openRoom({ t: 'prompt', pid: 'p5', vid: 'v1', name: 'Ana', e })).toBeNull();
    expect(stale.at(-1)).toMatchObject({ pid: 'p5', floor: expect.any(Number) });
    expect(stale.at(-1)!.floor).toBeGreaterThanOrEqual(e.n);
    // A frame that does not open is never said (the relay cannot make the daemon answer).
    const n = stale.length;
    expect(s.openRoom({ t: 'prompt', pid: 'p6', vid: 'v2', name: 'Bo', e: at(Date.now() * 1000 + 9, 'x') })).toBeNull();
    expect(stale).toHaveLength(n);
  });

  test('L6: an image opens only with the hash its sealed prompt names, and only while fresh', () => {
    const key = newShareKey();
    const s = new ShareSeal({ shareId: ID, key, pin: PIN });
    const k = deriveKeys(ID, key, PIN);
    const bytes = randomBytes(300);
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(s.openImage(imageEnv(k.v, bytes, Date.now() * 1000, 'v1'), 'v1', 'f'.repeat(64))).toBeNull(); // another prompt's image
    expect(s.openImage(imageEnv(k.v, bytes, Date.now() * 1000 + 1, 'v1'), 'v1', undefined)).toBeNull(); // no hash named
    expect(s.openImage(imageEnv(k.v, bytes, (Date.now() - 180_000) * 1000, 'v1'), 'v1', hash)).toBeNull(); // held too long
    expect(s.openImage(imageEnv(k.v, bytes, Date.now() * 1000 + 2, 'v1'), 'v1', hash)?.equals(bytes)).toBe(true);
  });
});

describe('Fable re-review L-5: the owner presence goes plain only as "Owner"', () => {
  test('a presence frame with any other who is refused; the owner one goes as it is', () => {
    const s = new ShareSeal({ shareId: 'abcdefghjkmn', key: newShareKey(), pin: 'K7Q2M4XP' });
    const at = { cursor: { item: '1', fx: 0, fy: 0 }, sel: null };
    expect(s.sealHost({ t: 'presence', who: { id: 'owner', name: 'David Webber', color: '#0090ff' }, ...at } as never)).toBeNull();
    expect(s.sealHost({ t: 'presence', who: { id: 'v1', name: 'Ana', color: '#0090ff' }, ...at } as never)).toBeNull();
    const ok = { t: 'presence', who: { id: 'owner', name: 'Owner', color: '#0090ff' }, ...at };
    expect(s.sealHost(ok as never)).toEqual(ok);
  });
});
