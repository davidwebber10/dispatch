// Older pages of a Pretty share (2026-12-02, "load previous doesn't exist on the relay"): the protocol's checks of
// the new frames, and the room's snapshot flag.
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const P = await import('../src/protocol');
const { capSnapshot } = await import('../src/room');

const item = (seq: number, text = 'x') => ({ id: String(seq), seq, kind: 'user', at: '2026-12-02T10:00:00.000Z', payload: { type: 'user', text } });

describe('the older request (viewer → room)', () => {
  it('takes a rid, a whole `before` and a limit up to the page cap; extra keys (a vid) never travel on', () => {
    expect(P.parseViewerFrame(JSON.stringify({ t: 'older', rid: 'r1', before: 121, limit: 100, vid: 'forged' })))
      .toEqual({ t: 'older', rid: 'r1', before: 121, limit: 100 });
  });
  it('refuses a bad rid, a bad before, or a limit past the cap', () => {
    for (const bad of [
      { rid: 'bad id', before: 5, limit: 10 }, { rid: 'r', before: 0, limit: 10 }, { rid: 'r', before: 1.5, limit: 10 },
      { rid: 'r', before: '9', limit: 10 }, { rid: 'r', before: 5, limit: 0 }, { rid: 'r', before: 5, limit: P.OLDER_LIMITS.pageMax + 1 },
      { rid: 'r', before: 5 }, { rid: 'r', before: Number.MAX_SAFE_INTEGER + 2, limit: 10 },
    ]) expect(P.parseViewerFrame(JSON.stringify({ t: 'older', ...bad })), JSON.stringify(bad)).toBeNull();
  });
});

describe('the older answer (host → room → the asking viewer)', () => {
  it('keeps only the known fields (no vid) of a good page', () => {
    const ans = P.cleanOlderAnswer({ t: 'older-res', vid: 'v1', rid: 'r1', ok: true, items: [item(3), item(4)], hasMore: true, next: 3, extra: 1 });
    expect(ans).toEqual({ rid: 'r1', ok: true, items: [item(3), item(4)], hasMore: true, next: 3 });
  });
  it('keeps an error answer', () => {
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: false, error: 'Too many requests.' })).toEqual({ rid: 'r1', ok: false, error: 'Too many requests.' });
  });
  it('refuses a page past the item cap or the byte cap, an item with no id, a bad next or hasMore', () => {
    const many = Array.from({ length: P.OLDER_LIMITS.pageMax + 1 }, (_, i) => item(i + 1));
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: true, items: many, hasMore: true, next: 1 })).toBeNull();
    // Counted in UTF-8 bytes: 3 bytes a character here.
    const big = [item(1, '€'.repeat(Math.ceil(P.OLDER_LIMITS.answerMaxBytes / 3) + 10))];
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: true, items: big, hasMore: false, next: 1 })).toBeNull();
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: true, items: [{ seq: 1, payload: {} }], hasMore: false, next: 1 })).toBeNull();
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: true, items: [item(1)], hasMore: 'yes', next: 1 })).toBeNull();
    expect(P.cleanOlderAnswer({ rid: 'r1', ok: true, items: [item(1)], hasMore: false, next: -1 })).toBeNull();
    expect(P.cleanOlderAnswer({ rid: 'bad rid', ok: true, items: [], hasMore: false, next: 0 })).toBeNull();
  });
  it('the host may send it (parseHostFrame lets it through to the room)', () => {
    expect(P.parseHostFrame(JSON.stringify({ t: 'older-res', vid: 'v', rid: 'r', ok: true, items: [], hasMore: false, next: 0 }))).not.toBeNull();
  });
});

describe('the snapshot says whether older items exist', () => {
  it('the room keeps the flag, and sets it when its own cap drops items', () => {
    const small = { t: 'snapshot' as const, kind: 'pretty' as const, title: 't', busy: false, items: [item(5)], older: false };
    expect(capSnapshot(small)).toEqual(small);
    const huge = Array.from({ length: 40 }, (_, i) => item(i + 1, 'y'.repeat(80 * 1024)));
    const capped = capSnapshot({ ...small, items: huge }) as { items: unknown[]; older?: boolean };
    expect(capped.items.length).toBeLessThan(40);
    expect(capped.older).toBe(true);
  });
  it('a snapshot from an older host (no flag) stays without one: that host cannot answer older requests', () => {
    const huge = Array.from({ length: 40 }, (_, i) => item(i + 1, 'y'.repeat(80 * 1024)));
    const capped = capSnapshot({ t: 'snapshot', kind: 'pretty', title: 't', busy: false, items: huge }) as { older?: boolean };
    expect('older' in capped).toBe(false);
  });
});
