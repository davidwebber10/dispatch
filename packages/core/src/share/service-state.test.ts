// The state frame (one renderer, 2026-12-02: "the relay did not show compaction event"): a Pretty share sends the
// thread's busy, compaction, API retry, sign-in and waiting-question state to its viewers, so the viewer page
// draws the owner's compaction bar, retry row and notices. Booleans and numbers only.
import { afterEach, describe, expect, test } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { MessageJournal } from '../journal/journal.js';
import type { ThreadViewState } from '../journal/recorder.js';
import { ShareServerConfigStore } from './config.js';
import { ShareService, type HostLike, type ShareThread } from './service.js';
import type { HostConnectionOptions } from './host.js';
import { TurnStore } from './turns.js';

const SECRET = 'S'.repeat(43);

class FakeHost implements HostLike {
  sent: any[] = [];
  online = false;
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

function setup(structured = true, withViewState = true, db = new Database(':memory:')) {
  initSchema(db);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-state-'));
  dirs.push(dir);
  const config = new ShareServerConfigStore(dir);
  config.update({ url: 'https://lw.example', secret: SECRET });
  const threads: Record<string, ShareThread> = { t1: { id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', status: 'idle', structured, cwd: dir } };
  const manager = new EventEmitter();
  const hosts: FakeHost[] = [];
  const state: Record<string, ThreadViewState> = {};
  const changes = new EventEmitter();
  const svc = new ShareService({
    db, config, journal: new MessageJournal(db), managers: [manager],
    threads: { get: (id) => threads[id] ?? null, send: () => {}, interrupt: () => {} },
    turns: new TurnStore(db, path.join(dir, 'share-gate')), ownerName: () => 'David',
    knownSecrets: () => [], alwaysSecrets: () => [],
    gate: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] },
    broadcast: () => {},
    fetch: (async () => new Response('{"ok":true,"protocol":2}', { status: 200 })) as never,
    connect: (o) => { const h = new FakeHost(o); hosts.push(h); return h; },
    itemsBatchMs: 5,
    ...(withViewState ? {
      viewState: {
        of: (tid: string) => state[tid] ?? { compacting: false, retry: null, signedOut: false },
        onChange: (l: (tid: string) => void) => { changes.on('c', l); return () => { changes.off('c', l); }; },
      },
    } : {}),
  });
  /** Set the recorder's state of t1 and tell the service, as the recorder does. */
  const set = (s: Partial<ThreadViewState>) => { state.t1 = { compacting: false, retry: null, signedOut: false, ...state.t1, ...s }; changes.emit('c', 't1'); };
  return { svc, manager, hosts, set, db };
}

const IDLE = { t: 'state', busy: false, compacting: false, retry: null, signedOut: false, question: false, toolCalls: false };

describe('ShareService: the state frame', () => {
  test('on open: the snapshot, then the state; the frame holds only the six fields', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    const ts = k.hosts[0].sent.map((f) => f.t);
    expect(ts.indexOf('state')).toBeGreaterThan(ts.indexOf('snapshot'));
    expect(k.hosts[0].of('state')).toEqual([IDLE]);
  });

  test('a compaction, an API retry and a sign-in notice go out as they change; the same state is not sent twice', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.manager.emit('busy', 't1');
    k.set({ compacting: true });
    k.set({ compacting: true }); // no change
    k.set({ compacting: false, retry: { attempt: 2, max: 10, status: 529 } });
    k.set({ retry: null, signedOut: true });
    expect(k.hosts[0].of('state').slice(1)).toEqual([
      { ...IDLE, busy: true },
      { ...IDLE, busy: true, compacting: true },
      { ...IDLE, busy: true, retry: { attempt: 2, max: 10, status: 529 } },
      { ...IDLE, busy: true, signedOut: true },
    ]);
    // The older busy frame still goes, for an older page.
    expect(k.hosts[0].of('busy')).toEqual([{ t: 'busy', busy: true }]);
  });

  test('a question that waits: question on, busy stays on; it ends when the question goes or the turn ends', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.manager.emit('busy', 't1');
    k.manager.emit('permission', 't1', { requestId: 'r1', toolName: 'AskUserQuestion', questions: [{ question: 'Ship?' }] });
    expect(k.hosts[0].of('state').at(-1)).toEqual({ ...IDLE, busy: true, question: true });
    k.manager.emit('permission-cleared', 't1');
    expect(k.hosts[0].of('state').at(-1)).toEqual({ ...IDLE, busy: true });
    // A gated tool (not a question) is the owner's approval: no question for the viewer.
    k.manager.emit('permission', 't1', { requestId: 'r2', toolName: 'Bash', input: { command: 'ls' } });
    expect(k.hosts[0].of('state').at(-1)).toEqual({ ...IDLE, busy: true });
    k.manager.emit('permission', 't1', { requestId: 'r3', toolName: 'AskUserQuestion', questions: [{ question: 'Again?' }] });
    k.manager.emit('idle', 't1', {});
    expect(k.hosts[0].of('state').at(-1)).toEqual(IDLE);
  });

  test('a viewer who joins, and a reconnect of the host socket, get the state again', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.set({ compacting: true });
    const n = k.hosts[0].of('state').length;
    k.hosts[0].room({ t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }] });
    expect(k.hosts[0].of('state').length).toBe(n + 1);
    k.hosts[0].open();
    expect(k.hosts[0].of('state').length).toBe(n + 2);
    expect(k.hosts[0].of('state').at(-1)).toMatchObject({ compacting: true });
  });

  test('a CLI share sends no state frame (the terminal shows it); no view-state source sends busy only', async () => {
    const cli = setup(false);
    await cli.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    cli.hosts[0].open();
    cli.manager.emit('busy', 't1');
    expect(cli.hosts[0].of('state')).toEqual([]);

    const bare = setup(true, false);
    await bare.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    bare.hosts[0].open();
    bare.manager.emit('busy', 't1');
    expect(bare.hosts[0].of('state').at(-1)).toEqual({ ...IDLE, busy: true });
  });

  // Viewers follow the owner's "show or hide tool calls" choice (owner 2026-12-02). The owner's page sends it on
  // the owner socket; the daemon keeps it per share (a restart or a new viewer gets it) and sends it in the state.
  test("the owner's tool-calls choice goes out in the state frame, to every live link of the thread", async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    await k.svc.create('t1', { mode: 'interact', tools: [], minutes: 30 });
    for (const h of k.hosts) h.open();
    k.svc.ownerFrame('t1', JSON.stringify({ t: 'tool-calls', shown: true }));
    for (const h of k.hosts) expect(h.of('state').at(-1)).toEqual({ ...IDLE, toolCalls: true });
    const n = k.hosts[0].of('state').length;
    k.svc.ownerFrame('t1', JSON.stringify({ t: 'tool-calls', shown: true })); // no change: nothing sent
    expect(k.hosts[0].of('state').length).toBe(n);
    k.svc.ownerFrame('t1', JSON.stringify({ t: 'tool-calls', shown: false }));
    expect(k.hosts[0].of('state').at(-1)).toEqual(IDLE);
  });

  test('a malformed choice is ignored; a thread with no live link keeps nothing', async () => {
    const k = setup();
    k.svc.ownerFrame('t1', JSON.stringify({ t: 'tool-calls', shown: true })); // no share yet
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    for (const bad of [{ t: 'tool-calls', shown: 'yes' }, { t: 'tool-calls' }, { t: 'tool-calls', shown: 1 }]) k.svc.ownerFrame('t1', JSON.stringify(bad));
    expect(k.hosts[0].of('state')).toEqual([IDLE]);
  });

  test('the daemon remembers the choice per share: a viewer who joins and a restart get it', async () => {
    const k = setup();
    await k.svc.create('t1', { mode: 'view', tools: [], minutes: 30 });
    k.hosts[0].open();
    k.svc.ownerFrame('t1', JSON.stringify({ t: 'tool-calls', shown: true }));
    k.hosts[0].room({ t: 'viewers', list: [{ vid: 'v1', name: 'Ana' }] });
    expect(k.hosts[0].of('state').at(-1)).toEqual({ ...IDLE, toolCalls: true });
    k.svc.shutdown();

    const again = setup(true, true, k.db);
    again.svc.restore();
    again.hosts[0].open();
    expect(again.hosts[0].of('state')).toEqual([{ ...IDLE, toolCalls: true }]);
  });
});
