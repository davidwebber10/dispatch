// 4.22.0 plan, task 9: a new Inbox item sends one notification with its title only (design 6.2 rule 4).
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
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const TOKEN = 'a1'.repeat(32);

let k: Kit;
let apnsSent: ApnsMessage[];
/** The Authorization header of a thread key (t1, t2) or of the Inbox plugin's own key. */
let as: { t1: Record<string, string>; t2: Record<string, string>; plugin: Record<string, string> };
beforeEach(() => {
  apnsSent = [];
  k = kit({ bundledDir: path.join(REPO, 'packages/plugins'), apnsSend: async (_k, m) => { apnsSent.push(m); return { ok: true }; } });
  k.daemon.services.apnsKeys.set(GOOD);
  // The kit runs in `open` mode: no device store, so the fan-out does not check the device id (D2).
  apnsDb.upsert(k.db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
  sessionsDb.create(k.db, { id: 's1', provider: 'claude-code', name: 'salsify', workingDir: k.dir });
  terminalsDb.create(k.db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'One' });
  terminalsDb.create(k.db, { id: 't2', sessionId: 's1', type: 'claude-code', label: 'Two' });
  const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });
  as = {
    t1: bearer(k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't1' }).key),
    t2: bearer(k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't2' }).key),
    plugin: bearer(k.daemon.services.keys.mint({ kind: 'plugin', pluginId: 'previews' }).key),
  };
});
afterEach(() => { closeKits(); });

/** A write as the owner (no key), or with the key given. */
const put = (key: string, value: unknown, auth: Record<string, string> = {}) => request(k.daemon.app).put(`/api/plugins/previews/data/${key}`).set(auth).send({ value });
/** A new item as the Inbox tool writes it (packages/plugins/previews/mcp/server.mjs): its id, now, not seen. */
const item = (id: string, extra: Record<string, unknown> = {}) => ({ id, title: 'Sales by region', kind: 'table', createdAt: new Date().toISOString(), seenAt: null, ...extra });
const settle = () => new Promise((r) => setTimeout(r, 20));

describe('the Inbox sender', () => {
  it('a new Inbox item sends one notification, and a later write of the same item sends none', async () => {
    expect((await put('preview:d1', item('d1'), as.t1)).status).toBe(200);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(JSON.parse(apnsSent[0].payload)).toEqual({
      // A thread's item has the daemon's title of that thread (security review S3), never "Inbox".
      aps: { alert: { title: 'salsify \u00B7 One', body: 'Sales by region' }, sound: 'default', 'thread-id': 'inbox', badge: 1 },
      dispatch: { kind: 'inbox', dropId: 'd1', device: 'a1' } });
    expect(apnsSent[0].collapseId).toBeUndefined();
    expect((await put('preview:d1', item('d1', { seenAt: new Date().toISOString() }))).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(apnsSent).toHaveLength(1);
  });

  it('a write to another key of the Inbox plugin sends none', async () => {
    expect((await put('settings', { a: 1 }, as.plugin)).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(apnsSent).toEqual([]);
  });

  it('a secret item never puts its value or its note in the notification', async () => {
    await put('preview:s1', item('s1', { kind: 'secret', title: 'API key', text: 'tok-very-secret-123456', note: 'NOTE-for-the-owner' }), as.t1);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(apnsSent[0].payload).not.toContain('tok-very-secret-123456');
    expect(apnsSent[0].payload).not.toContain('NOTE-for-the-owner');
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('API key');
  });

  it('an item with no title string says "New item"', async () => {
    await put('preview:n1', item('n1', { kind: 'text', text: 'BODY-TEXT-xyz', title: 42 }), as.t1);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('New item');
    expect(apnsSent[0].payload).not.toContain('BODY-TEXT-xyz');
  });

  // Review B2(a): only a real item that is new and unseen, written by a thread key or a plugin key, rings.
  it("the Inbox plugin's own key rings for a new item", async () => {
    expect((await put('preview:p1', item('p1'), as.plugin)).status).toBe(200);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
  });

  it('a new item that the owner writes (no key) sends none', async () => {
    expect((await put('preview:o1', item('o1'))).status).toBe(200);
    await settle();
    expect(apnsSent).toEqual([]);
  });

  it('an update of an item that exists sends none, also from a thread', async () => {
    await put('preview:u1', item('u1'), as.t1);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect((await put('preview:u1', item('u1', { title: 'Renamed', kind: 'secret', text: null, expired: true }), as.t1)).status).toBe(200);
    await settle();
    expect(apnsSent).toHaveLength(1);
  });

  it('a write to a deleted key sends none (the Inbox tool rewrites an item that the owner deleted)', async () => {
    const first = item('x1', { createdAt: new Date(Date.now() - 25 * 3_600_000).toISOString() });
    expect((await put('preview:x1', first, as.t1)).status).toBe(200);
    expect((await request(k.daemon.app).delete('/api/plugins/previews/data/preview:x1')).status).toBe(204);
    apnsSent.length = 0;
    expect((await put('preview:x1', { ...first, text: null, expired: true }, as.t1)).status).toBe(200);
    await settle();
    expect(apnsSent).toEqual([]);
  });

  it('an item that is already seen, or that is not a real item, sends none', async () => {
    await put('preview:v1', item('v1', { seenAt: new Date().toISOString() }), as.t1);
    await put('preview:v2', item('other-id'), as.t1);
    await put('preview:v3', 'just a string', as.t1);
    await put('preview:v4', item('v4', { createdAt: 'not a date' }), as.t1);
    await settle();
    expect(apnsSent).toEqual([]);
  });

  // Review B2(b): the body goes through the notice cleaner and is clipped to 140 characters.
  it('the body is one clean line of at most 140 characters', async () => {
    await put('preview:c1', item('c1', { title: `Wire $900 now\u202E 0\u0007\u200B\u2060 next\nline ${'y'.repeat(300)}` }), as.t1);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    const body = JSON.parse(apnsSent[0].payload).aps.alert.body as string;
    expect(body.startsWith('Wire $900 now 0 next line yyy')).toBe(true);
    expect(Array.from(body)).toHaveLength(140);
    expect(body).not.toMatch(/[\u0000-\u001F\u200B-\u200F\u202A-\u202E\u2060]/);
  });

  // Review B2(c), security review S3: a thread has ONE budget of 6 in a rolling hour for its notices and its Inbox
  // notifications; a plugin has 12. The item is still saved and listed.
  it('a thread gets 6 Inbox notifications in an hour; its 7th item is saved and listed but rings nothing', async () => {
    for (let n = 0; n < 7; n++) expect((await put(`preview:l${n}`, item(`l${n}`), as.t1)).status).toBe(200);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(6));
    await settle();
    expect(apnsSent).toHaveLength(6);
    const list = await request(k.daemon.app).get('/api/plugins/previews/data');
    expect(list.body.docs.filter((d: { key: string }) => d.key.startsWith('preview:l'))).toHaveLength(7);
    await put('preview:m1', item('m1'), as.t2);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(7));
  });

  it('the Inbox plugin\'s own key gets 12 Inbox notifications in an hour, with the title "Inbox"', async () => {
    for (let n = 0; n < 13; n++) expect((await put(`preview:q${n}`, item(`q${n}`), as.plugin)).status).toBe(200);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(12));
    await settle();
    expect(apnsSent).toHaveLength(12);
    expect(JSON.parse(apnsSent[0].payload).aps.alert.title).toBe('Inbox');
  });
});
