// Older pages of a Pretty share (2026-12-02, "load previous doesn't exist on the relay"): a viewer asks for the
// items before the oldest one it has; the host answers that viewer only, with items built the way the snapshot
// builds them (shareItem, mainThread, then the viewer scrub and the secret mask), never before the share's start
// when history is off, capped in count and bytes, and rate limited.
import { afterEach, describe, expect, test } from 'vitest';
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
import { TurnStore } from './turns.js';
import { OLDER_LIMITS, cleanOlderAnswer } from './protocol.js';

const SECRET = 'S'.repeat(43);
const KNOWN = 'sk-live-OLDERSECRET123';

class FakeHost implements HostLike {
  sent: any[] = [];
  online = false;
  /** The socket's bytes not yet on the wire (HostConnection: ws.bufferedAmount). */
  bufferedAmount = 0;
  closed = false;
  constructor(readonly o: HostConnectionOptions) {}
  start() {}
  open() { this.online = true; this.o.onStatus(true); this.o.onOpen(); }
  send(f: any) { if (!this.online || this.closed) return false; this.sent.push(f); return true; }
  close() { this.closed = true; this.online = false; }
  room(f: any) { this.o.onFrame(f); }
  of(t: string) { return this.sent.filter((f) => f.t === t); }
}

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); dirs = []; });

function setup(structured = true, now?: () => number, secrets: string[] = [KNOWN]) {
  const db = new Database(':memory:');
  initSchema(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-older-'));
  dirs.push(dir);
  const config = new ShareServerConfigStore(dir);
  config.update({ url: 'https://lw.example', secret: SECRET });
  const threads: Record<string, ShareThread> = { t1: { id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', status: 'idle', structured, cwd: dir } };
  const journal = new MessageJournal(db);
  const hosts: FakeHost[] = [];
  const svc = new ShareService({
    db, config, journal, managers: [new EventEmitter()],
    pty: Object.assign(new EventEmitter(), { getBuffer: () => '', getSize: () => ({ cols: 80, rows: 24 }) }),
    threads: { get: (id) => threads[id] ?? null, send: () => {}, interrupt: () => {} },
    turns: new TurnStore(db, path.join(dir, 'share-gate')), ownerName: () => 'David',
    knownSecrets: () => secrets, alwaysSecrets: () => [],
    gate: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] },
    broadcast: () => {},
    fetch: (async () => new Response('{"ok":true,"protocol":2}', { status: 200 })) as never,
    connect: (o) => { const h = new FakeHost(o); hosts.push(h); return h; },
    itemsBatchMs: 5,
    ...(now ? { now } : {}),
  });
  const say = (text: string) => journal.append('t1', { kind: 'user', payload: { type: 'user', message: { content: [{ type: 'text', text }] } } });
  return { svc, hosts, journal, say };
}

const seqs = (items: any[]) => items.map((i) => i.seq);
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

describe('ShareService: older pages', () => {
  test('history on: the snapshot says older items exist; each page holds the items before `before`, oldest first, to the asker only', async () => {
    const k = setup();
    for (let i = 1; i <= 520; i++) k.say(`m${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    const snap = h.of('snapshot')[0];
    expect(seqs(snap.items)).toEqual(range(121, 520));
    expect(snap.older).toBe(true);
    h.room({ t: 'older', rid: 'r1', vid: 'v1', before: 121, limit: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const a = h.of('older-res')[0];
    expect(a).toMatchObject({ t: 'older-res', vid: 'v1', rid: 'r1', ok: true, hasMore: true, next: 21 });
    expect(seqs(a.items)).toEqual(range(21, 120));
    expect(a.items[0]).toMatchObject({ id: '21', seq: 21, kind: 'user' });
    h.room({ t: 'older', rid: 'r2', vid: 'v1', before: a.next, limit: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const b = h.of('older-res')[1];
    expect(b).toMatchObject({ rid: 'r2', ok: true, hasMore: false, next: 1 });
    expect(seqs(b.items)).toEqual(range(1, 20));
  });

  test('a short thread: the snapshot says nothing older exists', async () => {
    const k = setup();
    for (let i = 1; i <= 5; i++) k.say(`m${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    k.hosts[0].open();
    expect(k.hosts[0].of('snapshot')[0].older).toBe(false);
  });

  test('history off: never an item from before the share began (the snapshot is the newest window after the start)', async () => {
    let t = 1_000_000;
    const k = setup(true, () => t);
    for (let i = 1; i <= 5; i++) k.say(`OLD${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30 });
    for (let i = 6; i <= 455; i++) k.say(`new${i}`);
    const h = k.hosts[0];
    h.open();
    const snap = h.of('snapshot')[0];
    expect(seqs(snap.items)).toEqual(range(56, 455));
    expect(snap.older).toBe(true);
    h.room({ t: 'older', rid: 'r1', vid: 'v1', before: 56, limit: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const a = h.of('older-res')[0];
    expect(seqs(a.items)).toEqual(range(6, 55));
    expect(a).toMatchObject({ hasMore: false, next: 6 });
    // At the start, and below it: nothing.
    // (one a second: under the rate limit)
    for (const before of [6, 3, 1]) { t += 1000; h.room({ t: 'older', rid: `b${before}`, vid: 'v1', before, limit: 100 }); }
    await new Promise((r) => setTimeout(r, 0));
    for (const res of h.of('older-res').slice(1)) expect(res).toMatchObject({ ok: true, items: [], hasMore: false });
    expect(JSON.stringify(h.sent)).not.toContain('OLD');
  });

  test('history off, a short window: the snapshot says nothing older exists', async () => {
    const k = setup();
    k.say('OLD');
    await k.svc.create('t1', { mode: 'view', minutes: 30 });
    k.say('new');
    k.hosts[0].open();
    const snap = k.hosts[0].of('snapshot')[0];
    expect(seqs(snap.items)).toEqual([2]);
    expect(snap.older).toBe(false);
  });

  test('the page is built like the snapshot: secrets masked, paths scrubbed, system notices and helper prose dropped, no cost', async () => {
    const k = setup();
    k.say(`key ${KNOWN} in ${os.homedir()}/proj`);
    k.journal.append('t1', { kind: 'notice', payload: { type: 'system', subtype: 'init', tools: ['secret-server'] } });
    k.journal.append('t1', { kind: 'assistant', payload: { type: 'assistant', parent_tool_use_id: 'toolu_x', message: { content: [{ type: 'text', text: 'HELPER PROSE' }] } } });
    k.journal.append('t1', { kind: 'result', payload: { type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 3.5, usage: { input_tokens: 9 } } });
    k.say('<shared-viewer name="Ana" nonce="abcdef0123456789abcdef01">hello from Ana</shared-viewer>');
    for (let i = 0; i < 400; i++) k.say(`pad${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    h.room({ t: 'older', rid: 'r1', vid: 'v1', before: h.of('snapshot')[0].items[0].seq, limit: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const a = h.of('older-res')[0];
    const wire = JSON.stringify(a);
    expect(wire).not.toContain(KNOWN);
    expect(wire).toContain('••••');
    expect(wire).not.toContain(os.homedir());
    expect(wire).not.toMatch(/secret-server|HELPER PROSE|total_cost_usd|input_tokens|nonce|shared-viewer/);
    expect(wire).toContain('hello from Ana');
    expect(seqs(a.items)).toEqual([1, 4, 5]);
  });

  test('the page is capped: at most the page size, and under the byte cap (the next page starts where this one stopped)', async () => {
    const k = setup();
    for (let i = 1; i <= 12; i++) k.say(`${i}:` + 'z'.repeat(200 * 1024));
    for (let i = 0; i < 400; i++) k.say(`pad${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    const first = h.of('snapshot')[0].items[0].seq;
    h.room({ t: 'older', rid: 'big', vid: 'v1', before: first, limit: 100 });
    await new Promise((r) => setTimeout(r, 0));
    const a = h.of('older-res')[0];
    expect(Buffer.byteLength(JSON.stringify(a.items))).toBeLessThanOrEqual(OLDER_LIMITS.answerMaxBytes);
    expect(a.items.length).toBeGreaterThan(0);
    expect(a.hasMore).toBe(true);
    expect(a.next).toBe(a.items[0].seq);
    expect(a.items.at(-1).seq).toBe(first - 1);
    // A limit past the cap is cut to the page size.
    const k2 = setup();
    for (let i = 1; i <= 700; i++) k2.say(`m${i}`);
    await k2.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    k2.hosts[0].open();
    k2.hosts[0].room({ t: 'older', rid: 'r', vid: 'v1', before: 301, limit: 100_000 });
    await new Promise((r) => setTimeout(r, 0));
    expect(k2.hosts[0].of('older-res')[0].items).toHaveLength(OLDER_LIMITS.pageMax);
  });

  test('rate limited per viewer (a burst is refused); another viewer still gets its page', async () => {
    let t = 1_000_000;
    const k = setup(true, () => t);
    for (let i = 1; i <= 450; i++) k.say(`m${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    for (let i = 0; i < 6; i++) h.room({ t: 'older', rid: `r${i}`, vid: 'v1', before: 51, limit: 10 });
    h.room({ t: 'older', rid: 'other', vid: 'v2', before: 51, limit: 10 });
    await new Promise((r) => setTimeout(r, 0));
    const res = h.of('older-res');
    const mine = res.filter((f) => f.vid === 'v1');
    expect(mine.filter((f) => f.ok).length).toBeLessThanOrEqual(2);
    expect(mine.some((f) => f.ok === false && /Too many/.test(f.error))).toBe(true);
    expect(res.find((f) => f.vid === 'v2')).toMatchObject({ ok: true });
    t += 1500;
    h.room({ t: 'older', rid: 'later', vid: 'v1', before: 51, limit: 10 });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'later', ok: true });
  });

  test('a malformed request gets no answer; a CLI share answers that it has no older pages', async () => {
    const k = setup();
    for (let i = 1; i <= 3; i++) k.say(`m${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    for (const bad of [{ rid: 'bad id', vid: 'v1', before: 3 }, { rid: 'r', vid: '', before: 3 }, { rid: 'r', vid: 'v1', before: 1.5 }, { rid: 'r', vid: 'v1', before: -1 }]) {
      h.room({ t: 'older', limit: 10, ...bad });
    }
    await new Promise((r) => setTimeout(r, 0));
    expect(h.of('older-res')).toEqual([]);

    const c = setup(false);
    await c.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    c.hosts[0].open();
    c.hosts[0].room({ t: 'older', rid: 'c1', vid: 'v1', before: 9, limit: 10 });
    await new Promise((r) => setTimeout(r, 0));
    expect(c.hosts[0].of('older-res')).toEqual([{ t: 'older-res', vid: 'v1', rid: 'c1', ok: false, error: expect.any(String) }]);
  });
});

describe('ShareService: older pages cannot flood the owner (Fable review M2, L2)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const bytesOf = (f: any) => Buffer.byteLength(JSON.stringify(f.items));
  /** A thread with `big` items of ~120 KB below the snapshot window (a page holds two of them). */
  async function bigThread(now: () => number, big = 4) {
    const k = setup(true, now);
    for (let i = 1; i <= big; i++) k.say(`${i}:` + 'z'.repeat(120 * 1024));
    for (let i = 0; i < 400; i++) k.say(`pad${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    return { k, h, before: big + 1 };
  }

  test('a page is at most 256 KiB', () => {
    expect(OLDER_LIMITS.answerMaxBytes).toBe(256 * 1024);
  });

  test('one viewer gets at most 2 MiB a minute, then a retryable refusal; another viewer still gets pages; a minute later, again', async () => {
    let t = 1_000_000;
    const { h, before } = await bigThread(() => t);
    for (let i = 0; i < 14; i++) { t += 600; h.room({ t: 'older', rid: `a${i}`, vid: 'v1', before, limit: 100 }); await tick(); }
    const mine = h.of('older-res').filter((f) => f.vid === 'v1');
    const ok = mine.filter((f) => f.ok);
    expect(ok.length).toBeGreaterThan(3);
    expect(ok.reduce((n, f) => n + bytesOf(f), 0)).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(mine.at(-1)).toMatchObject({ ok: false, retry: true });
    t += 600;
    h.room({ t: 'older', rid: 'b1', vid: 'v2', before, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'b1', ok: true });
    t += 61_000;
    h.room({ t: 'older', rid: 'a-later', vid: 'v1', before, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'a-later', ok: true });
  });

  test('the whole share gets at most 8 MiB a minute, whatever the number of viewers', async () => {
    let t = 1_000_000;
    const { h, before } = await bigThread(() => t);
    for (let i = 0; i < 60; i++) { t += 100; h.room({ t: 'older', rid: `r${i}`, vid: `v${i % 6}`, before, limit: 100 }); await tick(); }
    const res = h.of('older-res');
    expect(res.filter((f) => f.ok).reduce((n, f) => n + bytesOf(f), 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
    t += 100;
    h.room({ t: 'older', rid: 'fresh', vid: 'v-new', before, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'fresh', ok: false, retry: true });
  });

  test('the owner socket has a backlog: a retryable refusal, and no page is built', async () => {
    let t = 1_000_000;
    const { h, before } = await bigThread(() => t);
    h.bufferedAmount = 600 * 1024;
    h.room({ t: 'older', rid: 'busy', vid: 'v1', before, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toEqual({ t: 'older-res', vid: 'v1', rid: 'busy', ok: false, error: expect.any(String), retry: true });
    h.bufferedAmount = 0;
    t += 1000;
    h.room({ t: 'older', rid: 'free', vid: 'v1', before, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'free', ok: true });
  });

  test('the page is measured after the mask: a short secret that grows when masked never pushes it past the relay cap (L2)', async () => {
    const SHORT = 'k9Zp2Lm8';
    const k = setup(true, undefined, [SHORT]);
    for (let i = 1; i <= 3; i++) k.say(`${SHORT} `.repeat(10_500)); // 94.5 kB as written, 136.5 kB masked: two fit the cap only unmasked
    for (let i = 0; i < 400; i++) k.say(`pad${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    const h = k.hosts[0];
    h.open();
    h.room({ t: 'older', rid: 'm1', vid: 'v1', before: 4, limit: 100 });
    await tick();
    const a = h.of('older-res')[0];
    expect(a.ok).toBe(true);
    expect(JSON.stringify(a)).not.toContain(SHORT);
    expect(bytesOf(a)).toBeLessThanOrEqual(OLDER_LIMITS.answerMaxBytes);
    expect(cleanOlderAnswer(JSON.parse(JSON.stringify(a)))).not.toBeNull();
  });

  test('the request id is echoed as sent: no answer tells whether it is a known secret (L1)', async () => {
    const k = setup(true, undefined, ['ridsecret12345']);
    for (let i = 1; i <= 450; i++) k.say(`m${i}`);
    await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    k.hosts[0].open();
    k.hosts[0].room({ t: 'older', rid: 'ridsecret12345', vid: 'v1', before: 51, limit: 10 });
    await tick();
    expect(k.hosts[0].of('older-res')[0]).toMatchObject({ rid: 'ridsecret12345', ok: true });
  });
});

describe('ShareService: older pages and the live history switch (Fable review M3)', () => {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  test('history on, a page; history off; the same request gets 0 items, and no frame after the switch carries an item at or below the start', async () => {
    let t = 1_000_000;
    const k = setup(true, () => t);
    for (let i = 1; i <= 450; i++) k.say(`m${i}`);
    const info = await k.svc.create('t1', { mode: 'view', minutes: 30, history: true });
    for (let i = 451; i <= 460; i++) k.say(`n${i}`);
    const h = k.hosts[0];
    h.open();
    await new Promise((r) => setTimeout(r, 20));
    h.room({ t: 'older', rid: 'on', vid: 'v1', before: 61, limit: 100 });
    await tick();
    expect(h.of('older-res')[0]).toMatchObject({ ok: true });
    expect(h.of('older-res')[0].items.length).toBe(60);
    const mark = h.sent.length;
    await k.svc.patch('t1', 'view', { history: false });
    t += 1000;
    h.room({ t: 'older', rid: 'off', vid: 'v1', before: 61, limit: 100 });
    await tick();
    expect(h.of('older-res').at(-1)).toMatchObject({ rid: 'off', ok: true, items: [], hasMore: false });
    const after = h.sent.slice(mark);
    const items = after.flatMap((f) => (Array.isArray(f.items) ? f.items : []));
    expect(items.length).toBeGreaterThan(0); // the new snapshot
    for (const it of items) expect(it.seq).toBeGreaterThan(450);
    void info;
  });
});
