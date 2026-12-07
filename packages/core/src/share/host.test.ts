import { afterEach, describe, expect, test } from 'vitest';
import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { HostConnection, hostSocketUrl, nextBackoff } from './host.js';
import { KEEPALIVE } from './protocol.js';
import { PageSeal } from '../../../web/src/share/e2e.js';
import { ShareSeal, newShareKey } from './e2e.js';

const SECRET = 'S'.repeat(43);
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

async function relay(opts: { status?: number; error?: string; pong?: () => boolean } = {}) {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const auths: (string | undefined)[] = [];
  const paths: (string | undefined)[] = [];
  const sockets: WebSocket[] = [];
  const got: unknown[] = [];
  const pings = { n: 0 };
  server.on('upgrade', (req, socket, head) => {
    auths.push(req.headers.authorization);
    paths.push(req.url);
    if (opts.status) { socket.end(`HTTP/1.1 ${opts.status} No\r\n${opts.error ? `x-lw-error: ${opts.error}\r\n` : ''}Content-Length: 0\r\n\r\n`); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      ws.on('message', (m) => {
        // The relay runtime answers a keepalive ping by itself (setWebSocketAutoResponse); this one while `pong()`.
        if (String(m) === KEEPALIVE.ping) { pings.n++; if (opts.pong?.()) ws.send(KEEPALIVE.pong); return; }
        got.push(JSON.parse(String(m)));
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  cleanups.push(() => { for (const s of sockets) s.terminate(); wss.close(); server.close(); });
  return { url: `http://127.0.0.1:${port}`, auths, paths, sockets, got, pings };
}

const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); }
};

describe('hostSocketUrl and backoff', () => {
  test('https → wss, http → ws, with the host path and the protocol version', () => {
    expect(hostSocketUrl('https://lookwith.me', 'abcdefghijk2')).toBe('wss://lookwith.me/api/shares/abcdefghijk2/host?v=2');
    expect(hostSocketUrl('http://127.0.0.1:8799', 'abcdefghijk2')).toBe('ws://127.0.0.1:8799/api/shares/abcdefghijk2/host?v=2');
  });
  test('backoff doubles from 1 s to 30 s', () => {
    expect(nextBackoff(0)).toBe(1000);
    expect(nextBackoff(1000)).toBe(2000);
    expect(nextBackoff(16000)).toBe(30000);
    expect(nextBackoff(30000)).toBe(30000);
  });
});

describe('HostConnection', () => {
  test('Fable L1: with no seal (and not a test), nothing goes and nothing comes', async () => {
    const r = await relay();
    const frames: unknown[] = [];
    let opened = false;
    const c = new HostConnection({
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET,
      onOpen: () => { opened = true; }, onFrame: (f) => frames.push(f), onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opened);
    expect(c.send({ t: 'busy', busy: true })).toBe(false);
    r.sockets[0].send(JSON.stringify({ t: 'viewers', list: [] }));
    await new Promise((res) => setTimeout(res, 50));
    expect(frames).toEqual([]);
    expect(r.got).toEqual([]);
  });

  test('connects with the Bearer secret, calls onOpen, sends and receives frames', async () => {
    const r = await relay();
    const frames: unknown[] = [];
    let opens = 0;
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET,
      onOpen: () => { opens++; c.send({ t: 'busy', busy: true }); },
      onFrame: (f) => frames.push(f),
      onStatus: () => {},
      onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1 && r.got.length === 1);
    expect(r.auths[0]).toBe(`Bearer ${SECRET}`);
    expect(r.got[0]).toEqual({ t: 'busy', busy: true });
    expect(c.online).toBe(true);
    r.sockets[0].send(JSON.stringify({ t: 'viewers', list: [{ vid: 'v', name: 'Ana' }] }));
    await until(() => frames.length === 1);
    expect(frames[0]).toEqual({ t: 'viewers', list: [{ vid: 'v', name: 'Ana' }] });
  });

  test('reconnects after the relay drops the socket, and opens again', async () => {
    const r = await relay();
    let opens = 0;
    const statuses: boolean[] = [];
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20,
      onOpen: () => { opens++; }, onFrame: () => {}, onStatus: (s) => statuses.push(s), onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1);
    r.sockets[0].terminate();
    await until(() => opens === 2);
    expect(statuses).toEqual([true, false, true]);
  });

  test('a 404 from the relay means the share is gone: onGone, no retry', async () => {
    const r = await relay({ status: 404 });
    let gone = 0;
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20,
      onOpen: () => {}, onFrame: () => {}, onStatus: () => {}, onGone: () => { gone++; },
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => gone === 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.auths).toHaveLength(1);
  });

  test('close stops it for good; send while closed is false', async () => {
    const r = await relay();
    let opens = 0;
    const c = new HostConnection({ plainForTests: true, url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20, onOpen: () => { opens++; }, onFrame: () => {}, onStatus: () => {}, onGone: () => {} });
    c.start();
    await until(() => opens === 1);
    c.close();
    expect(c.send({ t: 'busy', busy: false })).toBe(false);
    await new Promise((res) => setTimeout(res, 100));
    expect(opens).toBe(1);
  });

  test('review 2 (L1): the secret is read at each connect; reconnect() opens a new socket with the current secret', async () => {
    const r = await relay();
    let secret = SECRET;
    let opens = 0;
    const c = new HostConnection({ plainForTests: true, url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: () => secret, minBackoffMs: 20, onOpen: () => { opens++; }, onFrame: () => {}, onStatus: () => {}, onGone: () => {} });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1);
    secret = 'N'.repeat(43);
    c.reconnect();
    await until(() => opens === 2);
    expect(r.auths).toEqual([`Bearer ${SECRET}`, `Bearer ${'N'.repeat(43)}`]);
    expect(r.sockets[0].readyState).not.toBe(1); // the old socket is gone
  });

  test('keepalive: a ping at open; the pong never reaches onFrame', async () => {
    const r = await relay({ pong: () => true });
    const frames: unknown[] = [];
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, onOpen: () => {}, onFrame: (f) => frames.push(f), onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => r.pings.n === 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(frames).toEqual([]);
    expect(r.got).toEqual([]);
  });

  test('keepalive: a relay socket that stops answering (dead, no close) is dropped and opened again; the snapshot goes again', async () => {
    let answer = true;
    const r = await relay({ pong: () => answer });
    let opens = 0;
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20, keepaliveMs: 60, keepaliveTimeoutMs: 60,
      onOpen: () => { opens++; }, onFrame: () => {}, onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1);
    await new Promise((res) => setTimeout(res, 100)); // the first pong came: this relay answers
    answer = false; // the socket dies with no close event
    await until(() => opens === 2, 2000);
    answer = true;
    expect(r.sockets).toHaveLength(2);
  });

  test('keepalive: an older relay that never answers pings is not dropped for that', async () => {
    const r = await relay({ pong: () => false });
    let opens = 0;
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20, keepaliveMs: 30, keepaliveTimeoutMs: 30,
      onOpen: () => { opens++; }, onFrame: () => {}, onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1);
    await new Promise((res) => setTimeout(res, 400));
    expect(opens).toBe(1);
    expect(c.online).toBe(true);
  });

  test('426 upgrade_required (the room speaks another protocol): final, no retry', async () => {
    const r = await relay({ status: 426, error: 'upgrade_required' });
    const finals: string[] = [];
    const c = new HostConnection({ plainForTests: true,
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, minBackoffMs: 20,
      onOpen: () => {}, onFrame: () => {}, onStatus: () => {}, onGone: () => {}, onFinal: (code) => finals.push(code),
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => finals.length === 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(finals).toEqual(['upgrade_required']);
    expect(r.auths).toHaveLength(1);
  });

  test('with a seal: content leaves sealed (after the mask, outside this class), comes in opened; a frame that does not open is dropped', async () => {
    const r = await relay();
    const key = newShareKey();
    const seal = new ShareSeal({ shareId: 'abcdefghijk2', key, pin: 'K7Q2M4XP' });
    const page = await PageSeal.create('abcdefghijk2', key, 'K7Q2M4XP');
    page.vid = 'v1';
    const frames: unknown[] = [];
    let opens = 0;
    const c = new HostConnection({
      url: hostSocketUrl(r.url, 'abcdefghijk2'), secret: SECRET, seal,
      onOpen: () => { opens++; c.send({ t: 'items', items: [{ id: '1', text: 'secret words' }] } as never); c.send({ t: 'busy', busy: true }); },
      onFrame: (f) => frames.push(f), onStatus: () => {}, onGone: () => {},
    });
    cleanups.push(() => c.close());
    c.start();
    await until(() => opens === 1 && r.got.length === 2);
    expect(r.paths[0]).toBe('/api/shares/abcdefghijk2/host?v=2');
    expect(JSON.stringify(r.got[0])).not.toContain('secret words');
    expect(await page.openRoom(r.got[0])).toEqual({ t: 'items', items: [{ id: '1', text: 'secret words' }] });
    expect(r.got[1]).toEqual({ t: 'busy', busy: true }); // no text: plain
    const prompt = await page.sealViewer({ t: 'prompt', text: 'hello there' });
    r.sockets[0].send(JSON.stringify({ t: 'prompt', text: 'forged plain' , pid: 'p0', vid: 'v1', name: 'Ana' }));
    r.sockets[0].send(JSON.stringify({ ...prompt, pid: 'p1', vid: 'v1', name: 'Ana' }));
    r.sockets[0].send(JSON.stringify({ ...prompt, pid: 'p2', vid: 'v1', name: 'Ana' })); // a replay
    await until(() => frames.length >= 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(frames).toEqual([{ t: 'prompt', pid: 'p1', vid: 'v1', name: 'Ana', text: 'hello there' }]);
  });
});
