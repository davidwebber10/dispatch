import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as pluginData from '../../src/db/plugin-data.js';
import { snapshotPath, snapshotDir } from '../../src/plugins/snapshots.js';
import {
  getInboxAutoDelete, setInboxAutoDelete, inboxAutoDeleteTick, deleteInboxDrop, inboxPluginOn,
  DEFAULT_INBOX_AUTO_DELETE_DAYS, INBOX_PLUGIN,
} from '../../src/inbox/auto-delete.js';
import { createInboxSettingsRouter } from '../../src/routes/inbox-settings.js';
import { createInboxRouter } from '../../src/routes/inbox.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-11-28T12:00:00Z');

let db: Database.Database;
let dataDir: string;

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-auto-delete-'));
});
afterEach(() => { db.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

/** A drop `ageDays` old, read or unread, with one file that has a snapshot on disk. */
function seed(id: string, ageDays: number, opts: { read?: boolean; withFile?: boolean } = {}) {
  const createdAt = new Date(NOW - ageDays * DAY).toISOString();
  const files: unknown[] = [];
  if (opts.withFile) {
    const f = pluginData.addFile(db, INBOX_PLUGIN, 's1', { path: '/x/shot.png', name: 'shot.png', mime: 'image/png', size: 3 });
    const snap = `${randomUUID()}.png`;
    pluginData.setFileSnapshot(db, INBOX_PLUGIN, f.fileId, snap);
    fs.mkdirSync(snapshotDir(dataDir, INBOX_PLUGIN), { recursive: true });
    fs.writeFileSync(snapshotPath(dataDir, INBOX_PLUGIN, snap)!, 'png');
    files.push({ fileId: f.fileId, name: 'shot.png', mime: 'image/png', size: 3 });
  }
  pluginData.setDoc(db, INBOX_PLUGIN, `preview:${id}`, {
    id, title: id, createdAt, files, ...(opts.read !== false ? { seenAt: createdAt } : {}),
  }, null);
}
/** The Inbox plugin is on. */
const on = () => true;
const ids = () => pluginData.listDocs(db, INBOX_PLUGIN).map((d) => d.key).sort();

describe('Inbox auto-delete settings', () => {
  it('is off with a 30 day period before anything is stored', () => {
    expect(getInboxAutoDelete(db)).toEqual({ enabled: false, days: 30, includeUnread: false });
    expect(DEFAULT_INBOX_AUTO_DELETE_DAYS).toBe(30);
  });

  it('keeps the switch and the period, field by field', () => {
    setInboxAutoDelete(db, { enabled: true });
    expect(getInboxAutoDelete(db)).toEqual({ enabled: true, days: 30, includeUnread: false });
    setInboxAutoDelete(db, { days: 7 });
    expect(getInboxAutoDelete(db)).toEqual({ enabled: true, days: 7, includeUnread: false });
    setInboxAutoDelete(db, { includeUnread: true });
    expect(getInboxAutoDelete(db)).toEqual({ enabled: true, days: 7, includeUnread: true });
    expect(() => setInboxAutoDelete(db, { days: 5 })).toThrow();
  });

  it('GET/PUT /api/settings/inbox store it and refuse a bad period', async () => {
    const a = express(); a.use(express.json()); a.use('/api/settings/inbox', createInboxSettingsRouter(db));
    expect((await request(a).get('/api/settings/inbox')).body).toEqual({ autoDelete: { enabled: false, days: 30, includeUnread: false }, periods: [7, 14, 30, 60, 90] });
    const put = await request(a).put('/api/settings/inbox').send({ autoDelete: { enabled: true, days: 60 } });
    expect(put.body.autoDelete).toEqual({ enabled: true, days: 60, includeUnread: false });
    expect(getInboxAutoDelete(db)).toEqual({ enabled: true, days: 60, includeUnread: false });
    const unread = await request(a).put('/api/settings/inbox').send({ autoDelete: { includeUnread: true } });
    expect(unread.body.autoDelete).toEqual({ enabled: true, days: 60, includeUnread: true });
    expect((await request(a).put('/api/settings/inbox').send({ autoDelete: { includeUnread: 1 } })).status).toBe(400);
    expect((await request(a).put('/api/settings/inbox').send({ autoDelete: { days: 45 } })).status).toBe(400);
    expect((await request(a).put('/api/settings/inbox').send({ autoDelete: { enabled: 'yes' } })).status).toBe(400);
  });
});

describe('Inbox auto-delete sweep', () => {
  it('off: deletes nothing, however old', () => {
    seed('old', 400);
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW })).toEqual([]);
    expect(ids()).toEqual(['preview:old']);
  });

  it('on: deletes read drops past the period and keeps newer ones', () => {
    setInboxAutoDelete(db, { enabled: true, days: 30 });
    seed('old', 31); seed('edge', 29); seed('fresh', 1);
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW })).toEqual(['old']);
    expect(ids()).toEqual(['preview:edge', 'preview:fresh']);
  });

  it('keeps an unread drop and a drop with no clear date, whatever the age', () => {
    setInboxAutoDelete(db, { enabled: true, days: 7 });
    seed('unread', 100, { read: false });
    pluginData.setDoc(db, INBOX_PLUGIN, 'preview:nodate', { id: 'nodate', title: 'x', seenAt: 'x', createdAt: 'junk' }, null);
    pluginData.setDoc(db, INBOX_PLUGIN, 'not-a-drop', { id: 'q', createdAt: '2020-01-01T00:00:00Z', seenAt: 'x' }, null);
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW })).toEqual([]);
    expect(ids()).toEqual(['not-a-drop', 'preview:nodate', 'preview:unread']);
  });

  it('"Also delete unread items": old unread drops go too, with the same period; undated ones stay', () => {
    setInboxAutoDelete(db, { enabled: true, days: 30, includeUnread: true });
    seed('oldUnread', 31, { read: false }); seed('newUnread', 29, { read: false }); seed('oldRead', 31);
    pluginData.setDoc(db, INBOX_PLUGIN, 'preview:nodate', { id: 'nodate', title: 'x', createdAt: 'junk' }, null);
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW }).sort()).toEqual(['oldRead', 'oldUnread']);
    expect(ids()).toEqual(['preview:newUnread', 'preview:nodate']);
  });

  it('"Also delete unread items" does nothing while auto-delete is off', () => {
    setInboxAutoDelete(db, { enabled: false, includeUnread: true });
    seed('oldUnread', 400, { read: false }); seed('oldRead', 400);
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW })).toEqual([]);
    expect(ids()).toEqual(['preview:oldRead', 'preview:oldUnread']);
  });

  it('skips while the Inbox plugin is off, keeps the settings, and resumes when it is on', () => {
    setInboxAutoDelete(db, { enabled: true, days: 30, includeUnread: true });
    seed('oldRead', 40); seed('oldUnread', 40, { read: false });
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: () => false, now: NOW })).toEqual([]);
    expect(ids()).toEqual(['preview:oldRead', 'preview:oldUnread']);
    expect(getInboxAutoDelete(db)).toEqual({ enabled: true, days: 30, includeUnread: true });
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: () => true, now: NOW }).sort()).toEqual(['oldRead', 'oldUnread']);
  });

  it('inboxPluginOn reads the registry row: on only when enabled and not broken', () => {
    const reg = (row?: { enabled: boolean; error?: string }) => ({ get: (id: string) => (id === INBOX_PLUGIN ? row : undefined) });
    expect(inboxPluginOn(reg({ enabled: true }))).toBe(true);
    expect(inboxPluginOn(reg({ enabled: false }))).toBe(false);
    expect(inboxPluginOn(reg({ enabled: false, error: 'broken' }))).toBe(false);
    expect(inboxPluginOn(reg(undefined))).toBe(false);
  });

  it('never touches the Send-a-secret store', () => {
    setInboxAutoDelete(db, { enabled: true, days: 7, includeUnread: true });
    const before = db.prepare('SELECT COUNT(*) AS n FROM inbox_secrets').get() as { n: number };
    db.prepare("INSERT INTO inbox_secrets (id, session_id, name, created_at, expires_at) VALUES ('K7Q2M4', 's1', 'KEY', '2020-01-01T00:00:00Z', '2020-01-02T00:00:00Z')").run();
    inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW });
    expect((db.prepare('SELECT COUNT(*) AS n FROM inbox_secrets').get() as { n: number }).n).toBe(before.n + 1);
  });

  it('removes the file references and snapshots, and tells the views', () => {
    setInboxAutoDelete(db, { enabled: true, days: 14 });
    seed('pic', 20, { withFile: true });
    const fileId = (pluginData.getDoc(db, INBOX_PLUGIN, 'preview:pic')!.value as any).files[0].fileId;
    const snap = snapshotPath(dataDir, INBOX_PLUGIN, pluginData.getFileSnapshot(db, INBOX_PLUGIN, fileId))!;
    expect(fs.existsSync(snap)).toBe(true);
    const events: unknown[] = [];
    expect(inboxAutoDeleteTick(db, { dataDir, inboxOn: on, now: NOW, broadcast: (e) => events.push(e) })).toEqual(['pic']);
    expect(pluginData.getFile(db, INBOX_PLUGIN, fileId)).toBeNull();
    expect(fs.existsSync(snap)).toBe(false);
    expect(events).toEqual([{ type: 'plugin:data', id: INBOX_PLUGIN, key: 'preview:pic', deleted: true }]);
  });

  it('the manual DELETE route uses the same delete: files and snapshots go too', async () => {
    seed('pic', 1, { withFile: true });
    const fileId = (pluginData.getDoc(db, INBOX_PLUGIN, 'preview:pic')!.value as any).files[0].fileId;
    const snap = snapshotPath(dataDir, INBOX_PLUGIN, pluginData.getFileSnapshot(db, INBOX_PLUGIN, fileId))!;
    const a = express(); a.use(express.json()); a.use('/api', createInboxRouter(db, { dataDir, secretRoots: { roots: [] } as any }));
    expect((await request(a).delete('/api/inbox/drops/pic')).status).toBe(204);
    expect(ids()).toEqual([]);
    expect(pluginData.getFile(db, INBOX_PLUGIN, fileId)).toBeNull();
    expect(fs.existsSync(snap)).toBe(false);
    expect(deleteInboxDrop(db, dataDir, 'pic')).toBe(false);
  });
});
