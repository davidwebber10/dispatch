// A deployed HOSTED relay (staging or lookwith.me), over the internet. Skipped unless LW_REMOTE_URL is set.
//   LW_REMOTE_URL=https://staging.lookwith.me LW_PHASE=smoke LW_TOKEN_FILE=/abs/token npx vitest run test/remote.hosted.test.ts
// Phases (LW_PHASE, comma separated): smoke, normal, quiet, viewerflood, http, hostflood, levels.
// Registrations are 3 a day per IP on the real relay, so the install token is kept in LW_TOKEN_FILE (mode 0600)
// and reused across runs. LW_NEW_INSTALL=1 registers a new one. LOOKWITH_OPERATOR_SECRET (optional) prints the
// operator status after each phase. Nothing here prints a token or a secret.
import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import WebSocket from 'ws';
import { sealSock, TEST_PIN } from './seal-sock';

const BASE = (process.env.LW_REMOTE_URL ?? '').replace(/\/+$/, '');
const PHASES = new Set((process.env.LW_PHASE ?? 'smoke').split(',').map((s) => s.trim()));
const TOKEN_FILE = process.env.LW_TOKEN_FILE ?? '';
const OPERATOR = process.env.LOOKWITH_OPERATOR_SECRET ?? '';
const WS = BASE.replace(/^http/, 'ws');
const run = (p: string) => (BASE && PHASES.has(p) ? it : it.skip);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pow(bits: number) {
  const ts = Date.now();
  for (let n = 0; ; n++) {
    const h = createHash('sha256').update(`lookwith-install:${ts}:${n}`).digest();
    let z = 0;
    for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; }
    if (z >= bits) return { ts, nonce: String(n) };
  }
}
async function token(): Promise<string> {
  if (process.env.LW_NEW_INSTALL !== '1' && TOKEN_FILE && existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim();
  let bits = 20;
  for (let i = 0; i < 6; i++) {
    const r = await fetch(`${BASE}/api/installs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(pow(bits)) });
    const b = (await r.json()) as { token?: string; error?: string; bits?: number };
    if (r.status === 201 && b.token) {
      if (TOKEN_FILE) writeFileSync(TOKEN_FILE, b.token, { mode: 0o600 });
      return b.token;
    }
    if (b.error === 'bad_pow' && b.bits) { bits = b.bits; continue; }
    throw new Error(`register: ${r.status} ${b.error}`);
  }
  throw new Error('register: too many tries');
}
const auth = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
function pinParts(pin: string) {
  const pinSalt = randomBytes(16).toString('hex');
  return { pinSalt, pinHash: createHash('sha256').update(pinSalt + pin).digest('hex') };
}
async function create(t: string): Promise<Response> {
  return fetch(`${BASE}/api/shares`, { method: 'POST', headers: auth(t), body: JSON.stringify({ v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 3_600_000, title: 'T', ...pinParts(TEST_PIN) }) });
}
async function createId(t: string): Promise<string> {
  const r = await create(t);
  if (r.status !== 201) throw new Error(`create: ${r.status} ${r.headers.get('x-lw-error')}`);
  return ((await r.json()) as { id: string }).id;
}
async function end(t: string, id: string) { await fetch(`${BASE}/api/shares/${id}`, { method: 'DELETE', headers: auth(t) }); }
async function join(id: string, name: string): Promise<string> {
  const r = await fetch(`${BASE}/api/shares/${id}/join`, { method: 'POST', headers: { 'content-type': 'application/json', origin: BASE }, body: JSON.stringify({ pin: TEST_PIN, name }) });
  if (r.status !== 200) throw new Error(`join: ${r.status}`);
  return r.headers.get('set-cookie')!.split(';')[0];
}
class Sock {
  ws: WebSocket;
  frames: any[] = [];
  waiters: Array<() => void> = [];
  closed: { code: number; reason: string } | null = null;
  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => { this.frames.push(JSON.parse(String(d))); this.waiters.splice(0).forEach((w) => w()); });
    this.ws.on('close', (code, reason) => { this.closed = { code, reason: String(reason) }; this.waiters.splice(0).forEach((w) => w()); });
    this.ws.on('error', () => { /* the close event follows */ });
  }
  open() { return new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('unexpected-response', (_q, r) => rej(new Error(`status ${r.statusCode}`))); }); }
  send(f: unknown) { this.ws.send(JSON.stringify(f)); }
  async next(t: string, timeout = 8000): Promise<any> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t);
      if (i >= 0) return this.frames.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no ${t} frame; got ${JSON.stringify(this.frames.map((f) => f.t))}`);
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 100); });
    }
  }
  close() { this.ws.close(); }
}
const host = (id: string, t: string) => sealSock(new Sock(`${WS}/api/shares/${id}/host?v=2`, { authorization: `Bearer ${t}` }), 'host', id);
const viewer = (id: string, cookie: string) => sealSock(new Sock(`${WS}/api/shares/${id}/ws`, { cookie, origin: BASE }), 'viewer', id);

async function status(label: string) {
  if (!OPERATOR) return;
  const r = await fetch(`${BASE}/api/operator/status`, { headers: { authorization: `Bearer ${OPERATOR}` } });
  const b = (await r.json()) as Record<string, unknown>;
  // The top installs carry install ids, not tokens; print the day figures only.
  const { installs: _i, top: _t, ...rest } = b as Record<string, unknown>;
  console.log(`[status after ${label}]`, JSON.stringify(rest));
}

describe.skipIf(!BASE)('deployed hosted relay', () => {
  run('smoke')('smoke: health, install, create, sealed host→viewer, plain text never on the wire, 426, owner isolation', async () => {
    expect(await (await fetch(`${BASE}/api/health`)).json()).toMatchObject({ ok: true, protocol: 2, hosted: true });
    const t = await token();
    const old = await fetch(`${BASE}/api/shares`, { method: 'POST', headers: auth(t), body: JSON.stringify({ id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: 'T', ...pinParts(TEST_PIN) }) });
    expect(old.status).toBe(426);
    const id = await createId(t);
    expect((await fetch(`${BASE}/api/shares/${id}`, { method: 'PATCH', headers: auth('lw1.x.y'), body: '{}' })).status).toBeGreaterThanOrEqual(401);
    const h = host(id, t); await h.open(); await h.next('viewers');
    h.send({ t: 'meta', title: 'SMOKE-TITLE-PLAIN', ownerName: 'Smoke Owner' });
    const v = viewer(id, await join(id, 'Ana')); await v.open();
    expect(await v.next('hello')).toMatchObject({ kind: 'pretty', hostOnline: true });
    h.send({ t: 'snapshot', kind: 'pretty', title: 'SMOKE-TITLE-PLAIN', busy: false, items: [{ id: '1', kind: 'user', text: 'SMOKE-SECRET-TEXT' }] });
    const snap = await v.next('snapshot');
    expect(snap.items[0].text).toBe('SMOKE-SECRET-TEXT');
    expect(v.wire.join('\n')).not.toContain('SMOKE-SECRET-TEXT');
    expect(v.wire.join('\n')).not.toContain('SMOKE-TITLE-PLAIN');
    expect(h.sent.join('\n')).not.toContain('SMOKE-SECRET-TEXT');
    expect((await fetch(`${BASE}/api/shares/aaaaaaaaaaaa/info`)).status).toBe(404);
    v.close(); h.close();
    await end(t, id);
    await status('smoke');
  }, 60_000);

  run('normal')('normal use (shortened): 1 host, 3 viewers, items every 2 s for LW_MINUTES (default 5)', async () => {
    const t = await token();
    const id = await createId(t);
    const h = host(id, t); await h.open(); await h.next('viewers');
    const vs: Sock[] = [];
    for (const n of ['Ana', 'Bo', 'Cy']) { const v = viewer(id, await join(id, n)); await v.open(); await v.next('hello'); vs.push(v); }
    h.send({ t: 'snapshot', kind: 'pretty', title: 'N', busy: true, items: [] });
    const until = Date.now() + Number(process.env.LW_MINUTES ?? 5) * 60_000;
    for (let i = 1; Date.now() < until; i++) {
      h.send({ t: 'items', items: [{ id: String(i), kind: 'assistant', text: 'x'.repeat(400) }] });
      if (i % 3 === 0) vs[i % 3].send({ t: 'presence', at: { item: String(i), offset: 0 } });
      await sleep(2000);
    }
    expect(h.closed).toBeNull();
    vs.forEach((v) => v.close()); h.close();
    await end(t, id);
    await sleep(3000);
    await status('normal');
  }, 3_600_000);

  run('quiet')('a quiet room hibernates: LW_QUIET_MINUTES with no frame, then one viewer', async () => {
    const t = await token();
    const id = await createId(t);
    const h = host(id, t); await h.open(); await h.next('viewers');
    h.send({ t: 'snapshot', kind: 'pretty', title: 'Q', busy: false, items: [{ id: '1', kind: 'user', text: 'q' }] });
    await sleep(3000);
    await status('quiet start');
    await sleep(Number(process.env.LW_QUIET_MINUTES ?? 10) * 60_000);
    await status('quiet end (before viewer)');
    const v = viewer(id, await join(id, 'Ana')); await v.open();
    expect((await v.next('snapshot')).items).toHaveLength(1);
    v.close(); h.close();
    await end(t, id);
  }, 3_600_000);

  run('viewerflood')('a viewer flood: 10 sockets of presence at 200/s each get 1008', async () => {
    const t = await token();
    const id = await createId(t);
    const h = host(id, t); await h.open(); await h.next('viewers');
    const vs: Sock[] = [];
    for (let i = 0; i < 10; i++) { const v = viewer(id, await join(id, `V${i}`)); await v.open(); await v.next('hello'); vs.push(v); }
    const stop = Date.now() + 20_000;
    while (Date.now() < stop && vs.some((v) => !v.closed)) {
      for (const v of vs) if (!v.closed && v.ws.readyState === WebSocket.OPEN) v.send({ t: 'presence', at: { item: '1', offset: Math.floor(Math.random() * 99) } });
      await sleep(5);
    }
    const codes = vs.map((v) => v.closed?.code ?? 0);
    console.log('[viewerflood] close codes', codes.join(','));
    expect(codes.every((c) => c === 1008)).toBe(true);
    h.close();
    await end(t, id);
    await status('viewerflood');
  }, 120_000);

  run('http')('HTTP only: LW_HTTP_COUNT (400) info requests from one address; the per-IP limit answers 429 past 300/min', async () => {
    const t = await token();
    const id = await createId(t);
    const codes: Record<number, number> = {};
    for (let i = 0; i < Number(process.env.LW_HTTP_COUNT ?? 400); i += 20) {
      const rs = await Promise.all(Array.from({ length: 20 }, () => fetch(`${BASE}/api/shares/${id}/info`).then((r) => r.status)));
      for (const c of rs) codes[c] = (codes[c] ?? 0) + 1;
    }
    console.log('[http] status counts', JSON.stringify(codes));
    expect(codes[200]).toBeGreaterThan(0);
    await end(t, id);
    await status('http');
  }, 300_000);

  run('hostflood')('a host flood: frames as fast as the socket takes them for LW_FLOOD_SECONDS (60)', async () => {
    const t = await token();
    const closes: string[] = [];
    let refused = '';
    const stop = Date.now() + Number(process.env.LW_FLOOD_SECONDS ?? 60) * 1000;
    let id = await createId(t);
    while (Date.now() < stop) {
      const h = host(id, t);
      try { await h.open(); } catch (e) { closes.push(`open ${String(e)}`); break; }
      while (!h.closed && Date.now() < stop) {
        if (h.ws.bufferedAmount < 1_000_000) h.ws.send(JSON.stringify({ t: 'busy', busy: true }));
        else await sleep(1);
        if (Math.random() < 0.01) await sleep(0);
      }
      closes.push(h.closed ? `${h.closed.code} ${h.closed.reason}` : 'open at stop');
      h.close();
      await sleep(500);
      const r = await create(t);
      if (r.status !== 201) { refused = `${r.status} ${r.headers.get('x-lw-error')}`; break; }
      await end(t, id);
      id = ((await r.json()) as { id: string }).id;
    }
    console.log('[hostflood] closes', JSON.stringify(closes), 'create after:', refused || '201');
    expect(closes.some((c) => c.startsWith('1008'))).toBe(true);
    await end(t, id);
    await status('hostflood');
  }, 600_000);

  run('levels')('the levels with test prices: degraded, full (503 relay_budget), end (rooms end with budget, sleeping rooms by the sweep)', async () => {
    const t = await token();
    const sleeper = await createId(t);
    const hs = host(sleeper, t); await hs.open(); await hs.next('viewers');
    const id = await createId(t);
    const h = host(id, t); await h.open(); await h.next('viewers');
    const seen = new Set<string>();
    for (let i = 0; i < 400 && !h.closed; i++) {
      h.send({ t: 'busy', busy: i % 2 === 0 });
      await sleep(30);
      if (i % 10 === 0) {
        const r = (await (await fetch(`${BASE}/api/health`)).json()) as { relay: string };
        if (!seen.has(r.relay)) { seen.add(r.relay); console.log(`[levels] after ${i} messages: relay ${r.relay}`); await status(`level ${r.relay}`); }
      }
    }
    expect((await h.next('ended', 15_000)).reason).toBe('budget');
    const r = await create(t);
    console.log('[levels] create at the top:', r.status, r.headers.get('x-lw-error'));
    expect(r.status).toBe(503);
    expect(r.headers.get('x-lw-error')).toBe('relay_budget');
    expect((await hs.next('ended', 15_000)).reason).toBe('budget');
    await status('levels end');
  }, 300_000);
});
