import { describe, expect, it, vi } from 'vitest';

// room.ts imports `cloudflare:workers`; give the pure helpers a stand-in base class.
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { mergeItems, capSnapshot, appendB64, tailB64, recordWrongPin } = await import('../src/room');
const { parseViewerFrame, cleanName, nameKey, isShareConfig, colorFor, PRESENCE_COLORS, OWNER_COLOR, LIMITS, SHARE_ID_RE, normalizePin, isValidPin, formatPin, pickConfig } = await import('../src/protocol');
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
  it('accepts cancel and edit of my prompt, with a well-formed pid only; extra keys (a vid) never travel on', () => {
    expect(parseViewerFrame(JSON.stringify({ t: 'cancel-prompt', pid: 'abc234', vid: 'someone-else' }))).toEqual({ t: 'cancel-prompt', pid: 'abc234' });
    expect(parseViewerFrame(JSON.stringify({ t: 'edit-prompt', pid: 'abc234', text: 'new', vid: 'x' }))).toEqual({ t: 'edit-prompt', pid: 'abc234', text: 'new' });
    expect(parseViewerFrame(JSON.stringify({ t: 'cancel-prompt', pid: '../x' }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'cancel-prompt' }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'edit-prompt', pid: 'abc234' }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'edit-prompt', pid: 'abc234', text: 5 }))).toBeNull();
  });
  it('accepts activity with a boolean only; extra keys (a who, a time) never travel on', () => {
    expect(parseViewerFrame(JSON.stringify({ t: 'activity', visible: true }))).toEqual({ t: 'activity', visible: true });
    expect(parseViewerFrame(JSON.stringify({ t: 'activity', visible: false, who: { id: 'owner' }, at: 1 }))).toEqual({ t: 'activity', visible: false });
    expect(parseViewerFrame(JSON.stringify({ t: 'activity', visible: 'yes' }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'activity', visible: 1 }))).toBeNull();
    expect(parseViewerFrame(JSON.stringify({ t: 'activity' }))).toBeNull();
    expect(LIMITS.activityPerSecond).toBe(2);
  });
  it('keeps a precise Pretty anchor (path, part fractions, character, pixel offset) and drops unknown keys', () => {
    const cursor = { item: '11514', fx: 0.4, fy: 0.2, path: ['tool:toolu_01AB', 'tool:toolu_01AB:output'], px: 0.3, py: 0.6, ch: 42, dx: 3.5, dy: -2, extra: 'x' };
    const f = parseViewerFrame(JSON.stringify({ t: 'presence', cursor, sel: null }));
    expect(f).toEqual({ t: 'presence', cursor: { item: '11514', fx: 0.4, fy: 0.2, path: ['tool:toolu_01AB', 'tool:toolu_01AB:output'], px: 0.3, py: 0.6, ch: 42, dx: 3.5, dy: -2 }, sel: null });
  });
  it('refuses a precise anchor with a bad optional field', () => {
    const bad = (over: Record<string, unknown>) => parseViewerFrame(JSON.stringify({ t: 'presence', cursor: { item: '4', fx: 0, fy: 0, ...over }, sel: null }));
    expect(bad({ path: 'tool:1' })).toBeNull();
    expect(bad({ path: ['ok', 'has space'] })).toBeNull();
    expect(bad({ path: ['a'.repeat(LIMITS.anchorPartMaxChars + 1)] })).toBeNull();
    expect(bad({ path: Array.from({ length: LIMITS.anchorPathMax + 1 }, (_, i) => `p${i}`) })).toBeNull();
    expect(bad({ ch: -1 })).toBeNull();
    expect(bad({ ch: 1.5 })).toBeNull();
    expect(bad({ dx: 1e6 })).toBeNull();
    expect(bad({ px: 3 })).toBeNull();
    expect(bad({ path: [] })).not.toBeNull();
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
  it('refuses names that mix scripts (look-alike letters)', () => {
    expect(cleanName('D\u0430vid Webber')).toBeNull(); // Cyrillic a in a Latin name
    expect(cleanName('\u0391lice')).toBeNull(); // Greek capital alpha
    expect(cleanName('Ivan \u0418\u0432\u0430\u043d')).toBeNull();
    expect(cleanName('\u0418\u0432\u0430\u043d')).toBe('\u0418\u0432\u0430\u043d'); // all Cyrillic is fine
    expect(cleanName('\u5c71\u7530 \u305f\u308d\u3046')).toBe('\u5c71\u7530 \u305f\u308d\u3046'); // Han + Hiragana (Japanese) is one writing system
    expect(cleanName('R2-D2')).toBe('R2-D2');
  });
  it('refuses reserved names after trailing punctuation and a leading "the "', () => {
    for (const bad of ['Owner.', 'owner..', 'The owner', 'THE OWNER.', 'host', 'The Host', 'Dispatch', 'admin_', 'System-']) expect(cleanName(bad)).toBeNull();
    expect(cleanName('The David.', ['David'])).toBeNull();
    expect(cleanName('the david w', ['David W.'])).toBeNull(); // the owner name is compared the same way
    expect(cleanName('Theo')).toBe('Theo');
    expect(cleanName('The Rock')).toBe('The Rock');
    expect(cleanName('Hosta')).toBe('Hosta');
  });
  it('gives one key for names that read the same', () => {
    expect(nameKey('The Ana.')).toBe(nameKey('ana'));
    expect(nameKey('Ana')).not.toBe(nameKey('Anna'));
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

describe('PIN lock counters', () => {
  const fresh = () => ({ wrongTotal: 0, ipWrong: {}, ipLockedUntil: {}, globalWrong: [], globalLockedUntil: 0, lockedIps: [] } as any);
  it('locks one IP after 5 wrong PINs in the window', () => {
    const m = fresh();
    for (let i = 0; i < 5; i++) expect(recordWrongPin(m, '1.1.1.1', 1000 + i)).toBe('wrong');
    expect(m.ipLockedUntil['1.1.1.1']).toBe(1004 + LIMITS.pinLockMs);
    expect(m.globalLockedUntil).toBe(0);
  });
  it('an IP that was locked before never counts toward the share-wide lock again', () => {
    const m = fresh();
    let now = 0;
    // One IP: lock, wait out the lock, lock again, many times. Its later guesses stay out of the share lock.
    for (let round = 0; round < 12; round++) {
      for (let i = 0; i < 5; i++) recordWrongPin(m, '6.6.6.6', now += 1);
      now += LIMITS.pinLockMs + 1;
    }
    expect(m.globalWrong.length).toBeLessThanOrEqual(LIMITS.pinWrongPerWindow);
    expect(m.globalLockedUntil).toBe(0);
  });
  it('a locked-before IP does not add to the share-wide count, a new IP does', () => {
    const m = fresh();
    m.lockedIps = ['6.6.6.6'];
    m.globalWrong = Array.from({ length: LIMITS.pinWrongGlobalPerWindow - 1 }, () => 1);
    recordWrongPin(m, '6.6.6.6', 2);
    expect(m.globalLockedUntil).toBe(0);
    recordWrongPin(m, '7.7.7.7', 3);
    expect(m.globalLockedUntil).toBe(3 + LIMITS.pinLockMs);
  });
  it('the total still ends the share, from any IP', () => {
    const m = fresh();
    m.wrongTotal = LIMITS.pinWrongTotal - 1;
    m.lockedIps = ['6.6.6.6'];
    expect(recordWrongPin(m, '6.6.6.6', 1)).toBe('ended');
  });
  it('reads an older record with no lockedIps', () => {
    const m = fresh();
    delete m.lockedIps;
    for (let i = 0; i < 5; i++) recordWrongPin(m, '1.1.1.1', i);
    expect(m.lockedIps).toEqual(['1.1.1.1']);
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

describe('live text frames (protocol)', () => {
  it('cleanLive copies the known fields and refuses a bad frame', async () => {
    const { cleanLive, LIVE_LIMITS, parseHostFrame } = await import('../src/protocol');
    expect(parseHostFrame(JSON.stringify({ t: 'live', seq: 0, blocks: [] }))).not.toBeNull();
    expect(cleanLive({ t: 'live', seq: 3, blocks: [{ key: 'b1', kind: 'tool', at: 2, text: 'x', name: 'Bash', id: 'tu1', full: true, junk: 1 }] }))
      .toEqual({ t: 'live', seq: 3, blocks: [{ key: 'b1', kind: 'tool', at: 2, text: 'x', name: 'Bash', id: 'tu1', full: true }] });
    expect(cleanLive({ t: 'live', seq: -1, blocks: [] })).toBeNull();
    expect(cleanLive({ t: 'live', seq: 1, blocks: [{ key: '', kind: 'text', at: 0, text: '' }] })).toBeNull();
    expect(cleanLive({ t: 'live', seq: 1, blocks: [{ key: 'k', kind: 'text', at: -1, text: '' }] })).toBeNull();
    expect(cleanLive({ t: 'live', seq: 1, blocks: [{ key: 'k', kind: 'text', at: 0, text: 'y'.repeat(LIVE_LIMITS.blockMaxChars + 1) }] })).toBeNull();
    const many = Array.from({ length: LIVE_LIMITS.blocksMax + 1 }, (_, i) => ({ key: `k${i}`, kind: 'text', at: 0, text: '' }));
    expect(cleanLive({ t: 'live', seq: 1, blocks: many })).toBeNull();
  });

  it('applyLive appends at the end, mends from an offset, starts a late block at a full tail, and drops ended blocks', async () => {
    const { applyLive } = await import('../src/protocol');
    let s = applyLive([], { t: 'live', seq: 1, blocks: [{ key: 'a', kind: 'text', at: 0, text: 'Hello ' }] });
    s = applyLive(s, { t: 'live', seq: 1, blocks: [{ key: 'a', kind: 'text', at: 6, text: 'world ' }] });
    expect(s).toEqual([{ key: 'a', kind: 'text', base: 0, text: 'Hello world ' }]);
    // The host masked a secret that finished: the text changes from that offset.
    s = applyLive(s, { t: 'live', seq: 1, blocks: [{ key: 'a', kind: 'text', at: 6, text: '•••• ok ' }] });
    expect(s[0].text).toBe('Hello •••• ok ');
    // A part past what the page has (a missed frame) waits for the next full frame.
    expect(applyLive(s, { t: 'live', seq: 1, blocks: [{ key: 'a', kind: 'text', at: 50, text: 'x' }] })[0].text).toBe('Hello •••• ok ');
    // A late page: the tail of a long block.
    expect(applyLive([], { t: 'live', seq: 1, blocks: [{ key: 'b', kind: 'thinking', at: 900, text: 'tail', full: true }] }))
      .toEqual([{ key: 'b', kind: 'thinking', base: 900, text: 'tail' }]);
    expect(applyLive([], { t: 'live', seq: 1, blocks: [{ key: 'b', kind: 'thinking', at: 900, text: 'tail' }] })).toEqual([]);
    // A block not listed has ended.
    expect(applyLive(s, { t: 'live', seq: 2, blocks: [] })).toEqual([]);
  });
});
