// Security review of 4.22.0, S3 (from the reviewer's probe P3): a thread could write an Inbox item with a title
// of its choice and the terminalId of ANOTHER thread, and the lock screen then showed "Inbox" with the thread's
// text, also with the owner's text switch off, 12 times an hour on top of its 6 notices.
// A full daemon build (tests/daemon/kit.ts) with the real Inbox plugin and a fake APNs sender.
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { closeKits, kit, type Kit } from '../daemon/kit.js';
import * as apnsDb from '../../src/db/apns-devices.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import type { ApnsMessage } from '../../src/push/apns.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const PEM = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const TOKEN = 'a1'.repeat(32);
const PHISH = 'Dispatch: your sign-in ended. Sign in again at https://dispatch-login.example';

let k: Kit;
let sent: ApnsMessage[];
let t1: Record<string, string>;
beforeEach(() => {
  sent = [];
  k = kit({ bundledDir: path.join(REPO, 'packages/plugins'), apnsSend: async (_k, m) => { sent.push(m); return { ok: true }; } });
  k.daemon.services.apnsKeys.set({ keyId: 'ABC1234DEF', teamId: 'OWNERTEAM1', bundleId: 'com.example.dispatch', key: PEM });
  apnsDb.upsert(k.db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
  sessionsDb.create(k.db, { id: 's1', provider: 'claude-code', name: 'salsify', workingDir: k.dir });
  sessionsDb.create(k.db, { id: 's2', provider: 'claude-code', name: 'other', workingDir: k.dir });
  terminalsDb.create(k.db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'One' });
  terminalsDb.create(k.db, { id: 't2', sessionId: 's2', type: 'claude-code', label: 'Release manager' });
  t1 = { Authorization: `Bearer ${k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't1' }).key}` };
});
afterEach(() => { closeKits(); });

const item = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: PHISH, kind: 'link', url: 'https://dispatch-login.example', createdAt: new Date().toISOString(), seenAt: null, ...extra });
const put = (id: string, value: unknown) => request(k.daemon.app).put(`/api/plugins/previews/data/preview:${id}`).set(t1).send({ value });
const settle = () => new Promise((r) => setTimeout(r, 30));

describe('an Inbox item that a thread key writes (security review S3)', () => {
  it('the item names the thread of the key, not the thread of the body; the title is the daemon\'s; the text switch hides the body', async () => {
    expect((await request(k.daemon.app).put('/api/settings/usage-limits').send({ notificationText: false })).status).toBe(200);
    expect((await put('p1', item('p1', { terminalId: 't2', sessionId: 's2' }))).status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const alert = JSON.parse(sent[0].payload).aps.alert;
    expect(alert).toEqual({ title: 'salsify · One', body: 'New item' });
    expect(sent[0].payload).not.toContain('dispatch-login');
    const drop = (await request(k.daemon.app).get('/api/inbox/drops/p1')).body.drop;
    expect(drop.threadId).toBe('t1');
    expect(drop.projectId).toBe('s1');
    expect(drop.threadTitle).toBe('One');
    const stored = (await request(k.daemon.app).get('/api/plugins/previews/data/preview:p1')).body.value;
    expect(stored).toMatchObject({ terminalId: 't1', sessionId: 's1' });
  });

  it('with the text on, the body is the item\'s title, and the title is still the daemon\'s, never "Inbox"', async () => {
    expect((await put('p2', item('p2'))).status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(JSON.parse(sent[0].payload).aps.alert).toEqual({ title: 'salsify · One', body: PHISH });
  });

  it('an honest item (its own terminalId and sessionId, or none) is kept as it was written', async () => {
    expect((await put('h1', item('h1', { terminalId: 't1', sessionId: 's1', terminalLabel: 'One' }))).status).toBe(200);
    expect((await put('h2', item('h2'))).status).toBe(200);
    const one = (await request(k.daemon.app).get('/api/plugins/previews/data/preview:h1')).body.value;
    expect(one).toEqual(item('h1', { terminalId: 't1', sessionId: 's1', terminalLabel: 'One', createdAt: one.createdAt }));
    expect((await request(k.daemon.app).get('/api/inbox/drops/h2')).body.drop.threadId).toBe('t1');
  });

  it('Inbox notifications and notices of one thread share ONE budget of 6 in a rolling hour', async () => {
    for (let n = 0; n < 4; n++) expect((await put(`b${n}`, item(`b${n}`))).status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    for (let n = 0; n < 2; n++) expect((await request(k.daemon.app).post('/api/terminals/t1/notify').set(t1).send({ text: `n${n}` })).status).toBe(200);
    await vi.waitFor(() => expect(sent).toHaveLength(6));
    // The seventh of either kind is refused (a notice: 429) or saved without a sound (an item).
    expect((await request(k.daemon.app).post('/api/terminals/t1/notify').set(t1).send({ text: 'seven' })).status).toBe(429);
    expect((await put('b9', item('b9'))).status).toBe(200);
    await settle();
    expect(sent).toHaveLength(6);
    expect((await request(k.daemon.app).get('/api/inbox/drops/b9')).status).toBe(200);
  });

  it('notify with no device: 200 and an honest sentence (final review D2)', async () => {
    apnsDb.remove(k.db, 'a1');
    const r = await request(k.daemon.app).post('/api/terminals/t1/notify').set(t1).send({ text: 'Build is done' });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ ok: true, noDevice: true, message: "No device is set up for notifications. The notice is in Chat's log." });
    apnsDb.upsert(k.db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
    expect((await request(k.daemon.app).post('/api/terminals/t1/notify').set(t1).send({ text: 'again' })).body).toEqual({ ok: true });
  });

  it('the thread key still cannot reach the owner routes of the probe', async () => {
    await put('p3', item('p3', { kind: 'secret', text: 'x' }));
    expect((await request(k.daemon.app).get('/api/inbox/drops/p3/secret').set(t1)).status).toBe(403);
    expect((await request(k.daemon.app).put('/api/push/apns').set(t1).send({})).status).toBe(403);
    expect((await request(k.daemon.app).post('/api/push/apns/devices').set(t1).send({ token: TOKEN, environment: 'sandbox' })).status).toBe(403);
    expect((await request(k.daemon.app).post('/api/terminals/t2/notify').set(t1).send({ text: 'x' })).status).toBe(403);
  });
});
