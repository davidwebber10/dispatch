// POST /api/access/prove (4.22.0 security review, S1): before the iPhone app sends its cookie over plain
// http, it checks that the address is the owner's Mac. The daemon answers HMAC-SHA256(SHA-256(cookie value),
// "dispatch-prove-v1|<nonce>|<deviceId>") for a live device, and the same shape with a random key otherwise.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { createAccessGate, PROVE_CALLER_MAX, PROVE_GLOBAL_MAX } from './access-gate.js';
import { createAccessConfig } from './known-hosts.js';
import { createTokenSource, deviceCookieValue, rotateAccessToken } from './access-token.js';
import { createDeviceStore, type DeviceStore } from './devices.js';
import { initSchema } from '../db/schema.js';

let dir: string;
let peer: string;
const HOST = '192.168.1.5:3456';
const NONCE = '0123456789abcdef'.repeat(4);
// The worked example of docs/headless-api.md; the iPhone app's tests use the same vector.
const VECTOR = {
  token: 'vector-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  deviceId: 'iphone-vector-01',
  cookieValue: 'v2.iphone-vector-01.YgzFTxpAreVjrIqZ-yHLbHEwZwlCXqyTHErrG34eVM0',
  nonce: NONCE,
  proof: '8e02da6afa759815eda7d1137d1aa900b989052d1dec3a6a3c582232292302df',
};

/** What the phone computes from its cookie value alone. */
const expected = (cookie: string, nonce: string, deviceId: string) =>
  crypto.createHmac('sha256', crypto.createHash('sha256').update(cookie, 'utf8').digest())
    .update(`dispatch-prove-v1|${nonce}|${deviceId}`, 'utf8').digest('hex');

function build(getToken: () => string = createTokenSource(dir), now?: () => number) {
  const db = new Database(':memory:');
  initSchema(db);
  const devices: DeviceStore = createDeviceStore(db, { getToken });
  const gate = createAccessGate({
    getToken, isGatewayPeer: () => false, config: createAccessConfig(dir),
    tailscale: { self: async () => null, isOwnerPeer: async () => false },
    basePath: '', devices, ...(now ? { now } : {}),
  });
  const app = express();
  app.use((req, _res, next) => { Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true }); next(); });
  app.post('/api/access/prove', ...gate.proveRoute);
  app.use(gate.middleware);
  return { app, db, devices, getToken };
}
const device = (b: ReturnType<typeof build>, id?: string): string => {
  const made = b.devices.create({ userAgent: 'Dispatch-iOS/1.0 (iPhone)', via: 'token', peer: { addr: peer, kind: 'lan' } as never }).id;
  if (!id) return made;
  b.db.prepare('UPDATE devices SET id = ? WHERE id = ?').run(id, made);
  return id;
};
const prove = (app: express.Express, body: unknown) => request(app).post('/api/access/prove').set('Host', HOST).send(body as object);

beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prove-')); peer = '192.168.1.9'; });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('POST /api/access/prove', () => {
  test('the worked example: a fixed token, device id and nonce give the documented proof', async () => {
    const b = build(() => VECTOR.token);
    device(b, VECTOR.deviceId);
    expect(deviceCookieValue(VECTOR.token, VECTOR.deviceId)).toBe(VECTOR.cookieValue);
    const r = await prove(b.app, { deviceId: VECTOR.deviceId, nonce: VECTOR.nonce });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ proof: VECTOR.proof });
  });

  test('a known device: the proof verifies with the cookie value alone, needs no credential, and sets no cookie', async () => {
    const b = build();
    const id = device(b);
    const r = await prove(b.app, { deviceId: id, nonce: NONCE });
    expect(r.status).toBe(200);
    expect(r.body.proof).toMatch(/^[0-9a-f]{64}$/);
    expect(r.body.proof).toBe(expected(deviceCookieValue(b.getToken(), id), NONCE, id));
    expect(r.headers['set-cookie']).toBeUndefined();
    expect(r.headers['cache-control']).toBe('no-store');
    // Another nonce gives another proof.
    const other = 'f'.repeat(64);
    expect((await prove(b.app, { deviceId: id, nonce: other })).body.proof).toBe(expected(deviceCookieValue(b.getToken(), id), other, id));
  });

  test('an unknown id and a revoked id: a proof that does not verify, in an answer that looks the same', async () => {
    const b = build();
    const known = device(b);
    const revoked = device(b);
    expect(b.devices.revoke(revoked)).toBe(true);
    const unknown = 'never-existed-01';
    const rk = await prove(b.app, { deviceId: known, nonce: NONCE });
    const ru = await prove(b.app, { deviceId: unknown, nonce: NONCE });
    const rr = await prove(b.app, { deviceId: revoked, nonce: NONCE });
    for (const r of [ru, rr]) {
      expect(r.status).toBe(200);
      expect(Object.keys(r.body)).toEqual(['proof']);
      expect(r.body.proof).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(ru.body.proof).not.toBe(expected(deviceCookieValue(b.getToken(), unknown), NONCE, unknown));
    expect(rr.body.proof).not.toBe(expected(deviceCookieValue(b.getToken(), revoked), NONCE, revoked));
    // Stable in one process run: the same request gives the same proof.
    expect((await prove(b.app, { deviceId: unknown, nonce: NONCE })).body.proof).toBe(ru.body.proof);
    // The same headers (names and values, but the date) for a known, an unknown and a revoked id.
    const shape = (r: request.Response) => Object.entries(r.headers).filter(([k]) => k !== 'date' && k !== 'etag').sort();
    expect(shape(ru)).toEqual(shape(rk));
    expect(shape(rr)).toEqual(shape(rk));
  });

  test('bad input is 400', async () => {
    const b = build();
    const id = device(b);
    for (const [n, body] of [
      {}, { deviceId: id }, { nonce: NONCE }, { deviceId: id, nonce: NONCE.toUpperCase() }, { deviceId: id, nonce: NONCE.slice(1) },
      { deviceId: id, nonce: `${NONCE}0` }, { deviceId: 'short', nonce: NONCE }, { deviceId: 'a/b-c.d-e', nonce: NONCE },
      { deviceId: 'x'.repeat(65), nonce: NONCE }, { deviceId: 5, nonce: NONCE }, { deviceId: id, nonce: 7 },
    ].entries()) {
      peer = `192.168.2.${n + 1}`; // each try from its own caller: this test is not about the limiter
      const r = await prove(b.app, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(typeof r.body.error).toBe('string');
    }
    const broken = await request(b.app).post('/api/access/prove').set('Host', HOST).set('Content-Type', 'application/json').send('{bad');
    expect(broken.status).toBe(400);
    expect(broken.text).not.toContain('node_modules');
  });

  test('its own limiter: PROVE_CALLER_MAX (30) tries a minute for each caller, then 429; another caller still gets in', async () => {
    const b = build();
    const id = device(b);
    for (let i = 0; i < PROVE_CALLER_MAX; i++) expect((await prove(b.app, { deviceId: id, nonce: NONCE })).status).toBe(200);
    const limited = await prove(b.app, { deviceId: id, nonce: NONCE });
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({ error: 'too_many_tries' });
    peer = '192.168.1.10';
    expect((await prove(b.app, { deviceId: id, nonce: NONCE })).status).toBe(200);
  });

  test('security review 2, C2: a loopback caller that changes X-Forwarded-For meets one daemon-wide limit (PROVE_GLOBAL_MAX a minute)', async () => {
    let t = 5_000_000;
    const b = build(undefined, () => t);
    const id = device(b);
    peer = '127.0.0.1';
    const codes: number[] = [];
    for (let i = 0; i < PROVE_GLOBAL_MAX + 10; i++) {
      codes.push((await prove(b.app, { deviceId: id, nonce: NONCE }).set('X-Forwarded-For', `10.0.${i >> 8}.${i & 255}`)).status);
    }
    expect(codes.filter((c) => c === 200)).toHaveLength(PROVE_GLOBAL_MAX);
    expect(codes.slice(PROVE_GLOBAL_MAX)).toEqual(Array(10).fill(429));
    // Another peer too: the limit is the daemon's, not the caller's.
    peer = '192.168.1.30';
    const other = await prove(b.app, { deviceId: id, nonce: NONCE });
    expect(other.status).toBe(429);
    expect(other.body).toEqual({ error: 'too_many_tries' });
    // A minute later the daemon answers again.
    t += 60_000;
    expect((await prove(b.app, { deviceId: id, nonce: NONCE })).status).toBe(200);
  });

  test('security review 2, C2: behind a tunnel one visitor\'s limit does not stop another visitor', async () => {
    const b = build();
    const id = device(b);
    peer = '127.0.0.1';
    for (let i = 0; i < PROVE_CALLER_MAX; i++) expect((await prove(b.app, { deviceId: id, nonce: NONCE }).set('X-Forwarded-For', '203.0.113.7')).status).toBe(200);
    expect((await prove(b.app, { deviceId: id, nonce: NONCE }).set('X-Forwarded-For', '203.0.113.7')).status).toBe(429);
    expect((await prove(b.app, { deviceId: id, nonce: NONCE }).set('X-Forwarded-For', '198.51.100.4')).status).toBe(200);
  });

  test('after a token rotation the old cookie\'s proof no longer verifies', async () => {
    const b = build();
    const id = device(b);
    const oldCookie = deviceCookieValue(b.getToken(), id);
    expect((await prove(b.app, { deviceId: id, nonce: NONCE })).body.proof).toBe(expected(oldCookie, NONCE, id));
    // A token source re-reads the file by its time stamp: make sure the new file has a new one.
    rotateAccessToken(dir);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'access-token'), later, later);
    const r = await prove(b.app, { deviceId: id, nonce: NONCE });
    expect(r.status).toBe(200);
    expect(r.body.proof).not.toBe(expected(oldCookie, NONCE, id));
  });
});
