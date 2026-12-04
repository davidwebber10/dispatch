// ShareRoom with a fake context (Fable review of feat/hosted-relay, 2026-12-02): the snapshot write, the meter at
// the room's end after a hibernation, and the hosted lifetime caps.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { fakeCtx, fakeSocket, fakeStorage, type FakeStorage } from './fakes';
import { ShareSeal, newShareKey } from '../../../packages/core/src/share/e2e';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

const { ShareRoom } = await import('../src/room');

const ID = 'abcdefghjkmn';
const INSTALL = 'm1-abcdefghijklmnop';
const PIN = 'K7Q2M4XP';
const HOUR = 3_600_000;

afterEach(() => { vi.useRealTimers(); });

type Report = { installId: string; shareId: string; delta: { msgs: number; reqs: number }; final: boolean };
function hostedEnv(reports: Report[] = [], live: Array<{ shareId: string; expiresAt: number }> = []) {
  const budget = {
    report: async (installId: string, shareId: string, delta: Report['delta'], final: boolean) => { reports.push({ installId, shareId, delta, final }); return { level: 'normal' }; },
    setLive: async (_i: string, shareId: string, expiresAt: number) => { live.push({ shareId, expiresAt }); },
  };
  return { HOSTED: '1', RELAY_KEY: 'k'.repeat(40), METER_PERSIST_EVERY: '2', METER_FLUSH_EVERY: '1000', BUDGET: { idFromName: () => 'g', get: () => budget } };
}

function room(storage: FakeStorage = fakeStorage(), env: Record<string, unknown> = {}) {
  const ctx = fakeCtx(storage);
  return { r: new ShareRoom(ctx as never, env as never) as unknown as InstanceType<typeof ShareRoom> & Record<string, any>, ctx, storage };
}

async function create(r: { fetch(req: Request): Promise<Response> }, over: Record<string, unknown> = {}, install: string | null = null) {
  const pinSalt = 'b'.repeat(32);
  const body = { v: 2, id: ID, kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + HOUR, title: 'T', pinSalt, pinHash: createHash('sha256').update(pinSalt + PIN).digest('hex'), ...over };
  const headers: Record<string, string> = { 'x-lw-id': ID, 'x-lw-owner': '1', 'content-type': 'application/json' };
  if (install) headers['x-lw-install'] = install;
  return r.fetch(new Request(`https://relay.test/api/shares/${ID}`, { method: 'POST', headers, body: JSON.stringify(body) }));
}
// Protocol 2: the host's frames are sealed (the room never reads them).
const seal = new ShareSeal({ shareId: ID, key: newShareKey(), pin: PIN });
const snapshot = seal.sealHost({ t: 'snapshot', kind: 'pretty', title: 'T', busy: false, items: [{ id: 'a', text: 'first' }], older: false });
const items = (i: number) => seal.sealHost({ t: 'items', items: [{ id: `i${i}`, text: `item ${i}` }] });

describe('H4: the snapshot is written by one alarm, not on every host frame', () => {
  it('a snapshot and 20 item frames in 2 s: no write at once, one alarm at now + 2 s, one write when it fires', async () => {
    const { r, storage } = room();
    expect((await create(r)).status).toBe(201);
    const meta = storage.map.get('meta') as { expiresAt: number };
    const before = storage.puts.filter((k) => k === 'snapshot').length;
    const t0 = Date.now();
    await r.onHost(JSON.stringify(snapshot));
    for (let i = 0; i < 20; i++) await r.onHost(JSON.stringify(items(i)));
    expect(storage.puts.filter((k) => k === 'snapshot').length).toBe(before);
    expect(storage.alarm).toBeGreaterThanOrEqual(t0 + 2000);
    expect(storage.alarm).toBeLessThan(t0 + 3000);
    expect(storage.alarms.filter((a) => a !== null && a < meta.expiresAt)).toHaveLength(1); // armed once
    await r.alarm();
    expect(storage.puts.filter((k) => k === 'snapshot').length).toBe(before + 1);
    expect(storage.alarm).toBe(meta.expiresAt); // the expiry alarm again
    // A late join after a hibernation reads the written snapshot and its log: every frame is there.
    const later = room(storage).r;
    expect(await later.loadSnapshot()).toBe(JSON.stringify(snapshot));
    expect(later.log).toHaveLength(20);
    expect(later.log.every((x: string) => JSON.parse(x).t === 'items' && !x.includes('item '))).toBe(true);
  });

  it('Fable L11: a flush writes only what changed (new log frames, not the snapshot and the whole log again)', async () => {
    const { r, storage } = room();
    expect((await create(r)).status).toBe(201);
    await r.onHost(JSON.stringify(snapshot));
    const sent = [0, 1, 2, 3, 4, 5, 6, 7, 9].map((i) => items(i));
    for (let i = 0; i < 5; i++) await r.onHost(JSON.stringify(sent[i]));
    await r.alarm();
    const n0 = storage.puts.length;
    for (let i = 5; i < 8; i++) await r.onHost(JSON.stringify(sent[i]));
    await r.alarm();
    const wrote = storage.puts.slice(n0);
    expect(wrote).not.toContain('snapshot');
    expect(wrote.filter((k) => k.startsWith('log'))).toHaveLength(1);
    const chunk = storage.map.get(wrote.find((k) => k.startsWith('log'))!) as string[];
    expect(chunk).toHaveLength(3); // the 3 new frames only
    // Nothing changed: the next alarm writes nothing.
    const n1 = storage.puts.length;
    await r.alarm();
    expect(storage.puts.length).toBe(n1);
    // A late join after a hibernation reads the snapshot and every frame, in order.
    const later = room(storage).r;
    expect(await later.loadSnapshot()).toBe(JSON.stringify(snapshot));
    expect(later.log.map((x: string) => JSON.parse(x).e.iv)).toEqual(sent.slice(0, 8).map((f) => (f as { e: { iv: string } }).e.iv));
    // A new snapshot drops the old log chunks from storage.
    await r.onHost(JSON.stringify(snapshot));
    await r.onHost(JSON.stringify(sent[8]));
    await r.alarm();
    const again = room(storage).r;
    await again.loadSnapshot();
    expect(again.log.map((x: string) => JSON.parse(x).e.iv)).toEqual([(sent[8] as { e: { iv: string } }).e.iv]);
    expect([...storage.map.keys()].filter((k) => k.startsWith('log'))).toHaveLength(1);
  });

  it('the flush alarm never goes past the end time, and the alarm at the end time ends the room', async () => {
    const { r, storage } = room();
    const end = Date.now() + 1500;
    await create(r, { expiresAt: end });
    await r.onHost(JSON.stringify(snapshot));
    expect(storage.alarm).toBe(end);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(end + 10);
    await r.alarm();
    expect(storage.map.size).toBe(0); // ended: everything gone
  });

  it('a frame after the flush arms a new flush; a PATCH keeps a pending flush', async () => {
    const { r, storage } = room();
    await create(r);
    await r.onHost(JSON.stringify(snapshot));
    const flushAt = storage.alarm!;
    await r.fetch(new Request(`https://relay.test/api/shares/${ID}`, { method: 'PATCH', headers: { 'x-lw-id': ID, 'x-lw-owner': '1' }, body: JSON.stringify({ title: 'New' }) }));
    expect(storage.alarm).toBe(flushAt);
    await r.alarm();
    await r.onHost(JSON.stringify(items(1)));
    expect(storage.alarm).toBeLessThan(Date.now() + 3000);
  });
});

describe('H1: the room reports its counts at the end, also after a hibernation', () => {
  it('42 host frames, a hibernation, then the end-time alarm: every persisted count reaches the Budget', async () => {
    const reports: Report[] = [];
    const env = hostedEnv(reports);
    const storage = fakeStorage();
    const { r, ctx } = room(storage, env);
    const end = Date.now() + HOUR;
    expect((await create(r, { expiresAt: end }, INSTALL)).status).toBe(201);
    const host = fakeSocket({ role: 'host' });
    ctx.sockets.push({ tag: 'host', ws: host });
    // The create's request was the wake check; 42 frames persist in pairs (METER_PERSIST_EVERY 2).
    for (let i = 0; i < 42; i++) await r.webSocketMessage(host as never, JSON.stringify({ t: 'busy', busy: i % 2 === 0 }));
    // Hibernation: a new object on the same storage (the meter in memory is gone).
    const later = room(storage, env).r;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(end + 10);
    await later.alarm();
    expect(reports.at(-1)!.final).toBe(true);
    expect(reports.reduce((n, x) => n + x.delta.msgs, 0)).toBeGreaterThanOrEqual(42);
    expect(storage.map.size).toBe(0);
  });
});

describe('H3: a hosted room keeps its lifetime cap through PATCH and the host config frame', () => {
  const patch = (r: { fetch(req: Request): Promise<Response> }, body: unknown) =>
    r.fetch(new Request(`https://relay.test/api/shares/${ID}`, { method: 'PATCH', headers: { 'x-lw-id': ID, 'x-lw-owner': '1', 'x-lw-install': INSTALL }, body: JSON.stringify(body) }));

  it('PATCH with no end, or 400 days, clamps to the creation time + 24 h (View only); the Budget hears the end time', async () => {
    const live: Array<{ shareId: string; expiresAt: number }> = [];
    const { r, storage } = room(fakeStorage(), hostedEnv([], live));
    expect((await create(r, { expiresAt: Date.now() + 60_000 }, INSTALL)).status).toBe(201);
    const createdAt = (storage.map.get('meta') as { createdAt: number }).createdAt;
    expect((await patch(r, { expiresAt: null })).status).toBe(200);
    expect((storage.map.get('meta') as { expiresAt: number }).expiresAt).toBe(createdAt + 24 * HOUR);
    expect((await patch(r, { expiresAt: Date.now() + 400 * 24 * HOUR })).status).toBe(200);
    expect((storage.map.get('meta') as { expiresAt: number }).expiresAt).toBe(createdAt + 24 * HOUR);
    expect(storage.alarm).toBe(createdAt + 24 * HOUR);
    expect(live.at(-1)).toEqual({ shareId: ID, expiresAt: createdAt + 24 * HOUR });
    // A shorter end is kept as it is.
    await patch(r, { expiresAt: createdAt + HOUR });
    expect((storage.map.get('meta') as { expiresAt: number }).expiresAt).toBe(createdAt + HOUR);
    expect(live.at(-1)!.expiresAt).toBe(createdAt + HOUR);
  });

  it('Interact: 8 h from the creation time; the host config frame is clamped too', async () => {
    const { r, storage } = room(fakeStorage(), hostedEnv());
    await create(r, { mode: 'interact', expiresAt: Date.now() + HOUR }, INSTALL);
    const createdAt = (storage.map.get('meta') as { createdAt: number }).createdAt;
    await r.onHost(JSON.stringify({ t: 'config', config: { mode: 'interact', tools: [], expiresAt: null, title: 'T' } }));
    expect((storage.map.get('meta') as { expiresAt: number }).expiresAt).toBe(createdAt + 8 * HOUR);
    // A change to View only keeps the creation time as its start.
    await patch(r, { mode: 'view', expiresAt: null });
    expect((storage.map.get('meta') as { expiresAt: number }).expiresAt).toBe(createdAt + 24 * HOUR);
  });

  it('a self-hosted room keeps "until I end it"', async () => {
    const { r, storage } = room();
    await create(r);
    await r.fetch(new Request(`https://relay.test/api/shares/${ID}`, { method: 'PATCH', headers: { 'x-lw-id': ID, 'x-lw-owner': '1' }, body: JSON.stringify({ expiresAt: null }) }));
    expect((storage.map.get('meta') as { expiresAt: number | null }).expiresAt).toBeNull();
  });
});

describe('H2: HTTP requests to a hosted room reach the Budget', () => {
  it('300 info requests: the requests are reported', async () => {
    const reports: Report[] = [];
    const { r } = room(fakeStorage(), { ...hostedEnv(reports), METER_FLUSH_EVERY: '50' });
    await create(r, {}, INSTALL);
    for (let i = 0; i < 300; i++) await r.fetch(new Request(`https://relay.test/api/shares/${ID}/info`, { headers: { 'x-lw-id': ID, 'x-lw-ip': 'ip' } }));
    // No socket, no end: the counts reach the Budget on the request count alone.
    expect(reports.reduce((n, x) => n + x.delta.reqs, 0)).toBeGreaterThanOrEqual(250);
  });
});

describe('M4: a viewer socket has a frame limit before the meter', () => {
  it('a flood of presence frames closes the socket with 1008; the frames past the limit are not metered', async () => {
    const reports: Report[] = [];
    const { r, ctx } = room(fakeStorage(), hostedEnv(reports));
    await create(r, {}, INSTALL);
    const v = fakeSocket({ role: 'viewer', vid: 'v1', name: 'Ana', color: '#123456' });
    ctx.sockets.push({ tag: 'viewer', ws: v });
    for (let i = 0; i < 200; i++) await r.webSocketMessage(v as never, JSON.stringify({ t: 'presence', cursor: { x: i, y: 1 }, sel: null }));
    expect(v.closed[0]).toMatchObject({ code: 1008 });
    await r.fetch(new Request(`https://relay.test/api/shares/${ID}`, { method: 'DELETE', headers: { 'x-lw-id': ID, 'x-lw-owner': '1', 'x-lw-install': INSTALL } }));
    expect(reports.reduce((n, x) => n + x.delta.msgs, 0)).toBeLessThanOrEqual(60);
  });
  it('a big viewer frame closes the socket with 1009 before the meter', async () => {
    const { r, ctx } = room(fakeStorage(), hostedEnv());
    await create(r, {}, INSTALL);
    const v = fakeSocket({ role: 'viewer', vid: 'v1', name: 'Ana', color: '#123456' });
    ctx.sockets.push({ tag: 'viewer', ws: v });
    await r.webSocketMessage(v as never, 'x'.repeat(40 * 1024));
    expect(v.closed[0]).toMatchObject({ code: 1009 });
  });
});
