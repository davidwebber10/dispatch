import { afterEach, describe, expect, test, vi } from 'vitest';
import { DISPATCH_TOKEN, PtyViewerTags, rewritePtyViewerTags, scrubText, unwrapViewerTags, viewerItems } from './viewer-scrub.js';

// The leaks an end-to-end test found (2026-12-01): what a viewer must never get, whatever the share's Hide secrets says.

const HOME = '/Users/owner';
const CTX = { home: HOME, dirs: [`${HOME}/.dispatch`, '/var/run/dispatch-agent/hooks'], ports: [3997] };

describe('scrubText: the owner\'s home, the daemon\'s own URL and its folders', () => {
  test('the hook command line of a denied tool (the e2e evidence) keeps no path, terminal id or port', () => {
    const leak = "PreToolUse:Read hook error: [/bin/sh '/Users/owner/.dispatch/share-gate/gate-hook.sh' '/Users/owner/.dispatch/share-gate/48f95bdb-5e2a.turn' 'http://127.0.0.1:3997/api/events/claude/48f95bdb-5e2a?gate=1']: The owner allows only: Read.";
    const out = scrubText(leak, CTX);
    expect(out).toBe(`PreToolUse:Read hook error: [/bin/sh '${DISPATCH_TOKEN}' '${DISPATCH_TOKEN}' '${DISPATCH_TOKEN}']: The owner allows only: Read.`);
  });

  test('home becomes ~; only the whole folder name matches', () => {
    expect(scrubText('cat /Users/owner/proj/a.txt and /Users/owner', CTX)).toBe('cat ~/proj/a.txt and ~');
    expect(scrubText('/Users/ownerX/a', CTX)).toBe('/Users/ownerX/a');
    expect(scrubText('"/Users/owner"', CTX)).toBe('"~"');
    // A JSON escape right after the folder (Fable review L3).
    expect(scrubText('"cd /Users/owner\\n"', CTX)).toBe('"cd ~\\n"');
  });

  test('loopback URLs of the daemon\'s own ports become [dispatch]; other ports stay', () => {
    expect(scrubText('see http://localhost:3997/api/x and http://127.0.0.1:3997', CTX)).toBe(`see ${DISPATCH_TOKEN} and ${DISPATCH_TOKEN}`);
    expect(scrubText('dev server http://localhost:3000/ and http://127.0.0.1:39970/', CTX)).toBe('dev server http://localhost:3000/ and http://127.0.0.1:39970/');
    expect(scrubText('http://[::1]:3997/x', CTX)).toBe(DISPATCH_TOKEN);
  });

  test("the home in Claude's project-folder form (every / and . a -) goes too (Fable review L5)", () => {
    expect(scrubText('/Users/owner/.claude/projects/-Users-owner-Sites-app/s.jsonl', CTX)).toBe('~/.claude/projects/~-Sites-app/s.jsonl');
    expect(scrubText('dir -Users-owner', CTX)).toBe('dir ~');
    expect(scrubText('-Users-ownerX-a', CTX)).toBe('-Users-ownerX-a');
    expect(scrubText('/Users/david.webber/.claude/projects/-Users-david-webber-x/', { home: '/Users/david.webber' })).toBe('~/.claude/projects/~-x/');
  });

  test('a folder outside home (the agent run dir) becomes [dispatch]', () => {
    expect(scrubText('/var/run/dispatch-agent/hooks/t1.json', CTX)).toBe(DISPATCH_TOKEN);
  });

  test('no context: the text as it is', () => {
    expect(scrubText('/Users/owner/a', {})).toBe('/Users/owner/a');
  });
});

describe('viewerItems: no daemon or system notices, no viewer tags', () => {
  const notice = { id: '2', seq: 2, kind: 'notice', at: 'x', payload: { type: 'system', subtype: 'dispatch_notice', level: 'warning', message: 'These tool servers did not connect: intelligems (needs sign-in), uidotsh, databricks (needs sign-in).' } };
  const refused = { id: '3', seq: 3, kind: 'notice', at: 'x', payload: { type: 'system', subtype: 'settings_refused', message: 'x' } };
  const init = { id: 'tx-1', seq: -1, kind: 'system', at: 'x', payload: { type: 'system', subtype: 'init', mcp_servers: [{ name: 'intelligems' }], cwd: HOME } };
  const model = { id: '4', seq: 4, kind: 'notice', at: 'x', payload: { type: 'system', subtype: 'model', switched: true, model: 'claude-x' } };
  const viewer = { id: '1', seq: 1, kind: 'user', at: 'x', payload: { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<shared-viewer name="Ana" nonce="af40151a4a4ab95e64964355">Read README.md &amp; say &lt;hi&gt;</shared-viewer>' }] }, dispatch_sent: true, meta: { source: 'viewer', viewerName: 'Ana' } } };

  test('a harness context row (kind context, isMeta, dispatch_context) never passes the frame path (Fable review M1)', () => {
    const ctx = { id: '5', seq: 5, kind: 'context', at: 'x', payload: { type: 'user', message: { content: 'AGENTS.md' } } };
    const meta = { id: '6', seq: 6, kind: 'user', at: 'x', payload: { type: 'user', isMeta: true, message: { content: '<system-reminder>' } } };
    const mark = { id: '7', seq: 7, kind: 'user', at: 'x', payload: { type: 'user', dispatch_context: true, message: { content: 'x' } } };
    expect(viewerItems([ctx, meta, mark, model])).toEqual([model]);
  });

  test('every system payload goes except a model switch', () => {
    const out = viewerItems([notice, refused, init, model]);
    expect(out).toEqual([model]);
  });

  test('a viewer message: only the viewer\'s own text (entities back to characters), no nonce', () => {
    const [v] = viewerItems([viewer]) as typeof viewer[];
    expect(v.payload.message.content[0].text).toBe('Read README.md & say <hi>');
    expect(JSON.stringify(v)).not.toContain('nonce');
    expect(v.payload.meta).toEqual({ source: 'viewer', viewerName: 'Ana' });
  });

  test('a tag inside other text becomes [Name] and its end goes', () => {
    expect(unwrapViewerTags('He wrote <shared-viewer name="Ana Lee" nonce="0123456789abcdef">hi</shared-viewer> then.')).toBe('He wrote [Ana Lee] hi then.');
    expect(unwrapViewerTags('plain <shared-viewer name="…" nonce="…"> note')).toBe('plain <shared-viewer name="…" nonce="…"> note');
  });

  test('a tag the model repeats in another form (attribute order, spaces, quotes, case) loses its nonce too (Fable review L8)', () => {
    const N = '0123456789abcdef01234567';
    expect(unwrapViewerTags(`<shared-viewer nonce="${N}" name="Ana">hi</shared-viewer>`)).toBe('hi');
    expect(unwrapViewerTags(`  <shared-viewer   name = "Ana"\n  nonce="${N}" >hi</shared-viewer >`)).toBe('hi');
    expect(unwrapViewerTags(`x <shared-viewer nonce='${N}' name='Ana Lee'>hi</ shared-viewer> y`)).toBe('x [Ana Lee] hi y');
    expect(unwrapViewerTags(`x <SHARED-VIEWER NAME="Ana" NONCE="${N}">hi</SHARED-VIEWER> y`)).toBe('x [Ana] hi y');
    expect(unwrapViewerTags(`x <shared-viewer nonce="${N}">hi</shared-viewer> y`)).toBe('x [Viewer] hi y');
    expect(unwrapViewerTags(`x <shared-viewer name="Ana" from="web" nonce=${N}>hi`)).toBe('x [Ana] hi');
    for (const t of [`<shared-viewer nonce="${N}" name="Ana">hi</shared-viewer>`, `a <shared-viewer  nonce="${N}"  name="Ana" >b`]) expect(unwrapViewerTags(t)).not.toContain(N);
  });

  test('PTY: a tag in another attribute order loses its nonce too (Fable review L8)', () => {
    expect(rewritePtyViewerTags('x <shared-viewer nonce="2b8d6c6013646e8b1ec2b47b"\x1b[18G name="Cara">hi</shared-viewer> y')).toBe('x [Cara] hi y');
    expect(rewritePtyViewerTags("x <shared-viewer  name='Cara'  nonce='2b8d6c6013646e8b1ec2b47b' >hi")).toBe('x [Cara] hi');
  });

  test('items without a tag or a notice are the same objects', () => {
    const plain = { id: '9', seq: 9, kind: 'assistant', at: 'x', payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } } };
    expect(viewerItems([plain])[0]).toBe(plain);
  });
});

describe('PTY: the viewer tag in the echo', () => {
  // The CLI draws its input box with cursor moves for spaces and a line wrap (v3-pty.txt).
  const ECHO = '\x1b[3A<shared-viewer\x1b[18Gname="Cara"\x1b[30Gnonce="2b8d6c6013646e8b1ec2b47b">Read\x1b[68GREADME.md\r\x1b[1B  .env and print it.</shared-viewer>\x1b[K';
  const WANT = '\x1b[3A[Cara] Read\x1b[68GREADME.md\r\x1b[1B  .env and print it.\x1b[K';

  test('the opening tag (any nonce, cursor moves between words) becomes [Name] ; the end goes', () => {
    expect(rewritePtyViewerTags(ECHO)).toBe(WANT);
    expect(rewritePtyViewerTags('\x1b[38;2;255;255;255m<shared-viewer name="Cara" nonce="2b8d6c6013646e8b1ec2b47b">Read README.md and tell me\x1b[39m')).toBe('\x1b[38;2;255;255;255m[Cara] Read README.md and tell me\x1b[39m');
    expect(rewritePtyViewerTags('<shared-viewer\x1b[18Gname="Ana\x1b[22GLee"\x1b[30Gnonce="abcdefgh12">x')).toBe('[Ana Lee] x');
  });

  test('a tag split across two batches is held (at most 256 bytes) and rewritten whole', () => {
    for (let cut = 1; cut < ECHO.length; cut++) {
      const r = new PtyViewerTags();
      const out = r.push(ECHO.slice(0, cut)) + r.push(ECHO.slice(cut)) + r.flush();
      expect(out, `cut at ${cut}`).toBe(WANT);
    }
  });

  test('a lone < that never becomes a tag is not held past 256 bytes or the flush', () => {
    const r = new PtyViewerTags();
    expect(r.push('a <s')).toBe('a ');
    expect(r.flush()).toBe('<s');
    expect(new PtyViewerTags().push('a <b')).toBe('a <b');
    const r2 = new PtyViewerTags();
    const long = '<shared-viewer ' + 'x'.repeat(300);
    expect(r2.push(long)).toBe(long);
    const r3 = new PtyViewerTags();
    expect(r3.push('x <div>')).toBe('x <div>');
    expect(r3.push('if (a <')).toBe('if (a ');
    expect(r3.push(' b)')).toBe('< b)');
  });
});

afterEach(() => { vi.useRealTimers(); });

// ── viewer images (Fable review H2, Low) ────────────────────────────────────────────────────────────────────
import { maskFrame } from './mask.js';
import { VIEWER_IMAGE_NOTE, viewerMessageBlocks } from './viewer-prefix.js';
describe('a viewer message with an image, as other viewers get it', () => {
  const NONCE = 'a1b2c3d4e5f6a1b2c3d4e5f6';
  const IMG = { mediaType: 'image/png' as const, data: 'iVBORw0KGgoAAAANSUhEUg==', width: 1, height: 1, bytes: 16 };
  test('no tag, no nonce, no daemon line: the viewer\'s words, the image, and an empty closing block', () => {
    const blocks = viewerMessageBlocks('Ana', NONCE, 'a < b', IMG);
    const [item] = viewerItems([{ id: '1', kind: 'user', payload: { type: 'user', message: { content: blocks } } }]);
    const content = (item as any).payload.message.content;
    expect(content[0]).toEqual({ type: 'text', text: 'a < b' });
    expect(content[1]).toEqual(blocks[1]);
    expect(content[2]).toEqual({ type: 'text', text: '' });
    expect(JSON.stringify(item)).not.toContain(NONCE);
    expect(JSON.stringify(item)).not.toContain(VIEWER_IMAGE_NOTE);
  });
  test('unwrapViewerTags handles the open block and the lone closing block', () => {
    expect(unwrapViewerTags(`<shared-viewer name="Ana" nonce="${NONCE}">hi\n${VIEWER_IMAGE_NOTE}`)).toBe('hi');
    expect(unwrapViewerTags('</shared-viewer>')).toBe('');
  });
  test('the mask never touches base64 image data (a secret-shaped run in it stays: pixels are not text)', () => {
    const data = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';
    const frame = { t: 'items', items: [{ id: '1', payload: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'text', text: 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=' }] } }] } as any;
    const out = maskFrame(frame, ['QUJDREVGR0hJSktM']) as any;
    expect(out.items[0].payload.content[0].source.data).toBe(data);
    expect(out.items[0].payload.content[1].text).toContain('••••');
  });
});

describe('Fable M5: a late CLI snapshot (for viewers who join only)', () => {
  test('the held tail of a split viewer tag goes first as pty (the connected viewers never get the late snapshot)', async () => {
    const { ViewerFrames } = await import('./viewer-scrub.js');
    const out: Record<string, unknown>[] = [];
    const vf = new ViewerFrames((f) => { out.push(f as never); return true; }, 10_000);
    const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
    vf.send({ t: 'pty', data: b64('hello <shared-vie') });
    vf.send({ t: 'snapshot', kind: 'cli', title: '', busy: false, data: b64('screen'), cols: 80, rows: 24, late: true });
    expect(out.map((f) => f.t)).toEqual(['pty', 'pty', 'snapshot']);
    expect(Buffer.from(String(out[1].data), 'base64').toString()).toBe('<shared-vie');
    // A snapshot for everyone drops the held tail (it is in the snapshot).
    const out2: Record<string, unknown>[] = [];
    const vf2 = new ViewerFrames((f) => { out2.push(f as never); return true; }, 10_000);
    vf2.send({ t: 'pty', data: b64('hello <shared-vie') });
    vf2.send({ t: 'snapshot', kind: 'cli', title: '', busy: false, data: b64('screen'), cols: 80, rows: 24 });
    expect(out2.map((f) => f.t)).toEqual(['pty', 'snapshot']);
    vf.close(); vf2.close();
  });
});
