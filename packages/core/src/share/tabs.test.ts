// Share tabs (docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md, with the Fable review): the
// daemon's tab sources. The Inbox tab is built HERE from the stored documents (by the stamped writer); the
// Files tab lists git-tracked files one level at a time with the rules of readProjectCodeFile.
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as pluginData from '../db/plugin-data.js';
import { PathPolicy, type PathPolicyContext } from '../files/path-policy.js';
import { getShare, insertShare, updateShare } from './store.js';
import { INBOX_TAB, ShareFiles, ShareTabsSource, filesProblem, inboxCards, inboxSecretTexts, publishedCards, setPublishedCards } from './tabs.js';
import { parseManifest } from '../plugins/manifest.js';
import { toolDeniedSync } from './tool-gate.js';
import { ViewerFrames } from './viewer-scrub.js';

const T1 = { terminalId: 't1', sessionId: 's1', label: 'one' };
const T2 = { terminalId: 't2', sessionId: 's1', label: 'two' };
const doc = (key: string, value: Record<string, unknown>, writer: pluginData.Writer | null): pluginData.PluginDoc =>
  ({ key, value, writer, updatedAt: '2026-12-02T12:00:00.000Z', bytes: 1 });
const at = (min: number) => new Date(Date.UTC(2026, 11, 2, 10, min)).toISOString();

describe('inboxCards: what this thread put in the Inbox, as cards', () => {
  test('selects by the stamped writer, never the body terminalId; oldest first', () => {
    const docs = [
      doc('preview:b', { id: 'b', title: 'Second', kind: 'text', text: 'two', createdAt: at(2), terminalId: 't1' }, T1),
      doc('preview:a', { id: 'a', title: 'First', kind: 'command', commands: ['npm test'], text: 'npm test', createdAt: at(1) }, T1),
      doc('preview:c', { id: 'c', title: 'Claims t1', kind: 'text', text: 'not mine', createdAt: at(3), terminalId: 't1' }, T2),
      doc('preview:d', { id: 'd', title: 'Owner', kind: 'text', text: 'no writer', createdAt: at(4), terminalId: 't1' }, null),
      doc('settings', { x: 1 }, T1),
    ];
    const cards = inboxCards(docs, 't1', null);
    expect(cards.map((c) => c.id)).toEqual(['a', 'b']);
    expect(cards[0]).toMatchObject({ kind: 'command', body: ['npm test'], title: 'First', at: at(1) });
  });

  test('never a secret, by the document kind', () => {
    const docs = [doc('preview:s', { id: 's', title: 'Key', kind: 'secret', text: 'sk-live-123456789', createdAt: at(1) }, T1)];
    expect(inboxCards(docs, 't1', null)).toEqual([]);
    expect(inboxSecretTexts(docs)).toEqual(['sk-live-123456789']);
    expect(inboxSecretTexts([doc('preview:s', { kind: 'secret', text: null, expired: true }, T1)])).toEqual([]);
  });

  test('history off: only items made at or after the share began', () => {
    const docs = [
      doc('preview:a', { id: 'a', title: 'Old', kind: 'text', text: 'x', createdAt: at(1) }, T1),
      doc('preview:b', { id: 'b', title: 'New', kind: 'text', text: 'y', createdAt: at(5) }, T1),
    ];
    expect(inboxCards(docs, 't1', Date.parse(at(3))).map((c) => c.id)).toEqual(['b']);
  });

  test('each kind becomes a card the viewer page can draw; html and other files show their names only', () => {
    const docs = [
      doc('preview:1', { id: '1', title: 'L', kind: 'link', url: 'https://example.com/x', text: 'https://example.com/x', createdAt: at(1) }, T1),
      doc('preview:2', { id: '2', title: 'C', kind: 'code', text: 'const a = 1;', language: 'ts', createdAt: at(2) }, T1),
      doc('preview:3', { id: '3', title: 'S', kind: 'steps', steps: [{ text: 'one', command: 'ls' }], text: '1. one', createdAt: at(3) }, T1),
      doc('preview:4', { id: '4', title: 'T', kind: 'table', text: 'a,b\n1,"2,3"', createdAt: at(4) }, T1),
      doc('preview:5', { id: '5', title: 'D', kind: 'doc', text: '# Hi', note: 'a note', createdAt: at(5) }, T1),
      doc('preview:6', { id: '6', title: 'Page', files: [{ fileId: 'f1', name: 'report.html', mime: 'text/html', size: 10 }], text: null, createdAt: at(6) }, T1),
      doc('preview:7', { id: '7', title: 'Diff', kind: 'diff', text: '+a\n-b', createdAt: at(7) }, T1),
    ];
    const cards = inboxCards(docs, 't1', null);
    expect(cards.map((c) => c.kind)).toEqual(['link', 'code', 'steps', 'table', 'markdown', 'text', 'diff']);
    expect(cards[1]).toMatchObject({ lang: 'ts' });
    expect(cards[3].body).toEqual([['a', 'b'], ['1', '2,3']]);
    expect(cards[4]).toMatchObject({ note: 'a note', body: '# Hi' });
    expect(cards[5].body).toMatch(/report\.html/);
    expect(cards[5].body).toMatch(/owner's Mac/);
  });

  test('images show inline through the image reader (png, jpeg, gif, webp only)', () => {
    const docs = [doc('preview:i', { id: 'i', title: 'Shot', kind: 'images', files: [{ fileId: 'f1', name: 'a.png', mime: 'image/png', size: 3 }, { fileId: 'f2', name: 'b.svg', mime: 'image/svg+xml', size: 3 }], createdAt: at(1) }, T1)];
    const cards = inboxCards(docs, 't1', null, (fileId) => (fileId === 'f1' ? { mediaType: 'image/png', data: 'iVBORw0KGgo=' } : null));
    expect(cards.map((c) => c.kind)).toEqual(['image', 'text']);
    expect(cards[0].body).toEqual({ mediaType: 'image/png', data: 'iVBORw0KGgo=' });
    expect(cards[1].body).toMatch(/b\.svg/);
  });
});

describe('the stored writer survives the owner marking an item seen', () => {
  test('a write with no writer keeps the one before it', () => {
    const db = new Database(':memory:'); initSchema(db);
    pluginData.setDoc(db, 'previews', 'preview:a', { title: 'x' }, T1);
    pluginData.setDoc(db, 'previews', 'preview:a', { title: 'x', seenAt: 'now' }, null);
    expect(pluginData.getDoc(db, 'previews', 'preview:a')!.writer).toEqual(T1);
    pluginData.setDoc(db, 'previews', 'preview:a', { title: 'y' }, T2);
    expect(pluginData.getDoc(db, 'previews', 'preview:a')!.writer).toEqual(T2);
  });
});

describe('the share row keeps its tabs; published cards are stored per plugin tab and thread', () => {
  test('tabs round trip, and a patch changes them', () => {
    const db = new Database(':memory:'); initSchema(db);
    insertShare(db, { id: 'aaaaaaaaaaaa', terminalId: 't1', kind: 'pretty', mode: 'view', tools: [], approval: 'filter', history: false, startSeq: 0, pin: 'K7Q2M4XP', expiresAt: null, createdAt: 1, tabs: ['files'] });
    expect(getShare(db, 'aaaaaaaaaaaa')!.tabs).toEqual(['files']);
    updateShare(db, 'aaaaaaaaaaaa', { tools: [], approval: 'filter', expiresAt: null, tabs: [] });
    expect(getShare(db, 'aaaaaaaaaaaa')!.tabs).toEqual([]);
    updateShare(db, 'aaaaaaaaaaaa', { tools: [], approval: 'filter', expiresAt: null });
    expect(getShare(db, 'aaaaaaaaaaaa')!.tabs).toEqual([]);
  });
  test('published cards', () => {
    const db = new Database(':memory:'); initSchema(db);
    setPublishedCards(db, 'notes', 'list', 't1', [{ id: 'a', title: 'x', kind: 'text', at: at(1), body: 'b' }]);
    expect(publishedCards(db, 'notes', 'list', 't1')).toHaveLength(1);
    expect(publishedCards(db, 'notes', 'list', 't2')).toEqual([]);
    setPublishedCards(db, 'notes', 'list', 't1', []);
    expect(publishedCards(db, 'notes', 'list', 't1')).toEqual([]);
  });
});

describe('manifest: the share block', () => {
  const m = (share: unknown) => parseManifest(JSON.stringify({ id: 'p', name: 'P', version: '1', share }), 'p');
  test('takes tabs with a known icon and short text', () => {
    const r = m({ tabs: [{ id: 'list', label: 'List', icon: 'list-checks', hint: 'What the thread lists.' }] });
    expect(r.ok && r.manifest.share).toEqual({ tabs: [{ id: 'list', label: 'List', icon: 'list-checks', hint: 'What the thread lists.' }] });
  });
  test('refuses an unknown icon, a long label or hint, and a bad id', () => {
    expect(m({ tabs: [{ id: 'list', label: 'List', icon: 'skull' }] }).ok).toBe(false);
    expect(m({ tabs: [{ id: 'list', label: 'L'.repeat(25), icon: 'tray' }] }).ok).toBe(false);
    expect(m({ tabs: [{ id: 'list', label: 'L', icon: 'tray', hint: 'h'.repeat(161) }] }).ok).toBe(false);
    expect(m({ tabs: [{ id: 'Bad Id', label: 'L', icon: 'tray' }] }).ok).toBe(false);
  });
  test('the Inbox plugin declares its tab', () => {
    const raw = fs.readFileSync(path.resolve(__dirname, '../../../plugins/previews/plugin.json'), 'utf8');
    const r = parseManifest(raw, 'previews');
    expect(r.ok && r.manifest.share?.tabs.map((t) => t.id)).toEqual(['inbox']);
  });
});

describe('the viewer-turn gate: no Inbox drop of project files', () => {
  test('preview with paths is denied; preview with text passes', () => {
    const turn = { shareId: 's', nonce: 'n', name: 'Ana', tools: ['mcp__plugin-previews__*'], phase: 'open' as const, cwd: '/tmp' };
    const ctx = { fetch: { ownHosts: [], ownPorts: [] } };
    expect(toolDeniedSync(turn, 'mcp__plugin-previews__preview', { paths: ['src/a.ts'] }, ctx)).toMatch(/files/);
    expect(toolDeniedSync(turn, 'mcp__plugin-previews__preview', { text: 'hi', paths: [] }, ctx)).toBeNull();
  });
});

describe('ViewerFrames: tab and Files frames lose the viewer tag', () => {
  test('a card text with a viewer tag goes out without the nonce', () => {
    const out: any[] = [];
    const vf = new ViewerFrames((f) => { out.push(f); return true; });
    vf.send({ t: 'tab', tab: 'previews:inbox', cards: [{ id: 'a', title: 'x', kind: 'text', at: 'T', body: '<shared-viewer name="Ana" nonce="abcdef0123456789abcdef01">hi</shared-viewer>' }] });
    vf.send({ t: 'files-res', vid: 'v', rid: 'r', path: 'a', ok: true, file: { name: 'a', size: 1, text: 'x <shared-viewer name="Ana" nonce="abcdef0123456789abcdef01">hi</shared-viewer>' } });
    expect(JSON.stringify(out)).not.toContain('nonce');
  });
});

// ── Files ─────────────────────────────────────────────────────────────────────

let tmp: string; let home: string; let proj: string; let dataDir: string;
const git = (...args: string[]) => execFileSync('git', ['-C', proj, ...args], { stdio: 'pipe' });
const ctx = (): PathPolicyContext => ({ hosted: false, profile: 'developer', home, dataDir, appDir: null, projectDirs: () => [proj] });
const files = () => new ShareFiles({ policy: new PathPolicy(ctx), secretRoots: { home, dataDir } });

describe('Files: the switch', () => {
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-files-')));
    home = path.join(tmp, 'home'); dataDir = path.join(home, '.dispatch'); proj = path.join(home, 'p');
    fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(dataDir, { recursive: true });
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('refused for the home folder, a parent of it, no folder, and a folder that is not a git work tree', () => {
    expect(filesProblem(home, home)).toMatch(/home/);
    expect(filesProblem(tmp, home)).toMatch(/home/);
    expect(filesProblem(null, home)).toMatch(/folder/);
    expect(filesProblem(proj, home)).toMatch(/git/);
    git('init', '-q');
    expect(filesProblem(proj, home)).toBeNull();
  });
});

describe('Files: listing and reading', () => {
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-files-')));
    home = path.join(tmp, 'home'); dataDir = path.join(home, '.dispatch'); proj = path.join(home, 'p');
    for (const d of [path.join(proj, 'src', 'deep'), path.join(proj, 'config'), path.join(proj, '.github'), dataDir, path.join(tmp, 'out')]) fs.mkdirSync(d, { recursive: true });
    const w = (rel: string, text: string) => fs.writeFileSync(path.join(proj, rel), text);
    w('README.md', '# Readme\n'); w('src/a.ts', 'export const a = 1;\n'); w('src/deep/b.ts', 'b'); w('.env', 'API_KEY=x');
    w('config/.env.local', 'K=1'); w('config/id_rsa', 'KEY'); w('config/app.json', '{}'); w('.github/ci.yml', 'x');
    w('src/secret.pem', 'PEM'); w('untracked.txt', 'not in git'); w('src/big.txt', 'x'.repeat(300 * 1024)); w('src/bin.dat', 'a\0b');
    fs.writeFileSync(path.join(tmp, 'out', 'private.txt'), 'outside');
    fs.symlinkSync(path.join(tmp, 'out', 'private.txt'), path.join(proj, 'src', 'link.txt'));
    fs.linkSync(path.join(tmp, 'out', 'private.txt'), path.join(proj, 'src', 'hard.ts')); // a second name of an outside file
    git('init', '-q');
    git('add', '-f', 'README.md', 'src/a.ts', 'src/deep/b.ts', '.env', 'config/.env.local', 'config/id_rsa', 'config/app.json', '.github/ci.yml', 'src/secret.pem', 'src/big.txt', 'src/bin.dat', 'src/link.txt', 'src/hard.ts');
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('one level at a time: git-tracked only, no hidden or secret names, folders first', async () => {
    const f = files();
    const top = await f.list(proj, '');
    expect(top).toMatchObject({ ok: true });
    if (!('entries' in top)) throw new Error('no entries');
    expect(top.entries.map((e) => `${e.dir ? 'd' : 'f'}:${e.name}`)).toEqual(['d:config', 'd:src', 'f:README.md']);
    const src = await f.list(proj, 'src');
    if (!('entries' in src)) throw new Error('no entries');
    expect(src.entries.map((e) => e.name)).toEqual(['deep', 'a.ts', 'big.txt', 'bin.dat', 'hard.ts', 'link.txt']);
    const cfg = await f.list(proj, 'config');
    if (!('entries' in cfg)) throw new Error('no entries');
    expect(cfg.entries.map((e) => e.name)).toEqual(['app.json']);
  });

  test('refuses ..; absolute paths; hidden, secret and untracked files; a folder case trick', async () => {
    const f = files();
    for (const p of ['..', '../x', '/etc/passwd', proj + '/README.md', '.env', 'config/.env.local', 'config/id_rsa', 'src/secret.pem', 'untracked.txt', '.github/ci.yml', 'SRC/a.ts', 'src/../.env', 'src//a.ts']) {
      const r = await f.read(proj, p);
      expect(r.ok, p).toBe(false);
    }
    for (const p of ['..', '.github', '/', 'nope']) expect((await f.list(proj, p)).ok, p).toBe(false);
  });

  test('reads text only, at most 256 KB; no symlink out of the folder, no hard link, no binary', async () => {
    const f = files();
    expect(await f.read(proj, 'src/a.ts')).toEqual({ ok: true, file: { name: 'a.ts', text: 'export const a = 1;\n', size: 20 } });
    expect((await f.read(proj, 'src/deep/b.ts')).ok).toBe(true);
    for (const p of ['src/big.txt', 'src/link.txt', 'src/hard.ts', 'src/bin.dat']) expect((await f.read(proj, p)).ok, p).toBe(false);
  });

  test('the repository\'s own config never runs a command: core.fsmonitor stays off for the switch and the list', async () => {
    const marker = path.join(tmp, 'out', 'ran');
    const hook = path.join(tmp, 'out', 'fsmonitor.sh');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    git('config', 'core.fsmonitor', hook);
    expect(filesProblem(proj, home)).toBeNull();
    expect((await files().list(proj, '')).ok).toBe(true);
    expect((await files().read(proj, 'src/a.ts')).ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('a large folder: at most the entry limit, with more: true', async () => {
    const many = path.join(proj, 'many');
    fs.mkdirSync(many);
    for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(many, `f${String(i).padStart(3, '0')}.txt`), 'x');
    git('add', 'many');
    const r = await files().list(proj, 'many');
    if (!('entries' in r)) throw new Error('no entries');
    expect(r.entries).toHaveLength(500);
    expect(r.more).toBe(true);
  });
});

describe('ShareTabsSource', () => {
  test('lists the plugin tabs of enabled plugins and Files with why it is off; counts this thread’s Inbox items', () => {
    const db = new Database(':memory:'); initSchema(db);
    pluginData.setDoc(db, 'previews', 'preview:a', { id: 'a', title: 'x', kind: 'text', text: 'y', createdAt: at(1) }, T1);
    pluginData.setDoc(db, 'previews', 'preview:b', { id: 'b', title: 'x', kind: 'secret', text: 'zzzzzzzzzz', createdAt: at(2) }, T1);
    const plugins = [
      { id: 'previews', name: 'Inbox', version: '1', enabled: true, share: { tabs: [{ id: 'inbox', label: 'Inbox', icon: 'tray' as const }] } },
      { id: 'off', name: 'Off', version: '1', enabled: false, share: { tabs: [{ id: 'x', label: 'X', icon: 'tray' as const }] } },
    ];
    const src = new ShareTabsSource({ db, plugins: { list: () => plugins as never }, files: files(), home: os.homedir() });
    const tabs = src.available({ id: 't1', cwd: os.homedir() } as never, null);
    expect(tabs.map((t) => t.id)).toEqual([INBOX_TAB, 'files']);
    expect(tabs[0]).toMatchObject({ label: 'Inbox', icon: 'tray', count: 1 });
    expect(tabs[1].unavailable).toMatch(/home/);
    expect(src.cards(INBOX_TAB, 't1', null)).toHaveLength(1);
    expect(src.cards('off:x', 't1', null)).toEqual([]);
  });
});
