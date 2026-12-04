// Share tabs in ShareService (docs/superpowers/specs/2026-12-01-share-plugin-tabs-design.md + Fable review): the
// switch per link (create, PATCH while live), the frames to the room, the resend after a reconnect, the Files
// requests, and the masking of everything a tab sends.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { MessageJournal } from '../journal/journal.js';
import { ShareServerConfigStore } from './config.js';
import { ShareService, type HostLike, type ShareThread } from './service.js';
import type { HostConnectionOptions } from './host.js';
import { getShare } from './store.js';
import { TurnStore } from './turns.js';
import type { AvailableTab, FilesBody, ShareTabSource } from './tabs.js';
import type { Card } from './protocol.js';

const SECRET = 'S'.repeat(43);
const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeHost implements HostLike {
  sent: any[] = [];
  online = false;
  closed = false;
  constructor(readonly o: HostConnectionOptions) {}
  start() {}
  open() { this.online = true; this.o.onStatus(true); this.o.onOpen(); }
  drop() { this.online = false; this.o.onStatus(false); }
  send(f: any) { if (!this.online || this.closed) return false; this.sent.push(f); return true; }
  close() { this.closed = true; this.online = false; }
  room(f: any) { this.o.onFrame(f); }
  of(t: string) { return this.sent.filter((f) => f.t === t); }
}

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

const card = (id: string, over: Partial<Card> = {}): Card => ({ id, title: `Card ${id}`, kind: 'text', at: '2026-12-02T10:00:00.000Z', body: `body ${id}`, ...over } as Card);

function fakeSource(opts: { filesOff?: string; cards?: Card[]; files?: FilesBody; secrets?: string[] } = {}) {
  const src = {
    available: vi.fn((_t: unknown, _since: number | null): AvailableTab[] => [
      { id: 'previews:inbox', label: 'Inbox', icon: 'tray', hint: 'Inbox hint', count: 2 },
      { id: 'files', label: 'Files', icon: 'folder', ...(opts.filesOff ? { unavailable: opts.filesOff } : {}) },
    ]),
    cards: vi.fn((_tab: string, _tid: string, _since: number | null) => opts.cards ?? [card('a')]),
    files: vi.fn(async (_t: unknown, _op: 'list' | 'read', _p: string): Promise<FilesBody> => opts.files ?? { ok: true, entries: [{ name: 'src', dir: true }] }),
    secretTexts: () => opts.secrets ?? [],
  } satisfies ShareTabSource;
  return src;
}

function setup(opts: { source?: ReturnType<typeof fakeSource>; secrets?: string[]; fetch?: (url: string, init: RequestInit) => Promise<Response>; now?: () => number } = {}) {
  const db = new Database(':memory:'); initSchema(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-tabs-svc-')); dirs.push(dir);
  const config = new ShareServerConfigStore(dir);
  config.update({ url: 'https://lw.example', secret: SECRET });
  const threads: Record<string, ShareThread> = {
    t1: { id: 't1', sessionId: 's1', type: 'claude-code', label: 'One', status: 'idle', structured: true, cwd: dir },
    t2: { id: 't2', sessionId: 's1', type: 'claude-code', label: 'Two', status: 'idle', structured: true, cwd: dir },
  };
  const hosts: FakeHost[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return opts.fetch ? opts.fetch(url, init) : new Response('{"ok":true,"protocol":2}', { status: 200 }); });
  const source = opts.source ?? fakeSource();
  const svc = new ShareService({
    db, config, journal: new MessageJournal(db), managers: [new EventEmitter()],
    threads: { get: (id) => threads[id] ?? null, send: () => {} },
    turns: new TurnStore(db, path.join(dir, 'gate')), ownerName: () => 'David',
    knownSecrets: () => opts.secrets ?? [],
    gate: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] },
    viewerScrub: { home: '/Users/owner', dirs: [] },
    broadcast: () => {}, fetch: fetchImpl as never,
    connect: (o) => { const h = new FakeHost(o); hosts.push(h); return h; },
    tabs: source, now: opts.now,
  });
  return { db, svc, hosts, calls, source, threads, dir };
}
const bodyOf = (c: { init: RequestInit }) => JSON.parse(String(c.init.body));

describe('the switch per link', () => {
  test('off by default: no tabs in the relay body, none on the share, no tab frames', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'view', minutes: 30 });
    expect(info.tabs).toEqual([]);
    expect(bodyOf(k.calls[0]).tabs).toEqual([]);
    k.hosts[0].open();
    expect(k.hosts[0].of('tabs')).toEqual([]);
    expect(k.hosts[0].of('tab')).toEqual([]);
  });

  test('on at create: the relay gets the list; on connect the room gets the labels and the Inbox cards (never Files content)', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox', 'files'] });
    expect(info.tabs).toEqual(['previews:inbox', 'files']);
    expect(bodyOf(k.calls[0]).tabs).toEqual(['previews:inbox', 'files']);
    k.hosts[0].open();
    // The hint text goes sealed in the meta frame (Fable L4); the plain list has the ids, labels and icons only.
    expect(k.hosts[0].of('tabs')).toEqual([{ t: 'tabs', tabs: [{ id: 'previews:inbox', label: 'Inbox', icon: 'tray' }, { id: 'files', label: 'Files', icon: 'folder' }] }]);
    expect(k.hosts[0].of('meta').at(-1).hints).toEqual({ 'previews:inbox': 'Inbox hint' });
    expect(k.hosts[0].of('tab')).toEqual([{ t: 'tab', tab: 'previews:inbox', cards: [card('a')] }]);
    // History off: only items from the share's start.
    expect(k.source.cards).toHaveBeenCalledWith('previews:inbox', 't1', info.createdAt);
    // A reconnect sends the tabs again.
    k.hosts[0].drop(); k.hosts[0].open();
    expect(k.hosts[0].of('tab')).toHaveLength(2);
  });

  test('history on: every past Inbox item of this thread', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    expect(k.source.cards).toHaveBeenCalledWith('previews:inbox', 't1', null);
  });

  test('history changed on a live link: the Inbox tab goes again with the new floor', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    const before = k.hosts[0].of('tab').length;
    await k.svc.patch('t1', 'view', { history: true });
    expect(k.source.cards).toHaveBeenLastCalledWith('previews:inbox', 't1', null);
    expect(k.hosts[0].of('tab').length).toBe(before + 1);
    await k.svc.patch('t1', 'view', { history: false });
    expect(k.source.cards).toHaveBeenLastCalledWith('previews:inbox', 't1', info.createdAt);
    expect(k.hosts[0].of('tab').length).toBe(before + 2);
  });

  test('a tab that does not exist, or Files on a folder that may not have it, is refused with the reason', async () => {
    const k = setup({ source: fakeSource({ filesOff: 'The thread’s folder is your home folder or holds it, so Files stays off.' }) });
    await expect(k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['nope:tab'] })).rejects.toMatchObject({ status: 400, code: 'bad_tabs' });
    await expect(k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['files'] })).rejects.toMatchObject({ status: 400, code: 'tab_unavailable', message: expect.stringMatching(/home folder/) });
    await expect(k.svc.create('t1', { mode: 'view', minutes: 30, tabs: 'files' })).rejects.toMatchObject({ status: 400, code: 'bad_tabs' });
    expect(k.calls).toHaveLength(0);
  });

  test('PATCH while live: the relay gets the new list first, then the room gets the tabs at once; a failure changes nothing', async () => {
    let fail = false;
    const k = setup({ fetch: async () => (fail ? new Response('{}', { status: 500 }) : new Response('{"ok":true,"protocol":2}', { status: 200 })) });
    const info = await k.svc.create('t1', { mode: 'view', minutes: 30 });
    k.hosts[0].open();
    const on = await k.svc.patch('t1', 'view', { tabs: ['previews:inbox'] });
    expect(on.tabs).toEqual(['previews:inbox']);
    expect(bodyOf(k.calls.at(-1)!)).toMatchObject({ tabs: ['previews:inbox'] });
    expect(k.hosts[0].of('tabs').at(-1).tabs.map((t: any) => t.id)).toEqual(['previews:inbox']);
    expect(k.hosts[0].of('tab')).toHaveLength(1);
    const off = await k.svc.patch('t1', 'view', { tabs: [] });
    expect(off.tabs).toEqual([]);
    expect(bodyOf(k.calls.at(-1)!).tabs).toEqual([]);
    expect(k.hosts[0].of('tabs').at(-1)).toEqual({ t: 'tabs', tabs: [] });
    fail = true;
    await expect(k.svc.patch('t1', 'view', { tabs: ['previews:inbox'] })).rejects.toMatchObject({ status: 502 });
    expect(getShare(k.db, info.id)!.tabs).toEqual([]);
  });

  test('a patch of something else keeps a tab whose switch is no longer allowed (only a new tab is checked)', async () => {
    const src = fakeSource();
    const k = setup({ source: src });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['files'] });
    src.available.mockImplementation(() => [{ id: 'files', label: 'Files', icon: 'folder', unavailable: 'gone' }]);
    expect((await k.svc.patch('t1', 'view', { maskSecrets: false })).tabs).toEqual(['files']);
  });
});

describe('updates', () => {
  test('refreshTab sends to the live shares of that thread that have the tab on, and to no other', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    await k.svc.create('t2', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    await k.svc.create('t1', { mode: 'interact', minutes: 30 });
    for (const h of k.hosts) h.open();
    const before = k.hosts.map((h) => h.of('tab').length);
    k.svc.refreshTab('previews:inbox', 't1');
    expect(k.hosts.map((h) => h.of('tab').length)).toEqual([before[0] + 1, before[1], before[2]]);
    k.svc.refreshTab('previews:inbox');
    expect(k.hosts.map((h) => h.of('tab').length)).toEqual([before[0] + 2, before[1] + 1, before[2]]);
  });

  test('every string of a card is masked and scrubbed; a link to this computer or a local host is hidden', async () => {
    const cards = [
      card('a', { title: 'key sk-test-12345678', note: 'at /Users/owner/p', body: 'value sk-test-12345678' }),
      card('b', { kind: 'link', body: 'http://localhost:3456/api/x' } as Partial<Card>),
      card('c', { kind: 'link', body: 'https://mac.local/x' } as Partial<Card>),
      card('d', { kind: 'link', body: 'https://example.com/ok' } as Partial<Card>),
      card('e', { kind: 'table', body: [['h'], ['sk-test-12345678']] } as Partial<Card>),
    ];
    const k = setup({ source: fakeSource({ cards }), secrets: ['sk-test-12345678'] });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    const sent = k.hosts[0].of('tab')[0].cards;
    const text = JSON.stringify(sent);
    expect(text).not.toContain('sk-test-12345678');
    expect(text).not.toContain('/Users/owner');
    expect(sent[1]).toMatchObject({ kind: 'text' });
    expect(sent[1].body).not.toContain('localhost');
    expect(sent[2]).toMatchObject({ kind: 'text' });
    expect(sent[3]).toMatchObject({ kind: 'link', body: 'https://example.com/ok' });
  });

  test('the texts of Inbox secrets are masked in every frame', async () => {
    const k = setup({ source: fakeSource({ cards: [card('a', { body: 'see tok-abcdefgh-1234' })], secrets: ['tok-abcdefgh-1234'] }) });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    expect(JSON.stringify(k.hosts[0].sent)).not.toContain('tok-abcdefgh-1234');
  });
});

describe('Files requests', () => {
  test('an answer goes back with the asker’s vid, the request id and the path; masked', async () => {
    const k = setup({ source: fakeSource({ files: { ok: true, file: { name: 'a.ts', text: 'home /Users/owner/x', size: 3 } } }) });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['files'] });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'files', rid: 'r1', vid: 'v1', op: 'read', path: 'a.ts' });
    await flush();
    expect(k.source.files).toHaveBeenCalledWith(expect.objectContaining({ id: 't1' }), 'read', 'a.ts');
    const res = k.hosts[0].of('files-res');
    expect(res).toEqual([{ t: 'files-res', vid: 'v1', rid: 'r1', path: 'a.ts', ok: true, file: { name: 'a.ts', text: 'home ~/x', size: 3 } }]);
  });

  test('the request id and the path come back as the guest sent them: no answer tells whether a string is a known secret or the home path (Fable review L1)', async () => {
    const k = setup({ secrets: ['ridsecret12345', 'pathsecret999'], source: fakeSource({ files: { ok: true, file: { name: 'a.ts', text: 'x ridsecret12345 /Users/owner/y', size: 3 } } }) });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['files'] });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'files', rid: 'ridsecret12345', vid: 'v1', op: 'read', path: 'pathsecret999' });
    k.hosts[0].room({ t: 'files', rid: 'r2', vid: 'v1', op: 'read', path: '/Users/owner' });
    await flush();
    const res = k.hosts[0].of('files-res');
    expect(res[0]).toMatchObject({ rid: 'ridsecret12345', path: 'pathsecret999', vid: 'v1' });
    expect(res[1]).toMatchObject({ rid: 'r2', path: '/Users/owner' });
    // The owner's content is masked and scrubbed as always.
    expect(res[0].file.text).toBe('x •••• ~/y');
  });

  test('Files off: refused, and the source is never asked', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'files', rid: 'r1', vid: 'v1', op: 'list', path: '' });
    await flush();
    expect(k.source.files).not.toHaveBeenCalled();
    expect(k.hosts[0].of('files-res')).toEqual([{ t: 'files-res', vid: 'v1', rid: 'r1', path: '', ok: false, error: 'The owner turned Files off.' }]);
  });

  test('a malformed request is dropped; a burst from one viewer is limited', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['files'] });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'files', rid: 'bad id!', vid: 'v1', op: 'list', path: '' });
    k.hosts[0].room({ t: 'files', rid: 'r', vid: 'v1', op: 'write', path: '' });
    await flush();
    expect(k.hosts[0].of('files-res')).toEqual([]);
    for (let i = 0; i < 20; i++) k.hosts[0].room({ t: 'files', rid: `r${i}`, vid: 'v1', op: 'list', path: '' });
    await flush();
    const res = k.hosts[0].of('files-res');
    expect(res.filter((r: any) => r.ok).length).toBeLessThan(20);
    expect(res.some((r: any) => r.ok === false && /Too many/.test(r.error))).toBe(true);
  });
});

describe('the dialog', () => {
  test('availableTabs lists the tabs with the Inbox count and Files’ reason', async () => {
    const k = setup({ source: fakeSource({ filesOff: 'not git' }) });
    expect(k.svc.availableTabs('t1')).toEqual([
      { id: 'previews:inbox', label: 'Inbox', icon: 'tray', hint: 'Inbox hint', count: 2 },
      { id: 'files', label: 'Files', icon: 'folder', unavailable: 'not git' },
    ]);
    expect(() => k.svc.availableTabs('nope')).toThrow();
  });
});

describe('publishing to a plugin tab', () => {
  test('the source decides; the tab is sent again to that thread’s shares; refusals carry a status', async () => {
    const src = Object.assign(fakeSource(), { publish: vi.fn((plugin: string, tab: string) => (plugin === 'notes' && tab === 'list' ? 'ok' as const : plugin === 'previews' ? 'built-in' as const : 'unknown' as const)) });
    const k = setup({ source: src });
    await k.svc.create('t1', { mode: 'view', minutes: 30, tabs: ['previews:inbox'] });
    k.hosts[0].open();
    expect(k.svc.publishTab('notes', 'list', 't1', [card('x')], true)).toEqual({ ok: true });
    expect(src.publish).toHaveBeenCalledWith('notes', 'list', 't1', [card('x')], true);
    expect(() => k.svc.publishTab('previews', 'inbox', 't1', [], false)).toThrow(expect.objectContaining({ status: 409, code: 'built_in' }));
    expect(() => k.svc.publishTab('nope', 'x', 't1', [], false)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => k.svc.publishTab('notes', 'list', 'gone', [], false)).toThrow(expect.objectContaining({ status: 404 }));
  });
});
