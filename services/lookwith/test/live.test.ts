// Drives the real Worker + Durable Object under `wrangler dev --local` (Miniflare).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { hostSealOf, ownerNameHash, sealSock, pageSealOf } from './seal-sock';

const ROOT = resolve(__dirname, '..');
const PORT = 8700 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = randomBytes(32).toString('hex');
const AUTH = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
let proc: ChildProcess | null = null;
/** wrangler dev's --persist-to: the rooms' SQLite files, so a test can look at what the relay stored. */
let STATE_DIR = '';
let log = '';

const id = (s: string) => (s + 'aaaaaaaaaaaa').slice(0, 12);
const PIN = 'K7Q2M4XP';
let ipSeq = 0;
/** Each test gets its own client IP (wrangler dev passes cf-connecting-ip through), so per-IP locks never collide. */
const freshIp = () => `10.0.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;
function pinParts(pin: string) {
  const pinSalt = randomBytes(16).toString('hex');
  return { pinSalt, pinHash: createHash('sha256').update(pinSalt + pin).digest('hex') };
}
/** Protocol 2: `v: 2`, no title, and the owner's name only as its salted hash. */
async function create(shareId: string, over: Record<string, unknown> = {}) {
  const { ownerName, ...rest } = over;
  const pin = pinParts(PIN);
  return fetch(`${BASE}/api/shares/${shareId}`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({
      v: 2, id: shareId, kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: '', ...pin,
      ...(typeof ownerName === 'string' ? { ownerNameHash: ownerNameHash(pin.pinSalt, ownerName) } : {}), ...rest,
    }),
  });
}
async function join(shareId: string, pin = PIN, name = 'Ana', ip = freshIp()): Promise<{ status: number; cookie: string | null }> {
  const r = await fetch(`${BASE}/api/shares/${shareId}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ pin, name }) });
  const sc = r.headers.get('set-cookie');
  return { status: r.status, cookie: sc ? sc.split(';')[0] : null };
}

/** A socket that queues frames so tests can await the next one of a given type. */
class Sock {
  ws: WebSocket;
  frames: any[] = [];
  waiters: Array<() => void> = [];
  closed = false;
  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => { this.frames.push(JSON.parse(String(d))); this.waiters.splice(0).forEach((w) => w()); });
    this.ws.on('close', () => { this.closed = true; this.waiters.splice(0).forEach((w) => w()); });
  }
  open() { return new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); this.ws.once('unexpected-response', (_q, r) => rej(new Error(`status ${r.statusCode}`))); }); }
  send(f: unknown) { this.ws.send(JSON.stringify(f)); }
  async next(t: string, timeout = 5000, where: (f: any) => boolean = () => true): Promise<any> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t && where(f));
      if (i >= 0) return this.frames.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no ${t} frame; got ${JSON.stringify(this.frames.map((f) => f.t))}`);
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 100); });
    }
  }
  close() { this.ws.close(); }
}
const wsUrl = (shareId: string, op: string) => `ws://127.0.0.1:${PORT}/api/shares/${shareId}/${op}`;
/** The host plays the daemon (it seals and opens as packages/core/src/share/e2e.ts); a viewer plays the page. */
const host = (shareId: string) => sealSock(new Sock(`${wsUrl(shareId, 'host')}?v=2`, { authorization: `Bearer ${SECRET}` }), 'host', shareId);
const viewer = (shareId: string, cookie: string) => sealSock(new Sock(wsUrl(shareId, 'ws'), { cookie }), 'viewer', shareId);

beforeAll(async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-test-'));
  STATE_DIR = pathJoin(dir, 'state');
  writeFileSync(pathJoin(dir, 'index.html'), '<!doctype html><title>viewer</title>');
  mkdirSync(pathJoin(ROOT, '.wrangler'), { recursive: true });
  const cfg = pathJoin(ROOT, '.wrangler', `test-${PORT}.jsonc`);
  writeFileSync(cfg, JSON.stringify({
    name: 'lookwith-test', main: '../src/index.ts', compatibility_date: '2026-10-01',
    assets: { directory: dir, binding: 'ASSETS', not_found_handling: 'single-page-application', run_worker_first: true },
    durable_objects: { bindings: [{ name: 'ROOM', class_name: 'ShareRoom' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['ShareRoom'] }],
  }));
  proc = spawn('npx', ['wrangler', 'dev', '--local', '--config', cfg, '--port', String(PORT), '--ip', '127.0.0.1',
    '--var', `OWNER_SECRET:${SECRET}`, '--persist-to', STATE_DIR], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  proc.stdout?.on('data', (d) => { log += d; });
  proc.stderr?.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}, 70_000);

afterAll(() => { proc?.kill('SIGTERM'); });

describe('lookwith relay (live)', () => {
  it('reports health and serves the viewer page with strict headers', async () => {
    const h = await (await fetch(`${BASE}/api/health`)).json();
    expect(h).toMatchObject({ ok: true, protocol: 2 });
    const page = await fetch(`${BASE}/${id('page')}`);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-robots-tag')).toContain('noindex');
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    const missing = await fetch(`${BASE}/assets/nope-123.js`);
    expect(missing.status).toBe(404); // never the HTML fallback for a build file
    expect(missing.headers.get('cache-control')).toBe('no-store');
  });

  it('checks the owner secret', async () => {
    expect((await fetch(`${BASE}/api/owner`, { headers: AUTH })).status).toBe(200);
    expect((await fetch(`${BASE}/api/owner`, { headers: { authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await create(id('noauth'), {}).then(() => fetch(`${BASE}/api/shares/${id('zz')}`, { method: 'POST', body: '{}' }))).status).toBe(401);
  });

  it('creates once, joins with the PIN, rejects a wrong PIN and a foreign origin', async () => {
    const s = id('join');
    expect((await create(s)).status).toBe(201);
    expect((await create(s)).status).toBe(409);
    const info = await (await fetch(`${BASE}/api/shares/${s}/info`)).json();
    expect(info).toEqual({ exists: true, locked: false }); // no title for a person with only the link
    expect((await join(s, 'AAAA-AAAA')).status).toBe(401);
    expect((await join(s, '123456')).status).toBe(400); // wrong format
    expect((await join(s, 'k7q2-m4xp')).status).toBe(200); // case and dash do not matter
    const ok = await join(s);
    expect(ok.status).toBe(200);
    expect(ok.cookie).toMatch(new RegExp(`^lw_${s}=`));
    const me = await fetch(`${BASE}/api/shares/${s}/me`, { headers: { cookie: ok.cookie! } });
    expect(await me.json()).toMatchObject({ ok: true, name: 'Ana' });
    const foreign = await fetch(`${BASE}/api/shares/${s}/join`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ pin: PIN, name: 'x' }) });
    expect(foreign.status).toBe(403);
  });

  it('tells the viewer the title and the owner name in the sealed meta frame, never in hello', async () => {
    const s = id('ownername');
    await create(s, { ownerName: 'David' });
    const h = host(s); await h.open();
    h.send({ t: 'meta', title: 'Secret plan', ownerName: 'David' });
    await new Promise((r) => setTimeout(r, 300));
    const { cookie } = await join(s);
    const v = viewer(s, cookie!); await v.open();
    expect((await v.next('hello')).ownerName).toBeUndefined();
    expect(await v.next('meta')).toEqual({ t: 'meta', title: 'Secret plan', ownerName: 'David' });
    expect(v.wire.join('\n')).not.toContain('David');
    v.close(); h.close();
  });

  it('refuses an older daemon: a create with no v: 2, and a host socket with no ?v=2 (426 upgrade_required)', async () => {
    const s = id('oldd');
    const old = await fetch(`${BASE}/api/shares/${s}`, { method: 'POST', headers: AUTH, body: JSON.stringify({ id: s, kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: 'T', ...pinParts(PIN) }) });
    expect(old.status).toBe(426);
    expect(old.headers.get('x-lw-error')).toBe('upgrade_required');
    await create(s);
    const h = new Sock(wsUrl(s, 'host'), { authorization: `Bearer ${SECRET}` });
    await expect(h.open()).rejects.toThrow(/426/);
  });

  it('refuses a viewer socket with no cookie', async () => {
    const s = id('nocookie');
    await create(s);
    const v = new Sock(wsUrl(s, 'ws'), {});
    await expect(v.open()).rejects.toThrow(/401/);
  });

  it('a new snapshot replaces the stored one: viewers in the room and a late joiner lose the dropped items', async () => {
    const s = id('histoff');
    await create(s);
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, cookie!); await v.open();
    await v.next('hello');
    // Show earlier messages on: the earlier item 1 and the new item 2.
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', kind: 'user', text: 'OLD' }, { id: '2', kind: 'assistant' }] });
    expect((await v.next('snapshot')).items).toHaveLength(2);
    // Turned off while live: the daemon sends a snapshot with only the new items.
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '2', kind: 'assistant' }] });
    expect((await v.next('snapshot')).items.map((i: any) => i.id)).toEqual(['2']);
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    await v2.next('hello');
    const snap = await v2.next('snapshot', 6000);
    expect(snap.items.map((i: any) => i.id)).toEqual(['2']);
    expect(JSON.stringify(snap)).not.toContain('OLD');
    v.close(); v2.close(); h.close();
  });

  it('relays snapshot, items, presence, prompts and host state', async () => {
    const s = id('relay');
    await create(s);
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, cookie!); await v.open();
    const hello = await v.next('hello');
    expect(hello).toMatchObject({ name: 'Ana', kind: 'pretty', hostOnline: true, config: { mode: 'view' } });
    await h.next('viewers', 5000, (f) => f.list.some((x: any) => x.name === 'Ana'));

    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: '1', kind: 'user' }] });
    expect((await v.next('snapshot')).items).toHaveLength(1);
    h.send({ t: 'items', items: [{ id: '1', kind: 'user', edited: true }, { id: '2', kind: 'assistant' }] });
    expect((await v.next('items')).items).toHaveLength(2);

    // A second viewer who joins late gets the sealed snapshot, then the sealed items after it (the room's log).
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    await v2.next('hello');
    const snap = await v2.next('snapshot', 6000);
    expect(snap.items.map((i: any) => i.id)).toEqual(['1']);
    const after = await v2.next('items', 6000);
    expect(after.items.map((i: any) => i.id)).toEqual(['1', '2']);
    expect(after.items[0].edited).toBe(true);

    // Presence goes viewer → host and other viewers, tagged with who.
    v.send({ t: 'presence', cursor: { item: '2', fx: 0.5, fy: 0.5 }, sel: null });
    const hp = await h.next('presence');
    expect(hp.who.name).toBe('Ana');
    expect((await v2.next('presence')).cursor).toEqual({ item: '2', fx: 0.5, fy: 0.5 });
    h.send({ t: 'presence', who: { id: 'owner', name: 'Owner', color: '#0090ff' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null });
    expect((await v.next('presence')).who.id).toBe('owner');

    // View only refuses prompts; switching to interact allows one, then rate-limits.
    v.send({ t: 'draft', text: 'secret plan' }); // view only: dropped, nobody sees it
    v.send({ t: 'prompt', text: 'hi' });
    expect((await v.next('error')).code).toBe('view-only');
    expect(h.frames.some((f) => f.t === 'draft')).toBe(false);
    const patch = await fetch(`${BASE}/api/shares/${s}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ mode: 'interact', tools: ['Read'] }) });
    expect(patch.status).toBe(200);
    // Protocol 2: the tool names stay with the daemon (the room keeps none).
    expect((await v.next('config')).config).toMatchObject({ mode: 'interact', tools: [] });
    v.send({ t: 'draft', text: 'please re' });
    expect(await h.next('draft')).toMatchObject({ who: { name: 'Ana' }, text: 'please re' });
    expect((await v2.next('draft')).text).toBe('please re');
    h.send({ t: 'draft', who: { id: 'owner', name: 'David', color: '#0090ff' }, text: 'sure, one sec' });
    expect((await v.next('draft')).who.id).toBe('owner');

    // Activity goes to the host only, with the room's who (never the frame's), at most 2 a second.
    v.send({ t: 'activity', visible: false, who: { id: 'owner', name: 'David', color: '#0090ff' } });
    expect(await h.next('activity')).toEqual({ t: 'activity', who: { id: hp.who.id, name: 'Ana', color: hp.who.color }, visible: false });
    for (let i = 0; i < 6; i++) v.send({ t: 'activity', visible: i % 2 === 0 });
    v.send({ t: 'activity', visible: 'yes' }); // malformed: dropped
    await new Promise((r) => setTimeout(r, 400));
    const burst = h.frames.filter((f) => f.t === 'activity');
    expect(burst.length).toBeGreaterThanOrEqual(1);
    expect(burst.length).toBeLessThanOrEqual(3);
    expect(burst.every((f) => typeof f.visible === 'boolean' && f.who.name === 'Ana')).toBe(true);
    expect(v2.frames.some((f) => f.t === 'activity')).toBe(false);
    v.send({ t: 'prompt', text: 'please read README' });
    const ack = await v.next('prompt-ack');
    const hpr = await h.next('prompt');
    expect(hpr).toMatchObject({ pid: ack.pid, name: 'Ana', text: 'please read README' });
    v.send({ t: 'prompt', text: 'again' });
    expect((await v.next('error')).code).toBe('rate-limited');
    h.send({ t: 'prompt-state', pid: ack.pid, vid: hpr.vid, state: 'sent' });
    expect(await v.next('prompt-state')).toMatchObject({ pid: ack.pid, state: 'sent' });
    await new Promise((r) => setTimeout(r, 300));
    expect(v2.frames.some((f) => f.t === 'prompt-state')).toBe(false); // only the writer learns the state

    // Host drops → viewers see offline; a prompt now says the host is offline.
    h.close();
    expect(await v.next('host')).toMatchObject({ online: false });
    await new Promise((r) => setTimeout(r, 3100));
    v.send({ t: 'prompt', text: 'anyone?' });
    expect((await v.next('error')).code).toBe('host-offline');

    // Owner ends the share.
    const del = await fetch(`${BASE}/api/shares/${s}`, { method: 'DELETE', headers: AUTH });
    expect(del.status).toBe(200);
    expect(await v.next('ended')).toMatchObject({ reason: 'revoked' });
    expect(await (await fetch(`${BASE}/api/shares/${s}/info`)).json()).toMatchObject({ exists: false });
    v2.close();
  }, 30_000);

  it('forwards live text to every viewer, never stores it, and drops a bad or oversized live frame', async () => {
    const s = id('livetext');
    await create(s);
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, cookie!); await v.open();
    await v.next('hello');
    await h.next('viewers', 5000, (f) => f.list.some((x: any) => x.name === 'Ana'));
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [{ id: '1', seq: 1, kind: 'user', payload: {} }] });
    await v.next('snapshot');
    const frame = { t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'text', at: 0, text: 'Hello wor', extra: 'x' }] };
    h.send(frame);
    expect(await v.next('live')).toEqual({ t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'text', at: 0, text: 'Hello wor' }] });
    // Malformed (unknown kind) and oversized (a block past blockMaxChars): the room cannot read them (sealed), so the
    // page drops them after it opens them (cleanLive); nothing reaches the reducer.
    h.send({ t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'image', at: 0, text: 'x' }] });
    h.send({ t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'text', at: 0, text: 'y'.repeat(9000) }] });
    h.send({ t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'text', at: 9, text: 'ld' }] });
    expect((await v.next('live')).blocks[0]).toMatchObject({ at: 9, text: 'ld' });
    await new Promise((r) => setTimeout(r, 300));
    expect(v.frames.filter((f) => f.t === 'live')).toHaveLength(0);
    // A late viewer gets the snapshot only: live text is never kept by the room.
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    await v2.next('hello');
    const snap = await v2.next('snapshot', 6000);
    expect(JSON.stringify(snap)).not.toContain('Hello wor');
    await new Promise((r) => setTimeout(r, 300));
    expect(v2.frames.some((f) => f.t === 'live')).toBe(false);
    h.close(); v.close(); v2.close();
  }, 30_000);

  it('relays CLI bytes and keeps the scrollback for late viewers', async () => {
    const s = id('cli');
    await create(s, { kind: 'cli' });
    const h = host(s); await h.open();
    h.send({ t: 'snapshot', kind: 'cli', title: 'T', busy: true, data: Buffer.from('hello ').toString('base64'), cols: 100, rows: 30 });
    h.send({ t: 'pty', data: Buffer.from('world').toString('base64') });
    await new Promise((r) => setTimeout(r, 300));
    const { cookie } = await join(s);
    const v = viewer(s, cookie!); await v.open();
    expect((await v.next('hello')).kind).toBe('cli');
    // The sealed scrollback, then the sealed bytes after it (the room's log): the room cannot join them.
    const snap = await v.next('snapshot');
    expect(Buffer.from(snap.data, 'base64').toString()).toBe('hello ');
    expect(snap).toMatchObject({ cols: 100, rows: 30 });
    expect(Buffer.from((await v.next('pty')).data, 'base64').toString()).toBe('world');
    h.close(); v.close();
  });

  it('locks one IP after 5 wrong PINs, without locking out everyone else', async () => {
    const s = id('lock');
    await create(s);
    const bad = freshIp();
    for (let i = 0; i < 5; i++) expect((await join(s, 'AAAAAAAA', 'Ana', bad)).status).toBe(401);
    expect((await join(s, PIN, 'Ana', bad)).status).toBe(429);
    expect((await join(s, PIN, 'Bo')).status).toBe(200); // another IP still gets in
  });

  it('counts concurrent guesses exactly (no race past the lock)', async () => {
    const s = id('race');
    await create(s);
    const ip = freshIp();
    const results = await Promise.all(Array.from({ length: 30 }, () => join(s, 'BBBBBBBB', 'Ana', ip)));
    expect(results.filter((r) => r.status === 401).length).toBe(5);
    expect(results.filter((r) => r.status === 429).length).toBe(25);
    expect((await join(s, PIN, 'Ana', ip)).status).toBe(429); // even the right PIN, for this IP
  });

  it('refuses unsafe and reserved names', async () => {
    const s = id('names');
    await create(s, { ownerName: 'David' });
    for (const bad of ['Owner', 'david', 'a] [Owner David', 'x\u202ey', '<b>', '']) expect((await join(s, PIN, bad)).status).toBe(400);
    expect((await join(s, PIN, 'Ana-María O.')).status).toBe(200);
  });

  it('refuses a name that a person in the room already uses (409 name_taken)', async () => {
    const s = id('taken');
    await create(s, { ownerName: 'David' });
    const first = await join(s, PIN, 'Ana');
    expect(first.status).toBe(200);
    const v = viewer(s, first.cookie!);
    await v.open();
    await v.next('hello');
    const r = await fetch(`${BASE}/api/shares/${s}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify({ pin: PIN, name: 'the ana.' }) });
    expect(r.status).toBe(409);
    expect(await r.json()).toEqual({ error: 'name_taken' });
    expect((await join(s, 'AAAAAAAA', 'Ana')).status).toBe(401); // a wrong PIN learns nothing about names
    expect((await join(s, PIN, 'Bo')).status).toBe(200);
    for (const bad of ['Owner.', 'The owner', 'D\u0430vid']) expect((await join(s, PIN, bad)).status).toBe(400);
    v.close();
  });

  it('PATCH cannot replace the PIN; an expired share refuses joins', async () => {
    const s = id('patch');
    await create(s);
    const other = pinParts('ZZZZZZZZ');
    await fetch(`${BASE}/api/shares/${s}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ mode: 'interact', pinHash: other.pinHash, pinSalt: other.pinSalt }) });
    expect((await join(s, 'ZZZZZZZZ')).status).toBe(401);
    expect((await join(s)).status).toBe(200);
    const e = id('zero');
    await create(e, { expiresAt: 0 });
    expect((await join(e)).status).toBe(404);
  });

  it('limits prompts per person across sockets, strips presence extras, closes on oversize frames', async () => {
    const s = id('flood');
    await create(s, { mode: 'interact' });
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const a = viewer(s, cookie!); await a.open(); await a.next('hello');
    const b = viewer(s, cookie!); await b.open(); await b.next('hello'); // replaces a
    // The server closes the replaced socket (CLOSING or CLOSED: local workerd finishes the handshake late).
    for (let i = 0; i < 40 && a.ws.readyState < 2; i++) await new Promise((r) => setTimeout(r, 50));
    expect(a.ws.readyState).toBeGreaterThanOrEqual(2);
    b.send({ t: 'prompt', text: 'one' });
    await b.next('prompt-ack');
    const c = viewer(s, cookie!); await c.open(); await c.next('hello'); // a reconnect does not reset the limit
    c.send({ t: 'prompt', text: 'two' });
    expect((await c.next('error')).code).toBe('rate-limited');
    c.send({ t: 'presence', cursor: { item: '1', fx: 0.5, fy: 0.5, html: '<img>' }, sel: null, pad: 'x' });
    const p = await h.next('presence', 5000, (f) => f.cursor);
    expect(p.cursor).toEqual({ item: '1', fx: 0.5, fy: 0.5 });
    c.ws.send('x'.repeat(20_000));
    for (let i = 0; i < 40 && c.ws.readyState < 2; i++) await new Promise((r) => setTimeout(r, 50));
    expect(c.ws.readyState).toBeGreaterThanOrEqual(2);
    h.close();
  });

  it('cancel and edit: only the writer of a prompt, forwarded with the room\'s vid; a final prompt is not editable', async () => {
    const s = id('editp');
    await create(s, { mode: 'interact', tools: [] });
    const ana = await join(s, PIN, 'Ana');
    const bo = await join(s, PIN, 'Bo');
    const h = host(s); await h.open();
    const a = viewer(s, ana.cookie!); await a.open(); const ah = await a.next('hello');
    const b = viewer(s, bo.cookie!); await b.open(); await b.next('hello');
    a.send({ t: 'prompt', text: 'first words' });
    const ack = await a.next('prompt-ack');
    await h.next('prompt');
    // Bo cannot touch Ana's prompt (the vid in a frame body is ignored).
    b.send({ t: 'cancel-prompt', pid: ack.pid, vid: ah.vid });
    expect((await b.next('error')).code).toBe('not-editable');
    b.send({ t: 'edit-prompt', pid: ack.pid, text: 'hijack', vid: ah.vid });
    expect((await b.next('error')).code).toBe('not-editable');
    await new Promise((r) => setTimeout(r, 300));
    expect(h.frames.some((f) => f.t === 'cancel-prompt' || f.t === 'edit-prompt')).toBe(false);
    // Ana edits (after the per-person interval) and cancels: the host gets her vid.
    await new Promise((r) => setTimeout(r, 3100));
    a.send({ t: 'edit-prompt', pid: ack.pid, text: '  better words  ' });
    // Sealed: the room cannot trim the text; the daemon does (service.ts).
    expect(await h.next('edit-prompt')).toEqual({ t: 'edit-prompt', pid: ack.pid, vid: ah.vid, text: '  better words  ' });
    h.send({ t: 'prompt-state', pid: ack.pid, vid: ah.vid, state: 'checking', text: 'better words' });
    expect(await a.next('prompt-state')).toMatchObject({ pid: ack.pid, state: 'checking', text: 'better words' });
    a.send({ t: 'cancel-prompt', pid: ack.pid });
    expect(await h.next('cancel-prompt')).toEqual({ t: 'cancel-prompt', pid: ack.pid, vid: ah.vid });
    h.send({ t: 'prompt-state', pid: ack.pid, vid: ah.vid, state: 'cancelled' });
    expect(await a.next('prompt-state')).toMatchObject({ pid: ack.pid, state: 'cancelled' });
    // Final: the room forgets the pid, so a later edit is refused.
    await new Promise((r) => setTimeout(r, 200));
    a.send({ t: 'cancel-prompt', pid: ack.pid });
    expect((await a.next('error')).code).toBe('not-editable');
    h.close();
  }, 20_000);

  it('ends the share at its end time', async () => {
    const s = id('expire');
    await create(s, { expiresAt: Date.now() + 2000 });
    const { cookie } = await join(s);
    const v = viewer(s, cookie!); await v.open();
    await v.next('hello');
    expect(await v.next('ended', 8000)).toMatchObject({ reason: 'expired' });
    expect(await (await fetch(`${BASE}/api/shares/${s}/info`)).json()).toMatchObject({ exists: false });
  }, 15_000);
});

// ---- viewer images (spec 2026-12-01-share-viewer-images-design.md, Fable review M1, M2, M4) -----------------
describe('lookwith relay (live): viewer images', () => {
  const IMG_MAX = 1_572_864; // IMAGE_LIMITS.uploadMaxBytes
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  /** Protocol 2: an upload is sealed (counter, IV, ciphertext); for the refusals, any bytes past the envelope do. */
  const SEALED = new Uint8Array(randomBytes(64));
  async function upload(shareId: string, cookie: string | null, body: BodyInit, o: { type?: string; origin?: string | null; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { 'content-type': o.type ?? 'application/octet-stream', 'cf-connecting-ip': freshIp(), ...(o.headers ?? {}) };
    if (cookie) headers.cookie = cookie;
    if (o.origin !== null) headers.origin = o.origin ?? BASE;
    return fetch(`${BASE}/api/shares/${shareId}/images`, { method: 'POST', headers, body, ...(body instanceof ReadableStream ? { duplex: 'half' } : {}) } as RequestInit);
  }
  const imagesOn = (s: string, on: boolean) => fetch(`${BASE}/api/shares/${s}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify({ images: on }) });

  it('refuses an upload in order: origin, length, cookie, interact, images, host', async () => {
    const s = id('imgorder');
    await create(s, { mode: 'view' });
    const { cookie } = await join(s);
    expect((await upload(s, cookie, SEALED, { origin: null })).status).toBe(403); // no Origin
    expect((await upload(s, cookie, SEALED, { origin: 'https://evil.example' })).status).toBe(403);
    const stream = new ReadableStream({ start(c) { c.enqueue(SEALED); c.close(); } });
    expect((await upload(s, cookie, stream)).status).toBe(411); // no Content-Length
    expect((await upload(s, null, SEALED)).status).toBe(401);
    const view = await upload(s, cookie, SEALED);
    expect(view.status).toBe(403);
    expect(await view.json()).toEqual({ error: 'view_only' });
    const i = id('imgoff');
    await create(i, { mode: 'interact' });
    const ic = (await join(i)).cookie;
    expect(await (await upload(i, ic, SEALED)).json()).toEqual({ error: 'images_off' });
    expect((await imagesOn(i, true)).status).toBe(200);
    const off = await upload(i, ic, SEALED);
    expect(off.status).toBe(409);
    expect(await off.json()).toEqual({ error: 'host_offline' });
    // A CLI link never takes images, even when asked.
    const c = id('imgcli');
    await create(c, { mode: 'interact', kind: 'cli', images: true });
    const cc = (await join(c)).cookie;
    const h = host(c); await h.open();
    expect(await (await upload(c, cc, SEALED)).json()).toEqual({ error: 'images_off' });
    h.close();
  }, 20_000);

  it('refuses a big body by its length, a plain image (not sealed), and a body no longer than the envelope', async () => {
    const s = id('imgsize');
    await create(s, { mode: 'interact', images: true });
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const big = new Uint8Array(IMG_MAX + 1); big.set(SEALED);
    expect((await upload(s, cookie, big)).status).toBe(413);
    expect((await upload(s, cookie, PNG, { type: 'image/png' })).status).toBe(415); // the relay never takes a plain image
    expect((await upload(s, cookie, PNG, { type: 'image/jpeg' })).status).toBe(415);
    expect((await upload(s, cookie, new Uint8Array(36))).status).toBe(415); // only the envelope: no image in it
    h.close();
  }, 20_000);

  it('takes an image, binds it to the viewer, hands it to the host once, then forgets it', async () => {
    const s = id('imgflow');
    await create(s, { mode: 'interact', images: false });
    const ana = await join(s, PIN, 'Ana');
    const bo = await join(s, PIN, 'Bo');
    const h = host(s); await h.open();
    const a = viewer(s, ana.cookie!); await a.open(); const ah = await a.next('hello');
    expect(await a.next('images')).toEqual({ t: 'images', on: false });
    const b = viewer(s, bo.cookie!); await b.open(); await b.next('hello');
    await imagesOn(s, true);
    expect(await a.next('images')).toEqual({ t: 'images', on: true });
    // The page seals the image with its vid; the relay holds only the sealed bytes.
    const sealedPng = await (await pageSealOf(s, ah.vid)).sealImage(PNG);
    const up = await upload(s, ana.cookie, sealedPng);
    expect(up.status).toBe(201);
    const { imageId } = await up.json() as { imageId: string };
    expect(imageId).toMatch(/^[0-9a-f]{32}$/);
    // Nobody but the owner reads the bytes, and only after the prompt claimed them.
    expect((await fetch(`${BASE}/api/shares/${s}/images/${imageId}`, { headers: { cookie: ana.cookie! } })).status).toBe(401);
    expect((await fetch(`${BASE}/api/shares/${s}/images/${imageId}`, { headers: AUTH })).status).toBe(404);
    // Bo cannot use Ana's image.
    b.send({ t: 'prompt', text: 'mine now', imageId });
    expect((await b.next('error')).code).toBe('image');
    // Ana sends it with no text: the host gets the imageId.
    a.send({ t: 'prompt', text: '', imageId });
    const ack = await a.next('prompt-ack');
    const hp = await h.next('prompt');
    expect(hp).toMatchObject({ pid: ack.pid, name: 'Ana', text: '', imageId });
    const got = await fetch(`${BASE}/api/shares/${s}/images/${imageId}`, { headers: AUTH });
    expect(got.status).toBe(200);
    expect(got.headers.get('content-type')).toBe('application/octet-stream');
    const env = Buffer.from(await got.arrayBuffer());
    expect(env.equals(Buffer.from(sealedPng))).toBe(true); // as the page sealed it
    expect(hostSealOf(s).openImage(env, ah.vid, createHash('sha256').update(Buffer.from(PNG)).digest('hex'))?.equals(Buffer.from(PNG))).toBe(true); // the daemon opens it
    expect((await fetch(`${BASE}/api/shares/${s}/images/${imageId}`, { headers: AUTH })).status).toBe(404); // one fetch
    // One use: the same id again is refused.
    await new Promise((r) => setTimeout(r, 3100));
    a.send({ t: 'prompt', text: 'again', imageId });
    expect((await a.next('error')).code).toBe('image');
    h.close();
  }, 30_000);

  it('caps waiting images per viewer, counts the rate at upload, and drops held images when images go off', async () => {
    const s = id('imgrate');
    await create(s, { mode: 'interact', images: true });
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) { const r = await upload(s, cookie, SEALED); expect(r.status).toBe(201); ids.push((await r.json() as { imageId: string }).imageId); }
    const full = await upload(s, cookie, SEALED);
    expect(full.status).toBe(429);
    expect(await full.json()).toEqual({ error: 'too_many_waiting' });
    await imagesOn(s, false); // held images go
    await imagesOn(s, true);
    for (let i = 0; i < 2; i++) expect((await upload(s, cookie, SEALED)).status).toBe(201);
    const rate = await upload(s, cookie, SEALED); // the 7th in 10 minutes (the refused one counted too)
    expect(rate.status).toBe(429);
    expect(await rate.json()).toEqual({ error: 'rate_limited' });
    const v = viewer(s, cookie!); await v.open(); await v.next('hello');
    v.send({ t: 'prompt', text: 'old one', imageId: ids[0] });
    expect((await v.next('error')).code).toBe('image');
    h.close();
  }, 30_000);
});

// ---- end-to-end encryption (protocol 2, Fable review items 6-10) ----------------------------------------------
describe('lookwith relay (live): the relay never sees thread content', () => {
  /** Every file wrangler dev keeps for the rooms (SQLite, its WAL), as one text. */
  function stored(): string {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = pathJoin(d, n);
        if (statSync(p).isDirectory()) walk(p); else out.push(readFileSync(p).toString('latin1'));
      }
    };
    walk(STATE_DIR);
    return out.join('\n');
  }

  it('content crosses the relay sealed and is stored sealed: no known string in any frame or in the room files', async () => {
    const S = {
      title: 'Zanzibar quarterly plan', owner: 'Quillon Marchbanks', item: 'the launch codes are 4417', more: 'second secret paragraph',
      live: 'streaming secret words', draft: 'half typed secret draft', prompt: 'please read the secret file',
      edit: 'an edited secret prompt', path: 'src/secret-dir/keys.ts', file: 'const SECRET_FILE_BODY = 1', older: 'an older secret message',
      reason: 'declined for a secret reason', image: 'SECRET-IMAGE-BYTES-0042',
    };
    const s = id('e2egrep');
    await create(s, { ownerName: S.owner, mode: 'interact', images: true, tabs: ['files'] });
    const h = host(s); await h.open();
    h.send({ t: 'meta', title: S.title, ownerName: S.owner });
    h.send({ t: 'snapshot', kind: 'pretty', title: S.title, busy: false, items: [{ id: '1', kind: 'user', text: S.item }], older: true });
    h.send({ t: 'items', items: [{ id: '2', kind: 'assistant', text: S.more }] });
    const { cookie } = await join(s, PIN, 'Ana');
    const v = viewer(s, cookie!); await v.open();
    const hello = await v.next('hello');
    // The page opens it all: the strings are really in the flow.
    expect(await v.next('meta')).toMatchObject({ title: S.title, ownerName: S.owner });
    expect(JSON.stringify(await v.next('snapshot'))).toContain(S.item);
    expect(JSON.stringify(await v.next('items'))).toContain(S.more);
    h.send({ t: 'live', seq: 1, blocks: [{ key: 'b1', kind: 'text', at: 0, text: S.live }] });
    expect(JSON.stringify(await v.next('live'))).toContain(S.live);
    v.send({ t: 'draft', text: S.draft });
    expect((await h.next('draft')).text).toBe(S.draft);
    v.send({ t: 'files', rid: 'f1', op: 'read', path: S.path });
    const fq = await h.next('files');
    expect(fq).toMatchObject({ rid: 'f1', vid: hello.vid, path: S.path });
    h.send({ t: 'files-res', vid: hello.vid, rid: 'f1', path: S.path, ok: true, file: { name: 'keys.ts', text: S.file, size: S.file.length } });
    expect(JSON.stringify(await v.next('files-res'))).toContain(S.file);
    v.send({ t: 'older', rid: 'o1', before: 1, limit: 10 });
    await h.next('older');
    h.send({ t: 'older-res', vid: hello.vid, rid: 'o1', ok: true, items: [{ id: '0', kind: 'user', text: S.older }], hasMore: false, next: 0 });
    expect(JSON.stringify(await v.next('older-res'))).toContain(S.older);
    const sealedImg = await (await pageSealOf(s, hello.vid)).sealImage(new TextEncoder().encode(S.image));
    const up = await fetch(`${BASE}/api/shares/${s}/images`, {
      method: 'POST', body: sealedImg,
      headers: { cookie: cookie!, origin: BASE, 'content-type': 'application/octet-stream', 'cf-connecting-ip': freshIp() },
    });
    expect(up.status).toBe(201);
    const { imageId } = await up.json() as { imageId: string };
    v.send({ t: 'prompt', text: S.prompt, imageId });
    const ack = await v.next('prompt-ack');
    expect(ack.text).toBe(S.prompt);
    const p = await h.next('prompt');
    expect(p).toMatchObject({ text: S.prompt, imageId });
    await new Promise((r) => setTimeout(r, 3100));
    v.send({ t: 'edit-prompt', pid: ack.pid, text: S.edit });
    expect((await h.next('edit-prompt')).text).toBe(S.edit);
    const img = Buffer.from(await (await fetch(`${BASE}/api/shares/${s}/images/${imageId}`, { headers: AUTH })).arrayBuffer());
    expect(img.toString('latin1')).not.toContain(S.image);
    expect(hostSealOf(s).openImage(img, hello.vid, createHash('sha256').update(S.image).digest('hex'))?.toString()).toBe(S.image);
    h.send({ t: 'prompt-state', pid: ack.pid, vid: hello.vid, state: 'declined', reason: S.reason });
    expect((await v.next('prompt-state')).reason).toBe(S.reason);
    await new Promise((r) => setTimeout(r, 2600)); // the room's snapshot flush (2 s)

    // Every frame as it crossed the relay, both ways, and every file the relay keeps: no known string.
    const wire = [...h.sent, ...h.wire, ...v.sent, ...v.wire].join('\n');
    const disk = stored();
    expect(disk).toContain('"ct":"'); // the room files are where the sealed snapshot is: the look below means something
    for (const [k, text] of Object.entries(S)) {
      expect(wire.includes(text), `"${k}" in a frame`).toBe(false);
      expect(disk.includes(text), `"${k}" in the room files`).toBe(false);
    }
    v.close(); h.close();
  }, 30_000);
});
