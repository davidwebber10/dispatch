// Share tabs (docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md): the protocol's checks of the
// new frames, and the room's pure helpers for them.
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

const P = await import('../src/protocol');
const { tabsAfterConfig } = await import('../src/room');

const card = (over: Record<string, unknown> = {}) => ({ id: 'c1', title: 'Run it', kind: 'text', at: '2026-12-02T10:00:00.000Z', body: 'hello', ...over });

describe('tab ids and config', () => {
  it('takes "files" and "<plugin>:<tab>" only', () => {
    expect(P.isTabId('files')).toBe(true);
    expect(P.isTabId('previews:inbox')).toBe(true);
    for (const bad of ['', 'Files', 'previews', 'previews:', ':inbox', 'a:b:c', 'x'.repeat(100), 'pre views:inbox', 7]) expect(P.isTabId(bad), String(bad)).toBe(false);
  });
  it('a config may carry a tabs list; an old config without one stays valid', () => {
    const base = { mode: 'view', tools: [], expiresAt: null, title: 't' };
    expect(P.isShareConfig(base)).toBe(true);
    expect(P.isShareConfig({ ...base, tabs: ['files', 'previews:inbox'] })).toBe(true);
    expect(P.isShareConfig({ ...base, tabs: ['nope'] })).toBe(false);
    expect(P.isShareConfig({ ...base, tabs: 'files' })).toBe(false);
    expect(P.isShareConfig({ ...base, tabs: Array.from({ length: P.TAB_LIMITS.tabsMax + 1 }, (_, i) => `p${i}:t`) })).toBe(false);
  });
  it('pickConfig keeps the tabs unless the patch names them', () => {
    const base = { mode: 'view' as const, tools: [], expiresAt: null, title: 't', tabs: ['files'] };
    expect(P.pickConfig({ title: 'x' }, base).tabs).toEqual(['files']);
    expect(P.pickConfig({ tabs: [] }, base).tabs).toEqual([]);
  });
});

describe('tab info (labels, icons, hints)', () => {
  it('Fable L4: hints from the sealed meta: own tab ids only, cut to the limit', () => {
    const h = P.cleanHints({ 'previews:inbox': 'h'.repeat(500), files: 'Your files', 'bad id!': 'x', other: 4, __proto__: { x: 'y' } }, ['previews:inbox', 'files']);
    expect(h['previews:inbox'].length).toBe(P.TAB_LIMITS.hintMaxChars);
    expect(h.files).toBe('Your files');
    expect(Object.keys(h).sort()).toEqual(['files', 'previews:inbox']);
    expect(P.cleanHints('nope', ['files'])).toEqual({});
  });
  it('keeps only tabs that are on, with a known icon, and cuts long text', () => {
    const list = P.cleanTabs([
      { id: 'previews:inbox', label: 'Inbox', icon: 'tray', hint: 'h'.repeat(500), extra: 'x' },
      { id: 'files', label: 'Files', icon: 'folder' },
      { id: 'other:tab', label: 'Other', icon: 'tray' },
      { id: 'previews:bad', label: 'Bad', icon: 'skull' },
    ], ['previews:inbox', 'files', 'previews:bad']);
    expect(list.map((t) => t.id)).toEqual(['previews:inbox', 'files', 'previews:bad']);
    expect(list[0]).not.toHaveProperty('hint'); // the hint goes sealed, in the meta frame (Fable L4)
    expect(list[0]).not.toHaveProperty('extra');
    expect(list[2].icon).toBe('squares-four'); // an unknown icon becomes the plain one
  });
  it('drops a tab whose label is empty', () => {
    expect(P.cleanTabs([{ id: 'files', label: '  ', icon: 'folder' }], ['files'])).toEqual([]);
  });
});

describe('cards', () => {
  it('keeps the known fields of each kind', () => {
    expect(P.cleanCard(card({ extra: 1 }))).toEqual(card());
    expect(P.cleanCard(card({ kind: 'command', body: ['ls', 'pwd'] }))?.body).toEqual(['ls', 'pwd']);
    expect(P.cleanCard(card({ kind: 'steps', body: [{ text: 'a', command: 'ls', x: 1 }, { text: 'b' }] }))?.body).toEqual([{ text: 'a', command: 'ls' }, { text: 'b' }]);
    expect(P.cleanCard(card({ kind: 'table', body: [['a', 'b'], ['1', '2']] }))?.body).toEqual([['a', 'b'], ['1', '2']]);
    expect(P.cleanCard(card({ kind: 'code', body: 'x', lang: 'ts' }))).toMatchObject({ lang: 'ts' });
    expect(P.cleanCard(card({ note: 'n' }))).toMatchObject({ note: 'n' });
  });
  it('refuses an unknown kind, an html kind and a non-string body', () => {
    expect(P.cleanCard(card({ kind: 'html', body: '<b>x</b>' }))).toBeNull();
    expect(P.cleanCard(card({ kind: 'text', body: 3 }))).toBeNull();
    expect(P.cleanCard(card({ kind: 'command', body: [1] }))).toBeNull();
    expect(P.cleanCard({ ...card(), id: undefined })).toBeNull();
  });
  it('links: http and https only, no user name or password', () => {
    expect(P.cleanCard(card({ kind: 'link', body: 'https://example.com/a' }))).not.toBeNull();
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'https://u:p@example.com/', 'https://u@example.com/', 'ftp://example.com', 'not a url']) {
      expect(P.cleanCard(card({ kind: 'link', body: bad })), bad).toBeNull();
    }
  });
  it('images: png, jpeg, gif or webp, base64, under the image cap; never svg', () => {
    const ok = { mediaType: 'image/png', data: 'iVBORw0KGgo=' };
    expect(P.cleanCard(card({ kind: 'image', body: ok }))?.body).toEqual(ok);
    expect(P.cleanCard(card({ kind: 'image', body: { mediaType: 'image/svg+xml', data: 'PHN2Zz4=' } }))).toBeNull();
    expect(P.cleanCard(card({ kind: 'image', body: { mediaType: 'image/png', data: 'not base64!' } }))).toBeNull();
    expect(P.cleanCard(card({ kind: 'image', body: { mediaType: 'image/png', data: 'A'.repeat(P.TAB_LIMITS.cardImageMaxChars + 4) } }))).toBeNull();
  });
  it('the tab cap holds more than one full image', () => {
    expect(P.TAB_LIMITS.tabMaxBytes).toBeGreaterThan(P.TAB_LIMITS.cardImageMaxChars * 2);
  });
  it('cleanCards drops bad cards and keeps the newest past the count and byte caps', () => {
    const many = Array.from({ length: P.TAB_LIMITS.cardsMax + 5 }, (_, i) => card({ id: `c${i}` }));
    const out = P.cleanCards([...many, { bad: true }]);
    expect(out.length).toBe(P.TAB_LIMITS.cardsMax);
    expect(out[0].id).toBe('c5');
    expect(out.at(-1)!.id).toBe(`c${P.TAB_LIMITS.cardsMax + 4}`);
    const big = Array.from({ length: 20 }, (_, i) => card({ id: `b${i}`, body: 'x'.repeat(60_000) }));
    const capped = P.cleanCards(big);
    expect(new TextEncoder().encode(JSON.stringify(capped)).length).toBeLessThanOrEqual(P.TAB_LIMITS.tabMaxBytes);
    expect(capped.at(-1)!.id).toBe('b19');
    expect(P.cleanCards('nope')).toEqual([]);
  });
});

describe('Files frames', () => {
  it('parses a viewer request: list or read, a relative path, a request id', () => {
    expect(P.parseViewerFrame(JSON.stringify({ t: 'files', rid: 'r1', op: 'list', path: '' }))).toEqual({ t: 'files', rid: 'r1', op: 'list', path: '' });
    expect(P.parseViewerFrame(JSON.stringify({ t: 'files', rid: 'r1', op: 'read', path: 'src/a.ts', x: 1 }))).toEqual({ t: 'files', rid: 'r1', op: 'read', path: 'src/a.ts' });
    for (const bad of [
      { t: 'files', rid: 'r1', op: 'write', path: 'a' },
      { t: 'files', rid: 'bad id!', op: 'list', path: '' },
      { t: 'files', rid: 'r1', op: 'read', path: 'x'.repeat(P.TAB_LIMITS.filesPathMaxChars + 1) },
      { t: 'files', rid: 'r1', op: 'read', path: 3 },
    ]) expect(P.parseViewerFrame(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
  });
  it('cleans an answer: entries, a file, or an error; nothing else travels', () => {
    expect(P.cleanFilesAnswer({ rid: 'r', path: '', ok: true, entries: [{ name: 'src', dir: true, x: 1 }, { name: 'a.ts', dir: false, size: 3 }], more: true, vid: 'v' }))
      .toEqual({ rid: 'r', path: '', ok: true, entries: [{ name: 'src', dir: true }, { name: 'a.ts', dir: false, size: 3 }], more: true });
    expect(P.cleanFilesAnswer({ rid: 'r', path: 'a.ts', ok: true, file: { name: 'a.ts', text: 'x', size: 1 } }))
      .toEqual({ rid: 'r', path: 'a.ts', ok: true, file: { name: 'a.ts', text: 'x', size: 1 } });
    expect(P.cleanFilesAnswer({ rid: 'r', path: 'a', ok: false, error: 'no' })).toEqual({ rid: 'r', path: 'a', ok: false, error: 'no' });
    expect(P.cleanFilesAnswer({ rid: 'r', path: 'a', ok: true })).toBeNull();
    const huge = 'x'.repeat(P.TAB_LIMITS.filesTextMaxBytes + 1);
    expect(P.cleanFilesAnswer({ rid: 'r', path: 'a', ok: true, file: { name: 'a', text: huge, size: huge.length } })).toBeNull();
  });
  it('a host may send tabs, tab and files-res frames', () => {
    for (const t of ['tabs', 'tab', 'files-res']) expect(P.parseHostFrame(JSON.stringify({ t })), t).not.toBeNull();
  });
});

describe('tabsAfterConfig (the room on a config change)', () => {
  it('names the tabs the change turned off, so their cached cards go at once', () => {
    expect(tabsAfterConfig(['files', 'previews:inbox'], ['files'])).toEqual({ removed: ['previews:inbox'] });
    expect(tabsAfterConfig(undefined, ['files'])).toEqual({ removed: [] });
    expect(tabsAfterConfig(['files'], undefined)).toEqual({ removed: ['files'] });
  });
});
