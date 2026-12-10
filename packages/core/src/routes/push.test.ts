import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import type Database from 'better-sqlite3';
import { createDatabase } from '../db/connection.js';
import * as pushDb from '../db/push.js';
import { PushService } from '../push/service.js';
import { createPushRouter } from './push.js';
import { configureRefusalLog } from '../auth/route-policy.js';
import { createTokenSource } from '../auth/access-token.js';
import { closeKits, kit } from '../../tests/daemon/kit.js';

let dir: string;
let db: Database.Database;

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/push', createPushRouter(new PushService(db, { vapidDir: dir, send: async () => {} })));
  return a;
}
const sub = (endpoint: string) => ({ deviceId: 'dev1', subscription: { endpoint, keys: { p256dh: 'k', auth: 'a' } } });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-push-route-'));
  db = createDatabase(path.join(dir, 'test.db'));
});
afterEach(() => {
  delete process.env.DISPATCH_MAX_PUSH_SUBSCRIPTIONS;
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('POST /api/push/subscribe', () => {
  it('stores a subscription from a known push service', async () => {
    const res = await request(app()).post('/api/push/subscribe').send(sub('https://web.push.apple.com/abc'));
    expect(res.status).toBe(200);
    expect(pushDb.list(db).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/abc']);
  });

  it.each([
    'https://attacker.example/collect',
    'http://fcm.googleapis.com/fcm/send/abc',
    'https://fcm.googleapis.com.attacker.example/x',
    'https://127.0.0.1:3456/api/sessions',
  ])('refuses %s with a clean 400 and stores nothing', async (endpoint) => {
    const res = await request(app()).post('/api/push/subscribe').send(sub(endpoint));
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/supported push service/);
    expect(JSON.stringify(res.body)).not.toContain(endpoint);
    expect(pushDb.list(db)).toEqual([]);
  });

  it('refuses a replacement endpoint on an existing device and keeps the old one', async () => {
    await request(app()).post('/api/push/subscribe').send(sub('https://web.push.apple.com/abc'));
    const res = await request(app()).post('/api/push/subscribe').send(sub('https://attacker.example/x'));
    expect(res.status).toBe(400);
    expect(pushDb.list(db).map((s) => s.endpoint)).toEqual(['https://web.push.apple.com/abc']);
  });
});

const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

describe('GET /api/push/subscriptions and DELETE /api/push/subscriptions/:deviceId', () => {
  it('lists label, host, created and last sent, and never the push address or keys', async () => {
    const a = app();
    await request(a).post('/api/push/subscribe').set('User-Agent', UA_IPHONE).send(sub('https://web.push.apple.com/secret-path-123'));
    const res = await request(a).get('/api/push/subscriptions');
    expect(res.status).toBe(200);
    expect(res.body.subscriptions).toHaveLength(1);
    const row = res.body.subscriptions[0];
    expect(row).toMatchObject({ deviceId: 'dev1', label: 'iPhone · Safari', host: 'web.push.apple.com', lastSentAt: null });
    expect(typeof row.createdAt).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain('secret-path-123');
    expect(JSON.stringify(res.body)).not.toContain('p256dh');
  });

  it('shows the last sent time after a notification goes out', async () => {
    const svc = new PushService(db, { vapidDir: dir, send: async () => {} });
    const a = express();
    a.use(express.json());
    a.use('/api/push', createPushRouter(svc));
    await request(a).post('/api/push/subscribe').send(sub('https://web.push.apple.com/abc'));
    await svc.notifyThread({ terminalId: 't', sessionId: 's', title: 'x', body: 'y' });
    const res = await request(a).get('/api/push/subscriptions');
    expect(res.body.subscriptions[0].lastSentAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('revokes one subscription and leaves the others', async () => {
    const a = app();
    await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/a'), deviceId: 'one' });
    await request(a).post('/api/push/subscribe').send({ ...sub('https://fcm.googleapis.com/fcm/send/b'), deviceId: 'two' });
    const del = await request(a).delete('/api/push/subscriptions/one');
    expect(del.status).toBe(200);
    expect(pushDb.list(db).map((s) => s.deviceId)).toEqual(['two']);
  });

  it('answers 404 for a subscription that is not stored', async () => {
    const res = await request(app()).delete('/api/push/subscriptions/nope');
    expect(res.status).toBe(404);
  });
});

describe('the stored subscription cap (SEC-23)', () => {
  it('refuses a new device past DISPATCH_MAX_PUSH_SUBSCRIPTIONS with a clear 429, and still lets a known device refresh', async () => {
    process.env.DISPATCH_MAX_PUSH_SUBSCRIPTIONS = '2';
    const a = app();
    for (const id of ['d1', 'd2']) {
      expect((await request(a).post('/api/push/subscribe').send({ ...sub(`https://web.push.apple.com/${id}`), deviceId: id })).status).toBe(200);
    }
    const over = await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/d3'), deviceId: 'd3' });
    expect(over.status).toBe(429);
    expect(over.body.error).toMatch(/2 push subscriptions/);
    expect(over.body.error).toMatch(/DISPATCH_MAX_PUSH_SUBSCRIPTIONS/);
    expect(pushDb.list(db).map((s) => s.deviceId).sort()).toEqual(['d1', 'd2']);
    const refresh = await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/d1-new'), deviceId: 'd1' });
    expect(refresh.status).toBe(200);
  });

  it('frees a slot when the owner revokes one', async () => {
    process.env.DISPATCH_MAX_PUSH_SUBSCRIPTIONS = '1';
    const a = app();
    await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/d1'), deviceId: 'd1' });
    await request(a).delete('/api/push/subscriptions/d1');
    expect((await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/d2'), deviceId: 'd2' })).status).toBe(200);
  });

  it('0 turns the cap off', async () => {
    process.env.DISPATCH_MAX_PUSH_SUBSCRIPTIONS = '0';
    const a = app();
    for (let i = 0; i < 60; i++) {
      expect((await request(a).post('/api/push/subscribe').send({ ...sub(`https://web.push.apple.com/${i}`), deviceId: `d${i}` })).status).toBe(200);
    }
  });
});

describe('a browser that cleared its storage (new device id, same push address)', () => {
  it('keeps one row and gets each alert once', async () => {
    const sent: string[] = [];
    const svc = new PushService(db, { vapidDir: dir, send: async (sub) => { sent.push(sub.deviceId); } });
    const a = express();
    a.use(express.json());
    a.use('/api/push', createPushRouter(svc));
    await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/same'), deviceId: 'before' });
    await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/same'), deviceId: 'after' });
    expect(pushDb.list(db).map((s) => s.deviceId)).toEqual(['after']);
    await svc.notifyThread({ terminalId: 't', sessionId: 's', title: 'x', body: 'y' });
    expect(sent).toEqual(['after']);
  });

  it('is allowed at the cap, because it replaces a row and adds none', async () => {
    process.env.DISPATCH_MAX_PUSH_SUBSCRIPTIONS = '1';
    const a = app();
    await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/same'), deviceId: 'before' });
    const again = await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/same'), deviceId: 'after' });
    expect(again.status).toBe(200);
    const other = await request(a).post('/api/push/subscribe').send({ ...sub('https://web.push.apple.com/different'), deviceId: 'third' });
    expect(other.status).toBe(429);
  });
});


// ── 4.22.0 plan, task 5: presence with view 'chat' ──────────────────────────────────────────────
describe("POST /api/push/presence with view 'chat'", () => {
  it("POST /presence takes view 'chat' and refuses another view", async () => {
    const push = new PushService(db, { vapidDir: dir, send: async () => {} });
    const app = express();
    app.use(express.json());
    app.use('/api/push', createPushRouter(push));
    expect((await request(app).post('/api/push/presence').send({ deviceId: 'd1', foreground: true, view: 'chat' })).status).toBe(200);
    expect(push.chatInForeground()).toBe(true);
    const bad = await request(app).post('/api/push/presence').send({ deviceId: 'd1', foreground: true, view: 'inbox' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: "view must be 'chat'" });
    // A refused report changes nothing; a report with no view (or null) clears Chat.
    expect(push.chatInForeground()).toBe(true);
    expect((await request(app).post('/api/push/presence').send({ deviceId: 'd1', foreground: true, view: null })).status).toBe(200);
    expect(push.chatInForeground()).toBe(false);
  });
});

// ── Review B5: POST /api/push/presence is owner-strict ──────────────────────────────────────────
describe('POST /api/push/presence through the gate (auth: gate)', () => {
  configureRefusalLog({ log: () => {} });
  afterEach(() => { closeKits(); });
  const LAN_HOST = '192.168.1.5:3456';
  const report = { deviceId: 'd1', foreground: true, view: 'chat' };

  it('a local call with no credential is refused, and silences nothing', async () => {
    const k = kit({ auth: 'gate' });
    const r = await request(await k.server()).post('/api/push/presence').set('Host', 'localhost:3456').send(report);
    expect(r.status).toBe(401);
    expect(r.body.error).toBe('auth_required');
    expect(k.daemon.services.pushService.chatInForeground()).toBe(false);
  });

  it('the web page (no credential on this computer, a same-origin request) passes', async () => {
    const k = kit({ auth: 'gate' });
    const r = await request(await k.server()).post('/api/push/presence').set('Host', 'localhost:3456').set('Origin', 'http://localhost:3456').send(report);
    expect(r.status).toBe(200);
    expect(k.daemon.services.pushService.chatInForeground()).toBe(true);
  });

  it('a signed-in device (the app: a device cookie, no Origin) passes', async () => {
    const k = kit({ auth: 'gate' });
    k.peer.address = '192.168.1.9';
    const server = await k.server();
    const login = await request(server).post('/api/access/login').set('Host', LAN_HOST).send({ token: createTokenSource(k.dir)() });
    expect(login.status).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const r = await request(server).post('/api/push/presence').set('Host', LAN_HOST).set('Cookie', cookie).send(report);
    expect(r.status).toBe(200);
    expect(k.daemon.services.pushService.chatInForeground()).toBe(true);
  });

  it('a thread key is refused', async () => {
    const k = kit({ auth: 'gate' });
    const key = k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't1' }).key;
    const r = await request(await k.server()).post('/api/push/presence').set('Host', 'localhost:3456').set('Authorization', `Bearer ${key}`).send(report);
    expect([401, 403]).toContain(r.status);
    expect(k.daemon.services.pushService.chatInForeground()).toBe(false);
  });
});

// ── Security review S8: GET /api/push/apns is owner-strict; presence names the calling device ─────────
describe('security review S8 (auth: gate)', () => {
  configureRefusalLog({ log: () => {} });
  afterEach(() => { closeKits(); });
  const LAN_HOST = '192.168.1.5:3456';
  const LOCAL = { Host: 'localhost:3456' };

  it('(a) GET /api/push/apns: a thread, Chat or plugin key gets 403; a local call with no credential must look like the web page', async () => {
    const k = kit({ auth: 'gate' });
    const server = await k.server();
    for (const key of [
      k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't1' }).key,
      k.daemon.services.keys.mint({ kind: 'chat', startedBy: 'user' }).key,
      k.daemon.services.keys.mint({ kind: 'plugin', pluginId: 'previews' }).key,
    ]) {
      const r = await request(server).get('/api/push/apns').set(LOCAL).set('Origin', 'http://localhost:3456').set('Authorization', `Bearer ${key}`);
      expect(r.status).toBe(403);
      expect(r.body.error).toBe('owner_only');
    }
    // The same rule as PUT and DELETE: no credential and no sign of the web page is refused.
    const bare = await request(server).get('/api/push/apns').set(LOCAL);
    expect(bare.status).toBe(401);
    expect(bare.body.error).toBe('auth_required');
    expect((await request(server).get('/api/push/apns').set(LOCAL).set('Sec-Fetch-Site', 'same-origin')).status).toBe(200);
    expect((await request(server).get('/api/push/apns').set(LOCAL).set('Origin', 'http://localhost:3456')).body).toEqual({ configured: false });
  });

  it('(b) presence from a signed-in device names that device: a body id that differs is ignored', async () => {
    const k = kit({ auth: 'gate' });
    k.peer.address = '192.168.1.9';
    const server = await k.server();
    const login = await request(server).post('/api/access/login').set('Host', LAN_HOST).send({ token: createTokenSource(k.dir)() });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const own = /^dispatch_access=v2\.([A-Za-z0-9_-]+)\./.exec(cookie)![1];
    const push = k.daemon.services.pushService;
    // A report "for" another device (the phone of P1's 'ghost'), viewing thread t1.
    const r = await request(server).post('/api/push/presence').set('Host', LAN_HOST).set('Cookie', cookie).send({ deviceId: 'ghost', foreground: true, activeTerminalId: 't1' });
    expect(r.status).toBe(200);
    const viewing = (id: string) => (push as unknown as { isViewing(d: string, t: string): boolean }).isViewing(id, 't1');
    expect(viewing('ghost')).toBe(false);
    expect(viewing(own)).toBe(true);
  });

  it('(b) a signed-in browser still silences its own Web Push subscription for the thread it views', async () => {
    const k = kit({ auth: 'gate' });
    k.peer.address = '192.168.1.9';
    const server = await k.server();
    const login = await request(server).post('/api/access/login').set('Host', LAN_HOST).send({ token: createTokenSource(k.dir)() });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const push = k.daemon.services.pushService;
    // The browser's own push id (localStorage), not the cookie's id.
    push.subscribe('browser-1', { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'k', auth: 'a' } });
    expect((await request(server).post('/api/push/presence').set('Host', LAN_HOST).set('Cookie', cookie).send({ deviceId: 'browser-1', foreground: true, activeTerminalId: 't1' })).status).toBe(200);
    const viewing = (id: string) => (push as unknown as { isViewing(d: string, t: string): boolean }).isViewing(id, 't1');
    expect(viewing('browser-1')).toBe(true);
    // One entry for the device: a second report under another subscription replaces the first.
    push.subscribe('browser-2', { endpoint: 'https://web.push.apple.com/def', keys: { p256dh: 'k', auth: 'a' } });
    await request(server).post('/api/push/presence').set('Host', LAN_HOST).set('Cookie', cookie).send({ deviceId: 'browser-2', foreground: true, activeTerminalId: 't1' });
    expect(viewing('browser-2')).toBe(true);
    expect(viewing('browser-1')).toBe(false);
  });

  it('(b) a caller with no device cookie (the web page on this computer) keeps the id of its body', async () => {
    const k = kit({ auth: 'gate' });
    const server = await k.server();
    const r = await request(server).post('/api/push/presence').set(LOCAL).set('Origin', 'http://localhost:3456').send({ deviceId: 'tab-1', foreground: true, activeTerminalId: 't1' });
    expect(r.status).toBe(200);
    expect((k.daemon.services.pushService as unknown as { isViewing(d: string, t: string): boolean }).isViewing('tab-1', 't1')).toBe(true);
  });
});
