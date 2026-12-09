import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase } from '../db/connection.js';
import { PushService } from '../push/service.js';
import { createApnsKeyStore, type ApnsKeyStore } from '../push/apns-key.js';
import { createApnsRouter } from './push-apns.js';

const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };

let dir: string;
let db: Database.Database;
let keys: ApnsKeyStore;
let push: PushService;
let app: express.Express;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-push-apns-'));
  db = createDatabase(path.join(dir, 'test.db'));
  keys = createApnsKeyStore(dir);
  push = new PushService(db, { vapidDir: dir, send: async () => {} });
  app = express();
  app.use(express.json());
  app.use('/api/push/apns', createApnsRouter({ keys, push }));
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
