import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../db/connection.js';
import * as apnsDb from '../db/apns-devices.js';
import { PushService } from '../push/service.js';
import { createApnsKeyStore, type ApnsKeyStore } from '../push/apns-key.js';
import { createApnsRouter, normalizeApnsToken } from './push-apns.js';
import { createPushRouter } from './push.js';
import type { ApnsMessage, ApnsResult } from '../push/apns.js';

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const TOKEN = 'a1'.repeat(32), TOKEN2 = 'b2'.repeat(32);

let dir: string;
let db: Database.Database;
let keys: ApnsKeyStore;
let push: PushService;
let app: express.Express;
let current: string | null;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-push-apns-'));
  db = createDatabase(path.join(dir, 'test.db'));
  keys = createApnsKeyStore(dir);
  push = new PushService(db, { vapidDir: dir, send: async () => {} });
  current = null;
  app = express();
  app.use(express.json());
  app.use('/api/push/apns', createApnsRouter({ keys, push, deviceOf: () => current }));
  app.use('/api/push', createPushRouter(push));
});
afterEach(() => {
  try { db.close(); } catch { /* ignore */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the APNs key routes', () => {
  it('PUT answers the contract body, and no answer holds the key', async () => {
    const put = await request(app).put('/api/push/apns').send(GOOD);
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' });
    const get = await request(app).get('/api/push/apns');
    expect(get.body).toEqual(put.body);
    for (const r of [put, get]) expect(r.text).not.toContain('PRIVATE KEY');
  });

  it('GET with no key answers { configured: false }', async () => {
    expect((await request(app).get('/api/push/apns')).body).toEqual({ configured: false });
  });

  it('PUT with a bad key answers 400 bad_apns_key and does not echo the input', async () => {
    const r = await request(app).put('/api/push/apns').send({ ...GOOD, key: 'SECRET-TEXT' });
    expect(r.status).toBe(400);
    expect(r.body.error).toBe('bad_apns_key');
    expect(r.body.message).toBe('key is not an APNs .p8 key (an EC P-256 private key in PEM text).');
    expect(r.text).not.toContain('SECRET-TEXT');
  });

  it('DELETE answers 204, and GET then answers { configured: false }', async () => {
    expect((await request(app).put('/api/push/apns').send(GOOD)).status).toBe(200);
    const del = await request(app).delete('/api/push/apns');
    expect(del.status).toBe(204);
    expect((await request(app).get('/api/push/apns')).body).toEqual({ configured: false });
    expect(fs.existsSync(path.join(dir, 'apns.json'))).toBe(false);
  });
});

describe('the APNs device routes', () => {
  const post = (token: unknown, environment: unknown = 'sandbox') => request(app).post('/api/push/apns/devices').send({ token, environment });

  it('registers the token for the cookie device and answers that device id', async () => {
    current = 'dev-1';
    const r = await request(app).post('/api/push/apns/devices').send({ token: TOKEN.toUpperCase(), environment: 'sandbox', deviceId: 'dev-evil' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, deviceId: 'dev-1' });
    expect(apnsDb.list(db)).toMatchObject([{ deviceId: 'dev-1', token: TOKEN, environment: 'sandbox' }]);   // lower case; the body's deviceId has no effect
  });

  it('a caller with no device cookie gets 403 device_required on POST and on DELETE', async () => {
    current = null;
    const r = await request(app).post('/api/push/apns/devices').send({ token: TOKEN, environment: 'sandbox' });
    expect(r.status).toBe(403);
    expect(r.body).toEqual({ error: 'device_required' });
    const d = await request(app).delete('/api/push/apns/devices');
    expect(d.status).toBe(403);
    expect(d.body).toEqual({ error: 'device_required' });
  });

  it('one device holds one token, and one token belongs to one device', async () => {
    current = 'dev-1'; await post(TOKEN); await post(TOKEN2);
    expect(apnsDb.list(db).map((d) => [d.deviceId, d.token])).toEqual([['dev-1', TOKEN2]]);
    current = 'dev-2'; await post(TOKEN2);
    expect(apnsDb.list(db).map((d) => [d.deviceId, d.token])).toEqual([['dev-2', TOKEN2]]);
  });

  it('a second register keeps created_at and changes the environment', async () => {
    current = 'dev-1'; await post(TOKEN);
    const first = apnsDb.list(db)[0];
    await post(TOKEN, 'production');
    expect(apnsDb.list(db)).toMatchObject([{ deviceId: 'dev-1', environment: 'production', createdAt: first.createdAt }]);
  });

  it.each(['zz'.repeat(32), 'a1'.repeat(31), 'a1'.repeat(32) + 'a', 'a1'.repeat(101), '', 42, null])('refuses the token %j with 400 bad_token and does not echo it', async (token) => {
    current = 'dev-1';
    const r = await request(app).post('/api/push/apns/devices').send({ token, environment: 'sandbox' });
    expect(r.status).toBe(400);
    expect(r.body).toEqual({ error: 'bad_token' });
    expect(apnsDb.list(db)).toEqual([]);
  });

  it('refuses an environment that is not sandbox or production', async () => {
    current = 'dev-1';
    for (const body of [{ environment: 'dev' }, { environment: '' }, {}, { environment: 1 }, { environment: 'Production' }]) {
      const r = await request(app).post('/api/push/apns/devices').send({ token: TOKEN, ...body });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: 'bad_environment' });
    }
    expect(apnsDb.list(db)).toEqual([]);
  });

  it("DELETE removes only the caller's own row and answers 204", async () => {
    current = 'dev-1'; await post(TOKEN);
    current = 'dev-2'; await post(TOKEN2);
    current = 'dev-1';
    expect((await request(app).delete('/api/push/apns/devices')).status).toBe(204);
    expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['dev-2']);
  });

  it("the Notifications list shows an APNs device with Apple's host and never the token, and its remove works", async () => {
    current = 'dev-1'; await post(TOKEN, 'production');
    current = 'dev-2'; await post(TOKEN2, 'sandbox');
    const l = await request(app).get('/api/push/subscriptions');
    expect(l.body.subscriptions).toMatchObject([{ deviceId: 'dev-1', host: 'api.push.apple.com' }, { deviceId: 'dev-2', host: 'api.sandbox.push.apple.com' }]);
    expect(l.text).not.toContain(TOKEN);
    expect(l.text).not.toContain(TOKEN2);
    expect((await request(app).delete('/api/push/subscriptions/dev-1')).status).toBeLessThan(300);
    expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['dev-2']);
  });

  it('normalizeApnsToken takes even-length hex of 64 to 200 characters and gives lower case', () => {
    expect(normalizeApnsToken(TOKEN.toUpperCase())).toBe(TOKEN);
    expect(normalizeApnsToken('ab'.repeat(100))).toBe('ab'.repeat(100));
    for (const bad of ['ab'.repeat(101), 'a1'.repeat(31), ` ${TOKEN}`, 'g'.repeat(64), undefined, {}]) expect(normalizeApnsToken(bad)).toBeNull();
  });
});

describe('POST /api/push/apns/test', () => {
  let apnsSent: ApnsMessage[];
  let answers: Record<string, ApnsResult>;
  beforeEach(() => {
    apnsSent = []; answers = {};
    push = new PushService(db, {
      vapidDir: dir, send: async () => {},
      apns: { key: () => keys.get(), send: async (_k, m) => { apnsSent.push(m); return answers[m.token] ?? { ok: true }; } },
    });
    app = express();
    app.use(express.json());
    app.use('/api/push/apns', createApnsRouter({ keys, push, deviceOf: () => current }));
  });

  it('POST /test with no key answers 409 apns_not_configured', async () => {
    const r = await request(app).post('/api/push/apns/test');
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: 'apns_not_configured' });
  });

  it('POST /test sends to every APNs device, ignores presence, and answers sent and failed', async () => {
    keys.set(GOOD);
    apnsDb.upsert(db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
    apnsDb.upsert(db, { deviceId: 'a2', token: TOKEN2, environment: 'sandbox', label: null });
    push.setPresence('a1', true, null);
    answers[TOKEN2] = { ok: false, status: 400, reason: 'BadDeviceToken' };
    const r = await request(app).post('/api/push/apns/test');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ sent: 1, failed: [{ deviceId: 'a2', reason: 'BadDeviceToken' }] });
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { alert: { title: 'Dispatch', body: 'Test notification' } }, dispatch: { kind: 'account' } });
    expect(r.text).not.toContain(TOKEN2);
  });
});
