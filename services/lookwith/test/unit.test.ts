import { describe, expect, it, vi } from 'vitest';

// room.ts imports `cloudflare:workers`; give the pure helpers a stand-in base class.
vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const { mergeItems, capSnapshot, appendB64, tailB64, recordWrongPin } = await import('../src/room');
const { parseViewerFrame, cleanName, nameKey, isShareConfig, colorFor, PRESENCE_COLORS, OWNER_COLOR, LIMITS, SHARE_ID_RE, normalizePin, isValidPin, formatPin, pickConfig, setOpen, cleanOpens, mergeOpens, parseHostFrame } = await import('../src/protocol');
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

describe('shared open state (a tool call or a step fold opened for everyone)', () => {
  it('accepts an open toggle with a valid key and a boolean; extra keys never travel on', () => {
    expect(parseViewerFrame(JSON.stringify({ t: 'open', key: 'tool:toolu_01AB', open: true, who: { id: 'x' } }))).toEqual({ t: 'open', key: 'tool:toolu_01AB', open: true });
    expect(parseViewerFrame(JSON.stringify({ t: 'open', key: 'fold:s-12.3', open: false }))).toEqual({ t: 'open', key: 'fold:s-12.3', open: false });
  });
  it('refuses a bad key or a non-boolean', () => {
    const bad = (f: Record<string, unknown>) => parseViewerFrame(JSON.stringify({ t: 'open', ...f }));
    expect(bad({ key: 'tool:a b', open: true })).toBeNull();
    expect(bad({ key: '', open: true })).toBeNull();
    expect(bad({ key: 'x'.repeat(LIMITS.openKeyMaxChars + 1), open: true })).toBeNull();
    expect(bad({ key: 'tool:1', open: 'yes' })).toBeNull();
    expect(bad({ key: 5, open: true })).toBeNull();
    expect(bad({ open: true })).toBeNull();
    // A viewer never sends the whole set; only the room and the host do.
    expect(parseViewerFrame(JSON.stringify({ t: 'opens', state: { 'tool:1': true } }))).toBeNull();
  });
  it('limits: 10 toggles a second per sender, 500 keys a room', () => {
    expect(LIMITS.openPerSecond).toBe(10);
    expect(LIMITS.openKeysMax).toBe(500);
    expect(LIMITS.openKeyMaxChars).toBe(160);
  });
  it('setOpen keeps the newest key last and drops the oldest past the cap', () => {
    let s: Record<string, boolean> = {};
    for (let i = 0; i < LIMITS.openKeysMax + 5; i++) s = setOpen(s, `tool:${i}`, i % 2 === 0);
    expect(Object.keys(s)).toHaveLength(LIMITS.openKeysMax);
    expect(s['tool:0']).toBeUndefined();
    expect(Object.keys(s).at(-1)).toBe(`tool:${LIMITS.openKeysMax + 4}`);
    s = setOpen(s, 'tool:5', true); // a known key moves to the end (it is the newest now)
    expect(Object.keys(s).at(-1)).toBe('tool:5');
  });
  it('cleanOpens keeps valid keys with boolean values, at most the cap (the newest)', () => {
    expect(cleanOpens({ 'tool:1': true, 'bad key': true, 'fold:2': 'x', 'group:3': false })).toEqual({ 'tool:1': true, 'group:3': false });
    expect(cleanOpens(null)).toBeNull();
    expect(cleanOpens([1])).toBeNull();
    const many = Object.fromEntries(Array.from({ length: LIMITS.openKeysMax + 3 }, (_, i) => [`tool:${i}`, true]));
    const out = cleanOpens(many)!;
    expect(Object.keys(out)).toHaveLength(LIMITS.openKeysMax);
    expect(out['tool:0']).toBeUndefined();
  });
  it('mergeOpens: the base wins for a key both know; the extra fills the rest', () => {
    expect(mergeOpens({ 'tool:1': false }, { 'tool:1': true, 'tool:2': true })).toEqual({ 'tool:1': false, 'tool:2': true });
  });
  it('the host may send open and opens frames', () => {
    expect(parseHostFrame(JSON.stringify({ t: 'open', key: 'tool:1', open: true }))).not.toBeNull();
    expect(parseHostFrame(JSON.stringify({ t: 'opens', state: {} }))).not.toBeNull();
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
