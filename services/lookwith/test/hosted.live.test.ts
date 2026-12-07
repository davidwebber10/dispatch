// The hosted relay (HOSTED=1) under `wrangler dev --local`: the real Worker, ShareRoom and Budget objects.
// Test prices drive the meter to its top level within a few dozen messages.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';

const ROOT = resolve(__dirname, '..');
/** The staging config's run_worker_first: the live relay runs the same routes through the Worker. */
function hostedRunWorkerFirst(): string[] {
  const text = readFileSync(pathJoin(ROOT, 'wrangler.hosted.example.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  return (JSON.parse(text) as { assets: { run_worker_first: string[] } }).assets.run_worker_first;
}
const PORT = 8800 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const RELAY_KEY = randomBytes(32).toString('hex');
const OPERATOR = randomBytes(32).toString('hex');
const PIN = 'K7Q2M4XP';
let proc: ChildProcess | null = null;
let log = '';
let ipSeq = 0;
const freshIp = () => `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

function pow(bits = 4) {
  const ts = Date.now();
  for (let n = 0; ; n++) {
    const h = createHash('sha256').update(`lookwith-install:${ts}:${n}`).digest();
    let z = 0;
    for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; }
    if (z >= bits) return { ts, nonce: String(n) };
  }
}
async function register(): Promise<string> {
  const r = await fetch(`${BASE}/api/installs`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify(pow()) });
  expect(r.status).toBe(201);
  return ((await r.json()) as { token: string }).token;
}
const auth = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' });
function pinParts(pin: string) {
  const pinSalt = randomBytes(16).toString('hex');
  return { pinSalt, pinHash: createHash('sha256').update(pinSalt + pin).digest('hex') };
}
async function create(token: string, over: Record<string, unknown> = {}) {
  return fetch(`${BASE}/api/shares`, {
    method: 'POST', headers: auth(token),
    body: JSON.stringify({ v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 3_600_000, title: 'T', ...pinParts(PIN), ...over }),
  });
}
async function createId(token: string): Promise<string> {
  const r = await create(token);
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

class Sock {
  ws: WebSocket;
  frames: any[] = [];
  closed: { code: number; reason: string } | null = null;
  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => { this.frames.push(JSON.parse(String(d))); });
    this.ws.on('close', (code, reason) => { this.closed = { code, reason: String(reason) }; });
  }
  open() { return new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); this.ws.once('unexpected-response', (_q, r) => rej(new Error(`status ${r.statusCode}`))); }); }
  send(f: unknown) { this.ws.send(JSON.stringify(f)); }
  async next(t: string, timeout = 5000): Promise<any> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t);
      if (i >= 0) return this.frames.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no ${t} frame; got ${JSON.stringify(this.frames.map((f) => f.t))}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  close() { this.ws.close(); }
}
// Protocol 2 (`?v=2`). These tests send only plain frames (busy), so the socket does not seal.
const host = (id: string, token: string) => new Sock(`ws://127.0.0.1:${PORT}/api/shares/${id}/host?v=2`, { authorization: `Bearer ${token}` });

beforeAll(async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-hosted-'));
  writeFileSync(pathJoin(dir, 'index.html'), '<!doctype html><title>viewer</title>');
  mkdirSync(pathJoin(dir, 'assets'));
  writeFileSync(pathJoin(dir, 'assets', 'real-abc123.js'), 'console.log(1)');
  copyFileSync(pathJoin(ROOT, '_headers'), pathJoin(dir, '_headers')); // as the share build does
  mkdirSync(pathJoin(ROOT, '.wrangler'), { recursive: true });
  const cfg = pathJoin(ROOT, '.wrangler', `test-hosted-${PORT}.jsonc`);
  writeFileSync(cfg, JSON.stringify({
    name: 'lookwith-hosted-test', main: '../src/index.ts', compatibility_date: '2026-10-01',
    assets: { directory: dir, binding: 'ASSETS', not_found_handling: 'single-page-application', run_worker_first: hostedRunWorkerFirst() },
    durable_objects: { bindings: [{ name: 'ROOM', class_name: 'ShareRoom' }, { name: 'BUDGET', class_name: 'Budget' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['ShareRoom'] }, { tag: 'v2', new_sqlite_classes: ['Budget'] }],
    vars: {
      HOSTED: '1', POW_BITS: '4', METER_PERSIST_EVERY: '2', METER_FLUSH_EVERY: '5', REGISTRATIONS_PER_NET_PER_DAY: '1000', HEALTH_CACHE_MS: '0', // every test IP is in 10.9.0.0/24; health read live
      DAILY_BUDGET_USD: '1', NEW_POOL_USD: '1', PRICE_WS_MESSAGE_PER_MILLION: '30000',
      PRICE_REQUEST_PER_MILLION: '0', PRICE_GB_SECOND_PER_MILLION: '0', PRICE_WRITE_PER_MILLION: '0', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '1',
    },
  }));
  proc = spawn('npx', ['wrangler', 'dev', '--local', '--config', cfg, '--port', String(PORT), '--ip', '127.0.0.1',
    '--var', `RELAY_KEY:${RELAY_KEY}`, '--var', `OPERATOR_SECRET:${OPERATOR}`, '--persist-to', pathJoin(dir, 'state')], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  proc.stdout?.on('data', (d) => { log += d; });
  proc.stderr?.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}, 70_000);

afterAll(() => { proc?.kill('SIGTERM'); if (process.env.LW_LOG) writeFileSync(process.env.LW_LOG, log); });

describe('lookwith hosted relay (live)', () => {
  it('health says hosted and normal; a registration needs a proof of work', async () => {
    expect(await (await fetch(`${BASE}/api/health`)).json()).toMatchObject({ ok: true, hosted: true, relay: 'normal' });
    const bad = await fetch(`${BASE}/api/installs`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify({ ts: Date.now(), nonce: 'x' }) });
    expect([400, 201]).toContain(bad.status); // a random nonce passes 4 bits 1 time in 16
    expect(typeof (await register())).toBe('string');
  });

  it('an older daemon (no v: 2) gets 426 upgrade_required before any quota is spent', async () => {
    const a = await register();
    const r = await create(a, { v: undefined });
    expect(r.status).toBe(426);
    expect(r.headers.get('x-lw-error')).toBe('upgrade_required');
    for (let i = 0; i < 3; i++) await createId(a); // the refused create took no slot
    expect(await (await fetch(`${BASE}/api/health`)).json()).toMatchObject({ protocol: 2 });
  });

  it('Fable M1: a build file is cached for good; a missing one is 404, never the page with a year of cache', async () => {
    const real = await fetch(`${BASE}/assets/real-abc123.js`);
    expect(real.status).toBe(200);
    expect(real.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(real.headers.get('content-security-policy')).toBeTruthy();
    for (const mode of ['no-cors', 'navigate']) {
      const miss = await fetch(`${BASE}/assets/nope-zzz.js`, { headers: { 'sec-fetch-mode': mode } });
      expect(miss.status).toBe(404);
      expect(miss.headers.get('cache-control')).toBe('no-store');
      expect(miss.headers.get('content-type') ?? '').not.toMatch(/html/);
    }
    const page = await fetch(`${BASE}/abcdefghijkl`, { headers: { 'sec-fetch-mode': 'navigate' } });
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-cache');
  });

  it('a room belongs to the install that made it; an unknown id is 404', async () => {
    const a = await register();
    const b = await register();
    const id = await createId(a);
    expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'PATCH', headers: auth(b), body: JSON.stringify({ title: 'x' }) })).status).toBe(404);
    expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'DELETE', headers: auth(b) })).status).toBe(404);
    await expect(host(id, b).open()).rejects.toThrow(/404/);
    expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'PATCH', headers: auth(a), body: JSON.stringify({ title: 'y' }) })).status).toBe(200);
    const h = host(id, a);
    await h.open();
    await h.next('viewers');
    const join = await fetch(`${BASE}/api/shares/${id}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify({ pin: PIN, name: 'Ana' }) });
    expect(join.status).toBe(200);
    h.close();
    expect((await fetch(`${BASE}/api/shares/aaaaaaaaaaaa/info`)).status).toBe(404);
    expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'DELETE', headers: auth(a) })).status).toBe(200);
  });

  it('Fable M4: a viewer image on the free relay: the upload needs our Origin and a length; the owner takes it once with the install token', async () => {
    const a = await register();
    const r = await create(a, { mode: 'interact', images: true });
    expect(r.status).toBe(201);
    const id = ((await r.json()) as { id: string }).id;
    const h = host(id, a);
    await h.open();
    await h.next('viewers');
    const ip = freshIp();
    const jr = await fetch(`${BASE}/api/shares/${id}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip }, body: JSON.stringify({ pin: PIN, name: 'Ana' }) });
    expect(jr.status).toBe(200);
    const cookie = jr.headers.get('set-cookie')!.split(';')[0];
    const v = new Sock(`ws://127.0.0.1:${PORT}/api/shares/${id}/ws`, { cookie, 'cf-connecting-ip': ip });
    await v.open();
    await v.next('hello');
    const sealed = new Uint8Array(500).fill(7); // the envelope as the page makes it (the room never opens it)
    const up = (headers: Record<string, string>) => fetch(`${BASE}/api/shares/${id}/images`, { method: 'POST', headers: { cookie, 'cf-connecting-ip': ip, 'content-type': 'application/octet-stream', ...headers }, body: sealed });
    expect((await up({ origin: 'https://evil.example' })).status).toBe(403);
    const ok = await up({ origin: BASE });
    expect(ok.status).toBe(201);
    const { imageId } = (await ok.json()) as { imageId: string };
    v.send({ t: 'prompt', imageId, e: { n: Date.now() * 1000, iv: 'A'.repeat(16), ct: 'A'.repeat(24) } });
    const p = await h.next('prompt');
    expect(p.imageId).toBe(imageId);
    // A viewer cannot take it; the owner can, once.
    expect((await fetch(`${BASE}/api/shares/${id}/images/${imageId}`, { headers: { cookie, 'cf-connecting-ip': ip } })).status).toBe(401);
    const got = await fetch(`${BASE}/api/shares/${id}/images/${imageId}`, { headers: auth(a) });
    expect(got.status).toBe(200);
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(sealed);
    expect((await fetch(`${BASE}/api/shares/${id}/images/${imageId}`, { headers: auth(a) })).status).toBe(404);
    // Another install's token never takes it.
    const b = await register();
    expect((await fetch(`${BASE}/api/shares/${id}/images/${imageId}`, { headers: auth(b) })).status).toBe(404);
    v.close(); h.close();
  });

  it('3 live shares per install, then 429 install_quota (final for the daemon)', async () => {
    const a = await register();
    for (let i = 0; i < 3; i++) await createId(a);
    const r = await create(a);
    expect(r.status).toBe(429);
    expect(r.headers.get('x-lw-error')).toBe('install_quota');
    expect(await r.json()).toMatchObject({ error: 'install_quota' });
  });

  it('the operator bans an install: its rooms end with banned, its creates are refused', async () => {
    const a = await register();
    const id = await createId(a);
    const h = host(id, a);
    await h.open();
    expect((await fetch(`${BASE}/api/operator/status`, { headers: { authorization: 'Bearer nope' } })).status).toBe(404);
    const end = await fetch(`${BASE}/api/operator/end`, { method: 'POST', headers: { authorization: `Bearer ${OPERATOR}` }, body: JSON.stringify({ shareId: id, ban: true }) });
    expect(end.status).toBe(200);
    expect(await end.json()).toMatchObject({ ok: true, banned: true });
    expect((await h.next('ended')).reason).toBe('banned');
    const r = await create(a);
    expect(r.status).toBe(403);
    const status = await (await fetch(`${BASE}/api/operator/status`, { headers: { authorization: `Bearer ${OPERATOR}` } })).json();
    expect(status).toMatchObject({ level: 'normal' });
  });

  it('Fable probe A2/A3: short links PATCHed to "no end" keep their slots, and a ban ends them', async () => {
    const t = await register();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(((await (await create(t, { expiresAt: Date.now() + 1500 })).json()) as { id: string }).id);
    for (const id of ids) expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'PATCH', headers: auth(t), body: JSON.stringify({ expiresAt: null }) })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 2000));
    expect((await create(t)).status).toBe(429); // the 3 slots are still taken
    const ban = await (await fetch(`${BASE}/api/operator/ban`, { method: 'POST', headers: auth(OPERATOR), body: JSON.stringify({ installId: t.split('.')[1] }) })).json();
    expect(ban).toMatchObject({ ended: 3 });
    for (const id of ids) expect(((await (await fetch(`${BASE}/api/shares/${id}/info`, { headers: { 'cf-connecting-ip': freshIp() } })).json()) as { exists: boolean }).exists).toBe(false);
  }, 20_000);

  it('Fable probe B: HTTP requests to a live room reach the Budget', async () => {
    const t = await register();
    const id = await createId(t);
    const status = async () => ((await (await fetch(`${BASE}/api/operator/status`, { headers: { authorization: `Bearer ${OPERATOR}` } })).json()) as { usage: { reqs: number } }).usage.reqs;
    const before = await status();
    for (let i = 0; i < 100; i++) await fetch(`${BASE}/api/shares/${id}/info`, { headers: { 'cf-connecting-ip': freshIp() } });
    expect((await status()) - before).toBeGreaterThanOrEqual(95);
  }, 20_000);

  it('the meter climbs with host messages: the room ends with budget, health says full, creates get relay_budget, a sweep ends the rest', async () => {
    const a = await register();
    const b = await register();
    const id = await createId(a);
    const other = await createId(b);
    const h2 = host(other, b);
    await h2.open();
    await h2.next('viewers');
    const h = host(id, a);
    await h.open();
    await h.next('viewers');
    // 30,000 USD per million = 0.03 per message: the end level (0.867 of 1 USD) comes at about 29 messages.
    for (let i = 0; i < 40 && !h.closed; i++) { h.send({ t: 'busy', busy: i % 2 === 0 }); await new Promise((r) => setTimeout(r, 15)); }
    expect((await h.next('ended', 8000)).reason).toBe('budget');
    expect(await (await fetch(`${BASE}/api/health`)).json()).toMatchObject({ relay: 'full' });
    const r = await create(b);
    expect(r.status).toBe(503);
    expect(r.headers.get('x-lw-error')).toBe('relay_budget');
    expect((await h2.next('ended', 8000)).reason).toBe('budget'); // reached by the sweep at create
  }, 30_000);

  it('DELETE /api/installs/me revokes the token', async () => {
    const a = await register();
    expect((await fetch(`${BASE}/api/installs/me`, { method: 'DELETE', headers: auth(a) })).status).toBe(200);
    expect((await create(a)).status).toBe(403);
  });
});
