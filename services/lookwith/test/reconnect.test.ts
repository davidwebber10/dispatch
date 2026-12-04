// A relay restart (a deploy restarts every room and drops every socket) under `wrangler dev --local`:
// the keepalive answer, and what a viewer gets when it is back before the host, then when the host is back.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { KEEPALIVE } from '../src/protocol';
import { sealSock } from './seal-sock';

const ROOT = resolve(__dirname, '..');
const PORT = 8600 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = randomBytes(32).toString('hex');
const AUTH = { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' };
const PIN = 'K7Q2M4XP';
let proc: ChildProcess | null = null;
let log = '';
let cfg = '';
let state = '';

async function startRelay() {
  proc = spawn('npx', ['wrangler', 'dev', '--local', '--config', cfg, '--port', String(PORT), '--ip', '127.0.0.1',
    '--var', `OWNER_SECRET:${SECRET}`, '--persist-to', state], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  proc.stdout?.on('data', (d) => { log += d; });
  proc.stderr?.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function stopRelay() {
  const p = proc;
  proc = null;
  if (!p || p.exitCode !== null) return;
  await new Promise<void>((res) => { p.once('exit', () => res()); p.kill('SIGTERM'); });
  // Wait until the port is free again.
  for (let i = 0; i < 100; i++) {
    try { await fetch(`${BASE}/api/health`); } catch { return; }
    await new Promise((r) => setTimeout(r, 100));
  }
}

class Sock {
  ws: WebSocket;
  frames: any[] = [];
  raw: string[] = [];
  closed = false;
  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => { this.raw.push(String(d)); try { this.frames.push(JSON.parse(String(d))); } catch { /* not json */ } });
    this.ws.on('close', () => { this.closed = true; });
    this.ws.on('error', () => { /* close follows */ });
  }
  open() { return new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('unexpected-response', (_q, r) => rej(new Error(`status ${r.statusCode}`))); }); }
  send(f: unknown) { this.ws.send(typeof f === 'string' ? f : JSON.stringify(f)); }
  async next(t: string, where: (f: any) => boolean = () => true, timeout = 5000): Promise<any> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t && where(f));
      if (i >= 0) return this.frames.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no ${t} frame; got ${JSON.stringify(this.frames.map((f) => f.t))}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}
const wsUrl = (id: string, op: string) => `ws://127.0.0.1:${PORT}/api/shares/${id}/${op}`;
// Protocol 2: the host plays the daemon and a viewer the page, with the real seals (seal-sock.ts); `wire` is the raw text.
const host = (id: string) => sealSock(new Sock(`${wsUrl(id, 'host')}?v=2`, { authorization: `Bearer ${SECRET}` }), 'host', id);
const viewer = (id: string, cookie: string) => sealSock(new Sock(wsUrl(id, 'ws'), { cookie }), 'viewer', id);
const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 50)); }
};

async function newShare(id: string): Promise<string> {
  const pinSalt = randomBytes(16).toString('hex');
  const pinHash = createHash('sha256').update(pinSalt + PIN).digest('hex');
  const c = await fetch(`${BASE}/api/shares/${id}`, { method: 'POST', headers: AUTH, body: JSON.stringify({ v: 2, id, kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: 'T', pinSalt, pinHash }) });
  expect(c.status).toBe(201);
  const j = await fetch(`${BASE}/api/shares/${id}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.9.0.${Math.floor(Math.random() * 250)}` }, body: JSON.stringify({ pin: PIN, name: 'Ana' }) });
  expect(j.status).toBe(200);
  return j.headers.get('set-cookie')!.split(';')[0];
}

const item = (seq: number, text: string) => ({ id: String(seq), seq, kind: 'assistant', at: '2026-12-02T00:00:00Z', payload: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } });

beforeAll(async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-reconnect-'));
  writeFileSync(pathJoin(dir, 'index.html'), '<!doctype html><title>viewer</title>');
  mkdirSync(pathJoin(ROOT, '.wrangler'), { recursive: true });
  cfg = pathJoin(ROOT, '.wrangler', `test-reconnect-${PORT}.jsonc`);
  state = pathJoin(dir, 'state');
  writeFileSync(cfg, JSON.stringify({
    name: 'lookwith-test', main: '../src/index.ts', compatibility_date: '2026-10-01',
    assets: { directory: dir, binding: 'ASSETS', not_found_handling: 'single-page-application', run_worker_first: true },
    durable_objects: { bindings: [{ name: 'ROOM', class_name: 'ShareRoom' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['ShareRoom'] }],
  }));
  await startRelay();
}, 70_000);

afterAll(async () => { await stopRelay(); });

describe('relay restart (live)', () => {
  it('keepalive: the room answers a ping with a pong on a viewer socket and on the host socket', async () => {
    const id = 'keepalivexyz';
    const cookie = await newShare(id);
    const h = host(id);
    await h.open();
    const v = viewer(id, cookie);
    await v.open();
    v.send(KEEPALIVE.ping);
    h.send(KEEPALIVE.ping);
    await until(() => v.wire.includes(KEEPALIVE.pong) && h.wire.includes(KEEPALIVE.pong));
    // A ping is not a frame of the room: the host gets no echo of it, the viewers no presence.
    expect(h.frames.filter((f) => f.t !== 'viewers' && f.t !== 'pong')).toEqual([]);
    h.ws.close(); v.ws.close();
  });

  it('after a restart: a viewer back before the host gets the stored snapshot, then the fresh one when the host is back', async () => {
    const id = 'restartroom2';
    const cookie = await newShare(id);
    let h = host(id);
    await h.open();
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [item(1, 'step 1 running')] });
    let v = viewer(id, cookie);
    await v.open();
    expect((await v.next('snapshot')).items).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 2500)); // the room stores its snapshot (2 s debounce)

    await stopRelay(); // a deploy: every socket drops
    await until(() => h.closed && v.closed);
    await startRelay();

    // The viewer is back first: the stored snapshot at once, and the owner offline.
    v = viewer(id, cookie);
    await v.open();
    expect(await v.next('hello')).toMatchObject({ hostOnline: false });
    const stored = await v.next('snapshot');
    expect(stored.items.map((i: any) => i.seq)).toEqual([1]);
    expect(stored.busy).toBe(true);

    // The host is back and sends the thread as it is now: the viewer catches up with no refresh.
    h = host(id);
    await h.open();
    await v.next('host', (f) => f.online === true);
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [item(1, 'step 1 done'), item(2, 'final report')] });
    const fresh = await v.next('snapshot');
    expect(fresh.items.map((i: any) => i.seq)).toEqual([1, 2]);
    expect(fresh.busy).toBe(false);
    h.ws.close(); v.ws.close();
  }, 120_000);
});
