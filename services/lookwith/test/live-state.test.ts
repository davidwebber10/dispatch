// The thread state frame through the real Worker + Durable Object (copy of live.test.ts's harness; own port range).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { sealSock } from './seal-sock';

const ROOT = resolve(__dirname, '..');
const PORT = 8700 + Math.floor(Math.random() * 90);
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

describe('the state frame (live)', () => {
  it('goes to the viewers checked and copied; the room keeps only the latest for a viewer who joins', async () => {
    const s = id('state');
    await create(s);
    const h = host(s); await h.open();
    const { cookie } = await join(s);
    const v = viewer(s, cookie!); await v.open();
    await v.next('hello');
    h.send({ t: 'snapshot', kind: 'pretty', title: 'T', busy: true, items: [] });
    await v.next('snapshot');

    h.send({ t: 'state', busy: true, compacting: true, retry: null, signedOut: false, question: false, usage: { input_tokens: 5 } });
    expect(await v.next('state')).toEqual({ t: 'state', busy: true, compacting: true, retry: null, signedOut: false, question: false });
    h.send({ t: 'state', busy: 'no', compacting: false, retry: null, signedOut: false, question: false }); // malformed: dropped
    h.send({ t: 'state', busy: true, compacting: false, retry: { attempt: 2, max: 10, status: 529 }, signedOut: false, question: false, toolCalls: true });
    expect(await v.next('state')).toMatchObject({ compacting: false, retry: { attempt: 2, max: 10, status: 529 }, toolCalls: true });
    expect(v.frames.some((f) => f.t === 'state')).toBe(false);

    // A viewer who joins late: the snapshot, then the LAST state only.
    const late = await join(s, PIN, 'Bo');
    const v2 = viewer(s, late.cookie!); await v2.open();
    await v2.next('hello');
    await v2.next('snapshot');
    // The owner's tool-calls choice comes with it (the viewer's page shows or hides tool calls as the owner does).
    expect(await v2.next('state')).toMatchObject({ busy: true, compacting: false, retry: { attempt: 2 }, toolCalls: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(v2.frames.filter((f) => f.t === 'state')).toHaveLength(0);

    // The host goes: the kept state goes with it (a viewer who joins now must not see a compaction that ran).
    h.close();
    await v.next('host');
    const third = await join(s, PIN, 'Cy');
    const v3 = viewer(s, third.cookie!); await v3.open();
    await v3.next('hello');
    await new Promise((r) => setTimeout(r, 500));
    expect(v3.frames.some((f) => f.t === 'state')).toBe(false);
    v.close(); v2.close(); v3.close();
  }, 30_000);
});
