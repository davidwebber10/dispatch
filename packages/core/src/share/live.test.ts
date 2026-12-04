import { describe, expect, test } from 'vitest';
import { applyLive, cleanLive, LIVE_LIMITS, type LiveFrame, type LiveText } from './protocol.js';
import { LiveStream, liveText, settledText } from './live.js';

const SECRET = 'SUPERSECRETVALUE123';
const KEY = `dtk_${'a'.repeat(43)}`;

/** The page's text of each block after the frames (the viewer's own fold). */
function fold(frames: (LiveFrame | null)[]): LiveText[] {
  let s: LiveText[] = [];
  for (const f of frames) if (f) s = applyLive(s, cleanLive(JSON.parse(JSON.stringify(f)))!);
  return s;
}

describe('settledText: the part of a streaming text that may be shown', () => {
  test('holds back the word that is not finished', () => {
    expect(settledText('Hello wor', [])).toBe('Hello ');
    expect(settledText('Hello world\n', [])).toBe('Hello world\n');
    expect(settledText('nospace', [])).toBe('');
  });

  test('holds back the head of a secret that has white space in it', () => {
    expect(settledText('my pass is correct horse ', ['correct horse battery staple'])).toBe('my pass is ');
    expect(settledText('my pass is correct horse battery staple ', ['correct horse battery staple'])).toBe('my pass is correct horse battery staple ');
  });

  test('holds back a viewer tag that is not closed', () => {
    expect(settledText('ok <shared-viewer name="Ana" nonce=', [])).toBe('ok ');
    expect(settledText('ok <SHARED-VIEWER nonce="abc1 23', [])).toBe('ok ');
    expect(settledText('ok <shared-viewer name="Ana" nonce="abc12345">hi ', [])).toBe('ok <shared-viewer name="Ana" nonce="abc12345">hi ');
  });
});

describe('liveText: settled, then masked as a whole', () => {
  test('a known secret and a thread key are masked; the unfinished word is not shown', () => {
    expect(liveText(`key ${SECRET} and ${KEY} plus SUPERSEC`, 'text', [SECRET], {})).toBe('key •••• and dtk_[redacted] plus ');
  });
  test('a tool input masks the JSON form of a secret too', () => {
    const quoted = 'pa"ss\\word12';
    expect(liveText(`{"pw": "pa\\"ss\\\\word12", `, 'tool', [quoted], {})).toBe('{"pw": "••••", ');
  });
  test('a tool input: a home path before a JSON escape, an escaped slash, and a \\u-escaped secret are caught (Fable review L3)', () => {
    const scrub = { home: '/Users/me', dirs: ['/Users/me/.dispatch'] };
    expect(liveText('{"command": "cat /Users/me\\nls", ', 'tool', [], scrub)).toBe('{"command": "cat ~\\nls", ');
    expect(liveText('{"p": "/Users/me\\"x", ', 'tool', [], scrub)).toBe('{"p": "~\\"x", ');
    expect(liveText('{"p": "\\/Users\\/me\\/x.txt", ', 'tool', [], scrub)).toBe('{"p": "~/x.txt", ');
    expect(liveText('{"p": "\\/Users\\/me\\/.dispatch\\/k", ', 'tool', [], scrub)).toBe('{"p": "[dispatch]", ');
    expect(liveText(`{"k": "SUPERSECRETVALUE\\u0031\\u0032\\u0033", `, 'tool', [SECRET], scrub)).toBe('{"k": "••••", ');
    expect(liveText(`{"k": "\\u0053UPERSECRETVALUE123", `, 'tool', [SECRET], scrub)).toBe('{"k": "••••", ');
    // A JSON escape that stays an escape: a quote, a backslash, a line end.
    expect(liveText('{"a": "x\\u0022y\\u005cz\\u000a", ', 'tool', [], scrub)).toBe('{"a": "x\\"y\\\\z\\n", ');
  });
  test('the owner\'s home and a viewer tag are scrubbed', () => {
    expect(liveText('see /Users/me/x.txt and <shared-viewer name="Ana" nonce="abc12345">hi</shared-viewer> ', 'text', [], { home: '/Users/me' }))
      .toBe('see ~/x.txt and [Ana] hi ');
  });
});

describe('LiveStream: the frames of one share', () => {
  test('first a block from 0, then only what was added; an unchanged state sends nothing', () => {
    const ls = new LiveStream();
    const f1 = ls.frame([{ key: 'b1', kind: 'text', text: 'Hello ' }], 4, 1000);
    expect(f1).toEqual({ t: 'live', seq: 4, blocks: [{ key: 'b1', kind: 'text', at: 0, text: 'Hello ', full: true }] });
    const f2 = ls.frame([{ key: 'b1', kind: 'text', text: 'Hello world ' }], 4, 1100);
    expect(f2).toEqual({ t: 'live', seq: 4, blocks: [{ key: 'b1', kind: 'text', at: 6, text: 'world ' }] });
    expect(ls.frame([{ key: 'b1', kind: 'text', text: 'Hello world ' }], 4, 1200)).toBeNull();
    expect(fold([f1, f2])[0].text).toBe('Hello world ');
  });

  test('a text that changed before its end (a secret masked when it finished) is sent from the change', () => {
    const ls = new LiveStream();
    const f1 = ls.frame([{ key: 'b1', kind: 'text', text: 'a b c ' }], 1, 0);
    const f2 = ls.frame([{ key: 'b1', kind: 'text', text: 'a •••• d ' }], 1, 100);
    expect(f2!.blocks[0]).toMatchObject({ at: 2, text: '•••• d ' });
    expect(fold([f1, f2])[0].text).toBe('a •••• d ');
  });

  test('a block that ended is left out; the seq moves on', () => {
    const ls = new LiveStream();
    ls.frame([{ key: 'b1', kind: 'text', text: 'x ' }], 1, 0);
    expect(ls.frame([], 2, 100)).toEqual({ t: 'live', seq: 2, blocks: [] });
    expect(ls.frame([], 2, 200)).toBeNull();
    expect(ls.open).toBe(false);
  });

  test('a long block sends its tail; a reset or 2 s sends the whole tail again, which a page that has the text splices in place', () => {
    const ls = new LiveStream();
    const long = 'w '.repeat(LIVE_LIMITS.blockMaxChars); // 2 × the cap
    const f1 = ls.frame([{ key: 'b1', kind: 'text', text: long }], 1, 0)!;
    expect(f1.blocks[0]).toMatchObject({ at: long.length - LIVE_LIMITS.blockMaxChars, full: true });
    expect(f1.blocks[0].text.length).toBe(LIVE_LIMITS.blockMaxChars);
    const late = fold([f1]);
    expect(late[0].base).toBe(long.length - LIVE_LIMITS.blockMaxChars);
    // A page that had the whole text keeps it whole after a full frame.
    const whole: LiveText[] = [{ key: 'b1', kind: 'text', base: 0, text: long }];
    const f2 = ls.frame([{ key: 'b1', kind: 'text', text: `${long}end ` }], 1, 2500)!;
    expect(f2.blocks[0].full).toBe(true);
    expect(applyLive(whole, f2)[0]).toMatchObject({ base: 0, text: `${long}end ` });
    ls.reset();
    expect(ls.frame([{ key: 'b1', kind: 'text', text: `${long}end ` }], 1, 2600)!.blocks[0].full).toBe(true);
  });

  test('a tool block carries its name and id; at most blocksMax blocks, the newest', () => {
    const ls = new LiveStream();
    const f = ls.frame([{ key: 'b1', kind: 'tool', text: '{"a": ', name: 'Bash', id: 'tu1' }], 1, 0)!;
    expect(f.blocks[0]).toMatchObject({ name: 'Bash', id: 'tu1', kind: 'tool' });
    const many = Array.from({ length: LIVE_LIMITS.blocksMax + 2 }, (_, i) => ({ key: `k${i}`, kind: 'text' as const, text: `${i} ` }));
    const g = new LiveStream().frame(many, 1, 0)!;
    expect(g.blocks.map((b) => b.key)).toEqual(many.slice(-LIVE_LIMITS.blocksMax).map((b) => b.key));
    expect(cleanLive(JSON.parse(JSON.stringify(g)))).not.toBeNull();
  });
});
