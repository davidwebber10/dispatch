// Fable L3: the real ShareService (packages/core) against the real Worker + Durable Object under `wrangler dev
// --local`. One marker in each place where the owner's content starts (the thread's title, the owner's name, items,
// live text, the owner's presence, draft and scroll, the thread state, CLI bytes, tab cards, labels and hints, Files,
// an image and its prompt), then a look for each marker, as text, as UTF-8 bytes and as base64, in every frame both
// ways, every HTTP body and every file the relay keeps. The viewer opens each one: the markers really flow.
// Copy of live.test.ts's harness (own port range).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin, resolve } from 'node:path';
import WebSocket from 'ws';
import { pageSealOf, sealSock, useKey } from './seal-sock';
import { initSchema } from '../../../packages/core/src/db/schema';
import { MessageJournal } from '../../../packages/core/src/journal/journal';
import { ShareServerConfigStore } from '../../../packages/core/src/share/config';
import { HostConnection, type HostConnectionOptions } from '../../../packages/core/src/share/host';
import { ShareService, type ShareThread } from '../../../packages/core/src/share/service';
import { TurnStore } from '../../../packages/core/src/share/turns';
import { KEY_FRAGMENT } from '../src/protocol';

const Database = createRequire(resolve(__dirname, '../../../packages/core/package.json'))('better-sqlite3');

const ROOT = resolve(__dirname, '..');
const PORT = 8600 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = randomBytes(32).toString('hex');
let proc: ChildProcess | null = null;
let STATE_DIR = '';
let log = '';
let ipSeq = 0;
const freshIp = () => `10.1.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`;

class Sock {
  ws: WebSocket;
  frames: any[] = [];
  waiters: Array<() => void> = [];
  constructor(url: string, headers: Record<string, string>) {
    this.ws = new WebSocket(url, { headers });
    this.ws.on('message', (d) => { this.frames.push(JSON.parse(String(d))); this.waiters.splice(0).forEach((w) => w()); });
  }
  open() { return new Promise<void>((res, rej) => { this.ws.once('open', () => res()); this.ws.once('error', rej); }); }
  send(f: unknown) { this.ws.send(JSON.stringify(f)); }
  async next(t: string, where: (f: any) => boolean = () => true, timeout = 8000): Promise<any> {
    const deadline = Date.now() + timeout;
    for (;;) {
      const i = this.frames.findIndex((f) => f.t === t && where(f));
      if (i >= 0) return this.frames.splice(i, 1)[0];
      if (Date.now() > deadline) throw new Error(`no ${t} frame; got ${JSON.stringify(this.frames.map((f) => f.t))}`);
      await new Promise<void>((res) => { this.waiters.push(res); setTimeout(res, 100); });
    }
  }
  close() { this.ws.close(); }
}

async function until(cond: () => boolean, what: string, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-svc-test-'));
  STATE_DIR = pathJoin(dir, 'state');
  writeFileSync(pathJoin(dir, 'index.html'), '<!doctype html><title>viewer</title>');
  mkdirSync(pathJoin(ROOT, '.wrangler'), { recursive: true });
  const cfg = pathJoin(ROOT, '.wrangler', `test-${PORT}.jsonc`);
  writeFileSync(cfg, JSON.stringify({
    name: 'lookwith-test', main: '../src/index.ts', compatibility_date: '2026-10-01',
    assets: { directory: dir, binding: 'ASSETS', not_found_handling: 'single-page-application', run_worker_first: true },
    durable_objects: { bindings: [{ name: 'ROOM', class_name: 'ShareRoom' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['ShareRoom'] }],
  }));
  proc = spawn('npx', ['wrangler', 'dev', '--local', '--config', cfg, '--port', String(PORT), '--ip', '127.0.0.1',
    '--var', `OWNER_SECRET:${SECRET}`, '--persist-to', STATE_DIR], { cwd: ROOT, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  proc.stdout?.on('data', (d) => { log += d; });
  proc.stderr?.on('data', (d) => { log += d; });
  const deadline = Date.now() + 60_000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`wrangler dev did not start:\n${log}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}, 70_000);

afterAll(() => { proc?.kill('SIGTERM'); });

/** Every file wrangler dev keeps for the rooms (SQLite, its WAL), as bytes read one to one (latin1). */
function stored(): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = pathJoin(d, n);
      if (statSync(p).isDirectory()) walk(p); else out.push(readFileSync(p).toString('latin1'));
    }
  };
  walk(STATE_DIR);
  return out.join('\n');
}

/**
 * The forms a marker can take where the relay can read it: the text, its UTF-8 bytes read one to one, its JSON
 * escape, and its base64 at the three byte alignments (the middle part that does not depend on the bytes around it).
 */
function forms(m: string): string[] {
  const utf8 = Buffer.from(m, 'utf8');
  const out = new Set([m, utf8.toString('latin1'), JSON.stringify(m).slice(1, -1), JSON.stringify(m).slice(1, -1).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)]);
  for (let k = 0; k < 3; k++) {
    const b64 = Buffer.concat([Buffer.alloc(k), utf8]).toString('base64');
    const core = b64.slice(k ? 4 : 0, -4);
    if (core.length >= 8) out.add(core);
  }
  return [...out];
}

describe('Fable L3: the real ShareService through the real relay', () => {
  it('no marker from any source crosses the relay or is stored there in any readable form; the viewer opens them all', async () => {
    const M = {
      title: 'Zanzibar quarterly plan MKT1', title2: 'Grüße geheime Konsole MKT2 秘密', owner: 'Quillon Marchbanks',
      item: 'the launch codes are 4417 MKI', live: 'streaming secret words MKL', draft: 'owner half typed draft MKD',
      presence: 'presence secret words MKP', scroll: 'scroll secret words MKS', state: 'state secret words MKST',
      ptyBuf: 'scrollback secret MKB ünïcödé', pty: 'live terminal secret MKY', cardTitle: 'card title secret MKC1',
      cardBody: 'card body secret MKC2', hint: 'tab hint secret MKH', path: 'src/secret-dir/keys-MKF.ts',
      file: 'const SECRET_FILE_BODY = MKF2', prompt: 'please read the secret file MKQ', image: 'SECRET-IMAGE-META-MKG tEXt',
    };
    /** A tab label is plain by design (docs/sharing.md, "What the relay still sees"): it is checked as visible. */
    const LABEL = 'Notes MKLABEL';

    const dir = mkdtempSync(pathJoin(tmpdir(), 'lw-svc-'));
    const db = new Database(':memory:'); initSchema(db);
    const config = new ShareServerConfigStore(dir);
    config.update({ url: BASE, secret: SECRET });
    const threads: Record<string, ShareThread> = {
      t1: { id: 't1', sessionId: 's1', type: 'claude-code', label: M.title, status: 'idle', structured: true, cwd: dir },
      t2: { id: 't2', sessionId: 's2', type: 'claude-code', label: M.title2, status: 'idle', structured: false, cwd: dir },
    };
    const journal = new MessageJournal(db);
    journal.append('t1', { kind: 'user', payload: { type: 'user', message: { content: [{ type: 'text', text: M.item }] } } });
    const pty = Object.assign(new EventEmitter(), { getBuffer: () => M.ptyBuf, getSize: () => ({ cols: 100, rows: 30 }) });
    const liveListeners = new Set<(tid: string) => void>();
    let liveText = '';
    const viewListeners = new Set<(tid: string) => void>();
    // The state source with text where none belongs: only booleans and whole numbers may leave.
    const viewState = { compacting: false, retry: { attempt: 1, max: 3, status: 529, message: M.state }, signedOut: false, note: M.state };

    // Every HTTP body the daemon sends, and every frame its host sockets send and get, as text on the wire.
    const httpBodies: string[] = [];
    const hostWire: string[] = [];
    const fetchSpy = (async (url: string, init?: RequestInit) => {
      if (init?.body !== undefined) httpBodies.push(String(init.body));
      return fetch(url, init);
    }) as typeof fetch;
    const connect = (o: HostConnectionOptions) => {
      const seal = o.seal!;
      const spy = Object.create(seal) as typeof seal;
      spy.sealHost = (f) => { const w = seal.sealHost(f); if (w) hostWire.push(JSON.stringify(w)); return w; };
      spy.openRoom = (f) => { hostWire.push(JSON.stringify(f)); return seal.openRoom(f); };
      const h = new HostConnection({ ...o, seal: spy });
      return h;
    };
    const svc = new ShareService({
      db, config, journal, pty, managers: [new EventEmitter()],
      threads: { get: (id) => threads[id] ?? null, send: () => {} },
      turns: new TurnStore(db, pathJoin(dir, 'gate')), ownerName: () => M.owner,
      live: { blocks: () => (liveText ? [{ key: 'b1', kind: 'text', text: liveText }] : []), onChange: (l) => { liveListeners.add(l); return () => { liveListeners.delete(l); }; } },
      viewState: { of: () => viewState as never, onChange: (l) => { viewListeners.add(l); return () => { viewListeners.delete(l); }; } },
      gate: { ownHosts: ['mac'], ownPorts: [3456], lookup: async () => ['93.184.215.14'] },
      viewerScrub: { home: '/Users/owner', dirs: [] },
      screen: async () => ({ verdict: 'ok', reason: '' }),
      images: { decode: async (b) => ({ mediaType: 'image/png', data: b, width: 7, height: 9 }) },
      tabs: {
        available: () => [{ id: 'notes:list', label: LABEL, icon: 'tray', hint: M.hint, count: 1 }, { id: 'files', label: 'Files', icon: 'folder' }],
        cards: () => [{ id: 'c1', title: M.cardTitle, kind: 'text', at: '2026-12-02T10:00:00.000Z', body: M.cardBody } as never],
        files: async () => ({ ok: true, file: { name: 'keys.ts', text: M.file, size: M.file.length } }),
      },
      broadcast: () => {}, fetch: fetchSpy, connect: connect as never, ptyBatchMs: 5, itemsBatchMs: 5,
    });

    try {
      // A Pretty Interact link with tabs and images, and a CLI link.
      const pretty = await svc.create('t1', { mode: 'interact', tools: [], minutes: 30, approval: 'ask', images: true, history: true, tabs: ['notes:list', 'files'] });
      const cli = await svc.create('t2', { mode: 'view', minutes: 30, history: true });
      for (const info of [pretty, cli]) useKey(info.id, new URL(info.url).hash.slice(`#${KEY_FRAGMENT}=`.length));

      const joinAs = async (info: typeof pretty, name: string) => {
        const r = await fetch(`${BASE}/api/shares/${info.id}/join`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': freshIp() }, body: JSON.stringify({ pin: info.pin, name }) });
        expect(r.status).toBe(200);
        const cookie = r.headers.get('set-cookie')!.split(';')[0];
        const v = sealSock(new Sock(`ws://127.0.0.1:${PORT}/api/shares/${info.id}/ws`, { cookie }), 'viewer', info.id, info.pin);
        await v.open();
        return { v, cookie };
      };
      await until(() => svc.forTerminal('t1').interact?.hostOnline === true && svc.forTerminal('t2').view?.hostOnline === true, 'host sockets');
      const { v, cookie } = await joinAs(pretty, 'Ana');
      const hello = await v.next('hello');
      await until(() => (svc.forTerminal('t1').interact?.viewers.length ?? 0) > 0, 'viewer seen');

      // The viewer opens the sealed meta, the snapshot and the tabs.
      const meta = await v.next('meta', (f) => f.hints);
      expect(meta).toMatchObject({ title: M.title, ownerName: M.owner, hints: { 'notes:list': M.hint } });
      expect(JSON.stringify(await v.next('snapshot'))).toContain(M.item);
      expect(JSON.stringify(await v.next('tab'))).toContain(M.cardBody);
      expect((await v.next('tabs')).tabs.map((t: { label: string }) => t.label)).toContain(LABEL);

      // Live text, the owner's draft, presence and scroll, and the thread state.
      liveText = `${M.live} and more `; // the live text goes out a word at a time
      for (const l of liveListeners) l('t1');
      expect(JSON.stringify(await v.next('live', (f) => JSON.stringify(f).includes(M.live)))).toContain(M.live);
      svc.ownerFrame('t1', JSON.stringify({ t: 'draft', text: M.draft }));
      expect((await v.next('draft')).text).toBe(M.draft);
      svc.ownerFrame('t1', JSON.stringify({ t: 'presence', cursor: { item: M.presence, fx: 0.1, fy: 0.2 }, sel: null }));
      svc.ownerFrame('t1', JSON.stringify({ t: 'presence', cursor: { item: '1', fx: 0.1, fy: 0.2 }, sel: null }));
      expect((await v.next('presence')).cursor.item).toBe('1');
      svc.ownerFrame('t1', JSON.stringify({ t: 'scroll', item: M.scroll, fy: 0, bottom: false }));
      svc.ownerFrame('t1', JSON.stringify({ t: 'scroll', item: '1', fy: 0, bottom: false }));
      expect((await v.next('scroll')).item).toBe('1');
      for (const l of viewListeners) l('t1');
      expect((await v.next('state', (f) => f.retry)).retry).toEqual({ attempt: 1, max: 3, status: 529 });

      // Files: the viewer asks, the daemon answers through the real tab source.
      v.send({ t: 'files', rid: 'f1', op: 'read', path: M.path });
      expect(JSON.stringify(await v.next('files-res'))).toContain(M.file);

      // An image with text in it, and its prompt.
      const imageBytes = new TextEncoder().encode(`\x89PNG${M.image}`);
      const up = await fetch(`${BASE}/api/shares/${pretty.id}/images`, {
        method: 'POST', body: await (await pageSealOf(pretty.id, hello.vid, pretty.pin)).sealImage(imageBytes),
        headers: { cookie, origin: BASE, 'content-type': 'application/octet-stream', 'cf-connecting-ip': freshIp() },
      });
      expect(up.status).toBe(201);
      const { imageId } = await up.json() as { imageId: string };
      const imageHash = createHash('sha256').update(imageBytes).digest('hex');
      v.send({ t: 'prompt', text: M.prompt, imageId, imageHash });
      await until(() => (svc.forTerminal('t1').interact?.pending ?? []).some((p) => p.text === M.prompt && p.image?.width === 7), 'the image prompt waits for the owner');

      // The CLI link: scrollback and live bytes.
      const c = await joinAs(cli, 'Bo');
      const b64 = (d: string) => Buffer.from(d, 'base64').toString('utf8'); // CLI bytes travel as base64 in the sealed body
      expect(b64((await c.v.next('snapshot')).data)).toContain(M.ptyBuf);
      pty.emit('data', 't2', M.pty);
      expect(b64((await c.v.next('pty')).data)).toContain(M.pty);
      await new Promise((r) => setTimeout(r, 2600)); // the room's flush (2 s)

      const wire = [...hostWire, ...httpBodies, ...v.sent, ...v.wire, ...c.v.sent, ...c.v.wire].join('\n');
      const disk = stored();
      expect(disk).toContain('"ct":"'); // the look below means something: the sealed snapshot is in these files
      expect(hostWire.length).toBeGreaterThan(10);
      for (const [k, m] of Object.entries(M)) {
        for (const f of forms(m)) {
          expect(wire.includes(f), `"${k}" (${JSON.stringify(f)}) on the wire`).toBe(false);
          expect(disk.includes(f), `"${k}" (${JSON.stringify(f)}) in the room files`).toBe(false);
        }
      }
      // What the relay still sees, as documented: the tab's label.
      expect(wire.includes(LABEL)).toBe(true);
      v.close(); c.v.close();
    } finally {
      svc.shutdown();
    }
  }, 60_000);
});
