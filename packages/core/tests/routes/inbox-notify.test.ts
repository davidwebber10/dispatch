// 4.22.0 plan, task 9: a new Inbox item sends one notification with its title only (design 6.2 rule 4).
// A full daemon build (tests/daemon/kit.ts) with the real Inbox plugin and a fake APNs sender.
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { closeKits, kit, type Kit } from '../daemon/kit.js';
import * as apnsDb from '../../src/db/apns-devices.js';
import type { ApnsMessage } from '../../src/push/apns.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const TOKEN = 'a1'.repeat(32);

let k: Kit;
let apnsSent: ApnsMessage[];
beforeEach(() => {
  apnsSent = [];
  k = kit({ bundledDir: path.join(REPO, 'packages/plugins'), apnsSend: async (_k, m) => { apnsSent.push(m); return { ok: true }; } });
  k.daemon.services.apnsKeys.set(GOOD);
  // The kit runs in `open` mode: no device store, so the fan-out does not check the device id (D2).
  apnsDb.upsert(k.db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
});
afterEach(() => { closeKits(); });

const put = (key: string, value: unknown) => request(k.daemon.app).put(`/api/plugins/previews/data/${key}`).send({ value });

describe('the Inbox sender', () => {
  it('a new Inbox item sends one notification, and a later write of the same item sends none', async () => {
    expect((await put('preview:d1', { id: 'd1', title: 'Sales by region', kind: 'table', createdAt: '2026-12-08T00:00:00.000Z', seenAt: null })).status).toBe(200);
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(JSON.parse(apnsSent[0].payload)).toEqual({
      aps: { alert: { title: 'Inbox', body: 'Sales by region' }, sound: 'default', 'thread-id': 'inbox', badge: 1 },
      dispatch: { kind: 'inbox', dropId: 'd1' } });
    expect(apnsSent[0].collapseId).toBeUndefined();
    expect((await put('preview:d1', { id: 'd1', title: 'Sales by region', kind: 'table', createdAt: '2026-12-08T00:00:00.000Z', seenAt: '2026-12-08T00:01:00.000Z' })).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(apnsSent).toHaveLength(1);
  });

  it('a write to another key of the Inbox plugin sends none', async () => {
    expect((await put('settings', { a: 1 })).status).toBe(200);
    await new Promise((r) => setImmediate(r));
    expect(apnsSent).toEqual([]);
  });

  it('a secret item never puts its value or its note in the notification', async () => {
    await put('preview:s1', { id: 's1', kind: 'secret', title: 'API key', text: 'tok-very-secret-123456', note: 'NOTE-for-the-owner', createdAt: '2026-12-08T00:00:00.000Z', seenAt: null });
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(apnsSent[0].payload).not.toContain('tok-very-secret-123456');
    expect(apnsSent[0].payload).not.toContain('NOTE-for-the-owner');
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('API key');
  });

  it('an item with no title string says "New item"', async () => {
    await put('preview:n1', { id: 'n1', kind: 'text', text: 'BODY-TEXT-xyz', title: 42, createdAt: '2026-12-08T00:00:00.000Z', seenAt: null });
    await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('New item');
    expect(apnsSent[0].payload).not.toContain('BODY-TEXT-xyz');
  });
});
