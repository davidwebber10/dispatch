// Share tabs through the real Worker + Durable Object (copy of live.test.ts's harness; own port range).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { sealSock } from './seal-sock';

const ROOT = resolve(__dirname, '..');
const PORT = 8800 + Math.floor(Math.random() * 90);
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


const inboxCard = (id: string, title = 'Run it') => ({ id, title, kind: 'command', at: '2026-12-02T10:00:00.000Z', body: ['npm test'] });
const patch = (s: string, body: unknown) => fetch(`${BASE}/api/shares/${s}`, { method: 'PATCH', headers: AUTH, body: JSON.stringify(body) });

describe('lookwith relay: share tabs (live)', () => {
  it('passes a tab that is on, keeps it for a late viewer, and drops a tab that is off', async () => {
    const s = id('tabson');
    expect((await create(s, { tabs: ['previews:inbox'] })).status).toBe(201);
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, cookie!); await v.open();
    expect((await v.next('hello')).config.tabs).toEqual(['previews:inbox']);
    h.send({ t: 'tabs', tabs: [{ id: 'previews:inbox', label: 'Inbox', icon: 'tray' }, { id: 'files', label: 'Files', icon: 'folder' }] });
    expect((await v.next('tabs')).tabs.map((t: any) => t.id)).toEqual(['previews:inbox']); // Files is not on
    h.send({ t: 'tab', tab: 'previews:inbox', cards: [inboxCard('a'), { bad: 1 }] });
    expect((await v.next('tab')).cards).toEqual([inboxCard('a')]);
    h.send({ t: 'tab', tab: 'other:tab', cards: [inboxCard('x')] }); // not on: dropped
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    await v2.next('hello');
    expect((await v2.next('tabs')).tabs).toHaveLength(1);
    expect((await v2.next('tab')).cards.map((c: any) => c.id)).toEqual(['a']);
    await new Promise((r) => setTimeout(r, 300));
    expect(v.frames.some((f) => f.t === 'tab' && f.tab === 'other:tab')).toBe(false);
    h.close(); v.close(); v2.close();
  });

  it('turning a tab off in a PATCH deletes its cache before the answer; a late frame for it is dropped', async () => {
    const s = id('tabsoff');
    await create(s, { tabs: ['previews:inbox'] });
    const { cookie } = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, cookie!); await v.open();
    await v.next('hello');
    h.send({ t: 'tabs', tabs: [{ id: 'previews:inbox', label: 'Inbox', icon: 'tray' }] });
    await v.next('tabs');
    h.send({ t: 'tab', tab: 'previews:inbox', cards: [inboxCard('a')] });
    await v.next('tab');
    expect((await patch(s, { tabs: [] })).status).toBe(200);
    expect((await v.next('config')).config.tabs).toEqual([]);
    expect((await v.next('tabs')).tabs).toEqual([]);
    h.send({ t: 'tab', tab: 'previews:inbox', cards: [inboxCard('b')] }); // the switch is off now
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    expect((await v2.next('hello')).config.tabs).toEqual([]);
    await new Promise((r) => setTimeout(r, 500));
    expect(v2.frames.some((f) => f.t === 'tab' || f.t === 'tabs')).toBe(false);
    expect(v.frames.some((f) => f.t === 'tab')).toBe(false);
    // On again: nothing old comes back; only what the owner sends next.
    expect((await patch(s, { tabs: ['previews:inbox'] })).status).toBe(200);
    const late2 = await join(s, PIN, 'Cy');
    const v3 = viewer(s, late2.cookie!); await v3.open();
    await v3.next('hello');
    await new Promise((r) => setTimeout(r, 500));
    expect(v3.frames.some((f) => f.t === 'tab')).toBe(false);
    expect((await patch(s, { tabs: ['bad id'] })).status).toBe(400);
    h.close(); v.close(); v2.close(); v3.close();
  });

  it('Files: a request goes to the owner with the room vid; the answer goes to the asker only and is never kept', async () => {
    const s = id('filesrt');
    await create(s, { tabs: ['files'] });
    const a = await join(s, PIN, 'Ana');
    const b = await join(s, PIN, 'Bo');
    const h = host(s); await h.open();
    const va = viewer(s, a.cookie!); await va.open();
    const vb = viewer(s, b.cookie!); await vb.open();
    const helloA = await va.next('hello');
    await vb.next('hello');
    va.send({ t: 'files', rid: 'r1', op: 'list', path: '', vid: 'forged' });
    const req = await h.next('files');
    expect(req).toEqual({ t: 'files', rid: 'r1', vid: helloA.vid, op: 'list', path: '' });
    h.send({ t: 'files-res', vid: helloA.vid, rid: 'r1', path: '', ok: true, entries: [{ name: 'src', dir: true }] });
    expect(await va.next('files-res')).toEqual({ t: 'files-res', rid: 'r1', path: '', ok: true, entries: [{ name: 'src', dir: true }] });
    await new Promise((r) => setTimeout(r, 300));
    expect(vb.frames.some((f) => f.t === 'files-res')).toBe(false);
    // Off: the room answers itself and the owner never hears it.
    expect((await patch(s, { tabs: [] })).status).toBe(200);
    vb.send({ t: 'files', rid: 'r2', op: 'read', path: 'a.ts' });
    expect(await vb.next('files-res')).toMatchObject({ rid: 'r2', ok: false });
    h.send({ t: 'files-res', vid: helloA.vid, rid: 'r1', path: '', ok: true, entries: [] });
    await new Promise((r) => setTimeout(r, 300));
    expect(h.frames.some((f) => f.t === 'files' && f.rid === 'r2')).toBe(false);
    expect(va.frames.some((f) => f.t === 'files-res')).toBe(false);
    h.close(); va.close(); vb.close();
  });

  it('Files: a burst from one viewer is limited at the room', async () => {
    const s = id('filesrl');
    await create(s, { tabs: ['files'] });
    const a = await join(s);
    const h = host(s); await h.open();
    const v = viewer(s, a.cookie!); await v.open();
    await v.next('hello');
    for (let i = 0; i < 10; i++) v.send({ t: 'files', rid: `r${i}`, op: 'list', path: '' });
    expect(await v.next('files-res', 5000, (f) => f.ok === false && /Too many/.test(f.error))).toBeTruthy();
    h.close(); v.close();
  });
});
