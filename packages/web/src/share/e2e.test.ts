// The viewer page's end-to-end encryption (WebCrypto), tested against the daemon's (node crypto,
// packages/core/src/share/e2e.ts): what one side seals, the other opens; the page refuses plain content.
import { describe, expect, it } from 'vitest';
import { ShareSeal, newShareKey } from '../../../core/src/share/e2e';
import { PageSeal } from './e2e';

const ID = 'abcdefghjkmn';
const PIN = 'K7Q2M4XP';

async function pair() {
  const key = newShareKey();
  const host = new ShareSeal({ shareId: ID, key, pin: PIN });
  const pageSeal = await PageSeal.create(ID, key, PIN);
  pageSeal.vid = 'v1';
  return { key, host, page: pageSeal };
}

describe('PageSeal', () => {
  it('opens what the daemon seals (items, snapshot, meta, live, an answer to me), with the routing fields', async () => {
    const { host, page } = await pair();
    const snap = host.sealHost({ t: 'snapshot', kind: 'pretty', title: 'Plan', busy: false, items: [{ id: '1', kind: 'user', text: 'hi' }], older: false });
    expect(await page.openRoom(snap)).toEqual({ t: 'snapshot', kind: 'pretty', title: 'Plan', busy: false, items: [{ id: '1', kind: 'user', text: 'hi' }], older: false });
    expect(await page.openRoom(host.sealHost({ t: 'items', items: [{ id: '2' }] }))).toEqual({ t: 'items', items: [{ id: '2' }] });
    expect(await page.openRoom(host.sealHost({ t: 'meta', title: 'Plan', ownerName: 'David' }))).toEqual({ t: 'meta', title: 'Plan', ownerName: 'David' });
    expect(await page.openRoom(host.sealHost({ t: 'live', seq: 3, blocks: [{ key: 'k', kind: 'text', at: 0, text: 'stre' }] })))
      .toEqual({ t: 'live', seq: 3, blocks: [{ key: 'k', kind: 'text', at: 0, text: 'stre' }] });
    // The room strips the vid on the way to me; I fill in mine.
    const ans = host.sealHost({ t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [{ id: '0' }], hasMore: false, next: 1 }) as Record<string, unknown>;
    const { vid: _v, ...toMe } = ans;
    expect(await page.openRoom(toMe)).toEqual({ t: 'older-res', rid: 'r1', ok: true, items: [{ id: '0' }], hasMore: false, next: 1 });
    // An answer for another viewer does not open for me.
    const other = host.sealHost({ t: 'older-res', vid: 'v2', rid: 'r2', ok: true, items: [], hasMore: false, next: 1 }) as Record<string, unknown>;
    const { vid: _w, ...wrong } = other;
    expect(await page.openRoom(wrong)).toBeNull();
    // A malformed page to me: the room cannot check it now, so I turn it into a failure (my request never hangs).
    const bad = host.sealHost({ t: 'older-res', vid: 'v1', rid: 'r3', ok: true, items: [{ no: 'id' }], hasMore: true, next: 1 } as never) as Record<string, unknown>;
    const { vid: _x, ...badToMe } = bad;
    expect(await page.openRoom(badToMe)).toEqual({ t: 'older-res', rid: 'r3', ok: false, error: 'The older messages could not be shown.' });
  });

  it('refuses plain content frames (protocol 2 has none) and keeps the plain ones with no text', async () => {
    const { page } = await pair();
    expect(await page.openRoom({ t: 'items', items: [{ id: 'x', text: 'forged' }] })).toBeNull();
    expect(await page.openRoom({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [] })).toBeNull();
    expect(await page.openRoom({ t: 'draft', who: { id: 'owner', name: 'O', color: '#0090ff' }, text: 'forged' })).toBeNull();
    expect(await page.openRoom({ t: 'busy', busy: true })).toEqual({ t: 'busy', busy: true });
    expect(await page.openRoom({ t: 'viewers', list: [] })).toEqual({ t: 'viewers', list: [] });
    // The room's own refusal of an older page: no content, so plain.
    expect(await page.openRoom({ t: 'older-res', rid: 'r1', ok: false, error: 'Too many requests. Wait a moment.' }))
      .toEqual({ t: 'older-res', rid: 'r1', ok: false, error: 'Too many requests. Wait a moment.' });
  });

  it('refuses a replayed frame, and an older snapshot than one it took', async () => {
    const { host, page } = await pair();
    const a = host.sealHost({ t: 'items', items: [{ id: 'a' }] });
    expect(await page.openRoom(a)).not.toBeNull();
    expect(await page.openRoom(a)).toBeNull();
    const s1 = host.sealHost({ t: 'snapshot', kind: 'pretty', title: '', busy: false, items: [], older: false });
    const s2 = host.sealHost({ t: 'snapshot', kind: 'pretty', title: '', busy: false, items: [], older: false });
    expect(await page.openRoom(s2)).not.toBeNull();
    expect(await page.openRoom(s2)).not.toBeNull(); // the same one again at a reconnect
    expect(await page.openRoom(s1)).toBeNull();
    // After a snapshot, the stream frames after it come again at a reconnect and open.
    const b = host.sealHost({ t: 'items', items: [{ id: 'b' }] });
    expect(await page.openRoom(b)).not.toBeNull();
    expect(await page.openRoom(s2)).not.toBeNull();
    expect(await page.openRoom(b)).not.toBeNull();
  });

  it('the daemon opens what the page seals (prompt, edit, draft, files); my prompt-ack opens for me', async () => {
    const { host, page } = await pair();
    const p = await page.sealViewer({ t: 'prompt', text: 'hello' });
    expect(JSON.stringify(p)).not.toContain('hello');
    expect(host.openRoom({ ...p, pid: 'p1', vid: 'v1', name: 'Ana' })).toEqual({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'hello' });
    expect(await page.openRoom({ t: 'prompt-ack', pid: 'p1', e: p.e })).toEqual({ t: 'prompt-ack', pid: 'p1', text: 'hello' });
    const d = await page.sealViewer({ t: 'draft', text: 'typing' });
    expect(host.openRoom({ ...d, who: { id: 'v1', name: 'Ana', color: '#e5484d' } })).toMatchObject({ t: 'draft', text: 'typing' });
    const f = await page.sealViewer({ t: 'files', rid: 'r1', op: 'read', path: 'src/a.ts' });
    expect(JSON.stringify(f)).not.toContain('src/a.ts');
    expect(host.openRoom({ ...f, vid: 'v1' })).toEqual({ t: 'files', rid: 'r1', vid: 'v1', op: 'read', path: 'src/a.ts' });
    // The room refuses my files request: the answer gets its path back from my own record.
    expect(await page.openRoom({ t: 'files-res', rid: 'r1', ok: false, error: 'Too many requests. Wait a moment.' }))
      .toEqual({ t: 'files-res', rid: 'r1', path: 'src/a.ts', ok: false, error: 'Too many requests. Wait a moment.' });
    // Another viewer's draft (dir v, their vid) opens for me too.
    const other = await PageSeal.create(ID, (page as unknown as { keyText: string }).keyText, PIN);
    other.vid = 'v2';
    const od = await other.sealViewer({ t: 'draft', text: 'hey' });
    expect(await page.openRoom({ ...od, who: { id: 'v2', name: 'Bo', color: '#46a758' } })).toEqual({ t: 'draft', who: { id: 'v2', name: 'Bo', color: '#46a758' }, text: 'hey' });
    expect(await page.openRoom({ ...od, who: { id: 'v3', name: 'Cy', color: '#46a758' } })).toBeNull();
  });

  it('a sealed image opens on the daemon for my vid only', async () => {
    const { host, page } = await pair();
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const env = await page.sealImage(bytes);
    expect(host.openImage(Buffer.from(env), 'v1')?.equals(Buffer.from(bytes))).toBe(true);
    expect(host.openImage(Buffer.from(env), 'v2')).toBeNull();
  });

  it('a wrong PIN gives another key: nothing opens', async () => {
    const { key, host } = await pair();
    const wrong = await PageSeal.create(ID, key, 'AAAAAAAA');
    wrong.vid = 'v1';
    expect(await wrong.openRoom(host.sealHost({ t: 'items', items: [] }))).toBeNull();
  });
});

describe('Fable L2: a frame type that names an Object.prototype key', () => {
  it('the page refuses it both ways (no throw)', async () => {
    const { page } = await pair();
    const e = { n: 1, iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(24) };
    for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      expect(await page.openRoom({ t, e })).toBeNull();
    }
  });
});

describe('Fable L1: sealing is closed by default', () => {
  it('the page drops an unknown plain type and never sends one', async () => {
    const { page } = await pair();
    expect(page.plainFrame({ t: 'whatever', text: 'from the relay' })).toBeNull();
    expect(await page.openRoom({ t: 'whatever', text: 'from the relay' })).toBeNull();
    expect(page.plainFrame({ t: 'constructor' })).toBeNull();
    await expect(page.sealViewer({ t: 'secret-notes', text: 'leak' })).rejects.toThrow();
    expect(await page.sealViewer({ t: 'presence', cursor: null, sel: null })).toEqual({ t: 'presence', cursor: null, sel: null });
  });
});
