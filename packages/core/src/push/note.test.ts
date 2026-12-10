import { describe, expect, it } from 'vitest';
import { apnsPayload, webPayload } from './note.js';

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

  it('apns-device-v1: the payload names the device that receives it, and nothing else changes', () => {
    const note = { kind: 'chat' as const, title: 'Chat', body: 'Hello', group: 'chat', i: 41 };
    expect(JSON.parse(apnsPayload(note, 3, 'dev-a1')).dispatch).toEqual({ kind: 'chat', i: 41, device: 'dev-a1' });
    expect(JSON.parse(apnsPayload(note, 3)).dispatch).toEqual({ kind: 'chat', i: 41 });
    expect(JSON.parse(apnsPayload(note, 3, '')).dispatch).toEqual({ kind: 'chat', i: 41 });   // never an empty string
    const p = apnsPayload({ kind: 'notify', title: 'T'.repeat(500), body: '"'.repeat(5000), group: 'thread:t1' }, 0, 'd'.repeat(64));
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(4096);   // the 4096-byte rule holds with the device id in it
    expect(JSON.parse(p).dispatch.device).toBe('d'.repeat(64));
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
