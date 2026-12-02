// The room under protocol 2 (end-to-end encryption, Fable review items 6-10), with a fake context: it never
// stores or passes plain content, keeps the sealed snapshot and the log after it for a late viewer, asks for a new
// snapshot when the log is long, routes sealed prompts, drafts and answers by their plain routing fields only.
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { fakeCtx, fakeSocket, fakeStorage } from './fakes';
import { ShareSeal, newShareKey } from '../../../packages/core/src/share/e2e';
import { PageSeal } from '../../../packages/web/src/share/e2e';
import { ROOM_LOG, nameKey } from '../src/protocol';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

const { ShareRoom } = await import('../src/room');

const ID = 'abcdefghjkmn';
const PIN = 'K7Q2M4XP';
const SALT = 'b'.repeat(32);
const SECRET_TEXT = 'the launch codes are 4417';

function setup() {
  const storage = fakeStorage();
  const ctx = fakeCtx(storage);
  const r = new ShareRoom(ctx as never, {} as never) as unknown as Record<string, any>;
  const key = newShareKey();
  const host = new ShareSeal({ shareId: ID, key, pin: PIN });
  const hostWs = fakeSocket({ role: 'host' });
  ctx.sockets.push({ tag: 'host', ws: hostWs });
  const addViewer = (vid: string, name: string) => {
    const ws = fakeSocket({ role: 'viewer', vid, name, color: '#e5484d' });
    ctx.sockets.push({ tag: 'viewer', ws });
    return ws;
  };
  return { r, storage, ctx, key, host, hostWs, addViewer };
}

function body(over: Record<string, unknown> = {}) {
  return {
    v: 2, id: ID, kind: 'pretty', mode: 'interact', tools: ['Read'], expiresAt: Date.now() + 3_600_000, title: 'Secret project',
    pinSalt: SALT, pinHash: createHash('sha256').update(SALT + PIN).digest('hex'), ...over,
  };
}
async function create(r: Record<string, any>, over: Record<string, unknown> = {}) {
  return r.fetch(new Request(`https://relay.test/api/shares/${ID}`, {
    method: 'POST', headers: { 'x-lw-id': ID, 'x-lw-owner': '1', 'content-type': 'application/json' }, body: JSON.stringify(body(over)),
  }));
}
const sealed = (host: ShareSeal, f: Record<string, unknown>) => JSON.stringify(host.sealHost(f as never));

describe('deploy hygiene: a room record with no protocol 2 mark', () => {
  it('is deleted whole on its first access and answers as missing', async () => {
    const { r, storage } = setup();
    // A protocol 1 record: plain title and tools, an object snapshot, a token.
    storage.map.set('meta', { ...body({ v: undefined, title: 'Plain title', tools: ['Read'] }), createdAt: 1, wrongTotal: 0, ipWrong: {}, ipLockedUntil: {}, globalWrong: [], globalLockedUntil: 0, tokens: 1 });
    storage.map.set('snapshot', { t: 'snapshot', title: 'Plain title', items: [{ id: 'a', text: SECRET_TEXT }] });
    storage.map.set('tok:abc', { vid: 'v1', name: 'Ana' });
    const res = await r.fetch(new Request(`https://relay.test/api/shares/${ID}/info`, { headers: { 'x-lw-id': ID } }));
    expect(await res.json()).toEqual({ exists: false });
    expect([...storage.map.keys()]).toEqual([]);
  });

  it('a room made now carries the mark, and stays', async () => {
    const { r, storage } = setup();
    expect((await create(r)).status).toBe(201);
    expect((storage.map.get('meta') as { v?: number }).v).toBe(2);
    const r2 = new ShareRoom(fakeCtx(storage) as never, {} as never) as unknown as Record<string, any>;
    const res = await r2.fetch(new Request(`https://relay.test/api/shares/${ID}/info`, { headers: { 'x-lw-id': ID } }));
    expect(await res.json()).toMatchObject({ exists: true });
  });
});

describe('Fable re-review: the log after a cold room and an empty room', () => {
  const snap = (items: unknown[], extra = {}) => ({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items, older: false, ...extra });

  it('M-3: a snapshot that comes to a cold room deletes the old log chunks; a late viewer gets no old frame', async () => {
    const { r, storage, host, key } = setup();
    await create(r);
    await r.onHost(sealed(host, snap([{ id: 'a', text: 'one' }])));
    await r.onHost(sealed(host, { t: 'items', items: [{ id: 'old1', text: 'OLD-1' }] }));
    await r.alarm();
    await r.onHost(sealed(host, { t: 'items', items: [{ id: 'old2', text: 'OLD-2' }] }));
    await r.onHost(JSON.stringify({ t: 'busy', busy: true }));
    await r.alarm();
    // The room idles out; the host connects again and sends its snapshot first.
    const r2 = new ShareRoom(fakeCtx(storage, [{ tag: 'host', ws: fakeSocket({ role: 'host' }) }]) as never, {} as never) as unknown as Record<string, any>;
    await r2.loadMeta();
    await r2.onHost(sealed(host, snap([{ id: 'a', text: 'one' }, { id: 'old1', text: 'OLD-1' }, { id: 'old2', text: 'OLD-2' }])));
    await r2.onHost(JSON.stringify({ t: 'busy', busy: false }));
    await r2.alarm();
    const r3 = new ShareRoom(fakeCtx(storage) as never, {} as never) as unknown as Record<string, any>;
    const late = fakeSocket({ role: 'viewer', vid: 'v9', name: 'Late', color: '#e5484d' });
    await r3.sendJoinState(late, await r3.loadMeta());
    const sent = late.sent as Array<{ t: string; busy?: boolean }>;
    expect(sent.filter((f) => f.t === 'busy').map((f) => f.busy)).toEqual([false]);
    expect(sent.filter((f) => f.t === 'items')).toEqual([]);
    const page = await PageSeal.create(ID, key, PIN); page.vid = 'v9';
    for (const f of sent) await page.openRoom(f);
    expect(page.streamProblems).toBe(0);
  });

  it('L-1: a viewer who joined while the room had no snapshot gets the next one, late or not', async () => {
    const { r, host, ctx, key } = setup();
    await create(r);
    await r.onHost(sealed(host, snap([{ id: 'a', text: 'history the viewer must see' }])));
    const big = 'x'.repeat(100_000);
    let i = 0;
    while (r.snapshot !== null) await r.onHost(sealed(host, { t: 'items', items: [{ id: `i${i++}`, text: big }] }));
    const v = fakeSocket({ role: 'viewer', vid: 'v1', name: 'Ana', color: '#e5484d' });
    ctx.sockets.push({ tag: 'viewer', ws: v });
    await r.sendJoinState(v, await r.loadMeta());
    await r.onHost(sealed(host, snap([{ id: 'a', text: 'history the viewer must see' }], { late: true })));
    await r.onHost(sealed(host, { t: 'items', items: [{ id: 'new', text: 'new item' }] }));
    const sent = v.sent as Array<{ t: string }>;
    expect(sent.map((f) => f.t)).toContain('snapshot');
    const page = await PageSeal.create(ID, key, PIN); page.vid = 'v1';
    const out = [];
    for (const f of sent) out.push(await page.openRoom(f));
    expect(out.filter(Boolean).map((f) => (f as { t: string }).t)).toEqual(expect.arrayContaining(['snapshot', 'items']));
    expect(page.streamProblems).toBe(0);
  });
});

describe('create and the host socket (protocol 2)', () => {
  it('an older daemon (no v: 2) gets 426 upgrade_required', async () => {
    const { r } = setup();
    const res = await create(r, { v: undefined });
    expect(res.status).toBe(426);
    expect(res.headers.get('x-lw-error')).toBe('upgrade_required');
  });

  it('keeps no title, no tools and no owner name in plain; the answer names the protocol (the daemon checks it)', async () => {
    const { r, storage } = setup();
    const res = await create(r, { ownerName: 'David Webber', ownerNameHash: createHash('sha256').update(`${SALT}|${nameKey('David Webber')}`).digest('hex') });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ ok: true, protocol: 2 });
    const meta = JSON.stringify(storage.map.get('meta'));
    expect(meta).not.toContain('Secret project');
    expect(meta).not.toContain('Read');
    expect(meta).not.toContain('David');
  });

  it('a viewer may not join under the owner name (checked by its salted hash)', async () => {
    const { r } = setup();
    await create(r, { ownerNameHash: createHash('sha256').update(`${SALT}|${nameKey('David Webber')}`).digest('hex') });
    const join = (name: string) => r.fetch(new Request(`https://relay.test/api/shares/${ID}/join`, {
      method: 'POST', headers: { 'x-lw-id': ID, 'x-lw-ip': '1.2.3.4', 'content-type': 'application/json' }, body: JSON.stringify({ pin: PIN, name }),
    }));
    expect((await join('david webber.')).status).toBe(400);
    expect((await join('Ana')).status).toBe(200);
  });
});

describe('the host frames (sealed)', () => {
  it('a plain content frame is dropped: never stored, never passed on', async () => {
    const { r, storage, addViewer } = setup();
    await create(r);
    const v = addViewer('v1', 'Ana');
    await r.onHost(JSON.stringify({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: 'a', text: SECRET_TEXT }] }));
    await r.onHost(JSON.stringify({ t: 'items', items: [{ id: 'b', text: SECRET_TEXT }] }));
    await r.onHost(JSON.stringify({ t: 'live', seq: 1, blocks: [{ key: 'k', kind: 'text', at: 0, text: SECRET_TEXT }] }));
    await r.alarm();
    expect(v.sent).toEqual([]);
    expect(JSON.stringify([...storage.map.values()])).not.toContain('launch codes');
  });

  it('a late viewer gets the sealed meta, snapshot and the log after it, in order; storage holds ciphertext only', async () => {
    const { r, storage, host } = setup();
    await create(r);
    await r.onHost(sealed(host, { t: 'meta', title: 'Secret project', ownerName: 'David' }));
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'pretty', title: 'Secret project', busy: false, items: [{ id: 'a', text: SECRET_TEXT }], older: false }));
    await r.onHost(sealed(host, { t: 'items', items: [{ id: 'b', text: SECRET_TEXT }] }));
    await r.onHost(JSON.stringify({ t: 'busy', busy: true }));
    await r.alarm(); // the flush
    const dump = JSON.stringify([...storage.map.entries()]);
    expect(dump).not.toContain('launch codes');
    expect(dump).not.toContain('Secret project');
    // After a hibernation: a new room object on the same storage.
    const r2 = new ShareRoom(fakeCtx(storage) as never, {} as never) as unknown as Record<string, any>;
    const late = fakeSocket({ role: 'viewer', vid: 'v9', name: 'Late', color: '#e5484d' });
    await r2.sendJoinState(late, storage.map.get('meta'));
    expect((late.sent as Array<{ t: string }>).map((f) => f.t)).toEqual(['images', 'meta', 'snapshot', 'items', 'busy']);
    const page = await PageSeal.create(ID, (host as unknown as { o: { key: string } }).o.key, PIN);
    page.vid = 'v9';
    const opened = [];
    for (const f of late.sent) opened.push(await page.openRoom(f));
    expect(opened[2]).toMatchObject({ t: 'snapshot', items: [{ id: 'a', text: SECRET_TEXT }] });
    expect(opened[3]).toEqual({ t: 'items', items: [{ id: 'b', text: SECRET_TEXT }] });
  });

  it('a new snapshot clears the log; a long log asks the host for a new snapshot, at most once per interval', async () => {
    const { r, host, hostWs } = setup();
    await create(r);
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'pretty', title: '', busy: false, items: [], older: false }));
    const big = 'x'.repeat(40_000);
    for (let i = 0; i * 40_000 < ROOM_LOG.softBytes + 80_000; i++) await r.onHost(sealed(host, { t: 'items', items: [{ id: `i${i}`, text: big }] }));
    expect((hostWs.sent as Array<{ t: string }>).filter((f) => f.t === 'resync')).toHaveLength(1);
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'pretty', title: '', busy: false, items: [], older: false }));
    expect(r.log).toEqual([]);
  });

  it('Fable M5: a snapshot the room asked for (late) is kept for viewers who join, never pushed to the ones connected', async () => {
    const { r, host, hostWs, addViewer } = setup();
    await create(r, { kind: 'cli' });
    const v = addViewer('v1', 'Ana');
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'cli', title: '', busy: false, data: 'aGk=', cols: 80, rows: 24 }));
    expect(v.sent).toHaveLength(1);
    await r.onHost(sealed(host, { t: 'pty', data: 'YQ==' }));
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'cli', title: '', busy: false, data: 'aGlh', cols: 80, rows: 24, late: true }));
    await r.onHost(sealed(host, { t: 'pty', data: 'Yg==' }));
    expect((v.sent as Array<{ t: string }>).map((f) => f.t)).toEqual(['snapshot', 'pty', 'pty']);
    expect(r.log).toHaveLength(1); // the late snapshot replaced the stored one; its log starts after it
    const late = fakeSocket({ role: 'viewer', vid: 'v9', name: 'Late', color: '#e5484d' });
    await r.sendJoinState(late, await r.loadMeta());
    const sent = late.sent as Array<{ t: string; late?: boolean }>;
    expect(sent.map((f) => f.t)).toEqual(['images', 'snapshot', 'pty']);
    expect(sent[1].late).toBe(true);
    const page = await PageSeal.create(ID, (host as unknown as { o: { key: string } }).o.key, PIN);
    page.vid = 'v9';
    expect(await page.openRoom(sent[1])).toMatchObject({ t: 'snapshot', kind: 'cli', data: 'aGlh' });
    expect(hostWs.sent).toEqual([]);
  });

  it('Fable M5: a busy CLI share (small PTY batches) asks for a new snapshot by bytes, not after a few hundred frames', async () => {
    const { r, host, hostWs } = setup();
    await create(r, { kind: 'cli' });
    await r.onHost(sealed(host, { t: 'snapshot', kind: 'cli', title: '', busy: false, data: 'aGk=', cols: 80, rows: 24 }));
    for (let i = 0; i < 1000; i++) await r.onHost(sealed(host, { t: 'pty', data: 'YWJj' }));
    expect((hostWs.sent as Array<{ t: string }>).filter((f) => f.t === 'resync')).toHaveLength(0);
    expect(ROOM_LOG.softFrames).toBeGreaterThanOrEqual(3000);
  });

  it('answers go to the asking viewer only, without the vid; prompt states by the pid', async () => {
    const { r, host, addViewer, storage } = setup();
    await create(r);
    const a = addViewer('v1', 'Ana');
    const b = addViewer('v2', 'Bo');
    await r.onHost(sealed(host, { t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [{ id: 'x', text: SECRET_TEXT }], hasMore: false, next: 1 }));
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
    expect(a.sent[0]).not.toHaveProperty('vid');
    expect(JSON.stringify(a.sent[0])).not.toContain('launch');
    await storage.put('pid:p1', 'v2');
    await r.onHost(sealed(host, { t: 'prompt-state', pid: 'p1', state: 'declined', reason: 'not now' }));
    expect(b.sent).toHaveLength(1);
    expect(JSON.stringify(b.sent[0])).not.toContain('not now');
  });
});

describe('the viewer frames (sealed)', () => {
  it('a sealed prompt goes to the host with the room’s vid and pid; the ack echoes the sealed part; a plain prompt is dropped', async () => {
    const { r, key, host, hostWs, addViewer } = setup();
    await create(r);
    const ws = addViewer('v1', 'Ana');
    const page = await PageSeal.create(ID, key, PIN);
    page.vid = 'v1';
    const att = { role: 'viewer', vid: 'v1', name: 'Ana', color: '#e5484d' };
    await r.onViewer(ws, att, JSON.stringify({ t: 'prompt', text: SECRET_TEXT }));
    expect(hostWs.sent).toEqual([]);
    await r.onViewer(ws, att, JSON.stringify(await page.sealViewer({ t: 'prompt', text: SECRET_TEXT })));
    const p = (hostWs.sent as Array<Record<string, unknown>>).find((f) => f.t === 'prompt')!;
    expect(p).toMatchObject({ t: 'prompt', vid: 'v1', name: 'Ana' });
    expect(JSON.stringify(p)).not.toContain('launch');
    expect(host.openRoom(p)).toMatchObject({ t: 'prompt', vid: 'v1', text: SECRET_TEXT });
    const ack = (ws.sent as Array<Record<string, unknown>>).find((f) => f.t === 'prompt-ack')!;
    expect(await page.openRoom(ack)).toEqual({ t: 'prompt-ack', pid: p.pid, text: SECRET_TEXT });
  });

  it('a sealed draft goes to the others with who; a leaving viewer clears with no text', async () => {
    const { r, key, hostWs, addViewer } = setup();
    await create(r);
    const ws = addViewer('v1', 'Ana');
    const other = addViewer('v2', 'Bo');
    const page = await PageSeal.create(ID, key, PIN);
    page.vid = 'v1';
    const att = { role: 'viewer', vid: 'v1', name: 'Ana', color: '#e5484d' };
    await r.onViewer(ws, att, JSON.stringify(await page.sealViewer({ t: 'draft', text: 'typing a secret' })));
    expect(other.sent[0]).toMatchObject({ t: 'draft', who: { id: 'v1', name: 'Ana' } });
    expect(JSON.stringify(other.sent[0])).not.toContain('typing');
    await r.webSocketClose(ws);
    expect((hostWs.sent as Array<Record<string, unknown>>).some((f) => f.t === 'draft' && f.clear === true)).toBe(true);
  });

  it('a sealed image upload is held as it came; a plain png is refused', async () => {
    const { r, key, addViewer, ctx } = setup();
    await create(r, { images: true });
    addViewer('v1', 'Ana');
    void ctx;
    const tok = 'tok123';
    await r.ctx.storage.put(`tok:${createHash('sha256').update(tok).digest('hex')}`, { vid: 'v1', name: 'Ana' });
    const post = (bytes: Uint8Array, type: string) => r.fetch(new Request(`https://relay.test/api/shares/${ID}/images`, {
      method: 'POST', headers: { 'x-lw-id': ID, cookie: `lw_${ID}=${tok}`, 'content-type': type }, body: bytes as BodyInit,
    }));
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    expect((await post(png, 'image/png')).status).toBe(415);
    const page = await PageSeal.create(ID, key, PIN);
    page.vid = 'v1';
    expect((await post(await page.sealImage(png), 'application/octet-stream')).status).toBe(201);
  });
});
