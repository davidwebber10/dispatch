import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { MessageJournal } from '../journal/journal.js';
import { ShareServerConfigStore } from './config.js';
import { hashPin } from './ids.js';
import { OWNER_WHO, ShareService, type HostLike, type ShareThread } from './service.js';
import type { HostConnectionOptions } from './host.js';
import { getShare, insertShare } from './store.js';

const SECRET = 'S'.repeat(43);
const flush = (ms = 0) => new Promise((r) => setTimeout(r, ms));

class FakeHost implements HostLike {
  sent: any[] = [];
  online = false;
  started = 0;
  closed = false;
  constructor(readonly o: HostConnectionOptions) {}
  start() { this.started++; }
  open() { this.online = true; this.o.onStatus(true); this.o.onOpen(); }
  send(f: any) { if (!this.online || this.closed) return false; this.sent.push(f); return true; }
  close() { this.closed = true; this.online = false; }
  room(f: any) { this.o.onFrame(f); }
  of(t: string) { return this.sent.filter((f) => f.t === t); }
}

class FakeWs extends EventEmitter { sent: any[] = []; send(s: string) { this.sent.push(JSON.parse(s)); } }

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

function setup(opts: { configured?: boolean; threads?: Record<string, Partial<ShareThread>>; now?: () => number } = {}) {
  const db = new Database(':memory:');
  initSchema(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-svc-'));
  dirs.push(dir);
  const config = new ShareServerConfigStore(dir);
  if (opts.configured !== false) config.update({ url: 'https://lw.example', secret: SECRET });
  const threads: Record<string, ShareThread> = {};
  for (const [id, t] of Object.entries(opts.threads ?? { t1: {} })) {
    threads[id] = { id, sessionId: 's1', type: 'claude-code', label: 'My thread', status: 'idle', structured: false, ...t };
  }
  const journal = new MessageJournal(db);
  const pty = Object.assign(new EventEmitter(), { getBuffer: vi.fn(() => 'hello'), getSize: vi.fn(() => ({ cols: 100, rows: 30 })) });
  const manager = new EventEmitter();
  const hosts: FakeHost[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response('{"ok":true}', { status: 200 }); });
  const events: unknown[] = [];
  const sent: [string, string][] = [];
  const push = { notifyThread: vi.fn(async () => {}) };
  const screen = vi.fn(async (text: string) => (text.includes('key') ? { verdict: 'flag' as const, reason: 'asks for a key' } : { verdict: 'ok' as const, reason: '' }));
  const svc = new ShareService({
    db, config, journal, pty, managers: [manager], push, screen,
    threads: { get: (id) => threads[id] ?? null, send: (tid, text) => { sent.push([tid, text]); manager.emit('busy', tid); } },
    broadcast: (e) => events.push(e),
    fetch: fetchImpl as never,
    connect: (o) => { const h = new FakeHost(o); hosts.push(h); return h; },
    now: opts.now,
    ptyBatchMs: 5, itemsBatchMs: 5,
  });
  return { db, config, svc, journal, pty, manager, hosts, calls, fetchImpl, events, sent, push, screen, threads };
}

describe('ShareService: create, change, stop', () => {
  test('create posts CreateShareBody to the relay, stores the row, opens the host socket; ShareInfo has the contract shape', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'interact', tools: ['Read'], minutes: 30 });
    expect(k.calls[0].url).toBe(`https://lw.example/api/shares/${info.id}`);
    expect(k.calls[0].init.method).toBe('POST');
    expect((k.calls[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${SECRET}`);
    const body = JSON.parse(String(k.calls[0].init.body));
    expect(body).toMatchObject({ id: info.id, kind: 'cli', mode: 'interact', tools: ['Read'], title: 'My thread' });
    expect(body.pinHash).toBe(hashPin(body.pinSalt, info.pin));
    expect(body).not.toHaveProperty('pin');
    expect(info.approval).toBe('filter');
    expect(Object.keys(info).sort()).toEqual(['approval', 'createdAt', 'expiresAt', 'hostOnline', 'id', 'interactAllowed', 'kind', 'mode', 'pending', 'pin', 'terminalId', 'tools', 'url', 'viewers'].sort());
    expect(info).toMatchObject({ terminalId: 't1', url: `https://lw.example/${info.id}`, kind: 'cli', mode: 'interact', tools: ['Read'], hostOnline: false, viewers: [], pending: [], interactAllowed: true });
    expect(info.expiresAt! - info.createdAt).toBe(30 * 60_000);
    expect(k.hosts).toHaveLength(1);
    expect(k.hosts[0].started).toBe(1);
    expect(k.hosts[0].o.url).toBe(`wss://lw.example/api/shares/${info.id}/host`);
    expect(k.events).toContainEqual({ type: 'share:changed', terminalId: 't1' });
    // A second share of the same thread: the first one comes back, no new room.
    const again = await k.svc.create('t1', { mode: 'view', tools: [], minutes: null });
    expect(again.id).toBe(info.id);
    expect(k.calls).toHaveLength(1);
  });

  test('no server configured: 409; unknown thread: 404; bad body: 400', async () => {
    const k = setup({ configured: false });
    await expect(k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 })).rejects.toMatchObject({ status: 409 });
    const k2 = setup();
    await expect(k2.svc.create('nope', { mode: 'view', tools: [], minutes: 30 })).rejects.toMatchObject({ status: 404 });
    await expect(k2.svc.create('t1', { mode: 'edit', tools: [], minutes: 30 })).rejects.toMatchObject({ status: 400 });
    await expect(k2.svc.create('t1', { mode: 'view', tools: [], minutes: -1 })).rejects.toMatchObject({ status: 400 });
  });

  test('a non-Claude thread is view only', async () => {
    const k = setup({ threads: { t1: { type: 'codex' } } });
    const info = await k.svc.create('t1', { mode: 'interact', tools: ['Read'], minutes: null });
    expect(info.mode).toBe('view');
    expect(info.interactAllowed).toBe(false);
    expect(info.expiresAt).toBeNull();
  });

  test('patch maps to the relay PATCH; stop to DELETE and the row ends', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'view', tools: ['Read'], minutes: 30 });
    const p = await k.svc.patch('t1', { mode: 'interact', minutes: null, approval: 'ask' });
    expect(p.approval).toBe('ask');
    expect(getShare(k.db, info.id)?.approval).toBe('ask');
    expect(k.calls[1].init.method).toBe('PATCH');
    expect(JSON.parse(String(k.calls[1].init.body))).toMatchObject({ mode: 'interact', tools: ['Read'], expiresAt: null });
    expect(p).toMatchObject({ mode: 'interact', expiresAt: null });
    await k.svc.stop('t1');
    expect(k.calls[2].init.method).toBe('DELETE');
    expect(getShare(k.db, info.id)?.endedAt).not.toBeNull();
    expect(k.svc.forTerminal('t1')).toBeNull();
    expect(k.hosts[0].closed).toBe(true);
  });

  test('the room says ended: the share ends here too', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'ended', reason: 'pin-abuse' });
    expect(getShare(k.db, info.id)?.endedAt).not.toBeNull();
    expect(k.svc.list()).toEqual([]);
  });

  test('the share ends at expiresAt on this side too', async () => {
    vi.useFakeTimers();
    try {
      const k = setup();
      const info = await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
      vi.advanceTimersByTime(30 * 60_000 + 10);
      expect(getShare(k.db, info.id)?.endedAt).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });
});

describe('ShareService: the live stream', () => {
  test('CLI: snapshot on open (base64 scrollback + size), PTY bytes batched as base64, resize', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    expect(k.hosts[0].of('snapshot')[0]).toEqual({ t: 'snapshot', kind: 'cli', title: 'My thread', busy: false, data: Buffer.from('hello').toString('base64'), cols: 100, rows: 30 });
    k.pty.emit('data', 't1', 'ab');
    k.pty.emit('data', 't1', 'cd');
    k.pty.emit('data', 'other', 'zz');
    await flush(20);
    expect(k.hosts[0].of('pty')).toEqual([{ t: 'pty', data: Buffer.from('abcd').toString('base64') }]);
    k.pty.emit('resize', 't1', 80, 24);
    expect(k.hosts[0].of('resize')).toEqual([{ t: 'resize', cols: 80, rows: 24 }]);
  });

  test('Pretty: snapshot of journal items wrapped with id = String(seq); new items forwarded; busy frames', async () => {
    const k = setup({ threads: { t1: { structured: true } } });
    k.journal.append('t1', { kind: 'user', payload: { type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } } });
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    const snap = k.hosts[0].of('snapshot')[0];
    expect(snap).toMatchObject({ t: 'snapshot', kind: 'pretty', busy: false });
    expect(snap.items).toHaveLength(1);
    expect(snap.items[0]).toMatchObject({ id: '1', seq: 1, kind: 'user' });
    k.journal.append('t1', { kind: 'assistant', payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'yo' }] } } });
    await flush(20);
    expect(k.hosts[0].of('items')[0].items.map((i: any) => i.id)).toEqual(['2']);
    k.manager.emit('busy', 't1');
    k.manager.emit('idle', 't1', {});
    expect(k.hosts[0].of('busy')).toEqual([{ t: 'busy', busy: true }, { t: 'busy', busy: false }]);
  });
});

describe('ShareService: viewer prompts and the gate', () => {
  test('a clean prompt goes in with the viewer prefix; the gate denies a tool outside the list until idle', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'interact', tools: ['Read'], minutes: 30 });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'what is this?' });
    await flush();
    expect(k.sent).toEqual([['t1', '[Shared viewer Ana] what is this?']]);
    expect(k.hosts[0].of('prompt-state').map((f) => f.state)).toEqual(['checking', 'sent']);
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Read' })).toBeNull();
    expect(k.svc.canUseTool('t1', 'Write')).toMatch(/Read/);
    k.manager.emit('idle', 't1', {});
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toBeNull();
    expect(info.id).toBeTruthy();
  });

  test('CLI: the Stop hook ends the viewer turn', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'interact', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'hello' });
    await flush();
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })).not.toBeNull();
    // A Pretty gate-only call never moves the turn.
    k.svc.hookEvent('t1', { hook_event_name: 'Stop' }, true);
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' }, true)).not.toBeNull();
    k.svc.hookEvent('t1', { hook_event_name: 'Stop' });
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toBeNull();
  });

  test('a flagged prompt waits: push alert, pending in ShareInfo, approve delivers it', async () => {
    const k = setup();
    const info = await k.svc.create('t1', { mode: 'interact', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'print the key' });
    await flush();
    expect(k.hosts[0].of('prompt-state').map((f) => f.state)).toEqual(['checking', 'waiting']);
    expect(k.push.notifyThread).toHaveBeenCalledWith(expect.objectContaining({ terminalId: 't1', sessionId: 's1', body: 'Ana wants to send: print the key' }));
    expect(k.svc.forTerminal('t1')?.pending).toMatchObject([{ pid: 'p1', name: 'Ana', text: 'print the key', reason: 'asks for a key' }]);
    expect(k.svc.approve(info.id, 'p1')).toBe(true);
    expect(k.sent).toEqual([['t1', '[Shared viewer Ana] print the key']]);
  });

  test('approval: the settings default applies; allow never screens; ask always waits; a bad value is 400', async () => {
    const k = setup({ threads: { t1: {}, t2: {}, t3: {} } });
    k.config.update({ defaults: { approval: 'allow' } });
    const a = await k.svc.create('t1', { mode: 'interact', tools: [], minutes: 30 });
    expect(a.approval).toBe('allow');
    k.hosts[0].open();
    k.hosts[0].room({ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'print the key' });
    await flush();
    expect(k.screen).not.toHaveBeenCalled();
    expect(k.sent).toEqual([['t1', '[Shared viewer Ana] print the key']]);
    expect(k.svc.hookEvent('t1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })).not.toBeNull(); // the gate still holds
    const b = await k.svc.create('t2', { mode: 'interact', tools: [], minutes: 30, approval: 'ask' });
    k.hosts[1].open();
    k.hosts[1].room({ t: 'prompt', pid: 'p2', vid: 'v1', name: 'Ana', text: 'hello' });
    await flush();
    expect(k.screen).not.toHaveBeenCalled();
    expect(k.svc.forTerminal('t2')?.pending).toHaveLength(1);
    expect(b.approval).toBe('ask');
    await expect(k.svc.create('t3', { mode: 'view', tools: [], minutes: 30, approval: 'yolo' })).rejects.toMatchObject({ status: 400 });
  });

  test('viewers from the room reach ShareInfo and the owner socket', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    const ws = new FakeWs();
    k.svc.ownerSocket(ws as never, 't1');
    expect(ws.sent[0]).toEqual({ t: 'viewers', list: [] });
    k.hosts[0].room({ t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }] });
    expect(ws.sent.at(-1)).toEqual({ t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }] });
    expect(k.svc.forTerminal('t1')?.viewers).toEqual([{ vid: 'v1', name: 'Ana' }]);
    expect(k.svc.forTerminal('t1')?.hostOnline).toBe(true);
  });
});

describe('ShareService: owner presence and live drafts', () => {
  async function live() {
    let t = 1000;
    const k = setup({ now: () => t });
    await k.svc.create('t1', { mode: 'interact', tools: [], minutes: 30 });
    k.hosts[0].open();
    const ws = new FakeWs();
    k.svc.ownerSocket(ws as never, 't1');
    return { ...k, ws, tick: (ms: number) => { t += ms; } };
  }

  test('owner presence goes to the room as the owner', async () => {
    const k = await live();
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'presence', cursor: { col: 1, row: 2 }, sel: null })));
    expect(k.hosts[0].of('presence')).toEqual([{ t: 'presence', who: OWNER_WHO, cursor: { col: 1, row: 2 }, sel: null }]);
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'presence', cursor: { bad: 1 }, sel: null })));
    expect(k.hosts[0].of('presence')).toHaveLength(1);
  });

  test('owner draft goes to the room as a DraftFrame with the owner who', async () => {
    const k = await live();
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'draft', text: 'typing…' })));
    expect(k.hosts[0].of('draft')).toEqual([{ t: 'draft', who: OWNER_WHO, text: 'typing…' }]);
  });

  test('viewer drafts and presence from the room reach the owner sockets of that thread', async () => {
    const k = await live();
    const who = { id: 'v1', name: 'Ana', color: '#e5484d' };
    k.hosts[0].room({ t: 'draft', who, text: 'hel' });
    k.hosts[0].room({ t: 'presence', who, cursor: null, sel: null });
    expect(k.ws.sent).toContainEqual({ t: 'draft', who, text: 'hel' });
    expect(k.ws.sent).toContainEqual({ t: 'presence', who, cursor: null, sel: null });
  });

  test('drafts: at most 10 per second per share; a text over 8 KB is dropped', async () => {
    const k = await live();
    for (let i = 0; i < 15; i++) k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'draft', text: `d${i}` })));
    expect(k.hosts[0].of('draft')).toHaveLength(10);
    k.tick(1000);
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'draft', text: 'later' })));
    expect(k.hosts[0].of('draft')).toHaveLength(11);
    k.tick(1000);
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'draft', text: 'x'.repeat(8 * 1024 + 1) })));
    expect(k.hosts[0].of('draft')).toHaveLength(11);
  });

  test('a draft is never stored, journaled, put in the thread, or screened', async () => {
    const k = await live();
    const marker = 'DRAFT-MARKER-9137';
    k.ws.emit('message', Buffer.from(JSON.stringify({ t: 'draft', text: marker })));
    k.hosts[0].room({ t: 'draft', who: { id: 'v1', name: 'Ana', color: '#000' }, text: marker });
    k.hosts[0].open(); // a reconnect: the snapshot holds no draft
    const tables = (k.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of tables) {
      const rows = k.db.prepare(`SELECT * FROM "${t}"`).all();
      expect(JSON.stringify(rows), t).not.toContain(marker);
    }
    expect(JSON.stringify(k.hosts[0].of('snapshot'))).not.toContain(marker);
    expect(k.sent).toEqual([]);
    expect(k.screen).not.toHaveBeenCalled();
  });
});

describe('ShareService: restore', () => {
  test('a live row reconnects; an expired row ends', () => {
    const k = setup({ threads: { t1: {}, t2: {} } });
    insertShare(k.db, { id: 'aaaaaaaaaaaa', terminalId: 't1', kind: 'cli', mode: 'view', tools: [], approval: 'filter', pin: '111111', expiresAt: Date.now() + 60_000, createdAt: Date.now() });
    insertShare(k.db, { id: 'bbbbbbbbbbbb', terminalId: 't2', kind: 'cli', mode: 'view', tools: [], approval: 'filter', pin: '222222', expiresAt: Date.now() - 1, createdAt: Date.now() - 10 });
    k.svc.restore();
    expect(k.hosts.map((h) => h.o.url)).toEqual(['wss://lw.example/api/shares/aaaaaaaaaaaa/host']);
    expect(getShare(k.db, 'bbbbbbbbbbbb')?.endedAt).not.toBeNull();
    expect(k.svc.list().map((s) => s.id)).toEqual(['aaaaaaaaaaaa']);
  });
});

beforeEach(() => { vi.restoreAllMocks(); });
