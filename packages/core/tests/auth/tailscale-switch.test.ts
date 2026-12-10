import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { wireAuth, type AuthServices } from '../../src/daemon/wire-auth.js';
import { createTailscaleAccess } from '../../src/auth/tailscale-access.js';
import { createAccessConfig } from '../../src/auth/known-hosts.js';
import { gatedTailscale, parseTailscaleMode } from '../../src/auth/tailscale-mode.js';
import { ownerOnly, ownerOnlyStrict } from '../../src/auth/route-policy.js';
import { mountTailscaleModeRoutes } from '../../src/server-routes.js';
import { principalOf } from '../../src/auth/request-principal.js';

/**
 * The owner's switch for the credential-free Tailscale path, through the real wiring (`wireAuth`) with a stub
 * Tailscale CLI (security review 1 and the owner's decision of 2026-12-10). This machine: user 7,
 * `mac.tail1.ts.net`, 100.64.0.9. 100.64.0.2 is a node of user 7; 100.64.0.3 a node of user 99.
 */
const STATUS = JSON.stringify({
  BackendState: 'Running', User: { 7: { LoginName: 'me@example.com' } },
  Self: { UserID: 7, DNSName: 'mac.tail1.ts.net.', HostName: 'Mac', TailscaleIPs: ['100.64.0.9'] },
});
const WHOIS: Record<string, number> = { '100.64.0.2': 7, '100.64.0.3': 99 };
/** The shape of the stand-in CLI's `https` state and of the owner's Mac: 443 and 8443 to the daemon (3456), 9000 elsewhere. */
const SERVE = JSON.stringify({
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 9000: { HTTPS: true } },
  Web: {
    'mac.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } },
    'mac.tail1.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } },
    'mac.tail1.ts.net:9000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5173' } } },
  },
});
const exec = async (_bin: string, args: string[]) => {
  if (args[0] === 'status') return STATUS;
  if (args[0] === 'serve') return SERVE;
  if (args[0] === 'whois') { const u = WHOIS[args[2]]; if (u === undefined) throw new Error('no node'); return JSON.stringify({ Node: { User: u } }); }
  throw new Error('unknown');
};

let dir: string;
let auth: AuthServices;
let app: express.Express;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-switch-'));
  const db = new Database(':memory:');
  initSchema(db);
  auth = wireAuth({ db, dataDir: dir, mode: 'gate', basePath: '', boxToken: undefined, network: true, tailscale: createTailscaleAccess({ exec }) });
  app = express();
  // The test's own peer and local address (supertest always connects from loopback).
  app.use((req, _res, next) => {
    const peer = String(req.headers['x-test-peer'] ?? '127.0.0.1');
    const local = String(req.headers['x-test-local'] ?? '127.0.0.1');
    delete req.headers['x-test-peer']; delete req.headers['x-test-local'];
    Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true });
    Object.defineProperty(req.socket, 'localAddress', { value: local, configurable: true });
    Object.defineProperty(req.socket, 'localPort', { value: 3456, configurable: true }); // the daemon's own port
    next();
  });
  auth.install(app);
  app.use(express.json());
  app.get('/api/x', ownerOnly, (req, res) => { res.json(principalOf(req)); });
  app.post('/api/strict', ownerOnlyStrict, (_req, res) => { res.json({ ok: true }); });
  const r = express.Router();
  mountTailscaleModeRoutes(r, { tailscaleMode: auth.tailscaleMode });
  app.use(r);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const setMode = (m: 'off' | 'serve' | 'direct') => auth.tailscaleMode!.set(m, { mayWiden: true });
/** The owner's device on the tailnet, straight to the tailnet address, no credential. */
const direct = (r: request.Test) => r.set('x-test-peer', '100.64.0.2').set('x-test-local', '100.64.0.9').set('Host', 'mac.tail1.ts.net:3456');
/** The same device through `tailscale serve` (https 443): a loopback peer with serve's headers. */
const serve = (r: request.Test) => r.set('Host', 'mac.tail1.ts.net').set('X-Forwarded-For', '100.64.0.2').set('X-Forwarded-Proto', 'https')
  .set('Tailscale-User-Login', 'me@example.com').set('Tailscale-User-Name', 'Owner');

async function pairedCookie(): Promise<{ cookie: string; id: string }> {
  const { code } = auth.pairCodes!.issue();
  const r = await request(app).post('/api/access/login').set('Host', 'localhost:3456').send({ code });
  const cookie = String(r.headers['set-cookie'][0]).split(';')[0];
  return { cookie, id: auth.devices!.list()[0].id };
}

describe('the stored value', () => {
  test('absent, junk or a wrong type reads as off', () => {
    const c = createAccessConfig(dir);
    expect(c.tailscaleMode()).toBe('off');
    fs.writeFileSync(path.join(dir, 'access.json'), JSON.stringify({ tailscaleMode: 'on' }));
    expect(c.tailscaleMode()).toBe('off');
    fs.writeFileSync(path.join(dir, 'access.json'), JSON.stringify({ tailscaleMode: 2 }));
    expect(c.tailscaleMode()).toBe('off');
  });
  test('set and read back; other keys stay', () => {
    const c = createAccessConfig(dir);
    c.addHost('proxy.example.com');
    c.setTailscaleMode('serve');
    expect(createAccessConfig(dir).tailscaleMode()).toBe('serve');
    expect(createAccessConfig(dir).allowedHosts()).toEqual(['proxy.example.com']);
    expect(() => c.setTailscaleMode('wide' as never)).toThrow();
    expect(parseTailscaleMode('direct')).toBe('direct');
  });
  test('gatedTailscale: each reader asks the mode at each call', async () => {
    let mode: 'off' | 'serve' | 'direct' = 'off';
    const g = gatedTailscale(createTailscaleAccess({ exec }), () => mode);
    expect(await g.serve.self()).toBeNull();
    expect(await g.direct.isOwnerPeer('100.64.0.2')).toBe(false);
    mode = 'serve';
    expect((await g.serve.self())?.userId).toBe(7);
    expect(await g.direct.isOwnerPeer('100.64.0.2')).toBe(false);
    mode = 'direct';
    expect(await g.direct.isOwnerPeer('100.64.0.2')).toBe(true);
    mode = 'off'; // the real reader has the peer cached for 5 minutes: the gate does not
    expect(await g.direct.isOwnerPeer('100.64.0.2')).toBe(false);
  });
});

describe('off (the start value)', () => {
  test('an owner tailnet device with no credential gets 401: normal route, strict route, serve headers', async () => {
    expect((await direct(request(app).get('/api/x'))).status).toBe(401);
    expect((await direct(request(app).post('/api/strict').set('Origin', 'http://mac.tail1.ts.net:3456'))).status).toBe(401);
    expect((await serve(request(app).get('/api/x'))).status).toBe(401);
    expect((await serve(request(app).post('/api/strict').set('Origin', 'https://mac.tail1.ts.net'))).status).toBe(401);
  });
  test('the WebSocket upgrade decision: 401 direct and through serve', async () => {
    const up = (h: Record<string, string>, peer: string, local: string) => auth.accessGate!.upgradeDecision(
      { headers: h, socket: { remoteAddress: peer, localAddress: local } } as never, '/api/events');
    expect(await up({ host: 'mac.tail1.ts.net:3456', origin: 'http://mac.tail1.ts.net:3456' }, '100.64.0.2', '100.64.0.9')).toEqual({ ok: false, status: 401, error: 'auth_required' });
    expect(await up({ host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net', 'x-forwarded-for': '100.64.0.2', 'x-forwarded-proto': 'https', 'tailscale-user-login': 'me@example.com' }, '127.0.0.1', '127.0.0.1'))
      .toEqual({ ok: false, status: 401, error: 'auth_required' });
  });
  test('a paired device still signs in over the tailnet address; a revoked one gets 401', async () => {
    const { cookie, id } = await pairedCookie();
    const r = await direct(request(app).get('/api/x')).set('Cookie', cookie);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ kind: 'owner', deviceId: id });
    auth.devices!.revoke(id);
    expect((await direct(request(app).get('/api/x')).set('Cookie', cookie)).status).toBe(401);
    expect((await serve(request(app).get('/api/x')).set('Cookie', cookie)).status).toBe(401);
  });
  test('the local browser and the token are not affected', async () => {
    expect((await request(app).get('/api/x').set('Host', 'localhost:3456')).body).toEqual({ kind: 'none', via: 'local' });
  });
});

describe('serve', () => {
  beforeEach(() => { setMode('serve'); });
  test('serve headers with the owner login get in; the direct tailnet address does not', async () => {
    expect((await serve(request(app).get('/api/x'))).body).toEqual({ kind: 'none', via: 'local' });
    expect((await serve(request(app).post('/api/strict').set('Origin', 'https://mac.tail1.ts.net'))).status).toBe(200);
    expect((await direct(request(app).get('/api/x'))).status).toBe(401);
  });
  test('another login, a Funnel request, a non-owner X-Forwarded-For: 401', async () => {
    expect((await serve(request(app).get('/api/x')).set('Tailscale-User-Login', 'friend@other.example')).status).toBe(401);
    expect((await serve(request(app).get('/api/x')).set('Tailscale-Funnel-Request', '?1')).status).toBe(401);
    expect((await serve(request(app).get('/api/x')).set('X-Forwarded-For', '100.64.0.3')).status).toBe(401);
  });
  test('an http Origin for the https serve site is refused (finding 3)', async () => {
    expect((await serve(request(app).post('/api/strict').set('Origin', 'http://mac.tail1.ts.net'))).status).toBe(403);
  });
});

describe('direct', () => {
  beforeEach(() => { setMode('direct'); });
  test('the owner device on the tailnet address gets in; another user does not; a LAN local address does not', async () => {
    expect((await direct(request(app).get('/api/x'))).body).toEqual({ kind: 'none', via: 'tailscale' });
    expect((await direct(request(app).post('/api/strict').set('Origin', 'http://mac.tail1.ts.net:3456'))).status).toBe(200);
    expect((await direct(request(app).get('/api/x')).set('x-test-peer', '100.64.0.3')).status).toBe(401);
    expect((await direct(request(app).get('/api/x')).set('x-test-local', '192.168.1.5')).status).toBe(401);
    expect((await serve(request(app).get('/api/x'))).status).toBe(200);
  });
  test('a revoked device on the tailnet still gets in (documented: remove it from the tailnet)', async () => {
    const { cookie, id } = await pairedCookie();
    auth.devices!.revoke(id);
    expect((await direct(request(app).get('/api/x')).set('Cookie', cookie)).body).toEqual({ kind: 'none', via: 'tailscale' });
  });
  test('the WebSocket decision names the direct path', async () => {
    const d = await auth.accessGate!.upgradeDecision({ headers: { host: 'mac.tail1.ts.net:3456', origin: 'http://mac.tail1.ts.net:3456' }, socket: { remoteAddress: '100.64.0.2', localAddress: '100.64.0.9' } } as never, '/api/events');
    expect(d).toEqual({ ok: true, via: 'tailscale', tailscalePath: 'direct' });
  });
  test('turning it off closes the path at the next request', async () => {
    expect((await direct(request(app).get('/api/x'))).status).toBe(200);
    auth.tailscaleMode!.set('off', { mayWiden: false });
    expect((await direct(request(app).get('/api/x'))).status).toBe(401);
    expect((await serve(request(app).get('/api/x'))).status).toBe(401);
  });
});

describe('who may change it', () => {
  const put = (m: string) => request(app).put('/api/access/tailscale').set('Content-Type', 'application/json').send(JSON.stringify({ mode: m }));
  test('GET: the value, whether this caller may widen it, and whether Tailscale runs', async () => {
    const r = await request(app).get('/api/access/tailscale').set('Host', 'localhost:3456');
    expect(r.body).toEqual({ mode: 'off', mayWiden: true, running: true, userspace: false, allowedTailnetHosts: [] });
  });
  test('the local browser (loopback, no relay header, loopback Host, page Origin) may widen', async () => {
    const r = await put('direct').set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456');
    expect(r.status).toBe(200);
    expect(auth.tailscaleMode!.get()).toBe('direct');
  });
  test('a local program with no page header gets the strict refusal', async () => {
    expect((await put('direct').set('Host', 'localhost:3456')).status).toBe(401);
  });
  test('a paired device (cookie) may widen, also over the tailnet address', async () => {
    const { cookie } = await pairedCookie();
    expect((await direct(put('serve')).set('Cookie', cookie).set('Origin', 'http://mac.tail1.ts.net:3456')).status).toBe(200);
    expect(auth.tailscaleMode!.get()).toBe('serve');
  });
  test('a caller admitted only by the serve rule may read it and narrow it, never widen it', async () => {
    setMode('serve');
    const g = await serve(request(app).get('/api/access/tailscale'));
    expect(g.body).toMatchObject({ mode: 'serve', mayWiden: false });
    const wide = await serve(put('direct')).set('Origin', 'https://mac.tail1.ts.net');
    expect(wide.status).toBe(403);
    expect(wide.body.error).toBe('widen_refused');
    expect(auth.tailscaleMode!.get()).toBe('serve');
    expect((await serve(put('serve')).set('Origin', 'https://mac.tail1.ts.net')).status).toBe(200);
    expect((await serve(put('off')).set('Origin', 'https://mac.tail1.ts.net')).status).toBe(200);
    expect(auth.tailscaleMode!.get()).toBe('off');
  });
  test('a caller admitted only by the direct rule may narrow it, never widen it back', async () => {
    setMode('direct');
    expect((await direct(put('serve')).set('Origin', 'http://mac.tail1.ts.net:3456')).status).toBe(200);
    // Now `serve`: this caller is no longer admitted at all.
    expect((await direct(put('direct')).set('Origin', 'http://mac.tail1.ts.net:3456')).status).toBe(401);
  });
  test('a thread key gets owner_only on the PUT and on the GET', async () => {
    const { key } = auth.keys.mint({ kind: 'chat', startedBy: 'user' });
    expect((await put('direct').set('Host', 'localhost:3456').set('Authorization', `Bearer ${key}`)).status).toBe(403);
    expect((await request(app).get('/api/access/tailscale').set('Host', 'localhost:3456').set('Authorization', `Bearer ${key}`)).status).toBe(403);
    expect(auth.tailscaleMode!.get()).toBe('off');
  });
  test('a bad value: 400', async () => {
    expect((await put('on').set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456')).status).toBe(400);
  });
  test('onChange tells the sockets', () => {
    const seen: string[] = [];
    auth.tailscaleMode!.onChange((m) => seen.push(m));
    setMode('direct'); setMode('direct'); auth.tailscaleMode!.set('off', { mayWiden: false });
    // Each set tells the listeners, also for the same value (security review 2, finding 4): after a hand edit of
    // access.json to `off`, a press on "off" must still close what is open.
    expect(seen).toEqual(['direct', 'direct', 'off']);
  });
});

describe('open WebSockets when the switch narrows', () => {
  test('a socket that only a Tailscale rule let in is closed; a paired device socket stays open', async () => {
    const http = await import('node:http');
    const { WebSocket } = await import('ws');
    const { createDaemonSockets, createUpgradeHandler } = await import('../../src/daemon/sockets.js');
    setMode('direct');
    const { cookie } = await pairedCookie();
    const handler = createUpgradeHandler({
      sockets: createDaemonSockets(), basePath: '', boxToken: undefined, accessGate: auth.accessGate, devices: auth.devices,
      tailscaleMode: auth.tailscaleMode, sessionService: {} as never, statusService: {} as never, ptyManager: {} as never,
      terminalMonitor: {} as never, claudeManager: {} as never,
    });
    const server = http.createServer();
    // Every connection looks like the owner's tailnet device on this machine's tailnet address.
    server.on('upgrade', (req, socket, head) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '100.64.0.2', configurable: true });
      Object.defineProperty(req.socket, 'localAddress', { value: '100.64.0.9', configurable: true });
      handler(req, socket, head);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as import('node:net').AddressInfo).port;
    const open = (headers: Record<string, string>) => new Promise<import('ws').WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`, { headers: { Host: 'mac.tail1.ts.net:3456', Origin: 'http://mac.tail1.ts.net:3456', ...headers } });
      ws.once('open', () => resolve(ws));
      ws.once('unexpected-response', (_q, res) => reject(new Error(String(res.statusCode))));
      ws.once('error', reject);
    });
    try {
      const viaPath = await open({});
      const viaCookie = await open({ Cookie: cookie });
      const closed = new Promise<boolean>((r) => viaPath.once('close', () => r(true)));
      auth.tailscaleMode!.set('serve', { mayWiden: false }); // `serve` no longer admits the direct path
      expect(await Promise.race([closed, new Promise((r) => setTimeout(() => r(false), 2000))])).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      expect(viaCookie.readyState).toBe(WebSocket.OPEN);
      viaCookie.terminate();
      await expect(open({})).rejects.toThrow('401');
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

async function upgradeServer(a: AuthServices, extra: Record<string, unknown> = {}) {
  const http = await import('node:http');
  const { createDaemonSockets, createUpgradeHandler } = await import('../../src/daemon/sockets.js');
  const handler = createUpgradeHandler({
    sockets: createDaemonSockets(), basePath: '', boxToken: undefined, accessGate: a.accessGate, devices: a.devices,
    tailscaleMode: a.tailscaleMode, sessionService: {} as never, statusService: {} as never, ptyManager: {} as never,
    terminalMonitor: {} as never, claudeManager: {} as never, ...extra,
  } as never);
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '100.64.0.2', configurable: true });
    Object.defineProperty(req.socket, 'localAddress', { value: '100.64.0.9', configurable: true });
    handler(req, socket, head);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as import('node:net').AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('security review 2', () => {
  test('finding 4: the switch narrows while the upgrade waits for the Tailscale CLI: the socket is refused', async () => {
    const { WebSocket } = await import('ws');
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let whoisAsked!: () => void;
    const asked = new Promise<void>((r) => { whoisAsked = r; });
    const slow = async (bin: string, args: string[]) => {
      if (args[0] === 'whois') { whoisAsked(); await gate; }
      return exec(bin, args);
    };
    const db = new Database(':memory:');
    initSchema(db);
    const a = wireAuth({ db, dataDir: dir, mode: 'gate', basePath: '', boxToken: undefined, network: true, tailscale: createTailscaleAccess({ exec: slow }) });
    a.tailscaleMode!.set('direct', { mayWiden: true });
    const srv = await upgradeServer(a);
    try {
      const result = new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/events`, { headers: { Host: 'mac.tail1.ts.net:3456', Origin: 'http://mac.tail1.ts.net:3456' } });
        ws.once('open', () => { ws.terminate(); resolve('open'); });
        ws.once('unexpected-response', (_q, res) => resolve(String(res.statusCode)));
        ws.once('error', (e) => resolve(`error ${e.message}`));
      });
      await asked;
      a.tailscaleMode!.set('off', { mayWiden: true }); // onChange runs now, before the socket is in the map
      release();
      expect(await result).toBe('401');
    } finally { await srv.close(); }
  });

  test('finding 5: in direct mode, a connection on a LAN local address starts no whois', async () => {
    const calls: string[] = [];
    const counting = async (bin: string, args: string[]) => { calls.push(args[0]); return exec(bin, args); };
    const db = new Database(':memory:');
    initSchema(db);
    const a = wireAuth({ db, dataDir: dir, mode: 'gate', basePath: '', boxToken: undefined, network: true, tailscale: createTailscaleAccess({ exec: counting }) });
    a.tailscaleMode!.set('direct', { mayWiden: true });
    const ex = express();
    ex.use((req, _res, next) => {
      Object.defineProperty(req.socket, 'remoteAddress', { value: '100.64.0.2', configurable: true });
      Object.defineProperty(req.socket, 'localAddress', { value: '192.168.1.5', configurable: true });
      next();
    });
    a.install(ex);
    ex.get('/api/x', ownerOnly, (_req, res) => { res.json({ ok: true }); });
    expect((await request(ex).get('/api/x').set('Host', 'mac.tail1.ts.net:3456')).status).toBe(401);
    expect(calls).not.toContain('whois');
  });

  test('finding 8: one log line for each change, with the values and the kind of caller, no address', async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      const put = (m: string) => request(app).put('/api/access/tailscale').set('Content-Type', 'application/json').send(JSON.stringify({ mode: m }));
      await put('direct').set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456');
      await direct(put('serve')).set('Origin', 'http://mac.tail1.ts.net:3456');
      const { cookie } = await pairedCookie();
      await put('off').set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456').set('Cookie', cookie);
    } finally { console.log = orig; }
    const ours = lines.filter((l) => l.startsWith('[access] Tailscale switch'));
    expect(ours).toEqual([
      '[access] Tailscale switch: off -> direct (by local)',
      '[access] Tailscale switch: direct -> serve (by tailscale direct path)',
      '[access] Tailscale switch: serve -> off (by credential)',
    ]);
    expect(ours.join('\n')).not.toMatch(/100\.64|127\.0|me@example/);
  });

  test('note: a WebSocket that the direct rule let in may send input only with a browser handshake', async () => {
    const { WebSocket } = await import('ws');
    setMode('direct');
    const opened: string[] = [];
    const srv = await upgradeServer(auth, { voiceAudio: (id: string, ws: import('ws').WebSocket) => { opened.push(id); ws.close(1000); } });
    const tryVoice = (headers: Record<string, string>) => new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/api/voice/session/s1/audio`, { headers: { Host: 'mac.tail1.ts.net:3456', ...headers } });
      ws.once('close', (code) => resolve(code));
      ws.once('unexpected-response', (_q, res) => resolve(res.statusCode ?? 0));
    });
    try {
      expect(await tryVoice({ Origin: 'http://mac.tail1.ts.net:3456' })).toBe(1000);
      expect(opened).toEqual(['s1']);
      expect(await tryVoice({})).toBe(4403); // a program with no page header may only watch
      expect(opened).toEqual(['s1']);
    } finally { await srv.close(); }
  });

  test('notes: the facts for Settings: userspace networking and an allowed host that is a tailnet name', async () => {
    const userspace = JSON.stringify({ ...JSON.parse(STATUS), TUN: false });
    const db = new Database(':memory:');
    initSchema(db);
    const a = wireAuth({ db, dataDir: dir, mode: 'gate', basePath: '', boxToken: undefined, network: true,
      tailscale: createTailscaleAccess({ exec: async (b, args) => (args[0] === 'status' ? userspace : exec(b, args)) }) });
    createAccessConfig(dir).addHost('mac.tail1.ts.net');
    createAccessConfig(dir).addHost('public.example.com');
    expect(await a.tailscaleMode!.facts()).toEqual({ running: true, userspace: true, allowedTailnetHosts: ['mac.tail1.ts.net'] });
    expect(await auth.tailscaleMode!.facts()).toMatchObject({ userspace: false });
    // With the Cloudflare Access check on, an allowed host needs Cloudflare's assertion, which serve never sends.
    createAccessConfig(dir).setCloudflareAccess({ teamDomain: 'acme.cloudflareaccess.com', aud: 'a'.repeat(32) });
    expect((await a.tailscaleMode!.facts()).allowedTailnetHosts).toEqual([]);
  });
});

describe('security review 3, B1 through the real wiring', () => {
  const probe = (r: request.Test) => r.set('Host', 'mac.tail1.ts.net:3456').set('Tailscale-User-Login', 'me@example.com').set('Origin', 'http://mac.tail1.ts.net:3456');
  test('the rebinding probe (loopback, Host with the daemon port, owner login, no X-Forwarded-For) gets 401 in serve and in direct', async () => {
    for (const m of ['serve', 'direct'] as const) {
      setMode(m);
      expect((await probe(request(app).get('/api/x'))).status).toBe(401);
      expect((await probe(request(app).post('/api/strict'))).status).toBe(401);
    }
  });
  test('the real serve shape on 443 and on 8443 gets in with the switch on serve; on 9000 (another app) it does not', async () => {
    setMode('serve');
    const real = (host: string) => request(app).get('/api/x').set('Host', host).set('X-Forwarded-For', '100.64.0.2').set('X-Forwarded-Proto', 'https')
      .set('Tailscale-User-Login', 'me@example.com').set('Origin', `https://${host}`);
    expect((await real('mac.tail1.ts.net')).status).toBe(200);
    expect((await real('mac.tail1.ts.net:8443')).status).toBe(200);
    expect((await real('mac.tail1.ts.net:9000')).status).toBe(401);
    setMode('off');
    expect((await real('mac.tail1.ts.net')).status).toBe(401);
  });
});

describe('security review 3, H: the caller kind in the log line', () => {
  test('a loopback caller with Host localhost and X-Forwarded-Proto is a local proxy, not an allowed host', async () => {
    setMode('serve');
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
    try {
      const r = await request(app).put('/api/access/tailscale').set('Content-Type', 'application/json')
        .set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456').set('X-Forwarded-Proto', 'http').send(JSON.stringify({ mode: 'off' }));
      expect(r.status).toBe(200);
    } finally { console.log = orig; }
    expect(lines.filter((l) => l.startsWith('[access] Tailscale switch'))).toEqual(['[access] Tailscale switch: serve -> off (by local proxy)']);
  });
});

describe('security review 3, C1: a hand edit of access.json', () => {
  test('a hand edit to off closes the open path socket at the next gated request', async () => {
    const { WebSocket } = await import('ws');
    setMode('direct');
    const srv = await upgradeServer(auth);
    try {
      const ws = await new Promise<import('ws').WebSocket>((resolve, reject) => {
        const w = new WebSocket(`ws://127.0.0.1:${srv.port}/api/events`, { headers: { Host: 'mac.tail1.ts.net:3456', Origin: 'http://mac.tail1.ts.net:3456' } });
        w.once('open', () => resolve(w));
        w.once('error', reject);
      });
      const closed = new Promise<boolean>((r) => ws.once('close', () => r(true)));
      createAccessConfig(dir).setTailscaleMode('off'); // by hand: not through the service
      await new Promise((r) => setTimeout(r, 300));
      expect(ws.readyState).toBe(WebSocket.OPEN); // no timer: nothing has read the file yet
      await request(app).get('/api/x').set('Host', 'localhost:3456'); // any request through the gate
      expect(await Promise.race([closed, new Promise((r) => setTimeout(() => r(false), 2000))])).toBe(true);
    } finally { await srv.close(); }
  });
});
