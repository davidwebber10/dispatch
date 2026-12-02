// Follow the owner's scroll (2026-12-02): the room passes the owner's scroll frame to every viewer and never
// stores it. A fake Durable Object context: the room's sockets and its storage are in memory here.
import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

const { ShareRoom } = await import('../src/room');
const { cleanScroll, parseHostFrame } = await import('../src/protocol');

class FakeWs {
  sent: any[] = [];
  constructor(public tag: string, private att: unknown) {}
  send(t: string) { this.sent.push(JSON.parse(t)); }
  close() { /* no-op */ }
  deserializeAttachment() { return this.att; }
  serializeAttachment(a: unknown) { this.att = a; }
  of(t: string) { return this.sent.filter((f) => f.t === t); }
}

function room() {
  const data = new Map<string, unknown>();
  const puts: string[] = [];
  const meta = {
    v: 2, id: 'abcdefghijkl', kind: 'pretty', mode: 'view', tools: [], expiresAt: null, title: 'T', pinHash: 'x', pinSalt: 'y',
    createdAt: 0, wrongTotal: 0, ipWrong: {}, ipLockedUntil: {}, globalWrong: [], globalLockedUntil: 0, tokens: 0,
  };
  data.set('meta', meta);
  const sockets: FakeWs[] = [];
  const storage = {
    get: async (k: string) => data.get(k),
    put: async (k: string | Record<string, unknown>, v?: unknown) => {
      if (typeof k === 'string') { puts.push(k); data.set(k, v); } else for (const [kk, vv] of Object.entries(k)) { puts.push(kk); data.set(kk, vv); }
    },
    delete: async () => true, deleteAll: async () => { data.clear(); }, setAlarm: async () => {}, deleteAlarm: async () => {},
  };
  const ctx = {
    storage,
    getWebSockets: (tag?: string) => sockets.filter((s) => !tag || s.tag === tag),
    acceptWebSocket: () => {},
    blockConcurrencyWhile: (fn: () => unknown) => fn(),
  };
  const r = new ShareRoom(ctx as never, {} as never);
  const host = new FakeWs('host', { role: 'host' });
  const a = new FakeWs('viewer', { role: 'viewer', vid: 'v1', name: 'Ana', color: '#e5484d' });
  const b = new FakeWs('viewer', { role: 'viewer', vid: 'v2', name: 'Bo', color: '#46a758' });
  sockets.push(host, a, b);
  const fromHost = (f: unknown) => r.webSocketMessage(host as never, JSON.stringify(f));
  const fromViewer = (ws: FakeWs, f: unknown) => r.webSocketMessage(ws as never, JSON.stringify(f));
  return { r, host, a, b, data, puts, fromHost, fromViewer };
}

describe('cleanScroll', () => {
  it('keeps a seq, a fraction and the bottom flag; clamps the fraction', () => {
    expect(cleanScroll({ t: 'scroll', item: '412', fy: 0.25, bottom: false })).toEqual({ t: 'scroll', item: '412', fy: 0.25, bottom: false });
    expect(cleanScroll({ t: 'scroll', item: null, fy: 0, bottom: true })).toEqual({ t: 'scroll', item: null, fy: 0, bottom: true });
    expect(cleanScroll({ t: 'scroll', item: '7', fy: 9, bottom: false })?.fy).toBe(1.5);
  });
  it('drops extra keys and refuses text where a seq goes', () => {
    expect(cleanScroll({ t: 'scroll', item: '7', fy: 0, bottom: false, text: 'secret' })).toEqual({ t: 'scroll', item: '7', fy: 0, bottom: false });
    expect(cleanScroll({ t: 'scroll', item: 'hello', fy: 0, bottom: false })).toBeNull();
    expect(cleanScroll({ t: 'scroll', item: '7', fy: 'a', bottom: false })).toBeNull();
    expect(cleanScroll({ t: 'scroll', item: '7', fy: 0 })).toBeNull();
  });
  it('is a host frame type', () => {
    expect(parseHostFrame(JSON.stringify({ t: 'scroll', item: '1', fy: 0, bottom: false }))).not.toBeNull();
  });
});

describe('ShareRoom: the owner scroll frame', () => {
  it('goes to every viewer, cleaned', async () => {
    const k = room();
    await k.fromHost({ t: 'scroll', item: '12', fy: 0.5, bottom: false, extra: 'x' });
    expect(k.a.of('scroll')).toEqual([{ t: 'scroll', item: '12', fy: 0.5, bottom: false }]);
    expect(k.b.of('scroll')).toEqual([{ t: 'scroll', item: '12', fy: 0.5, bottom: false }]);
  });

  it('is never stored', async () => {
    const k = room();
    await k.fromHost({ t: 'scroll', item: '12', fy: 0.5, bottom: false });
    await k.fromHost({ t: 'scroll', item: null, fy: 0, bottom: true });
    expect(k.puts).toEqual([]);
    expect([...k.data.keys()]).toEqual(['meta']);
  });

  it('drops a malformed one', async () => {
    const k = room();
    await k.fromHost({ t: 'scroll', item: 'some text', fy: 0.5, bottom: false });
    expect(k.a.of('scroll')).toEqual([]);
  });

  it('is not something a viewer can send', async () => {
    const k = room();
    await k.fromViewer(k.a, { t: 'scroll', item: '12', fy: 0.5, bottom: false });
    expect(k.b.of('scroll')).toEqual([]);
    expect(k.host.of('scroll')).toEqual([]);
  });
});
