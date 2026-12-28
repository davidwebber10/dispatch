import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { createDatabase } from '../db/connection.js';
import * as pushDb from '../db/push.js';
import { PushService, replyAsPlainText, vapidSubject } from './service.js';
import * as apnsDb from '../db/apns-devices.js';
import { generateKeyPairSync } from 'node:crypto';
import type { ApnsKey, ApnsMessage, ApnsResult, ApnsSend } from './apns.js';

let dir: string;
let db: Database.Database;
let sent: { deviceId: string; payload: any }[];
let svc: PushService;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-push-'));
  db = createDatabase(path.join(dir, 'test.db'));
  sent = [];
  svc = new PushService(db, {
    vapidDir: dir,
    send: async (sub, payload) => { sent.push({ deviceId: sub.deviceId, payload: JSON.parse(payload) }); },
  });
  pushDb.upsert(db, { deviceId: 'phone', endpoint: 'https://fcm.googleapis.com/fcm/send/phone', p256dh: 'k', auth: 'a' });
  pushDb.upsert(db, { deviceId: 'desk', endpoint: 'https://web.push.apple.com/desk', p256dh: 'k', auth: 'a' });
});
afterEach(() => {
  vi.useRealTimers();
  try { db.close(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

const notify = () => svc.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'Claude Code 37', body: 'Completed its task' });

describe('PushService presence rule — notify unless viewing it', () => {
  it('notifies devices that never reported presence', async () => {
    await notify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
  });

  it('notifies a background device', async () => {
    svc.setPresence('phone', false, null);
    await notify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
  });

  it('notifies a foreground device viewing a DIFFERENT thread', async () => {
    svc.setPresence('desk', true, 'other-thread');
    await notify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
  });

  it('skips only the foreground device viewing THIS thread', async () => {
    svc.setPresence('desk', true, 't1');
    await notify();
    expect(sent.map((s) => s.deviceId)).toEqual(['phone']);
  });

  it('stops suppressing once presence goes stale (>90s)', async () => {
    vi.useFakeTimers();
    svc.setPresence('desk', true, 't1');
    vi.advanceTimersByTime(91_000);
    await notify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
  });

  it('includes sessionId and terminalId in the payload (deep link data)', async () => {
    await notify();
    expect(sent[0].payload).toMatchObject({ terminalId: 't1', sessionId: 's1', title: 'Claude Code 37', body: 'Completed its task' });
  });

  it('keeps but never sends to a stored subscription whose host is not a push service', async () => {
    pushDb.upsert(db, { deviceId: 'old', endpoint: 'https://attacker.example/collect', p256dh: 'k', auth: 'a' });
    await notify();
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
    expect(pushDb.list(db).map((s) => s.deviceId)).toContain('old');
  });

  it('prunes a subscription when the endpoint returns 410', async () => {
    svc = new PushService(db, {
      vapidDir: dir,
      send: async (sub) => { if (sub.deviceId === 'phone') { const e: any = new Error('gone'); e.statusCode = 410; throw e; } },
    });
    await notify();
    expect(pushDb.list(db).map((s) => s.deviceId)).toEqual(['desk']);
  });

  it('prunes a subscription when the endpoint returns 404', async () => {
    svc = new PushService(db, {
      vapidDir: dir,
      send: async (sub) => { if (sub.deviceId === 'phone') { const e: any = new Error('not found'); e.statusCode = 404; throw e; } },
    });
    await notify();
    expect(pushDb.list(db).map((s) => s.deviceId)).toEqual(['desk']);
  });
});

describe('PushService VAPID keys', () => {
  it('generates once and persists — stable across instances sharing a vapidDir', () => {
    const k1 = svc.getPublicKey();
    expect(k1).toBeTruthy();
    const again = new PushService(db, { vapidDir: dir, send: async () => {} });
    expect(again.getPublicKey()).toBe(k1);
  });
});

// Regression: the subject shipped as 'mailto:dispatch@localhost', which Apple's
// push service rejects with 403 BadJwtToken — every iOS notification failed
// silently (403 is not 404/410, so the subscription was never even pruned).
// Chrome/FCM accepts anything, which is why it went unnoticed.
describe('vapidSubject', () => {
  afterEach(() => { delete process.env.DISPATCH_VAPID_SUBJECT; });

  it('defaults to a routable subject Apple accepts — never localhost', () => {
    const s = vapidSubject();
    expect(s).not.toMatch(/localhost/);
    expect(s).toMatch(/^https:\/\/[^/\s]+\.[a-z]{2,}/i);
  });

  it('lets an operator point it at their own contact', () => {
    process.env.DISPATCH_VAPID_SUBJECT = 'mailto:ops@example.com';
    expect(vapidSubject()).toBe('mailto:ops@example.com');
  });

  it('falls back to the default when the override is blank', () => {
    process.env.DISPATCH_VAPID_SUBJECT = '   ';
    expect(vapidSubject()).toMatch(/^https:\/\//);
  });
});

describe('PushService revoke during a fan-out', () => {
  it('does not send to a device revoked while an earlier send was still waiting', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const got: string[] = [];
    const slow = new PushService(db, {
      vapidDir: dir,
      send: async (sub) => { got.push(sub.deviceId); if (sub.deviceId === 'phone') await gate; },
    });
    const run = slow.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'x', body: 'y' });
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual(['phone']); // first send started and is waiting
    expect(slow.revoke('desk')).toBe(true);
    release();
    await run;
    expect(got).toEqual(['phone']); // desk was revoked before its send began
  });
});

describe('PushService.notifyAccount (#127)', () => {
  const account = (s: PushService) => s.notifyAccount({ title: 'Claude usage at 82%', body: 'Session (5h) window, resets 1:10 AM.', tag: 'usage-claude-code-five_hour' });

  it('sends to every device, even one viewing a thread in the foreground, with the tag and no thread', async () => {
    svc.setPresence('phone', true, 't1');
    await account(svc);
    expect(sent.map((s) => s.deviceId).sort()).toEqual(['desk', 'phone']);
    expect(sent[0].payload).toEqual({ title: 'Claude usage at 82%', body: 'Session (5h) window, resets 1:10 AM.', tag: 'usage-claude-code-five_hour' });
  });

  it('prunes 404 and 410 subscriptions', async () => {
    const pruning = new PushService(db, {
      vapidDir: dir,
      send: async (sub) => { const e: any = new Error('gone'); e.statusCode = sub.deviceId === 'phone' ? 410 : 404; throw e; },
    });
    await account(pruning);
    expect(pushDb.list(db)).toHaveLength(0);
  });

  it('skips a device revoked during the fan-out, and an endpoint off the allow list', async () => {
    pushDb.upsert(db, { deviceId: 'odd', endpoint: 'https://evil.example/push', p256dh: 'k', auth: 'a' });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const got: string[] = [];
    const slow = new PushService(db, { vapidDir: dir, send: async (sub) => { got.push(sub.deviceId); if (sub.deviceId === 'phone') await gate; } });
    const run = account(slow);
    await new Promise((r) => setTimeout(r, 0));
    expect(slow.revoke('desk')).toBe(true);
    release();
    await run;
    expect(got).toEqual(['phone']);
  });
});

// ── 4.22.0 plan, task 4: one fan-out to Web Push and to APNs ─────────────────────────────────────
describe('PushService fan-out to Web Push and APNs', () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  const GOOD: ApnsKey = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
  const TOKEN = 'a1'.repeat(32), TOKEN2 = 'b2'.repeat(32);

  let webSent: string[];
  let apnsSent: ApnsMessage[];
  let answers: Record<string, ApnsResult>;
  let key: ApnsKey | null;
  let known: (id: string) => boolean;
  let push: PushService;
  let apnsSend: ApnsSend;
  let show: boolean;

  beforeEach(() => {
    db.prepare('DELETE FROM push_subscriptions').run();
    pushDb.upsert(db, { deviceId: 'w1', endpoint: 'https://fcm.googleapis.com/fcm/send/w1', p256dh: 'k', auth: 'a' });
    apnsDb.upsert(db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null });
    apnsDb.upsert(db, { deviceId: 'a2', token: TOKEN2, environment: 'production', label: null });
    webSent = []; apnsSent = []; answers = {}; key = GOOD; known = () => true; show = true;
    apnsSend = async (_k, m) => { apnsSent.push(m); return answers[m.token] ?? { ok: true }; };
    push = new PushService(db, {
      vapidDir: dir,
      send: async (_sub, payload) => { webSent.push(payload); },
      apns: { key: () => key, send: (k, m) => apnsSend(k, m), deviceKnown: (id) => known(id), badge: () => 2 },
      showText: () => show,
    });
  });

  it('one notification goes to Web Push and to APNs, with the same presence rule', async () => {
    push.setPresence('a2', true, 't1');
    await push.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'P · T', body: 'Completed its task' });
    expect(webSent).toHaveLength(1);
    expect(apnsSent.map((m) => m.token)).toEqual([TOKEN]);
    expect(apnsSent[0].collapseId).toBeUndefined();
    expect(apnsSent[0].environment).toBe('sandbox');
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { 'thread-id': 'thread:t1', badge: 2 }, dispatch: { kind: 'thread', terminalId: 't1', sessionId: 's1' } });
    expect(apnsDb.list(db).find((d) => d.deviceId === 'a1')!.lastSentAt).not.toBeNull();
  });

  it('apns-from-v1: each device gets the tag of its own pairing; the thread-id and the collapse id start with it', async () => {
    const tags: Record<string, string> = { a1: 'a1a1a1a1'.repeat(4), a2: 'b2b2b2b2'.repeat(4) };
    push = new PushService(db, {
      vapidDir: dir,
      send: async (_sub, payload) => { webSent.push(payload); },
      apns: { key: () => key, send: (k, m) => apnsSend(k, m), deviceKnown: (id) => known(id), badge: () => 2, fromTag: (id) => tags[id] },
      showText: () => show,
    });
    await push.notifyAccount({ title: 'a', body: 'b', tag: 'usage-claude-5h' });
    const byToken = Object.fromEntries(apnsSent.map((m) => [m.token, m]));
    for (const [token, id] of [[TOKEN, 'a1'], [TOKEN2, 'a2']] as const) {
      const p = JSON.parse(byToken[token].payload);
      expect(p.dispatch.from).toBe(tags[id]);
      expect(p.aps['thread-id']).toBe(`${tags[id].slice(0, 8)}:account`);
      expect(byToken[token].collapseId).toBe(`${tags[id].slice(0, 8)}:usage-claude-5h`);
    }
  });

  it('a usage warning has its tag as the collapse id; a plugin push has the group plugin:<id>', async () => {
    await push.notifyAccount({ title: 'a', body: 'b', tag: 'usage-claude-5h' });
    expect(apnsSent).toHaveLength(2);
    expect(apnsSent[0].collapseId).toBe('usage-claude-5h');
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { 'thread-id': 'account' }, dispatch: { kind: 'account' } });
    expect(JSON.parse(webSent[0])).toEqual({ title: 'a', body: 'b', tag: 'usage-claude-5h' });
    apnsSent = []; webSent = [];
    await push.notifyPlugin({ pluginId: 'coach', title: 'c', body: 'd', url: '/x' });
    expect(apnsSent[0].collapseId).toBe('plugin:coach');
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { 'thread-id': 'plugin:coach' }, dispatch: { kind: 'plugin', url: '/x' } });
    expect(JSON.parse(webSent[0])).toEqual({ title: 'c', body: 'd', tag: 'plugin:coach', url: '/x' });
  });

  it('a tag over 64 bytes becomes its SHA-256 as the collapse id', async () => {
    await push.notifyPlugin({ pluginId: 'p'.repeat(80), title: 'c', body: 'd' });
    expect(apnsSent[0].collapseId).toMatch(/^[0-9a-f]{64}$/);
  });

  it('roles send kind role and sharing sends kind share', async () => {
    await push.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'x', body: 'y', kind: 'role' });
    expect(JSON.parse(apnsSent[0].payload).dispatch.kind).toBe('role');
    apnsSent = [];
    await push.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'x', body: 'y', kind: 'share' });
    expect(JSON.parse(apnsSent[0].payload).dispatch.kind).toBe('share');
  });

  it('a thread sender with no thread uses the group account and no terminalId', async () => {
    await push.notifyThread({ terminalId: '', sessionId: 's1', title: 'Role disabled', body: 'b', kind: 'role' });
    const p = JSON.parse(apnsSent[0].payload);
    expect(p.aps['thread-id']).toBe('account');
    expect(p.dispatch).toEqual({ kind: 'role', sessionId: 's1' });
    expect(JSON.parse(webSent[0])).toEqual({ title: 'Role disabled', body: 'b', terminalId: '', sessionId: 's1' });
  });

  it("Apple's 410 and BadDeviceToken remove the row; another failure keeps the row and logs the reason only", async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      answers = { [TOKEN]: { ok: false, status: 410, reason: 'Unregistered' }, [TOKEN2]: { ok: false, status: 429, reason: 'TooManyRequests' } };
      await push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
      expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['a2']);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('TooManyRequests');
      expect(logged).not.toContain(TOKEN2);
      expect(logged).not.toContain('PRIVATE KEY');
      answers[TOKEN2] = { ok: false, status: 400, reason: 'BadDeviceToken' };
      await push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
      expect(apnsDb.list(db)).toEqual([]);
    } finally { warn.mockRestore(); }
  });

  it('with no key, APNs devices get nothing and Web Push still works', async () => {
    key = null;
    await push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
    expect(apnsSent).toEqual([]);
    expect(webSent).toHaveLength(1);
    expect(apnsDb.list(db)).toHaveLength(2);
  });

  it('a device that the device store does not know gets nothing, and its row goes', async () => {
    known = (id) => id !== 'a1';
    await push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
    expect(apnsSent.map((m) => m.token)).toEqual([TOKEN2]);
    expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['a2']);
  });

  it('a slow or broken APNs send does not hold the Web Push send or the other devices', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const apnsStarted: string[] = [];
      apnsSend = async (_k, m) => {
        apnsStarted.push(m.token);
        if (m.token === TOKEN) { await gate; return { ok: true }; }
        throw new Error(`boom ${m.token}`);
      };
      const done = push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
      await vi.waitFor(() => { expect(webSent).toHaveLength(1); expect(apnsStarted).toEqual([TOKEN, TOKEN2]); });
      release();
      await expect(done).resolves.toBeUndefined();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN2);
      expect(apnsDb.list(db)).toHaveLength(2);   // a throw is a failure with reason error: the row stays
    } finally { warn.mockRestore(); }
  });

  it('a badge reader that throws gives badge 0, and the send goes on', async () => {
    const p2 = new PushService(db, { vapidDir: dir, send: async () => {}, apns: { key: () => key, send: (k, m) => apnsSend(k, m), badge: () => { throw new Error('db closed'); } } });
    await p2.notifyAccount({ title: 'a', body: 'b', tag: 't' });
    expect(JSON.parse(apnsSent[0].payload).aps.badge).toBe(0);
  });

  // ── 4.22.0 plan, task 5: presence with view 'chat' ──
  it('chatInForeground is true for 90 seconds after a device reports Chat in the foreground', () => {
    vi.useFakeTimers();
    push.setPresence('d1', true, 't1'); expect(push.chatInForeground()).toBe(false);
    push.setPresence('d1', true, null, 'chat'); expect(push.chatInForeground()).toBe(true);
    vi.advanceTimersByTime(90_001); expect(push.chatInForeground()).toBe(false);
    push.setPresence('d1', false, null, 'chat'); expect(push.chatInForeground()).toBe(false);
  });

  it('the presence map holds at most 200 entries, and an entry older than 90 s goes', () => {
    vi.useFakeTimers();
    for (let n = 0; n < 300; n++) push.setPresence(`d${n}`, true);
    const map = (push as any).presence as Map<string, unknown>;
    expect(map.size).toBeLessThanOrEqual(200);
    expect(map.has('d299')).toBe(true);
    expect(map.has('d0')).toBe(false);   // the oldest went first
    vi.advanceTimersByTime(90_001);
    push.setPresence('fresh', true);
    expect([...map.keys()]).toEqual(['fresh']);
  });

  // ── 4.22.0 plan, task 6: "Chat replied" ──
  it('Chat replied: title Chat, the first 140 characters, kind chat with the row number', async () => {
    await push.notifyChat({ stopped: false, reply: { i: 7, text: `Line one\n\n${'a'.repeat(200)}` } });
    const p = JSON.parse(apnsSent[0].payload);
    expect(p.aps.alert).toEqual({ title: 'Chat', body: `Line one ${'a'.repeat(131)}` });
    expect(p.aps).toMatchObject({ 'thread-id': 'chat', category: 'CHAT_REPLY' });
    expect(p.dispatch).toEqual({ kind: 'chat', i: 7, url: '/chat' });
    // The next Chat alert replaces this one on the device, and rings again.
    expect(apnsSent[0].collapseId).toBe('chat');
    expect(JSON.parse(webSent[0])).toEqual({ title: 'Chat', body: `Line one ${'a'.repeat(131)}`, tag: 'chat', renotify: true, url: '/chat' });
  });

  it('Chat needs an approval: it rings with Chat on the screen, as a kind that the iPhone always shows, and says where to answer', async () => {
    push.setPresence('d1', true, null, 'chat');
    await push.notifyChatApproval({ title: 'Wants to run a command' });
    const p = JSON.parse(apnsSent[0].payload);
    expect(p.aps.alert).toEqual({ title: 'Chat needs your approval', body: 'Wants to run a command. Answer in Chat on the Dispatch web page.' });
    expect(p.dispatch).toMatchObject({ kind: 'account', url: '/chat' });
    expect(JSON.parse(webSent[0])).toMatchObject({ title: 'Chat needs your approval', tag: 'chat-approval', renotify: true, url: '/chat' });
  });

  describe('the switch "Alert me when Chat replies to a thread report"', () => {
    const ok = { stopped: false, reply: { i: 1, text: 'hi' } };
    const turns = {
      'a report turn': { ...ok, quiet: true },
      'a report turn that needs the user': ok,          // the turn runner leaves `quiet` out (endless/turn-runner.ts)
      'a report turn that failed': { stopped: false, error: 'boom', reply: null, quiet: true },
      'a user turn': ok,
      'a user turn that failed': { stopped: false, error: 'boom', reply: null },
    };
    const readers: Record<string, (() => boolean) | undefined> = {
      on: () => true, off: () => false, missing: undefined, broken: () => { throw new Error('db closed'); },
    };
    const cases = Object.keys(readers).flatMap((state) => Object.keys(turns).map((turn) => [state, turn] as const));
    it.each(cases)('%s, %s: Web Push and APNs agree', async (state, turn) => {
      const reader = readers[state];
      const p = new PushService(db, {
        vapidDir: dir, send: async (_s, body) => { webSent.push(body); },
        apns: { key: () => key, send: (k, m) => apnsSend(k, m) }, ...(reader ? { reportAlerts: reader } : {}),
      });
      await p.notifyChat(turns[turn as keyof typeof turns]);
      const silent = state === 'off' && turn === 'a report turn';
      expect(webSent.length > 0).toBe(!silent);
      expect(apnsSent.length > 0).toBe(!silent);
    });

    it('the browser switch still stops Web Push only, whatever this switch says', async () => {
      for (const on of [true, false]) {
        webSent.length = 0; apnsSent = [];
        const p = new PushService(db, {
          vapidDir: dir, send: async (_s, body) => { webSent.push(body); },
          apns: { key: () => key, send: (k, m) => apnsSend(k, m) }, reportAlerts: () => on, browserKinds: () => ({ chat: false, inbox: true }),
        });
        await p.notifyChat(ok);
        expect(webSent).toEqual([]); expect(apnsSent.length).toBeGreaterThan(0);
      }
    });
  });

  it('only a Chat alert asks to ring again: an account alert and a plugin alert keep their payload', async () => {
    await push.notifyAccount({ title: 'Claude', body: '80%', tag: 'limit:x' });
    await push.notifyPlugin({ pluginId: 'p', title: 'P', body: 'b' });
    expect(webSent.map((w) => JSON.parse(w).renotify)).toEqual([undefined, undefined]);
  });

  it('Chat replied shows a link as its text, never the raw Markdown', async () => {
    await push.notifyChat({ stopped: false, reply: { i: 3, text: 'The [Chat pill thread](/p/6f68/t/d282) has **stopped**. Run `git status`.' } });
    expect(JSON.parse(webSent[0]).body).toBe('The Chat pill thread has stopped. Run git status.');
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('The Chat pill thread has stopped. Run git status.');
  });

  it.each([
    ['[a](https://x.test/p_(1))', 'a'],
    ['![shot](/files/1.png) done', 'shot done'],
    ['## Result\nfine', 'Result\nfine'],
    ['a * b * c and 2 ** 3', 'a * b * c and 2 ** 3'],
    ['no [link] here (at all)', 'no [link] here (at all)'],
    ['__bold__ and ``code``', 'bold and code'],
  ])('replyAsPlainText(%j)', (raw, out) => expect(replyAsPlainText(raw)).toBe(out));

  it('Chat replied clips on code points, never inside an emoji', async () => {
    await push.notifyChat({ stopped: false, reply: { i: 1, text: '\u{1F600}'.repeat(150) } });
    const body: string = JSON.parse(apnsSent[0].payload).aps.alert.body;
    expect(Array.from(body)).toHaveLength(140);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body)).toBe(false);   // no half of an emoji
  });

  it('a failed turn says "Chat stopped with an error"', async () => {
    await push.notifyChat({ stopped: false, error: 'boom', reply: null });
    const p = JSON.parse(apnsSent[0].payload);
    expect(p.aps.alert).toEqual({ title: 'Chat', body: 'Chat stopped with an error' });
    expect(p.dispatch).toEqual({ kind: 'chat', url: '/chat' });
    expect(apnsSent[0].payload).not.toContain('boom');
    expect(webSent[0]).not.toContain('boom');
    // A failure after a reply still says the failure, with the row of the reply.
    apnsSent = [];
    await push.notifyChat({ stopped: false, error: 'boom', reply: { i: 4, text: 'partial' } });
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { alert: { body: 'Chat stopped with an error' } }, dispatch: { i: 4 } });
  });

  it('a stopped turn, and a turn with no reply and no error, send nothing', async () => {
    await push.notifyChat({ stopped: true, reply: { i: 1, text: 'hi' } });
    await push.notifyChat({ stopped: true, error: 'killed', reply: null });
    await push.notifyChat({ stopped: false, reply: null });
    expect(webSent).toEqual([]); expect(apnsSent).toEqual([]);
  });

  it('a reply of white space only sends nothing', async () => {
    await push.notifyChat({ stopped: false, reply: { i: 1, text: ' \n\t ' } });
    expect(webSent).toEqual([]); expect(apnsSent).toEqual([]);
  });

  it('one device with Chat in the foreground silences each device for 90 seconds', async () => {
    vi.useFakeTimers();
    push.setPresence('mac', true, null, 'chat');
    await push.notifyChat({ stopped: false, reply: { i: 1, text: 'hi' } });
    expect(webSent).toHaveLength(0); expect(apnsSent).toHaveLength(0);
    vi.advanceTimersByTime(90_001);
    await push.notifyChat({ stopped: false, reply: { i: 2, text: 'hi' } });
    expect(webSent).toHaveLength(1); expect(apnsSent).toHaveLength(2);
  });

  // ── 4.22.0 plan, task 8: a thread's notice ──
  it('a notice: kind notify, the group of its thread, and the thread presence rule', async () => {
    push.setPresence('a2', true, 't1');
    await push.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'Build is done', i: 12 });
    expect(apnsSent.map((m) => m.token)).toEqual([TOKEN]);
    const p = JSON.parse(apnsSent[0].payload);
    expect(p.aps).toMatchObject({ alert: { title: 'salsify · Fix login', body: 'Build is done' }, 'thread-id': 'thread:t1' });
    expect(p.aps.category).toBeUndefined();
    expect(p.dispatch).toEqual({ kind: 'notify', i: 12, terminalId: 't1', sessionId: 's1' });
    expect(apnsSent[0].collapseId).toBeUndefined();
    expect(JSON.parse(webSent[0])).toEqual({ title: 'salsify · Fix login', body: 'Build is done', terminalId: 't1', sessionId: 's1' });
  });

  it('a notice with no Chat row has no i', async () => {
    await push.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'T', text: 'x' });
    expect(JSON.parse(apnsSent[0].payload).dispatch).toEqual({ kind: 'notify', terminalId: 't1', sessionId: 's1' });
  });

  // ── 4.22.0 plan, task 9: a new Inbox item ──
  it('Inbox: each device gets it, also one that has a thread or Chat in the foreground; an empty title says "New item"', async () => {
    push.setPresence('a1', true, null, 'chat'); push.setPresence('a2', true, 't1');
    await push.notifyInbox({ dropId: 'd1', title: '  ', source: 'thread:t1' });
    expect(apnsSent).toHaveLength(2); expect(JSON.parse(webSent[0])).toEqual({ title: 'Inbox', body: 'New item' });
    expect(JSON.parse(apnsSent[0].payload)).toEqual({
      aps: { alert: { title: 'Inbox', body: 'New item' }, sound: 'default', 'thread-id': 'inbox', badge: 2 },
      dispatch: { kind: 'inbox', dropId: 'd1' } });
    expect(JSON.parse(apnsSent[1].payload).dispatch).toEqual({ kind: 'inbox', dropId: 'd1' });
    expect(apnsSent[0].collapseId).toBeUndefined();
  });

  it('Inbox: the title with each run of white space as one space, clipped to 140 code points', async () => {
    await push.notifyInbox({ dropId: 'd2', title: `  Sales\n\tby   region ${'\u{1F600}'.repeat(200)}`, source: 'thread:t1' });
    const body: string = JSON.parse(apnsSent[0].payload).aps.alert.body;
    expect(body.startsWith('Sales by region ')).toBe(true);
    expect(Array.from(body)).toHaveLength(140);
    expect(JSON.parse(webSent[0]).body).toBe(body);
  });

  // ── 4.22.0 plan, task 10: the text switch (notificationText) ──
  it('with the text switch off, a Chat reply says "Chat replied" and a notice says "Sent you a notice"', async () => {
    show = false;
    await push.notifyChat({ stopped: false, reply: { i: 7, text: 'The secret plan' } });
    await push.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'The secret plan', i: 8 });
    expect(apnsSent.filter((m) => m.token === TOKEN).map((m) => JSON.parse(m.payload).aps.alert.body)).toEqual(['Chat replied', 'Sent you a notice']);
    expect(webSent.map((p) => JSON.parse(p).body)).toEqual(['Chat replied', 'Sent you a notice']);
    expect(JSON.stringify([apnsSent, webSent])).not.toContain('The secret plan');
    // The title of a notice (the daemon's own) stays.
    expect(JSON.parse(apnsSent.filter((m) => m.token === TOKEN)[1].payload).aps.alert.title).toBe('salsify · Fix login');
  });

  it('with the text switch off, a failed turn and a thread bell keep their text; an Inbox item says "New item" (security review S3)', async () => {
    show = false;
    await push.notifyChat({ stopped: false, error: 'boom', reply: null });
    await push.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'P · T', body: 'Completed its task' });
    await push.notifyInbox({ dropId: 'd1', title: 'Sales by region', source: 'thread:t1' });
    await push.notifyInbox({ dropId: 'd2', title: 'Sales by region', source: 'plugin:previews' });
    expect(apnsSent.filter((m) => m.token === TOKEN).map((m) => JSON.parse(m.payload).aps.alert.body)).toEqual(['Chat stopped with an error', 'Completed its task', 'New item', 'New item']);
  });

  // Final review D1: two browser switches. Off: no Web Push for that kind; APNs, bells and notices unchanged.
  it('browser switches: Chat replies and Inbox items reach Web Push only while their switch is on; APNs always', async () => {
    let browser = { chat: true, inbox: true };
    const p3 = new PushService(db, {
      vapidDir: dir, send: async (_sub, payload) => { webSent.push(payload); },
      apns: { key: () => key, send: (k, m) => apnsSend(k, m) }, browserKinds: () => browser,
    });
    const run = async () => {
      webSent = []; apnsSent = [];
      await p3.notifyChat({ stopped: false, reply: { i: 1, text: 'hi' } });
      await p3.notifyInbox({ dropId: 'd1', title: 'Sales', source: 'plugin:previews' });
      await p3.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'P · T', body: 'Completed its task' });
      await p3.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'P · T', text: 'x' });
      return { web: webSent.map((w) => JSON.parse(w).title), apns: apnsSent.filter((m) => m.token === TOKEN).length };
    };
    expect(await run()).toEqual({ web: ['Chat', 'Inbox', 'P · T', 'P · T'], apns: 4 });
    browser = { chat: false, inbox: true };
    expect(await run()).toEqual({ web: ['Inbox', 'P · T', 'P · T'], apns: 4 });
    browser = { chat: true, inbox: false };
    expect(await run()).toEqual({ web: ['Chat', 'P · T', 'P · T'], apns: 4 });
    browser = { chat: false, inbox: false };
    expect(await run()).toEqual({ web: ['P · T', 'P · T'], apns: 4 });
  });

  it('a text switch reader that throws keeps the text on', async () => {
    const p2 = new PushService(db, { vapidDir: dir, send: async () => {}, apns: { key: () => key, send: (k, m) => apnsSend(k, m) }, showText: () => { throw new Error('db closed'); } });
    await p2.notifyChat({ stopped: false, reply: { i: 1, text: 'hello there' } });
    expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('hello there');
  });

  it('sendApnsTest: null with no key; else every device, presence ignored, with sent and failed', async () => {
    key = null;
    expect(await push.sendApnsTest()).toBeNull();
    key = GOOD;
    push.setPresence('a1', true, null);
    answers = { [TOKEN2]: { ok: false, status: 400, reason: 'BadDeviceToken' } };
    expect(await push.sendApnsTest()).toEqual({ sent: 1, failed: [{ deviceId: 'a2', reason: 'BadDeviceToken' }] });
    expect(webSent).toEqual([]);
    expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { alert: { title: 'Dispatch', body: 'Test notification' }, 'thread-id': 'account' }, dispatch: { kind: 'account' } });
    expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['a1']);
  });
});
