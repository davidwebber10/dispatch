// Older pages of a Pretty share through the real Worker + Durable Object (copy of live.test.ts's harness; own port range).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { sealSock } from './seal-sock';

const ROOT = resolve(__dirname, '..');
const PORT = 8900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = randomBytes(32).toString('hex');
const AUTH = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
let proc: ChildProcess | null = null;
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
async function create(shareId: string, over: Record<string, unknown> = {}) {
  return fetch(`${BASE}/api/shares/${shareId}`, {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ v: 2, id: shareId, kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: 'T', ...pinParts(PIN), ...over }),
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
// Protocol 2: the host plays the daemon and a viewer the page, with the real seals (seal-sock.ts).
const host = (shareId: string) => sealSock(new Sock(`${wsUrl(shareId, 'host')}?v=2`, { authorization: `Bearer ${SECRET}` }), 'host', shareId);
const viewer = (shareId: string, cookie: string) => sealSock(new Sock(wsUrl(shareId, 'ws'), { cookie }), 'viewer', shareId);

beforeAll(async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-test-'));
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
    '--var', `OWNER_SECRET:${SECRET}`, '--persist-to', pathJoin(dir, 'state')], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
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


const item = (seq: number, text = `m${seq}`) => ({ id: String(seq), seq, kind: 'user', at: '2026-12-02T10:00:00.000Z', payload: { type: 'user', text } });

describe('lookwith relay: older pages (live)', () => {
  it('a request goes to the owner with the room vid; the page goes to the asker only and the room never keeps it', async () => {
    const s = id('olderrt');
    expect((await create(s)).status).toBe(201);
    const a = await join(s, PIN, 'Ana');
    const b = await join(s, PIN, 'Bo');
    const h = host(s); await h.open();
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [item(50), item(51)], older: true });
    const va = viewer(s, a.cookie!); await va.open();
    const vb = viewer(s, b.cookie!); await vb.open();
    const helloA = await va.next('hello');
    await vb.next('hello');
    expect((await va.next('snapshot')).older).toBe(true);
    va.send({ t: 'older', rid: 'r1', before: 50, limit: 100, vid: 'forged' });
    expect(await h.next('older')).toEqual({ t: 'older', rid: 'r1', vid: helloA.vid, before: 50, limit: 100 });
    h.send({ t: 'older-res', vid: helloA.vid, rid: 'r1', ok: true, items: [item(48), item(49)], hasMore: true, next: 48 });
    expect(await va.next('older-res')).toEqual({ t: 'older-res', rid: 'r1', ok: true, items: [item(48), item(49)], hasMore: true, next: 48 });
    await new Promise((r) => setTimeout(r, 300));
    expect(vb.frames.some((f) => f.t === 'older-res')).toBe(false);
    // Never stored: a viewer who joins later gets the snapshot without the older page.
    const c = await join(s, PIN, 'Cy');
    const vc = viewer(s, c.cookie!); await vc.open();
    await vc.next('hello');
    expect((await vc.next('snapshot')).items.map((i: any) => i.id)).toEqual(['50', '51']);
    // A malformed page never reaches the viewer; the asker learns that it failed.
    h.send({ t: 'older-res', vid: helloA.vid, rid: 'r2', ok: true, items: [{ no: 'id' }], hasMore: true, next: 1 });
    expect(await va.next('older-res')).toMatchObject({ rid: 'r2', ok: false });
    h.close(); va.close(); vb.close(); vc.close();
  });

  it('the room answers itself when the host is offline or for a CLI share; a burst from one viewer is limited', async () => {
    const s = id('olderrl');
    await create(s);
    const a = await join(s);
    const v = viewer(s, a.cookie!); await v.open();
    await v.next('hello');
    v.send({ t: 'older', rid: 'off1', before: 9, limit: 10 });
    expect(await v.next('older-res')).toMatchObject({ rid: 'off1', ok: false });
    const h = host(s); await h.open();
    await v.next('host');
    for (let i = 0; i < 10; i++) v.send({ t: 'older', rid: `r${i}`, before: 9, limit: 10 });
    expect(await v.next('older-res', 5000, (f) => f.ok === false && /Too many/.test(f.error))).toBeTruthy();
    await new Promise((r) => setTimeout(r, 300));
    expect(h.frames.filter((f) => f.t === 'older').length).toBeLessThanOrEqual(3);
    h.close(); v.close();

    const cs = id('olderci');
    await create(cs, { kind: 'cli' });
    const ca = await join(cs);
    const ch = host(cs); await ch.open();
    const cv = viewer(cs, ca.cookie!); await cv.open();
    await cv.next('hello');
    cv.send({ t: 'older', rid: 'c1', before: 9, limit: 10 });
    expect(await cv.next('older-res')).toMatchObject({ rid: 'c1', ok: false });
    await new Promise((r) => setTimeout(r, 200));
    expect(ch.frames.some((f) => f.t === 'older')).toBe(false);
    // A page from the host of a CLI share is dropped.
    ch.send({ t: 'older-res', vid: 'x', rid: 'c2', ok: true, items: [], hasMore: false, next: 0 });
    ch.close(); cv.close();
  });
});
