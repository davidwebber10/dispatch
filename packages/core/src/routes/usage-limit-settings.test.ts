import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { createUsageLimitSettingsRouter } from './usage-limit-settings.js';

let db: Database.Database;
let changes: number;
const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/settings/usage-limits', createUsageLimitSettingsRouter(db, { onChange: () => { changes++; } }));
  return a;
};
beforeEach(() => { db = new Database(':memory:'); initSchema(db); changes = 0; });

describe('/api/settings/usage-limits', () => {
  it('GET returns the defaults', async () => {
    const r = await request(app()).get('/api/settings/usage-limits');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ warnPercent: 80, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
  });

  it('PUT stores, returns the stored values and applies them once', async () => {
    const r = await request(app()).put('/api/settings/usage-limits').send({ warnPercent: 85.4 });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ warnPercent: 85, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(changes).toBe(1);
    const r2 = await request(app()).put('/api/settings/usage-limits').send({ pushOnWarn: false });
    expect(r2.body).toEqual({ warnPercent: 85, pushOnWarn: false, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect(changes).toBe(2);
    expect((await request(app()).get('/api/settings/usage-limits')).body).toEqual({ warnPercent: 85, pushOnWarn: false, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
  });

  it('notificationText is true by default, and PUT takes a boolean only', async () => {
    expect((await request(app()).get('/api/settings/usage-limits')).body.notificationText).toBe(true);
    const off = await request(app()).put('/api/settings/usage-limits').send({ notificationText: false, browserChatReplies: true, browserInboxItems: true });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ warnPercent: 80, pushOnWarn: true, notificationText: false, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
    expect((await request(app()).get('/api/settings/usage-limits')).body.notificationText).toBe(false);
    const bad = await request(app()).put('/api/settings/usage-limits').send({ notificationText: 'no' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'notificationText must be a boolean' });
    expect((await request(app()).get('/api/settings/usage-limits')).body.notificationText).toBe(false);
    const empty = await request(app()).put('/api/settings/usage-limits').send({});
    expect(empty.body).toEqual({ error: 'warnPercent, pushOnWarn, notificationText, browserChatReplies, browserInboxItems or chatReportAlerts is required' });
  });

  it('the browser switches (final review D1): on by default, PUT takes a boolean only', async () => {
    const get = async () => (await request(app()).get('/api/settings/usage-limits')).body;
    expect(await get()).toMatchObject({ browserChatReplies: true, browserInboxItems: true });
    expect((await request(app()).put('/api/settings/usage-limits').send({ browserChatReplies: false })).body).toMatchObject({ browserChatReplies: false, browserInboxItems: true });
    expect((await request(app()).put('/api/settings/usage-limits').send({ browserInboxItems: false })).body).toMatchObject({ browserChatReplies: false, browserInboxItems: false });
    expect(await get()).toMatchObject({ browserChatReplies: false, browserInboxItems: false, notificationText: true });
    for (const f of ['browserChatReplies', 'browserInboxItems']) {
      const bad = await request(app()).put('/api/settings/usage-limits').send({ [f]: 'off' });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: `${f} must be a boolean` });
    }
  });

  it('chatReportAlerts: on by default, PUT takes a boolean only', async () => {
    const get = async () => (await request(app()).get('/api/settings/usage-limits')).body;
    expect((await get()).chatReportAlerts).toBe(true);
    for (const v of ['off', 0, null]) {
      const bad = await request(app()).put('/api/settings/usage-limits').send({ chatReportAlerts: v });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ error: 'chatReportAlerts must be a boolean' });
    }
    expect((await get()).chatReportAlerts).toBe(true);
    expect((await request(app()).put('/api/settings/usage-limits').send({ chatReportAlerts: false })).body).toMatchObject({ chatReportAlerts: false, browserChatReplies: true });
    expect((await get()).chatReportAlerts).toBe(false);
  });

  it('clamps an out-of-range threshold', async () => {
    expect((await request(app()).put('/api/settings/usage-limits').send({ warnPercent: 30 })).body.warnPercent).toBe(50);
    expect((await request(app()).put('/api/settings/usage-limits').send({ warnPercent: 120 })).body.warnPercent).toBe(99);
  });

  it('400s a bad value and changes nothing', async () => {
    for (const body of [{ warnPercent: '85' }, { warnPercent: null }, { pushOnWarn: 'yes' }, {}, { other: 1 }]) {
      const r = await request(app()).put('/api/settings/usage-limits').send(body);
      expect(r.status).toBe(400);
    }
    expect(changes).toBe(0);
    expect((await request(app()).get('/api/settings/usage-limits')).body).toEqual({ warnPercent: 80, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true });
  });
});

describe('chatReportAlerts through the daemon', () => {
  it('a thread key and Chat itself cannot change it; the owner can, and the push service then reads it', async () => {
    const { closeKits, kit } = await import('../../tests/daemon/kit.js');
    try {
      const k = kit();
      const put = (key?: string) => { const r = request(k.daemon.app).put('/api/settings/usage-limits'); return (key ? r.set('Authorization', `Bearer ${key}`) : r).send({ chatReportAlerts: false }); };
      const { keys, pushService } = k.daemon.services;
      const sent: unknown[] = [];
      (pushService as unknown as { fanOut: (n: unknown) => Promise<void> }).fanOut = async (n) => { sent.push(n); };
      const report = { stopped: false, reply: { i: 1, text: 'noted' }, quiet: true as const };
      for (const key of [keys.mint({ kind: 'thread', terminalId: 't1' }).key, keys.mint({ kind: 'chat', startedBy: 'report' }).key]) expect((await put(key)).status).toBe(403);
      await pushService.notifyChat(report);
      expect(sent).toHaveLength(1);
      expect((await put()).status).toBe(200);
      await pushService.notifyChat(report);
      expect(sent).toHaveLength(1);
    } finally { closeKits(); }
  });

  it('Chat reads it at each report turn: off, the turn hears how to alert the owner', async () => {
    const { closeKits, kit } = await import('../../tests/daemon/kit.js');
    const { REPORT_TURN_ALERT_NOTE } = await import('../endless/reports.js');
    const terminalsDb = await import('../db/terminals.js');
    const sessionsDb = await import('../db/sessions.js');
    try {
      const k = kit();
      const { endless, endlessManager } = k.daemon.services;
      vi.spyOn(endlessManager, 'spawn').mockReturnValue(1);
      const sent = vi.spyOn(endlessManager, 'sendMessage').mockImplementation(() => {});
      sessionsDb.create(k.db, { id: 's1', provider: 'claude-code', name: 'p', workingDir: k.dir });
      terminalsDb.create(k.db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', config: { origin: 'endless' } });
      endless.start(0);
      const told = async (n: number) => {
        endless.onThreadSettled({ terminalId: 't1', threadStatus: n % 2 ? 'idle' : 'error' });
        await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(n));
        endless.stopTurn(); await endless.turns.whenIdle();
        return JSON.stringify(sent.mock.calls[n - 1][1]).includes(JSON.stringify(REPORT_TURN_ALERT_NOTE).slice(1, -1));
      };
      expect(await told(1)).toBe(false);
      expect((await request(k.daemon.app).put('/api/settings/usage-limits').send({ chatReportAlerts: false })).status).toBe(200);
      expect(await told(2)).toBe(true);
    } finally { vi.restoreAllMocks(); closeKits(); }
  });
});

describe('the browser switches through the daemon (final review D1)', () => {
  it('a thread key cannot change them; the owner can, and a Chat reply then skips Web Push', async () => {
    const { closeKits, kit } = await import('../../tests/daemon/kit.js');
    const pushDb = await import('../db/push.js');
    try {
      const k = kit();
      const key = k.daemon.services.keys.mint({ kind: 'thread', terminalId: 't1' }).key;
      const r = await request(k.daemon.app).put('/api/settings/usage-limits').set('Authorization', `Bearer ${key}`).send({ browserChatReplies: false });
      expect(r.status).toBe(403);
      expect((await request(k.daemon.app).get('/api/settings/usage-limits')).body.browserChatReplies).toBe(true);
      expect((await request(k.daemon.app).put('/api/settings/usage-limits').send({ browserChatReplies: false })).status).toBe(200);
      // The wire: the push service reads the stored switch.
      pushDb.upsert(k.db, { deviceId: 'w1', endpoint: 'https://fcm.googleapis.com/fcm/send/w1', p256dh: 'k', auth: 'a' });
      const browser = (k.daemon.services.pushService as unknown as { browserKinds: () => { chat: boolean; inbox: boolean } }).browserKinds();
      expect(browser).toEqual({ chat: false, inbox: true });
    } finally { closeKits(); }
  });
});
