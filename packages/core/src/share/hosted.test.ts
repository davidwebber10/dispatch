// The free hosted relay on the daemon side (docs/superpowers/specs/2026-12-01-hosted-relay-design.md, Part A):
// the default share server, the install token (stored like the owner secret), registration with a proof of work,
// the relay's final refusals as plain words, and HostConnection stopping on them.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WebSocketServer } from 'ws';
import { initSchema } from '../db/schema.js';
import { MessageJournal } from '../journal/journal.js';
import { HOSTED_SHARE_URL, ShareServerConfigStore, hostedShareUrl, keychainVault, testHostedRelay, type SecretVault } from './config.js';
import { InstallError, RELAY_WORDS, registerInstall, revokeInstall, solvePow } from './install.js';
import { HostConnection, hostSocketUrl, type HostConnectionOptions } from './host.js';
import { ShareService, type HostLike, type ShareThread } from './service.js';
import { TurnStore } from './turns.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'share-hosted-')); dirs.push(d); return d; };
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const HOSTED = 'https://free.example';
const TOKEN = `lw1.lzz-abcdefghijklmnop.${'T'.repeat(43)}`;
const OWN_SECRET = 'S'.repeat(43);

function memVault(): SecretVault & { v: string | null } {
  return { v: null, get() { return this.v; }, set(s) { this.v = s; return true; }, clear() { this.v = null; } };
}

describe('the default share server', () => {
  test('ON by default (v4.20.1: the relay built into Dispatch); DISPATCH_SHARE_HOSTED=0 turns it off, a URL points it at staging', () => {
    expect(HOSTED_SHARE_URL).toBe('https://lookwith.me');
    expect(hostedShareUrl({})).toBe('https://lookwith.me');
    expect(hostedShareUrl({ DISPATCH_SHARE_HOSTED: '0' })).toBeNull();
    expect(hostedShareUrl({ DISPATCH_SHARE_HOSTED: '1' })).toBe('https://lookwith.me');
    expect(hostedShareUrl({ DISPATCH_SHARE_HOSTED_URL: 'https://staging.lookwith.me/' })).toBe('https://staging.lookwith.me');
    expect(hostedShareUrl({ DISPATCH_SHARE_HOSTED: '0', DISPATCH_SHARE_HOSTED_URL: 'https://staging.lookwith.me' })).toBeNull();
    expect(hostedShareUrl({ VITEST: 'true', DISPATCH_SHARE_HOSTED: '1' })).toBeNull();
    expect(hostedShareUrl({ VITEST: 'true', DISPATCH_SHARE_HOSTED_URL: 'http://127.0.0.1:9' })).toBe('http://127.0.0.1:9');
    expect(hostedShareUrl({ DISPATCH_SHARE_HOSTED_URL: 'ftp://x' })).toBeNull();
  });

  test('a share-server.json that cannot be read is an error, never "no server of my own" (Fable M6)', () => {
    const dir = tmp();
    const s = new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED });
    s.update({ url: 'https://mine.example', secret: OWN_SECRET });
    fs.writeFileSync(path.join(dir, 'share-server.json'), '{"url": "https://mine.exa'); // a torn write
    expect(() => s.effective()).toThrow(/share-server\.json/);
    expect(() => s.settings()).toThrow(/share-server\.json/);
    // No file at all: no server of my own.
    expect(new ShareServerConfigStore(tmp(), null, { hostedUrl: HOSTED }).effective()).toMatchObject({ hosted: true });
  });

  test('with no server of my own: the free relay is set up (configured), url stays mine (null)', () => {
    const s = new ShareServerConfigStore(tmp(), null, { hostedUrl: HOSTED });
    expect(s.settings()).toMatchObject({ configured: true, url: null, hosted: true, hostedUrl: HOSTED });
    expect(s.effective()).toEqual({ url: HOSTED, secret: null, hosted: true });
  });

  test('my own server wins: hosted is false, effective is my url and secret', () => {
    const s = new ShareServerConfigStore(tmp(), null, { hostedUrl: HOSTED });
    s.update({ url: 'https://mine.example', secret: OWN_SECRET });
    expect(s.settings()).toMatchObject({ configured: true, url: 'https://mine.example', hosted: false, hostedUrl: HOSTED });
    expect(s.effective()).toEqual({ url: 'https://mine.example', secret: OWN_SECRET, hosted: false });
  });

  test('a saved own server on the free relay\'s origin (the operator\'s owner-secret install before v4.20.1) moves to the free relay; the secret never goes there', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'share-server.json'), JSON.stringify({ url: `${HOSTED}/`, secret: OWN_SECRET }), { mode: 0o600 });
    const s = new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED });
    expect(s.settings()).toMatchObject({ configured: true, url: null, hosted: true });
    expect(s.effective()).toEqual({ url: HOSTED, secret: null, hosted: true });
    s.saveInstallToken(TOKEN);
    expect(s.effective()).toEqual({ url: HOSTED, secret: TOKEN, hosted: true });
    // And nobody can save the free relay as an own server again.
    expect(() => new ShareServerConfigStore(tmp(), null, { hostedUrl: HOSTED }).update({ url: HOSTED, secret: OWN_SECRET })).toThrow(/free relay built into Dispatch/);
  });

  test('a store without hosted mode keeps the old shape (CLI, older tests)', () => {
    const s = new ShareServerConfigStore(tmp());
    expect(Object.keys(s.settings()).sort()).toEqual(['configured', 'defaults', 'url']);
    expect(s.effective()).toEqual({ url: null, secret: null, hosted: false });
  });
});

describe('the install token is stored like the owner secret', () => {
  test('no vault: in share-server.json, mode 0600, with the relay it belongs to; it survives other writes', () => {
    const dir = tmp();
    const s = new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED });
    s.saveInstallToken(TOKEN);
    const file = path.join(dir, 'share-server.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ installUrl: HOSTED, installToken: TOKEN });
    s.update({ defaults: { mode: 'interact', minutes: 60 } });
    expect(s.installToken()).toBe(TOKEN);
    expect(s.effective()).toEqual({ url: HOSTED, secret: TOKEN, hosted: true });
    expect(JSON.stringify(s.settings())).not.toContain(TOKEN);
  });

  test('a vault (the Keychain on macOS): the token goes there, never in the file', () => {
    const dir = tmp();
    const vault = memVault();
    const s = new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED, tokenVault: vault });
    s.saveInstallToken(TOKEN);
    expect(vault.v).toBe(TOKEN);
    expect(fs.readFileSync(path.join(dir, 'share-server.json'), 'utf8')).not.toContain(TOKEN);
    expect(s.installToken()).toBe(TOKEN);
    s.clearInstallToken();
    expect(vault.v).toBeNull();
    expect(s.installToken()).toBeNull();
  });

  test('a token of another relay (staging) is not sent to this one', () => {
    const dir = tmp();
    new ShareServerConfigStore(dir, null, { hostedUrl: 'https://staging.example' }).saveInstallToken(TOKEN);
    expect(new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED }).installToken()).toBeNull();
  });

  test('the Keychain vault takes an account: the install token has its own item', () => {
    const calls: string[][] = [];
    const v = keychainVault((cmd, args, input) => { calls.push([cmd, ...args, input ?? '']); return { status: 0, stdout: TOKEN }; }, 0, Date.now, 'install-token');
    v.set(TOKEN);
    expect(calls[0].join(' ')).toContain('-a install-token');
    expect(calls[0].join(' ')).not.toContain(` ${TOKEN} -`); // the token goes on stdin
  });
});

describe('registration', () => {
  test('solvePow finds a nonce with the leading zero bits', async () => {
    const { ts, nonce } = await solvePow(8, 1_000);
    const h = createHash('sha256').update(`lookwith-install:${ts}:${nonce}`).digest();
    expect(h[0]).toBe(0);
    expect(ts).toBe(1_000);
  });

  test('registerInstall posts a solved proof of work and returns the token', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ installId: 'x', token: TOKEN }), { status: 201 });
    });
    expect(await registerInstall(HOSTED, f as never, 4)).toBe(TOKEN);
    expect(calls[0].url).toBe(`${HOSTED}/api/installs`);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.redirect).toBe('error');
    const body = JSON.parse(String(calls[0].init.body));
    const h = createHash('sha256').update(`lookwith-install:${body.ts}:${body.nonce}`).digest('hex');
    expect(parseInt(h[0], 16)).toBe(0);
  });

  test('a relay that asks for more bits gets one more try with them', async () => {
    let n = 0;
    const f = vi.fn(async () => (++n === 1
      ? new Response(JSON.stringify({ error: 'bad_pow', bits: 6 }), { status: 400 })
      : new Response(JSON.stringify({ installId: 'x', token: TOKEN }), { status: 201 })));
    expect(await registerInstall(HOSTED, f as never, 2)).toBe(TOKEN);
    expect(f).toHaveBeenCalledTimes(2);
  });

  test('M3: the relay may ask for more bits again and again, up to 28', async () => {
    const asks = [6, 8, 10];
    let n = 0;
    const f = vi.fn(async () => (n < asks.length
      ? new Response(JSON.stringify({ error: 'bad_pow', bits: asks[n++] }), { status: 400 })
      : new Response(JSON.stringify({ installId: 'x', token: TOKEN }), { status: 201 })));
    expect(await registerInstall(HOSTED, f as never, 2)).toBe(TOKEN);
    expect(f).toHaveBeenCalledTimes(4);
    const greedy = vi.fn(async () => new Response(JSON.stringify({ error: 'bad_pow', bits: 29 }), { status: 400 }));
    await expect(registerInstall(HOSTED, greedy as never, 2)).rejects.toBeInstanceOf(InstallError);
    expect(greedy).toHaveBeenCalledTimes(1);
  });

  test('refusals become plain words', async () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
    await expect(registerInstall(HOSTED, answer(404, { error: 'not_found' }) as never, 1)).rejects.toMatchObject({ code: 'relay_closed', message: RELAY_WORDS.relay_closed });
    await expect(registerInstall(HOSTED, answer(429, { error: 'registration_full' }) as never, 1)).rejects.toMatchObject({ code: 'relay_signup_full' });
    await expect(registerInstall(HOSTED, answer(503, { error: 'relay_unavailable' }) as never, 1)).rejects.toBeInstanceOf(InstallError);
    await expect(registerInstall(HOSTED, vi.fn(async () => { throw new Error('offline'); }) as never, 1)).rejects.toMatchObject({ code: 'share_server_unreachable' });
  });

  test('revokeInstall: DELETE /api/installs/me with the token', async () => {
    const f = vi.fn(async () => new Response('{"ok":true,"protocol":2}', { status: 200 }));
    await revokeInstall(HOSTED, TOKEN, f as never);
    expect(f).toHaveBeenCalledWith(`${HOSTED}/api/installs/me`, expect.objectContaining({ method: 'DELETE', headers: { Authorization: `Bearer ${TOKEN}` } }));
  });

  test('the words say when the free relay opens again (it is built in: no self-host step)', () => {
    expect(RELAY_WORDS.relay_budget).toBe('The free relay is full today. It opens again at 00:00 UTC.');
    expect(RELAY_WORDS.budget).toBe(RELAY_WORDS.relay_budget);
    expect(RELAY_WORDS.install_quota).toMatch(/resets at 00:00 UTC/);
    expect(Object.values(RELAY_WORDS).join(' ')).not.toMatch(/own server/);
  });
});

describe('Test connection on the free relay', () => {
  test('reads /api/health: the version and the day state', async () => {
    const f = vi.fn(async () => new Response(JSON.stringify({ ok: true, version: '1.2.0', hosted: true, relay: 'degraded' }), { status: 200 }));
    expect(await testHostedRelay(HOSTED, f as never)).toEqual({ ok: true, version: '1.2.0', relay: 'degraded' });
    const down = vi.fn(async () => { throw new Error('offline'); });
    expect(await testHostedRelay(HOSTED, down as never)).toMatchObject({ ok: false });
    const notHosted = vi.fn(async () => new Response(JSON.stringify({ ok: true, version: '1.0.0' }), { status: 200 }));
    expect(await testHostedRelay(HOSTED, notHosted as never)).toMatchObject({ ok: false, error: RELAY_WORDS_CLOSED() });
  });
});
function RELAY_WORDS_CLOSED() { return RELAY_WORDS.relay_closed; }

describe('HostConnection stops on a final refusal', () => {
  async function refusing(code: string, status: number) {
    const server = http.createServer();
    let upgrades = 0;
    server.on('upgrade', (_req, socket) => {
      upgrades++;
      socket.end(`HTTP/1.1 ${status} No\r\nx-lw-error: ${code}\r\nContent-Length: 0\r\n\r\n`);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => server.close());
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, upgrades: () => upgrades };
  }

  for (const [code, status] of [['relay_budget', 503], ['install_quota', 429], ['banned', 403]] as const) {
    test(`${code}: onFinal once, no retry`, async () => {
      const r = await refusing(code, status);
      const finals: string[] = [];
      const c = new HostConnection({ plainForTests: true,
        url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: TOKEN, minBackoffMs: 10, maxBackoffMs: 20,
        onOpen: () => {}, onFrame: () => {}, onStatus: () => {}, onGone: () => {}, onFinal: (x) => finals.push(x),
      });
      cleanups.push(() => c.close());
      c.start();
      const end = Date.now() + 3000;
      while (!finals.length && Date.now() < end) await new Promise((res) => setTimeout(res, 10));
      await new Promise((res) => setTimeout(res, 150));
      expect(finals).toEqual([code]);
      expect(r.upgrades()).toBe(1);
    });
  }

  test('a 1008 close (a rate limit) waits the longest backoff, not 1 s with a full snapshot', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    cleanups.push(() => wss.close());
    let conns = 0;
    wss.on('connection', (ws) => { conns++; ws.close(1008, 'rate'); });
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(`http://127.0.0.1:${(wss.address() as { port: number }).port}`, 'abcdefghijk2'), secret: TOKEN, minBackoffMs: 10, maxBackoffMs: 400,
      onOpen: () => {}, onFrame: () => {}, onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await new Promise((r) => setTimeout(r, 250));
    expect(conns).toBe(1);
    await new Promise((r) => setTimeout(r, 400));
    expect(conns).toBe(2);
  });

  test('a 503 without a final code still retries', async () => {
    const server = http.createServer();
    let upgrades = 0;
    server.on('upgrade', (_req, socket) => {
      upgrades++;
      // This client never stops on its own: the cleanup closes it at any moment, also before it read this reply. That
      // resets the connection, and an upgraded socket has no error listener of its own. Any other error still fails.
      socket.on('error', (err: NodeJS.ErrnoException) => { if (err.code !== 'ECONNRESET') throw err; });
      socket.end('HTTP/1.1 503 No\r\nContent-Length: 0\r\n\r\n');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => server.close());
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(`http://127.0.0.1:${(server.address() as { port: number }).port}`, 'abcdefghijk2'), secret: TOKEN, minBackoffMs: 10, maxBackoffMs: 20,
      onOpen: () => {}, onFrame: () => {}, onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    const end = Date.now() + 3000;
    while (upgrades < 3 && Date.now() < end) await new Promise((res) => setTimeout(res, 10));
    expect(upgrades).toBeGreaterThanOrEqual(3);
  });
});

// ---- the service in hosted mode ------------------------------------------------------------------

class FakeHost implements HostLike {
  online = false;
  closed = false;
  constructor(readonly o: HostConnectionOptions) {}
  start() {}
  send() { return true; }
  close() { this.closed = true; }
  room(f: unknown) { this.o.onFrame(f as never); }
}

function hostedService(relay: (url: string, init: RequestInit) => Response | Promise<Response>, vault: SecretVault | null = null) {
  const db = new Database(':memory:');
  initSchema(db);
  const dir = tmp();
  const config = new ShareServerConfigStore(dir, null, { hostedUrl: HOSTED, tokenVault: vault });
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return relay(url, init); });
  const hosts: FakeHost[] = [];
  const thread: ShareThread = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'My thread', status: 'idle', structured: false, cwd: dir };
  const svc = new ShareService({
    db, config, journal: new MessageJournal(db),
    pty: Object.assign(new EventEmitter(), { getBuffer: () => '', getSize: () => ({ cols: 80, rows: 24 }) }),
    managers: [new EventEmitter()], push: { notifyThread: async () => {} }, screen: async () => ({ verdict: 'ok' as const, reason: '' }),
    threads: { get: (id) => (id === 't1' ? thread : null), send: () => {} },
    turns: new TurnStore(db, path.join(dir, 'share-gate')),
    gate: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] },
    broadcast: () => {}, fetch: fetchImpl as never,
    connect: (o) => { const h = new FakeHost(o); hosts.push(h); return h; },
    ptyBatchMs: 5, itemsBatchMs: 5,
  });
  cleanups.push(() => svc.shutdown?.());
  return { svc, config, calls, hosts };
}

const RELAY_ID = 'abcdefg23456';
let idSeq = 0;
function okRelay(url: string, init: RequestInit): Response {
  if (url.endsWith('/api/installs')) return new Response(JSON.stringify({ installId: 'x', token: TOKEN }), { status: 201 });
  // The relay picks a new id each time: the first is RELAY_ID.
  if (url.endsWith('/api/shares') && init.method === 'POST') return new Response(JSON.stringify({ ok: true, protocol: 2, id: idSeq++ === 0 ? RELAY_ID : `abcdefg2${'abcdefghijklmnopqrstuvwxyz'[idSeq % 26]}${'abcdefghijklmnopqrstuvwxyz'[(idSeq >> 5) % 26]}aa` }), { status: 201 });
  return new Response('{"ok":true,"protocol":2}', { status: 200 });
}

describe('ShareService on the free relay', () => {
  beforeEach(() => { idSeq = 0; });
  test('the first share registers this install, then creates with the token; the relay picks the id', async () => {
    const k = hostedService(okRelay);
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    expect(k.calls.map((c) => `${c.init.method} ${c.url}`)).toEqual([`POST ${HOSTED}/api/installs`, `POST ${HOSTED}/api/shares`]);
    expect((k.calls[1].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(info.id).toBe(RELAY_ID);
    expect(info.url).toMatch(new RegExp(`^${HOSTED}/${RELAY_ID}#k=[A-Za-z0-9_-]{43}$`));
    expect(k.hosts[0].o.url).toBe(`wss://free.example/api/shares/${RELAY_ID}/host?v=2`);
    expect((k.hosts[0].o.secret as () => string | null)()).toBe(TOKEN);
    expect(k.config.installToken()).toBe(TOKEN);
    await k.svc.stop('t1', 'view');
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    expect(k.calls.filter((c) => c.url.endsWith('/api/installs'))).toHaveLength(1);
  });

  test('a View only link with no end, or longer than 24 h, ends in 24 h on the free relay', async () => {
    const k = hostedService(okRelay);
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: null });
    expect(info.expiresAt! - info.createdAt).toBe(24 * 60 * 60_000);
    const body = JSON.parse(String(k.calls[1].init.body));
    expect(body.expiresAt).toBe(info.expiresAt);
  });

  test('a change to the end time keeps the cap from the creation time (Fable H3): no end, or more, is created + 24 h', async () => {
    const k = hostedService(okRelay);
    let t = Date.now();
    (k.svc as unknown as { now: () => number }).now = () => t;
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 60 });
    t += 10 * 60 * 60_000; // 10 hours later
    const a = await k.svc.patch('t1', 'view', { minutes: null });
    expect(a.expiresAt).toBe(info.createdAt + 24 * 60 * 60_000);
    expect(JSON.parse(String(k.calls.at(-1)!.init.body)).expiresAt).toBe(a.expiresAt);
    const b = await k.svc.patch('t1', 'view', { minutes: 20 * 60 });
    expect(b.expiresAt).toBe(info.createdAt + 24 * 60 * 60_000);
    const c = await k.svc.patch('t1', 'view', { minutes: 30 });
    expect(c.expiresAt).toBe(t + 30 * 60_000);
  });

  test('relay_budget and install_quota come back as plain words', async () => {
    let answer: Response = new Response(JSON.stringify({ error: 'relay_budget' }), { status: 503, headers: { 'x-lw-error': 'relay_budget' } });
    const k = hostedService((url, init) => (url.endsWith('/api/shares') ? answer : okRelay(url, init)));
    await expect(k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 })).rejects.toMatchObject({ status: 503, code: 'relay_budget', message: RELAY_WORDS.relay_budget });
    answer = new Response(JSON.stringify({ error: 'install_quota' }), { status: 429 });
    await expect(k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 })).rejects.toMatchObject({ status: 429, code: 'install_quota', message: RELAY_WORDS.install_quota });
  });

  test('the room ends with budget: the share ends here and the thread says why, until the next share', async () => {
    const k = hostedService(okRelay);
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].room({ t: 'ended', reason: 'budget' });
    const shares = k.svc.forTerminal('t1');
    expect(shares.view).toBeNull();
    expect(shares.notice).toMatchObject({ mode: 'view', code: 'budget', message: RELAY_WORDS.budget });
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    expect(k.svc.forTerminal('t1').notice).toBeUndefined();
  });

  test('the host socket says relay_budget (final): the share ends with the words', async () => {
    const k = hostedService(okRelay);
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].o.onFinal?.('relay_budget');
    expect(k.svc.forTerminal('t1')).toMatchObject({ view: null, notice: { code: 'relay_budget' } });
  });

  test('"Use my own server" revokes and forgets the install token; the host socket never sends my secret to the free relay', async () => {
    const k = hostedService(okRelay);
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    const secretFn = k.hosts[0].o.secret as () => string | null;
    k.svc.updateSettings({ url: 'https://mine.example', secret: OWN_SECRET });
    await new Promise((r) => setTimeout(r, 20));
    const del = k.calls.find((c) => c.url === `${HOSTED}/api/installs/me`);
    expect(del?.init.method).toBe('DELETE');
    expect((del?.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(k.config.installToken()).toBeNull();
    expect(secretFn()).toBeNull();
  });

  test('M2: "Use my own server" first ends each live free-relay share there (DELETE with the token), then revokes', async () => {
    const k = hostedService(okRelay);
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.svc.updateSettings({ url: 'https://mine.example', secret: OWN_SECRET });
    await new Promise((r) => setTimeout(r, 30));
    const after = k.calls.slice(2).map((c) => `${c.init.method} ${c.url} ${(c.init.headers as Record<string, string>).Authorization}`);
    expect(after).toEqual([`DELETE ${HOSTED}/api/shares/${info.id} Bearer ${TOKEN}`, `DELETE ${HOSTED}/api/installs/me Bearer ${TOKEN}`]);
    expect(k.svc.forTerminal('t1').view).toBeNull();
    expect(k.hosts[0].closed).toBe(true);
  });

  test('M2: a final code on the host socket ends the room on the relay too (DELETE)', async () => {
    const k = hostedService(okRelay);
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].o.onFinal?.('install_quota');
    await new Promise((r) => setTimeout(r, 20));
    expect(k.calls.some((c) => c.init.method === 'DELETE' && c.url === `${HOSTED}/api/shares/${info.id}`)).toBe(true);
  });

  test('the token is masked in every frame like the owner secret', async () => {
    const k = hostedService(okRelay);
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    expect((k.svc as unknown as { secrets(known?: boolean): string[] }).secrets(false)).toContain(TOKEN);
  });
});
