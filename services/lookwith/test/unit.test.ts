import { describe, expect, it, vi } from 'vitest';

// room.ts imports `cloudflare:workers`; give the pure helpers a stand-in base class.
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { mergeItems, capSnapshot, appendB64, tailB64 } = await import('../src/room');
const { parseViewerFrame, cleanName, isShareConfig, colorFor, PRESENCE_COLORS, OWNER_COLOR, LIMITS, SHARE_ID_RE, normalizePin, isValidPin, formatPin, pickConfig } = await import('../src/protocol');
const { hashPin, safeEqual, randomId, sha256Hex } = await import('../src/crypto');

describe('mergeItems', () => {
  it('upserts by id and keeps first-seen order', () => {
    const out = mergeItems([{ id: '1', v: 'a' }, { id: '2', v: 'b' }], [{ id: '2', v: 'B' }, { id: '3', v: 'c' }]);
    expect(out).toEqual([{ id: '1', v: 'a' }, { id: '2', v: 'B' }, { id: '3', v: 'c' }]);
  });
  it('appends items with no id', () => {
    expect(mergeItems([{ id: '1' }], [{ x: 1 }, { x: 2 }])).toEqual([{ id: '1' }, { x: 1 }, { x: 2 }]);
  });
});

describe('capSnapshot', () => {
  it('drops the oldest Pretty items past the cap', () => {
    const big = 'x'.repeat(300_000);
    const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i), big }));
    const out = capSnapshot({ t: 'snapshot', kind: 'pretty', title: 't', busy: false, items });
    if (out.kind !== 'pretty') throw new Error('kind');
    expect(new TextEncoder().encode(JSON.stringify(out.items)).length).toBeLessThanOrEqual(LIMITS.snapshotMaxBytes);
    expect((out.items.at(-1) as { id: string }).id).toBe('9');
    expect((out.items[0] as { id: string }).id).not.toBe('0');
  });
  it('counts bytes, not characters', () => {
    const wide = '\u00e9'.repeat(200_000); // 2 bytes each in UTF-8
    const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i), wide }));
    const out = capSnapshot({ t: 'snapshot', kind: 'pretty', title: 't', busy: false, items });
    if (out.kind !== 'pretty') throw new Error('kind');
    expect(new TextEncoder().encode(JSON.stringify(out)).length).toBeLessThanOrEqual(LIMITS.snapshotMaxBytes);
  });
  it('keeps the CLI scrollback tail', () => {
    const data = btoa('a'.repeat(LIMITS.ptyScrollbackMaxBytes) + 'END');
    const out = capSnapshot({ t: 'snapshot', kind: 'cli', title: 't', busy: false, data, cols: 80, rows: 24 });
    if (out.kind !== 'cli') throw new Error('kind');
    const text = atob(out.data);
    expect(text.length).toBe(LIMITS.ptyScrollbackMaxBytes);
    expect(text.endsWith('END')).toBe(true);
  });
});

describe('base64 helpers', () => {
  it('appends bytes', () => expect(atob(appendB64(btoa('ab'), btoa('cd')))).toBe('abcd'));
  it('tails bytes', () => expect(atob(tailB64(btoa('abcdef'), 2))).toBe('ef'));
});

describe('parseViewerFrame', () => {
  it('accepts a prompt', () => expect(parseViewerFrame('{"t":"prompt","text":"hi"}')).toEqual({ t: 'prompt', text: 'hi' }));
  it('accepts Pretty and CLI presence', () => {
    expect(parseViewerFrame(JSON.stringify({ t: 'presence', cursor: { item: '4', fx: 0.2, fy: 0.9 }, sel: { item: '4', start: 2, end: 9 } }))).not.toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'presence', cursor: { col: 3, row: 40 }, sel: { start: { col: 0, row: 1 }, end: { col: 5, row: 2 } } }))).not.toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'presence', cursor: null, sel: null }))).toEqual({ t: 'presence', cursor: null, sel: null });
  });
  it('rejects junk', () => {
    expect(parseViewerFrame('nope')).toBeNull();
    expect(parseViewerFrame('{"t":"snapshot"}')).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'presence', cursor: { item: '4', fx: 'a', fy: 0 }, sel: null }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'presence', cursor: null, sel: { item: '4', start: 9, end: 2 } }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'prompt', text: 'x'.repeat(LIMITS.promptMaxBytes * 2) }))).toBeNull();
  });
});

describe('cleanName / isShareConfig / colors', () => {
  it('cleans names', () => {
    expect(cleanName('  Ana  ')).toBe('Ana');
    expect(cleanName('Ana\u0007')).toBeNull();
    expect(cleanName('')).toBeNull();
    expect(cleanName(5)).toBeNull();
    expect(cleanName('x'.repeat(100))).toBeNull();
    expect(cleanName('Ｄａｖｉｄ', ['David'])).toBeNull(); // NFKC folds full-width letters before the reserved check
    expect(cleanName('Owner')).toBeNull();
    expect(cleanName('x\u2028y')).toBeNull();
    expect(cleanName('José Ü. Lee-Kim')).toBe('José Ü. Lee-Kim');
  });
  it('checks configs', () => {
    expect(isShareConfig({ mode: 'view', tools: [], expiresAt: null, title: 't' })).toBe(true);
    expect(isShareConfig({ mode: 'edit', tools: [], expiresAt: null, title: 't' })).toBe(false);
    expect(isShareConfig({ mode: 'view', tools: [1], expiresAt: null, title: 't' })).toBe(false);
  });
  it('picks a stable palette color, never the owner color', () => {
    expect(colorFor('abc')).toBe(colorFor('abc'));
    expect(PRESENCE_COLORS).toContain(colorFor('zzz'));
    expect(PRESENCE_COLORS).not.toContain(OWNER_COLOR);
  });
  it('whitelists config fields', () => {
    const base = { mode: 'view' as const, tools: [], expiresAt: null, title: 't' };
    expect(pickConfig({ mode: 'interact', pinHash: 'x' } as never, base)).toEqual({ ...base, mode: 'interact' });
  });
});

describe('PIN', () => {
  it('normalizes case, spaces and dashes', () => expect(normalizePin(' k7q2-m4xp ')).toBe('K7Q2M4XP'));
  it('accepts 8 characters from the alphabet only', () => {
    expect(isValidPin('K7Q2M4XP')).toBe(true);
    expect(isValidPin('K7Q2M4X')).toBe(false);
    expect(isValidPin('K7Q2M4X0')).toBe(false); // 0 is a look-alike, not in the alphabet
    expect(isValidPin('K7Q2M4XI')).toBe(false);
  });
  it('formats as XXXX-XXXX', () => expect(formatPin('K7Q2M4XP')).toBe('K7Q2-M4XP'));
});

describe('crypto', () => {
  it('hashes the PIN as sha256(salt + pin)', async () => {
    expect(await hashPin('00ff', '123456')).toBe(await sha256Hex('00ff123456'));
  });
  it('compares safely', async () => {
    expect(await safeEqual('abc', 'abc')).toBe(true);
    expect(await safeEqual('abc', 'abd')).toBe(false);
    expect(await safeEqual('abc', 'abcd')).toBe(false);
  });
  it('makes base32 ids', () => {
    expect(SHARE_ID_RE.test(randomId(12))).toBe(true);
  });
});
