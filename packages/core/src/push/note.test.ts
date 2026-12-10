import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { apnsPayload, pushFromTag, webPayload } from './note.js';
import { deviceCookieValue } from '../auth/access-token.js';

/** The same vector is in the app's test (apps/ios DispatchKit PushFromTagTests). */
const PUSH_TAG_VECTOR = { cookie: 'v2.iphone-0001.IHAai-M55hC91vjqO1kFP1GfcV7SS1VoP1iIBjswIfo', tag: '5120eae66ed604708a6cb73150e4ddc3' };

/** No lone surrogate: no half of an emoji. (String.prototype.isWellFormed is not in the ES2022 lib.) */
const wellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

describe('webPayload', () => {
  it('webPayload keeps the exact JSON of each sender that exists today', () => {
    expect(JSON.parse(webPayload({ kind: 'thread', title: 'P · T', body: 'Completed its task', group: 'thread:t1', terminalId: 't1', sessionId: 's1' }))).toEqual({ title: 'P · T', body: 'Completed its task', terminalId: 't1', sessionId: 's1' });
    expect(JSON.parse(webPayload({ kind: 'role', title: 'Role disabled', body: 'b', group: 'account', terminalId: '', sessionId: 's1' }))).toEqual({ title: 'Role disabled', body: 'b', terminalId: '', sessionId: 's1' });
    expect(JSON.parse(webPayload({ kind: 'account', title: 'a', body: 'b', group: 'account', tag: 'usage-claude-5h' }))).toEqual({ title: 'a', body: 'b', tag: 'usage-claude-5h' });
    expect(JSON.parse(webPayload({ kind: 'plugin', title: 'a', body: 'b', group: 'plugin:coach', tag: 'plugin:coach', url: '/x' }))).toEqual({ title: 'a', body: 'b', tag: 'plugin:coach', url: '/x' });
    expect(JSON.parse(webPayload({ kind: 'plugin', title: 'a', body: 'b', group: 'plugin:coach', tag: 'plugin:coach' }))).toEqual({ title: 'a', body: 'b', tag: 'plugin:coach' });
  });
});

describe('apnsPayload', () => {
  it('apnsPayload has the contract shape', () => {
    expect(JSON.parse(apnsPayload({ kind: 'chat', title: 'Chat', body: 'Hello', group: 'chat', i: 41, url: '/chat' }, 3))).toEqual({
      aps: { alert: { title: 'Chat', body: 'Hello' }, sound: 'default', 'thread-id': 'chat', badge: 3, category: 'CHAT_REPLY' },
      dispatch: { kind: 'chat', i: 41, url: '/chat' },
    });
    const t = JSON.parse(apnsPayload({ kind: 'role', title: 'x', body: 'y', group: 'account', terminalId: '', sessionId: 's1' }, 0));
    expect(t.aps.category).toBeUndefined();
    expect(t.dispatch).toEqual({ kind: 'role', sessionId: 's1' });
  });

  it('apns-from-v1: the payload carries the tag of its pairing, and its thread-id starts with the tag', () => {
    const note = { kind: 'chat' as const, title: 'Chat', body: 'Hello', group: 'chat', i: 41 };
    const tag = '0123456789abcdef0123456789abcdef';
    const p = JSON.parse(apnsPayload(note, 3, tag));
    expect(p.dispatch).toEqual({ kind: 'chat', i: 41, from: tag });
    expect(p.aps['thread-id']).toBe('01234567:chat');
    expect(JSON.parse(apnsPayload(note, 3)).dispatch).toEqual({ kind: 'chat', i: 41 });
    expect(JSON.parse(apnsPayload(note, 3)).aps['thread-id']).toBe('chat');
    for (const bad of ['', 'dev-a1', tag.toUpperCase(), tag + '0']) {   // only 32 lower-case hex characters
      expect(JSON.parse(apnsPayload(note, 3, bad)).dispatch).toEqual({ kind: 'chat', i: 41 });
    }
    const big = apnsPayload({ kind: 'notify', title: 'T'.repeat(500), body: '"'.repeat(5000), group: 'thread:' + 't'.repeat(64) }, 0, tag);
    expect(Buffer.byteLength(big)).toBeLessThanOrEqual(4096);   // the 4096-byte rule holds with the tag in it
    expect(JSON.parse(big).dispatch.from).toBe(tag);
  });

  it('apns-from-v1: the tag is HMAC-SHA256(SHA-256(cookie value), "dispatch-push-v1|<id>"), 16 bytes in hex', () => {
    const token = 'test-token-0123456789';
    const id = 'iphone-0001';
    const cookie = deviceCookieValue(token, id);
    const key = crypto.createHash('sha256').update(cookie).digest();
    const want = crypto.createHmac('sha256', key).update(`dispatch-push-v1|${id}`).digest('hex').slice(0, 32);
    expect(pushFromTag(token, id)).toBe(want);
    // The vector of the app's test (DispatchKit PushFromTagTests): the same cookie gives the same tag.
    expect(cookie).toBe(PUSH_TAG_VECTOR.cookie);
    expect(pushFromTag(token, id)).toBe(PUSH_TAG_VECTOR.tag);
    // Never the prove route's answer for any nonce: another prefix.
    const prove = crypto.createHmac('sha256', key).update(`dispatch-prove-v1|${'0'.repeat(64)}|${id}`).digest('hex');
    expect(prove.slice(0, 32)).not.toBe(want);
    expect(pushFromTag(token, 'iphone-0002')).not.toBe(want);
    expect(pushFromTag('another-token-012345', id)).not.toBe(want);
  });

  it('a body of 5,000 quote marks, control characters or emoji gives valid JSON of at most 4096 bytes', () => {
    for (const ch of ['"', '\u0001', '😀']) {
      const p = apnsPayload({ kind: 'notify', title: 'T'.repeat(500), body: ch.repeat(5000), group: 'thread:t1' }, 0);
      expect(Buffer.byteLength(p)).toBeLessThanOrEqual(4096);
      const body: string = JSON.parse(p).aps.alert.body;
      expect(body.length).toBeGreaterThan(0);
      expect(wellFormed(body)).toBe(true);   // no half of an emoji
    }
  });

  it('clips the title to 200 code points and the body to 1,000, and a lone surrogate becomes U+FFFD', () => {
    const p = JSON.parse(apnsPayload({ kind: 'notify', title: '😀'.repeat(300), body: `a\uD800b${'c'.repeat(2000)}`, group: 'thread:t1' }, 0));
    expect(Array.from(p.aps.alert.title)).toHaveLength(200);
    expect(Array.from(p.aps.alert.body)).toHaveLength(1000);
    expect(p.aps.alert.body.startsWith('a�b')).toBe(true);
  });
});
