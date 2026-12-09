import { generateKeyPairSync, verify } from 'node:crypto';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startFakeApns, type FakeApns } from '../../scripts/fake-apns.mjs';
import { apnsOriginFromEnv, collapseIdOf, createApnsSender, providerToken } from './apns.js';

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const TOKEN = 'a1'.repeat(32);

const MSG = { token: TOKEN, environment: 'sandbox' as const, payload: '{"aps":{}}' };
const auth = (f: FakeApns, n: number) => f.requests[n].headers.authorization;

describe('APNs sender', () => {
  let fake: FakeApns;
  let sender: ReturnType<typeof createApnsSender>;
  let now = 0;

  beforeEach(async () => {
    now = 0;
    fake = await startFakeApns();
    sender = createApnsSender({ origin: () => fake.origin, now: () => now });
  });
  afterEach(async () => {
    sender.close();
    await fake.close();
  });

  it('providerToken is an ES256 JWT that the public key verifies', () => {
    const [h, c, s] = providerToken(GOOD, 1_700_000_000_999).split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'ABC1234DEF' });
    expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toEqual({ iss: 'TEAM123456', iat: 1_700_000_000 });
    expect(Buffer.from(s, 'base64url')).toHaveLength(64);
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
  });

  it('sends one POST with the contract headers and the payload', async () => {
    expect(await sender.send(GOOD, { ...MSG, collapseId: 'usage-claude-5h' })).toEqual({ ok: true });
    const r = fake.requests[0];
    expect(r.path).toBe(`/3/device/${TOKEN}`);
    expect(r.headers).toMatchObject({ ':method': 'POST', 'apns-topic': 'com.example.dispatch', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'usage-claude-5h' });
    expect(auth(fake, 0)).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(r.body).toBe('{"aps":{}}');
  });

  it('sends no apns-collapse-id header when the message has none', async () => {
    await sender.send(GOOD, MSG);
    expect('apns-collapse-id' in fake.requests[0].headers).toBe(false);
  });

  it('reuses the provider token for 50 minutes, then makes a new one', async () => {
    now = 0; await sender.send(GOOD, MSG);
    now = 49 * 60_000; await sender.send(GOOD, MSG);
    now = 50 * 60_000 + 1; await sender.send(GOOD, MSG);
    expect(auth(fake, 1)).toBe(auth(fake, 0));
    expect(auth(fake, 2)).not.toBe(auth(fake, 0));
  });

  it("answers Apple's status and reason", async () => {
    fake.respond(() => ({ status: 410, reason: 'Unregistered' }));
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: false, status: 410, reason: 'Unregistered' });
  });

  it('answers unknown when Apple sends no reason', async () => {
    fake.respond(() => ({ status: 500 }));
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: false, status: 500, reason: 'unknown' });
  });

  it('retries one time with a new token after 403 ExpiredProviderToken', async () => {
    fake.respond(() => (fake.requests.length === 1 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200 }));
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    expect(fake.requests).toHaveLength(2);
    expect(auth(fake, 1)).not.toBe(auth(fake, 0));
  });

  it('a slow host gives a timeout result and never throws', async () => {
    fake.respond(() => ({ status: 200, delayMs: 500 }));
    const slow = createApnsSender({ origin: () => fake.origin, timeoutMs: 50 });
    try {
      expect(await slow.send(GOOD, MSG)).toEqual({ ok: false, status: 0, reason: 'timeout' });
    } finally { slow.close(); }
  });

  it('a closed host gives unreachable, and the next send connects again', async () => {
    await sender.send(GOOD, MSG);   // a session is open
    await fake.close();
    const r = await sender.send(GOOD, MSG);
    expect(r).toEqual({ ok: false, status: 0, reason: 'unreachable' });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    fake = await startFakeApns({ port: fake.port });
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
  });

  it('a key that cannot sign gives a result with a fixed reason, not the key', async () => {
    const r = await sender.send({ ...GOOD, key: 'SECRET-NOT-A-KEY' }, MSG);
    expect(r).toEqual({ ok: false, status: 0, reason: 'bad_key' });
    expect(fake.requests).toHaveLength(0);
  });

  it('collapseIdOf keeps a tag of 64 bytes or less and hashes a longer one', () => {
    expect(collapseIdOf('usage-claude-5h')).toBe('usage-claude-5h');
    expect(collapseIdOf('x'.repeat(64))).toBe('x'.repeat(64));
    expect(collapseIdOf('é'.repeat(33))).toMatch(/^[0-9a-f]{64}$/);   // 66 bytes
  });

  it('apnsOriginFromEnv takes a loopback http origin only', () => {
    expect(apnsOriginFromEnv('http://127.0.0.1:4871')).toBe('http://127.0.0.1:4871');
    expect(apnsOriginFromEnv('http://localhost:4871')).toBe('http://localhost:4871');
    for (const v of [undefined, '', 'https://evil.example', 'http://10.0.0.5:4871', 'http://127.0.0.1.evil.example:80', 'http://127.0.0.1', 'http://user@127.0.0.1:4871']) expect(apnsOriginFromEnv(v)).toBeNull();
  });
});

/**
 * A TCP proxy in front of the fake APNs server. `kill(mode)` breaks every connection that is open now:
 * `drop` makes its bytes vanish (the Mac slept, a router dropped the flow), `reset` resets it on the next byte.
 * A connection made after `kill` works.
 */
async function startProxy(upstreamPort: number) {
  const conns: { c: net.Socket; u: net.Socket; dead: false | 'drop' | 'reset' }[] = [];
  const server = net.createServer((c) => {
    const u = net.connect(upstreamPort, '127.0.0.1');
    const e: (typeof conns)[number] = { c, u, dead: false };
    conns.push(e);
    c.on('data', (d) => {
      if (e.dead === 'reset') { c.resetAndDestroy(); u.destroy(); return; }
      if (e.dead === 'drop') return;
      u.write(d);
    });
    u.on('data', (d) => { if (!e.dead) c.write(d); });
    c.on('error', () => {}); u.on('error', () => {});
    c.on('close', () => u.destroy());
    u.on('close', () => { if (!e.dead) c.destroy(); });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    conns,
    kill(mode: 'drop' | 'reset') { for (const e of conns) e.dead = mode; },
    close() { for (const e of conns) { e.c.destroy(); e.u.destroy(); } return new Promise<void>((r) => server.close(() => r())); },
  };
}

describe('APNs sender on a connection that died while idle', () => {
  let fake: FakeApns;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let sender: ReturnType<typeof createApnsSender>;

  beforeEach(async () => {
    fake = await startFakeApns();
    proxy = await startProxy(fake.port);
    sender = createApnsSender({ origin: () => proxy.origin, timeoutMs: 300 });
  });
  afterEach(async () => {
    sender.close();
    await proxy.close();
    await fake.close();
  });

  it('a connection whose bytes vanish: the next send arrives on a new connection, in bounded time', async () => {
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    proxy.kill('drop');
    const t0 = Date.now();
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    expect(Date.now() - t0).toBeLessThan(2 * 300 + 500);
    expect(fake.requests).toHaveLength(2);
    expect(proxy.conns).toHaveLength(2);
    // The dead session was dropped: a third send uses the new connection and opens no other.
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    expect(proxy.conns).toHaveLength(2);
  });

  it('a connection that the peer resets: the next send arrives', async () => {
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    proxy.kill('reset');
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
    expect(fake.requests).toHaveLength(2);
  });

  it('a send on a new session that fails does not try again', async () => {
    await proxy.close();
    await fake.close();
    const r = await sender.send(GOOD, MSG);
    expect(r).toEqual({ ok: false, status: 0, reason: 'unreachable' });
    expect(proxy.conns).toHaveLength(0);
    fake = await startFakeApns();
    proxy = await startProxy(fake.port);
  });

  it('a timeout on a new session gives timeout after one try only', async () => {
    fake.respond(() => ({ status: 200, delayMs: 2_000 }));
    const t0 = Date.now();
    expect(await sender.send(GOOD, MSG)).toEqual({ ok: false, status: 0, reason: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(300 + 400);
    expect(proxy.conns).toHaveLength(1);
  });
});
