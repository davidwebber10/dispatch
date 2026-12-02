// The hosted relay (docs/superpowers/specs/2026-12-01-hosted-relay-design.md, Part A): installs, the budget
// meter, quotas, the operator stop. Pure helpers and the Budget Durable Object with a fake storage.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class { ctx: unknown; env: unknown; constructor(ctx: unknown, env: unknown) { this.ctx = ctx; this.env = env; } },
}));

const H = await import('../src/hosted');
const B = await import('../src/budget');
const M = await import('../src/meter');
const worker = (await import('../src/index')).default;

const KEY = 'k'.repeat(48);
const JSONH = { 'content-type': 'application/json' };
const DAY = 86_400_000;

/** A Durable Object storage in memory (the parts the relay uses). */
function fakeStorage() {
  const map = new Map<string, unknown>();
  const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return {
    map,
    async get<T>(k: string): Promise<T | undefined> { return clone(map.get(k) as T | undefined); },
    async put(k: string | Record<string, unknown>, v?: unknown) {
      if (typeof k === 'string') map.set(k, clone(v)); else for (const [a, b] of Object.entries(k)) map.set(a, clone(b));
    },
    async delete(k: string | string[]) { for (const x of Array.isArray(k) ? k : [k]) map.delete(x); return true; },
    async list<T>(o: { prefix?: string } = {}): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [k, v] of [...map.entries()].sort()) if (!o.prefix || k.startsWith(o.prefix)) out.set(k, clone(v) as T);
      return out;
    },
    async deleteAll() { map.clear(); },
  };
}
function fakeCtx() {
  const storage = fakeStorage();
  return { storage, blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(), waitUntil: () => {} };
}

describe('hosted config', () => {
  it('refuses HOSTED with OWNER_SECRET, and HOSTED without its key or the Budget binding', () => {
    const budget = {} as never;
    expect(H.configProblem({ HOSTED: '1', OWNER_SECRET: 'x'.repeat(40), RELAY_KEY: KEY, BUDGET: budget } as never)).toMatch(/OWNER_SECRET/);
    expect(H.configProblem({ HOSTED: '1', BUDGET: budget } as never)).toMatch(/RELAY_KEY/);
    expect(H.configProblem({ HOSTED: '1', RELAY_KEY: 'short', BUDGET: budget } as never)).toMatch(/RELAY_KEY/);
    expect(H.configProblem({ HOSTED: '1', RELAY_KEY: KEY } as never)).toMatch(/BUDGET/);
    expect(H.configProblem({ HOSTED: '1', RELAY_KEY: KEY, BUDGET: budget } as never)).toBeNull();
    expect(H.configProblem({ OWNER_SECRET: 'x'.repeat(40) } as never)).toBeNull(); // self-hosted: unchanged
  });

  it('the Worker answers 500 for every route when HOSTED and OWNER_SECRET are both set', async () => {
    const env = { HOSTED: '1', OWNER_SECRET: 'x'.repeat(40), RELAY_KEY: KEY, BUDGET: {} } as never;
    const res = await worker.fetch(new Request('https://relay.test/api/health'), env, {} as never);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'misconfigured' });
  });

  it('/api/installs is 404 on a self-hosted relay', async () => {
    const env = { OWNER_SECRET: 'x'.repeat(40) } as never;
    const res = await worker.fetch(new Request('https://relay.test/api/installs', { method: 'POST', body: '{}' }), env, {} as never);
    expect(res.status).toBe(404);
  });
});

describe('Fable M1: static files', () => {
  it('the staging config runs the Worker first for /assets/*; _headers has no /assets rule', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const root = resolve(__dirname, '..');
    const cfg = JSON.parse(readFileSync(resolve(root, 'wrangler.hosted.example.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
    expect(cfg.assets.run_worker_first).toEqual(['/api/*', '/assets/*']);
    expect(readFileSync(resolve(root, '_headers'), 'utf8')).not.toMatch(/^\/assets/m);
  });
});

describe('rate keys', () => {
  it('an IPv6 address keys on its /64; IPv4 on the address', () => {
    expect(H.ipKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(H.ipKey('2001:DB8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(H.ipKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(H.ipKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(H.ipKey('203.0.113.9')).toBe('203.0.113.9');
    expect(H.ipKey('')).toBe('unknown');
  });
  it('M3: the network key: an IPv6 /48 or an IPv4 /24', () => {
    expect(H.netKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1::/48');
    expect(H.netKey('2001:db8:1:ffff::1')).toBe('2001:db8:1::/48');
    expect(H.netKey('203.0.113.9')).toBe('203.0.113.0/24');
    expect(H.netKey('::ffff:203.0.113.200')).toBe('203.0.113.0/24');
  });
  it('M3: the proof of work asks one more bit per REGISTRATIONS_PER_POW_BIT of the day, at most 28', () => {
    expect(H.powBitsFor(20, 0, 100)).toBe(20);
    expect(H.powBitsFor(20, 99, 100)).toBe(20);
    expect(H.powBitsFor(20, 100, 100)).toBe(21);
    expect(H.powBitsFor(20, 450, 100)).toBe(24);
    expect(H.powBitsFor(20, 5000, 100)).toBe(28);
  });
});

describe('install tokens', () => {
  it('a token is the install id plus an HMAC; the Worker checks it with no storage', async () => {
    const id = H.newInstallId(Date.UTC(2026, 11, 2));
    const token = await H.installToken(KEY, id);
    expect(token.startsWith(`lw1.${id}.`)).toBe(true);
    expect(token).toMatch(/^[A-Za-z0-9._~+/=-]{32,512}$/); // the daemon's SECRET_RE
    expect(await H.verifyInstallToken(KEY, token)).toBe(id);
  });
  it('refuses a changed id, a changed MAC, another key and junk', async () => {
    const id = H.newInstallId(Date.now());
    const token = await H.installToken(KEY, id);
    const [, , mac] = token.split('.');
    const other = H.newInstallId(Date.now());
    expect(await H.verifyInstallToken(KEY, `lw1.${other}.${mac}`)).toBeNull();
    expect(await H.verifyInstallToken(KEY, token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA'))).toBeNull();
    expect(await H.verifyInstallToken('z'.repeat(48), token)).toBeNull();
    for (const junk of ['', 'lw1.', 'Bearer x', 'lw1.a.b.c', 'x'.repeat(600)]) expect(await H.verifyInstallToken(KEY, junk)).toBeNull();
  });
  it('the install id carries its day, so its age needs no storage', () => {
    const now = Date.UTC(2026, 11, 10, 12);
    expect(H.installAgeDays(H.newInstallId(now - 8 * DAY), now)).toBe(8);
    expect(H.installAgeDays(H.newInstallId(now), now)).toBe(0);
    expect(H.installAgeDays('nonsense', now)).toBeNull();
  });
});

describe('signed share ids', () => {
  it('fit the share id shape, and only the relay can make one', async () => {
    const id = await H.signedShareId(KEY);
    expect(id).toMatch(/^[a-z2-7]{12}$/);
    expect(await H.shareIdValid(KEY, id)).toBe(true);
    expect(await H.shareIdValid('z'.repeat(48), id)).toBe(false);
    const flipped = id.slice(0, 11) + (id[11] === 'a' ? 'b' : 'a');
    expect(await H.shareIdValid(KEY, flipped)).toBe(false);
    expect(await H.shareIdValid(KEY, 'aaaaaaaaaaaa')).toBe(false);
  });
});

describe('proof of work', () => {
  it('counts leading zero bits', () => {
    expect(H.leadingZeroBits('ff')).toBe(0);
    expect(H.leadingZeroBits('0f')).toBe(4);
    expect(H.leadingZeroBits('00ff')).toBe(8);
    expect(H.leadingZeroBits('001f')).toBe(11);
  });
  it('accepts a solved, fresh challenge and refuses an old one, a weak one or junk', async () => {
    const now = Date.now();
    let nonce = 0;
    while (H.leadingZeroBits(await H.powHash(now, String(nonce))) < 8) nonce++;
    const ok = await H.checkPow({ ts: now, nonce: String(nonce) }, now, 8);
    expect(ok.ok).toBe(true);
    expect(ok.ok && ok.key).toMatch(/^[0-9a-f]{64}$/);
    expect((await H.checkPow({ ts: now - 11 * 60_000, nonce: String(nonce) }, now, 8)).ok).toBe(false);
    expect((await H.checkPow({ ts: now, nonce: String(nonce) }, now, 40)).ok).toBe(false);
    expect((await H.checkPow({ ts: 'x', nonce: 1 } as never, now, 8)).ok).toBe(false);
    expect((await H.checkPow({ ts: now, nonce: 'x'.repeat(100) }, now, 0)).ok).toBe(false);
  });
});

describe('Lows (Fable review)', () => {
  const ts0 = Date.UTC(2026, 11, 2, 10);
  async function solveAt(ts: number, bits: number) {
    let n = 0;
    while (H.leadingZeroBits(await H.powHash(ts, String(n))) < bits) n++;
    return { ts, nonce: String(n) };
  }
  it('a proof of work dated more than 60 s ahead is refused (10 minutes back is fine)', async () => {
    expect((await H.checkPow(await solveAt(ts0 + 5 * 60_000, 4), ts0, 4)).ok).toBe(false);
    expect((await H.checkPow(await solveAt(ts0 + 30_000, 4), ts0, 4)).ok).toBe(true);
    expect((await H.checkPow(await solveAt(ts0 - 9 * 60_000, 4), ts0, 4)).ok).toBe(true);
  });
  it('a used proof of work stays refused across the UTC day rollover while it is fresh', async () => {
    const late = Date.UTC(2026, 11, 2, 23, 58);
    const { b, setNow } = await budgetWith({}, late);
    const o = { net: 'n', asn: 'a', bits: 20, ts: late - 60_000 };
    expect((await b.register('ip1', 'hashA', o)).ok).toBe(true);
    setNow(Date.UTC(2026, 11, 3, 0, 2));
    expect(await b.register('ip2', 'hashA', o)).toMatchObject({ ok: false, error: 'bad_pow' });
    setNow(Date.UTC(2026, 11, 4, 0, 30));
    // The next rollover, long past its window: the list lets it go (checkPow refuses so old a proof anyway).
    const d = (await (b as unknown as { day(): Promise<{ pow: Array<{ k: string }> }> }).day());
    expect(d.pow.some((p) => p.k === 'hashA')).toBe(false);
  });
  it('an install may create at most INSTALL_CREATES_PER_DAY shares a day', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({ INSTALL_CREATES_PER_DAY: '4' }, now);
    const inst = H.newInstallId(now - 30 * DAY);
    const z = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
    for (let i = 0; i < 4; i++) {
      expect((await b.admit(inst, `s${i}`, now + 3_600_000)).ok).toBe(true);
      await b.report(inst, `s${i}`, z, true);
    }
    expect(await b.admit(inst, 's9', now + 3_600_000)).toMatchObject({ ok: false, status: 429, error: 'install_quota' });
  });
});

describe('budget levels', () => {
  const p = B.pricesFrom({});
  it('reads prices from env vars, with defaults', () => {
    expect(p.dailyUsd).toBe(0.5);
    expect(B.pricesFrom({ DAILY_BUDGET_USD: '2', PRICE_GB_SECOND_PER_MILLION: '20' }).dailyUsd).toBe(2);
    expect(B.pricesFrom({ DAILY_BUDGET_USD: 'nope' }).dailyUsd).toBe(0.5);
  });
  it('costs messages, requests, writes and active seconds', () => {
    const c = B.costOf({ msgs: 1_000_000, reqs: 1_000_000, writes: 1_000_000, activeMs: 1000 * 1_000_000, bytes: 0 }, p);
    expect(c).toBeCloseTo(p.wsMessagePerM + p.requestPerM + p.writePerM + p.gbSecondPerM * p.memoryGb, 6);
  });
  it('the day budget scales the monthly $8 / $11 / $13 of $15: normal, degraded, full, end', () => {
    expect(B.levelFor(0, 0.5)).toBe('normal');
    expect(B.levelFor(0.26, 0.5)).toBe('normal');
    expect(B.levelFor(0.27, 0.5)).toBe('degraded');
    expect(B.levelFor(0.37, 0.5)).toBe('full');
    expect(B.levelFor(0.44, 0.5)).toBe('end');
  });
  it('H4: an install quota is in dollars: 5 % of the day budget (older), 10 % of the new-install pool (young); end at 150 %', () => {
    const q = B.quotasFrom({});
    const p = B.pricesFrom({});
    expect(B.installCapUsd(false, q, p)).toBeCloseTo(0.025, 6);
    expect(B.installCapUsd(true, q, p)).toBeCloseTo(0.01, 6);
    const z = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
    const perS = p.memoryGb * p.gbSecondPerM / 1e6; // a second awake
    expect(B.installLevel(z, 0.025, q, p)).toBe('normal');
    expect(B.installLevel({ ...z, activeMs: (0.025 / perS) * 1000 }, 0.025, q, p)).toBe('full');
    expect(B.installLevel({ ...z, activeMs: (0.038 / perS) * 1000 }, 0.025, q, p)).toBe('end');
    expect(B.installLevel({ ...z, reqs: 0.025 / (p.requestPerM / 1e6) }, 0.025, q, p)).toBe('full');
    expect(B.installLevel({ ...z, bytes: q.hostBytes * 1.2 }, 0.025, q, p)).toBe('full');
  });
  it('normal use fits: a 24 h View only link, 3 viewers, 2 h awake (older); 30 min awake (young)', () => {
    const q = B.quotasFrom({});
    const p = B.pricesFrom({});
    const awake = (s: number) => ({
      activeMs: s * 1000,
      writes: s / 2, // the snapshot alarm: one write per 2 s at most
      msgs: s * 2 + 3 * s * 0.2, // host frames 2/s, 3 viewers' presence and activity 0.2/s each
      reqs: 3 * 6, // each viewer: the page, info, join, me, ws, a reconnect
      bytes: s * 2 * 2000,
    });
    const older = awake(2 * 3600);
    expect(B.costOf(older, p) / B.installCapUsd(false, q, p)).toBeLessThan(0.7);
    expect(B.installLevel(older, B.installCapUsd(false, q, p), q, p)).toBe('normal');
    const young = awake(30 * 60);
    expect(B.installLevel(young, B.installCapUsd(true, q, p), q, p)).toBe('normal');
  });
});

describe('the frame kinds from main (live, scroll, state, older) fit the hosted socket caps', () => {
  it('the host cap covers every throttled host kind at its own rate at once (no 1008 at normal use)', async () => {
    const P = await import('../src/protocol');
    // The owner's presence and draft, live text, follow-scroll, files and older answers (one per viewer at the room cap).
    const sum = P.LIMITS.presencePerSecond + P.LIMITS.draftPerSecond + P.LIVE_LIMITS.perSecond + P.SCROLL_LIMITS.perSecond
      + P.TAB_LIMITS.filesRoomPerMinute / 60 + P.OLDER_LIMITS.roomPerMinute / 60;
    // Room for the unthrottled kinds (items, busy, state, tabs, prompt-state) on top.
    expect(H.HOSTED_CAPS.hostFramesPerSecond).toBeGreaterThanOrEqual(sum + 20);
    // The biggest frames: an older page and a live frame fit under the per-frame cap and the byte rate.
    expect(H.HOSTED_CAPS.hostFrameMaxBytes).toBeGreaterThan(P.OLDER_LIMITS.answerMaxBytes);
    expect(H.HOSTED_CAPS.hostBytesPerSecond).toBeGreaterThan(P.LIVE_LIMITS.frameMaxBytes * P.LIVE_LIMITS.perSecond + P.OLDER_LIMITS.answerMaxBytes * 2);
  });
  it('a viewer socket cap covers presence, draft, activity, files and older requests at their rates', async () => {
    const P = await import('../src/protocol');
    const sum = P.LIMITS.presencePerSecond + P.LIMITS.draftPerSecond + P.LIMITS.activityPerSecond + P.TAB_LIMITS.filesPerSecond + P.OLDER_LIMITS.perSecond;
    expect(H.HOSTED_CAPS.viewerFramesPerSecond).toBeGreaterThanOrEqual(sum);
  });
});

/** A Budget object with a fake storage and fake rooms; `env` overrides. */
async function budgetWith(env: Record<string, unknown> = {}, now = Date.UTC(2026, 11, 2, 10)) {
  const ctx = fakeCtx();
  const ended: Array<{ id: string; reason: string }> = [];
  const ROOM = {
    idFromName: (n: string) => n,
    get: (id: string) => ({ endBy: async (reason: string) => { ended.push({ id, reason }); return null; } }),
  };
  const b = new B.Budget(ctx as never, { ROOM, ...env } as never);
  b.now = () => now;
  return { b, ctx, ended, setNow: (t: number) => { now = t; } };
}

describe('Budget: registration', () => {
  it('3 per IP key a day, then 429; the global day cap; a proof of work only once', async () => {
    const { b } = await budgetWith({ REGISTRATIONS_PER_DAY: '5' });
    const o = (ip: string) => ({ net: ip, asn: ip, bits: 20 });
    for (let i = 0; i < 3; i++) expect((await b.register('1.2.3.4', `pow${i}`, o('1.2.3.4'))).ok).toBe(true);
    expect(await b.register('1.2.3.4', 'pow9', o('1.2.3.4'))).toMatchObject({ ok: false, status: 429, error: 'rate_limited' });
    expect(await b.register('5.6.7.8', 'pow0', o('5.6.7.8'))).toMatchObject({ ok: false, status: 400, error: 'bad_pow' });
    expect((await b.register('5.6.7.8', 'pow10', o('5.6.7.8'))).ok).toBe(true);
    expect((await b.register('5.6.7.9', 'pow11', o('5.6.7.9'))).ok).toBe(true);
    expect(await b.register('5.6.7.10', 'pow12', o('5.6.7.10'))).toMatchObject({ ok: false, status: 429, error: 'registration_full' });
  });
  it('a new UTC day resets the counts', async () => {
    const { b, setNow } = await budgetWith();
    const o = { net: 'n', asn: 'a', bits: 20 };
    for (let i = 0; i < 3; i++) await b.register('ip', `p${i}`, o);
    expect((await b.register('ip', 'p3', o)).ok).toBe(false);
    setNow(Date.UTC(2026, 11, 3, 0, 1));
    expect((await b.register('ip', 'p4', o)).ok).toBe(true);
  });
});

describe('M3: registration limits', () => {
  const reg = (b: InstanceType<typeof B.Budget>, ip: string, pow: string, o: Partial<{ net: string; asn: string; bits: number }> = {}) =>
    b.register(ip, pow, { net: o.net ?? `net-${ip}`, asn: o.asn ?? `asn-${ip}`, bits: o.bits ?? 20 });
  it('caps per network (/48 or /24) and per ASN', async () => {
    const { b } = await budgetWith({ REGISTRATIONS_PER_NET_PER_DAY: '2', REGISTRATIONS_PER_ASN_PER_DAY: '3' });
    expect((await reg(b, 'a', 'p1', { net: 'n1', asn: 'x' })).ok).toBe(true);
    expect((await reg(b, 'b', 'p2', { net: 'n1', asn: 'x' })).ok).toBe(true);
    expect(await reg(b, 'c', 'p3', { net: 'n1', asn: 'x' })).toMatchObject({ ok: false, status: 429, error: 'rate_limited' });
    expect((await reg(b, 'd', 'p4', { net: 'n2', asn: 'x' })).ok).toBe(true);
    expect(await reg(b, 'e', 'p5', { net: 'n3', asn: 'x' })).toMatchObject({ ok: false, status: 429, error: 'rate_limited' });
    expect((await reg(b, 'f', 'p6', { net: 'n3', asn: 'y' })).ok).toBe(true);
  });
  it('the proof of work must rise with the day: too few bits is bad_pow with the bits it needs', async () => {
    const { b } = await budgetWith({ POW_BITS: '4', REGISTRATIONS_PER_POW_BIT: '2' });
    expect((await reg(b, 'a', 'p1', { bits: 4 })).ok).toBe(true);
    expect((await reg(b, 'b', 'p2', { bits: 4 })).ok).toBe(true);
    expect(await reg(b, 'c', 'p3', { bits: 4 })).toMatchObject({ ok: false, status: 400, error: 'bad_pow', bits: 5 });
    expect((await reg(b, 'c', 'p4', { bits: 5 })).ok).toBe(true);
  });
  it('status lists the installs that cost the most today', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1' }, now);
    const z = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
    const ids = [1, 2, 3].map((i) => H.newInstallId(now - 30 * DAY) + i);
    await b.report(ids[0], 's', { ...z, msgs: 10 }, false);
    await b.report(ids[1], 's', { ...z, msgs: 300 }, false);
    await b.report(ids[2], 's', { ...z, msgs: 20 }, false);
    const st = await b.status() as { topInstalls: Array<{ installId: string; costUsd: number }> };
    expect(st.topInstalls.map((x) => x.installId)).toEqual([ids[1], ids[2], ids[0]]);
  });
  it('ban by registration day: every install of that day is refused, its rooms end; unban-day lifts it', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, ended } = await budgetWith({}, now);
    const bad = H.newInstallId(Date.UTC(2026, 10, 20, 5));
    const bad2 = H.newInstallId(Date.UTC(2026, 10, 20, 22));
    const good = H.newInstallId(Date.UTC(2026, 10, 21, 1));
    await b.admit(bad, 'r1', now + 3_600_000);
    await b.admit(good, 'r2', now + 3_600_000);
    expect(await b.banDay('2026-11-20')).toMatchObject({ ok: true, ended: 1 });
    expect(ended).toEqual([{ id: 'r1', reason: 'banned' }]);
    expect(await b.admit(bad2, 'r3', now + 3_600_000)).toMatchObject({ ok: false, status: 403, error: 'banned' });
    expect(await b.hostCheck(bad)).toMatchObject({ ok: false, error: 'banned' });
    expect((await b.admit(good, 'r4', now + 3_600_000)).ok).toBe(true);
    await b.unbanDay('2026-11-20');
    expect((await b.admit(bad2, 'r3', now + 3_600_000)).ok).toBe(true);
    await expect(b.banDay('junk')).resolves.toMatchObject({ ok: false });
  });
});

describe('Budget: admit, report, quotas', () => {
  const old = (now: number) => H.newInstallId(now - 30 * DAY);
  const usage = (o: Partial<{ msgs: number; reqs: number; writes: number; activeMs: number; bytes: number }>) => ({ msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0, ...o });

  it('3 live shares per install, then 429 install_quota; an ended share frees its slot', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({}, now);
    const inst = old(now);
    for (const s of ['a', 'b', 'c']) expect(await b.admit(inst, s, now + 3_600_000)).toMatchObject({ ok: true, level: 'normal' });
    expect(await b.admit(inst, 'd', now + 3_600_000)).toMatchObject({ ok: false, status: 429, error: 'install_quota' });
    await b.report(inst, 'a', usage({}), true);
    expect((await b.admit(inst, 'd', now + 3_600_000)).ok).toBe(true);
  });

  it('an expired live entry no longer counts', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, setNow } = await budgetWith({}, now);
    const inst = old(now);
    for (const s of ['a', 'b', 'c']) await b.admit(inst, s, now + 60_000);
    setNow(now + 120_000);
    expect((await b.admit(inst, 'd', now + 3_600_000)).ok).toBe(true);
  });

  it('an install over its day quota gets install_quota at create; its rooms hear degraded, then end', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    // 1 USD per million messages: 5 % of 0.50 USD is 25,000 messages.
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', PRICE_REQUEST_PER_MILLION: '0', PRICE_GB_SECOND_PER_MILLION: '0', PRICE_WRITE_PER_MILLION: '0' }, now);
    const inst = old(now);
    await b.admit(inst, 'a', now + 3_600_000);
    expect(await b.report(inst, 'a', usage({ msgs: 25_000 }), false)).toEqual({ level: 'full' });
    expect(await b.admit(inst, 'b', now + 3_600_000)).toMatchObject({ ok: false, status: 429, error: 'install_quota' });
    expect(await b.report(inst, 'a', usage({ msgs: 13_000 }), false)).toEqual({ level: 'end' });
    // Another install is not touched.
    expect((await b.admit(old(now) + 'x', 'c', now + 3_600_000)).ok).toBe(true);
  });

  it('the day budget: degraded, then no new shares (503 relay_budget), then end; the reply carries the level', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    // 1 USD per million messages makes the numbers easy: 0.5 USD = 500,000 messages.
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', PRICE_REQUEST_PER_MILLION: '0', PRICE_GB_SECOND_PER_MILLION: '0', PRICE_WRITE_PER_MILLION: '0', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '10' }, now);
    const inst = old(now);
    await b.admit(inst, 'a', now + 3_600_000);
    expect(await b.report(inst, 'a', usage({ msgs: 270_000 }), false)).toEqual({ level: 'degraded' });
    expect(await b.health()).toEqual({ state: 'degraded' });
    expect((await b.admit(inst, 'b', now + 3_600_000)).ok).toBe(true);
    expect(await b.report(inst, 'a', usage({ msgs: 100_000 }), false)).toEqual({ level: 'full' });
    expect(await b.admit(inst, 'c', now + 3_600_000)).toMatchObject({ ok: false, status: 503, error: 'relay_budget' });
    expect(await b.health()).toEqual({ state: 'full' });
    expect(await b.report(inst, 'a', usage({ msgs: 70_000 }), false)).toEqual({ level: 'end' });
  });

  it('at the top level a create sweeps the live rooms (hibernated ones too) and ends them with budget', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, ended } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '10' }, now);
    const i1 = old(now); const i2 = old(now) + 'y';
    await b.admit(i1, 'room1', now + 3_600_000);
    await b.admit(i2, 'room2', now + 3_600_000);
    await b.report(i1, 'room1', usage({ msgs: 450_000 }), false);
    expect((await b.admit(i2, 'room3', now + 3_600_000)).ok).toBe(false);
    expect(ended.map((e) => e.id).sort()).toEqual(['room1', 'room2']);
    expect(ended.every((e) => e.reason === 'budget')).toBe(true);
  });

  it('installs younger than 7 days share a small pool: it fills without stopping older installs', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', NEW_POOL_USD: '0.1', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '10' }, now);
    const young = H.newInstallId(now - 2 * DAY);
    const older = old(now);
    await b.admit(young, 'y1', now + 3_600_000);
    expect(await b.report(young, 'y1', usage({ msgs: 80_000 }), false)).toEqual({ level: 'full' }); // 0.08 of 0.10
    expect(await b.admit(young, 'y2', now + 3_600_000)).toMatchObject({ ok: false, status: 503, error: 'relay_budget' });
    expect(await b.admit(H.newInstallId(now), 'y3', now + 3_600_000)).toMatchObject({ ok: false, error: 'relay_budget' });
    expect(await b.admit(older, 'o1', now + 3_600_000)).toMatchObject({ ok: true, level: 'normal' });
  });

  it('a new UTC day starts a new budget', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, setNow } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '10' }, now);
    const inst = old(now);
    await b.admit(inst, 'a', now + 3_600_000);
    await b.report(inst, 'a', usage({ msgs: 400_000 }), false);
    expect(await b.health()).toEqual({ state: 'full' });
    setNow(Date.UTC(2026, 11, 3, 0, 0, 1));
    expect(await b.health()).toEqual({ state: 'normal' });
  });

  it('revoke and ban refuse creates; a ban ends the install rooms; unban lets it in again', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, ended } = await budgetWith({}, now);
    const inst = old(now);
    await b.admit(inst, 'r1', now + 3_600_000);
    await b.admit(inst, 'r2', now + 3_600_000);
    expect(await b.ban(inst)).toEqual({ ended: 2 });
    expect(ended.map((e) => e.reason)).toEqual(['banned', 'banned']);
    expect(await b.admit(inst, 'r3', now + 3_600_000)).toMatchObject({ ok: false, status: 403, error: 'banned' });
    await b.unban(inst);
    expect((await b.admit(inst, 'r3', now + 3_600_000)).ok).toBe(true);
    const other = old(now) + 'z';
    await b.revoke(other);
    expect(await b.admit(other, 'r4', now + 3_600_000)).toMatchObject({ ok: false, status: 403, error: 'banned' });
  });
});

describe('H3: the Budget keeps each live room to its real end time', () => {
  const usage = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
  it('setLive moves the end time: short links that a PATCH made longer still fill the 3 slots', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, setNow } = await budgetWith({}, now);
    const inst = H.newInstallId(now - 30 * DAY);
    for (const s of ['a', 'b', 'c']) expect((await b.admit(inst, s, now + 1500)).ok).toBe(true);
    for (const s of ['a', 'b', 'c']) await b.setLive(inst, s, now + 24 * 3_600_000);
    setNow(now + 2000);
    expect(await b.admit(inst, 'd', now + 3_600_000)).toMatchObject({ ok: false, status: 429, error: 'install_quota' });
  });
  it('setLive after the end (a final report) does not bring the room back', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({}, now);
    const inst = H.newInstallId(now - 30 * DAY);
    await b.admit(inst, 'a', now + 3_600_000);
    await b.report(inst, 'a', usage, true);
    await b.setLive(inst, 'a', now + 3_600_000);
    for (const s of ['x', 'y', 'z']) expect((await b.admit(inst, s, now + 3_600_000)).ok).toBe(true);
  });
  it('a banned install hears end on its next report: a room the ban missed ends there', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({}, now);
    const inst = H.newInstallId(now - 30 * DAY);
    await b.admit(inst, 'a', now + 3_600_000);
    expect(await b.report(inst, 'a', usage, false)).toEqual({ level: 'normal' });
    await b.ban(inst);
    expect(await b.report(inst, 'a', usage, false)).toEqual({ level: 'end' });
  });
});

describe('M2: a revoked token ends its rooms', () => {
  it('revoke ends the live rooms like a ban (reason revoked); its host socket is refused', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b, ended } = await budgetWith({}, now);
    const inst = H.newInstallId(now - 30 * DAY);
    await b.admit(inst, 'r1', now + 3_600_000);
    await b.admit(inst, 'r2', now + 3_600_000);
    expect(await b.revoke(inst)).toMatchObject({ ok: true, ended: 2 });
    expect(ended).toEqual([{ id: 'r1', reason: 'revoked' }, { id: 'r2', reason: 'revoked' }]);
    expect(await b.hostCheck(inst)).toMatchObject({ ok: false, status: 403, error: 'banned' });
  });
});

describe('Budget: host socket check', () => {
  it('a banned install, the top level, or an install at 150 % gets a final code', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1' }, now);
    const inst = H.newInstallId(now - 30 * DAY);
    expect(await b.hostCheck(inst)).toEqual({ ok: true });
    await b.report(inst, 's', { msgs: 38_000, reqs: 0, writes: 0, activeMs: 0, bytes: 0 }, false);
    expect(await b.hostCheck(inst)).toMatchObject({ ok: false, status: 429, error: 'install_quota' });
    await b.ban(inst);
    expect(await b.hostCheck(inst)).toMatchObject({ ok: false, status: 403, error: 'banned' });
    const other = H.newInstallId(now - 30 * DAY);
    await b.report(other, 's2', { msgs: 450_000, reqs: 0, writes: 0, activeMs: 0, bytes: 0 }, false);
    expect(await b.hostCheck(H.newInstallId(now - 30 * DAY))).toMatchObject({ ok: false, status: 503, error: 'relay_budget' });
  });
});

describe('RoomMeter', () => {
  const zero = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
  function meter(opts: { persistEvery?: number; flushEvery?: number } = {}) {
    const storage = fakeStorage();
    const reports: Array<{ delta: typeof zero; final: boolean }> = [];
    let level: B.Level = 'normal';
    let t = 1_000_000;
    const m = new M.RoomMeter(storage as never, async (delta, final) => { reports.push({ delta, final }); return level; },
      { persistEvery: opts.persistEvery ?? 5, flushEvery: opts.flushEvery ?? 20, now: () => t });
    return { m, storage, reports, setLevel: (l: B.Level) => { level = l; }, tick: (ms: number) => { t += ms; } };
  }

  it('the first message after a wake asks the level (one report, no counts lost)', async () => {
    const { m, reports } = meter();
    expect(await m.msg(10)).toBe('normal');
    expect(reports).toHaveLength(1);
    expect(reports[0].final).toBe(false);
  });

  it('persists every N messages in storage, and flushes to the budget on a count; no timer', async () => {
    const { m, storage, reports } = meter({ persistEvery: 5, flushEvery: 20 });
    await m.msg(1); // the wake check
    reports.length = 0;
    for (let i = 0; i < 4; i++) await m.msg(100);
    expect(storage.map.get('meter')).toBeUndefined();
    await m.msg(100); // 5 since the wake check
    expect((storage.map.get('meter') as typeof zero).msgs).toBe(5);
    expect(reports).toHaveLength(0);
    for (let i = 0; i < 15; i++) await m.msg(100);
    expect(reports).toHaveLength(1);
    expect(reports[0].delta.msgs).toBe(20);
    expect(reports[0].delta.bytes).toBe(2000);
    expect(storage.map.get('meter')).toBeUndefined();
  });

  it('counts persisted before a hibernation are not lost: a new meter adds to them', async () => {
    const a = meter({ persistEvery: 5, flushEvery: 1000 });
    await a.m.msg(1);
    for (let i = 0; i < 5; i++) await a.m.msg(1);
    const stored = a.storage.map.get('meter') as typeof zero;
    expect(stored.msgs).toBe(5);
    const reports: Array<{ delta: typeof zero; final: boolean }> = [];
    const b = new M.RoomMeter(a.storage as never, async (delta, final) => { reports.push({ delta, final }); return 'normal'; }, { persistEvery: 5, flushEvery: 1000, now: () => 2_000_000 });
    await b.msg(1);
    await b.close();
    expect(reports.at(-1)!.final).toBe(true);
    expect(reports.reduce((n, r) => n + r.delta.msgs, 0)).toBe(6 + 4); // + the wake charge (persistEvery − 1)
  });

  it('flushes on close with the requests and the active time', async () => {
    const { m, reports, tick } = meter();
    m.req();
    await m.msg(1);
    tick(4000);
    await m.msg(1);
    await m.close();
    expect(reports.at(-1)!.final).toBe(true);
    const sum = (k: keyof typeof zero) => reports.reduce((n, r) => n + r.delta[k], 0);
    expect(sum('reqs')).toBe(1);
    expect(sum('msgs')).toBe(2 + 4); // + the wake charge (persistEvery − 1)
    expect(sum('activeMs')).toBeGreaterThanOrEqual(4000);
  });

  it('a gap longer than the hibernation delay is not billed as active time', async () => {
    const { m, reports, tick } = meter();
    await m.msg(1);
    tick(60 * 60_000); // an hour asleep
    await m.msg(1);
    await m.close();
    const total = reports.reduce((s, r) => s + r.delta.activeMs, 0);
    expect(total).toBeLessThan(2 * M.HIBERNATE_AFTER_MS + 1000);
  });

  it('save() on a socket close writes the counts in memory to storage', async () => {
    const { m, storage } = meter({ persistEvery: 50, flushEvery: 1000 });
    await m.msg(1);
    await m.msg(1);
    await m.msg(1);
    await m.save();
    expect((storage.map.get('meter') as typeof zero).msgs).toBe(2);
  });

  it('the level of the reply is kept; a report that fails keeps the counts in storage', async () => {
    const storage = fakeStorage();
    let fail = true;
    const m = new M.RoomMeter(storage as never, async () => { if (fail) throw new Error('down'); return 'degraded'; }, { persistEvery: 2, flushEvery: 4, now: () => 5 });
    await m.msg(1); // wake check fails: level stays normal
    expect(m.level).toBe('normal');
    for (let i = 0; i < 4; i++) await m.msg(1);
    expect((storage.map.get('meter') as typeof zero).msgs).toBeGreaterThanOrEqual(4);
    fail = false;
    await m.close();
    expect(m.level).toBe('degraded');
    expect(storage.map.get('meter')).toBeUndefined();
  });
});

describe('H2: HTTP requests count like messages', () => {
  const zero = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
  it('req() persists every N and reports every M on the same count as messages', async () => {
    const storage = fakeStorage();
    const reports: Array<typeof zero> = [];
    const m = new M.RoomMeter(storage as never, async (d) => { reports.push(d); return 'normal'; }, { persistEvery: 5, flushEvery: 20, now: () => 1 });
    await m.req(); // the wake check
    reports.length = 0;
    for (let i = 0; i < 5; i++) await m.req();
    expect((storage.map.get('meter') as typeof zero).reqs).toBe(5);
    for (let i = 0; i < 10; i++) await m.req();
    for (let i = 0; i < 5; i++) await m.msg(1);
    expect(reports).toHaveLength(1);
    expect(reports[0].reqs + reports[0].msgs).toBe(20);
  });
  it('requests count in the install quota (its cost)', () => {
    const q = B.quotasFrom({});
    const p = B.pricesFrom({ PRICE_REQUEST_PER_MILLION: '1', PRICE_WS_MESSAGE_PER_MILLION: '1' });
    expect(B.installLevel({ ...zero, reqs: 25_000 }, 0.025, q, p)).toBe('full');
    expect(B.installLevel({ ...zero, reqs: 15_000, msgs: 10_000 }, 0.025, q, p)).toBe('full');
  });
  it('a new install adds to the day sum only what the new-install pool has left', async () => {
    const now = Date.UTC(2026, 11, 2, 10);
    // 1 USD per million messages: the pool (0.10) is 100,000 messages; the day (0.50) is 500,000.
    const { b } = await budgetWith({ PRICE_WS_MESSAGE_PER_MILLION: '1', PRICE_REQUEST_PER_MILLION: '0', PRICE_GB_SECOND_PER_MILLION: '0', PRICE_WRITE_PER_MILLION: '0', NEW_POOL_USD: '0.1', INSTALL_SHARE_OF_DAY: '1', INSTALL_SHARE_OF_POOL: '10' }, now);
    for (let i = 0; i < 10; i++) {
      const young = H.newInstallId(now - DAY) + i;
      await b.report(young, `y${i}`, { ...zero, msgs: 100_000 }, false);
    }
    const st = await b.status() as { costUsd: number; newPoolCostUsd: number; level: string };
    expect(st.newPoolCostUsd).toBeCloseTo(1, 5); // what the new installs used
    expect(st.costUsd).toBeCloseTo(0.1, 5); // what reached the day sum
    expect(st.level).toBe('normal');
    const older = H.newInstallId(now - 30 * DAY);
    expect((await b.admit(older, 'o', now + 3_600_000)).ok).toBe(true);
  });
});

describe('M5: the meter under load', () => {
  const zero = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
  it('a report in flight: messages that arrive meanwhile are neither counted twice nor lost', async () => {
    const storage = fakeStorage();
    const reports: Array<typeof zero> = [];
    let release: () => void = () => {};
    let hold = false;
    const m = new M.RoomMeter(storage as never, async (d) => {
      reports.push(d);
      if (hold) await new Promise<void>((r) => { release = r; });
      return 'normal';
    }, { persistEvery: 2, flushEvery: 4, now: () => 1 });
    await m.msg(1); // the wake check
    const charged = reports[0].msgs;
    hold = true;
    const all: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) all.push(m.msg(1)); // the input gate is open while a report waits
    await new Promise((r) => setTimeout(r, 5));
    hold = false;
    release();
    for (let k = 0; k < 10; k++) { await new Promise((r) => setTimeout(r, 1)); release(); }
    await Promise.all(all);
    await m.close();
    expect(reports.reduce((n, r) => n + r.msgs, 0)).toBe(charged + 12);
  });
  it('each wake is charged persistEvery − 1 messages: the counts a hibernation may drop from memory', async () => {
    const storage = fakeStorage();
    const reports: Array<typeof zero> = [];
    const m = new M.RoomMeter(storage as never, async (d) => { reports.push(d); return 'normal'; }, { persistEvery: 50, flushEvery: 1000, now: () => 1 });
    await m.msg(1);
    expect(reports[0].msgs).toBe(50);
  });
  it('Budget calls give up after 2 s', async () => {
    vi.useFakeTimers();
    try {
      const p = B.withTimeout(new Promise(() => {}), 2000);
      const caught = p.catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(2001);
      expect(await caught).toBe('budget_timeout');
      expect(await B.withTimeout(Promise.resolve(7), 2000)).toBe(7);
    } finally { vi.useRealTimers(); }
  });
});

describe('HostLimiter', () => {
  it('counts frames and bytes before parse; over the rate is refused', () => {
    let t = 0;
    const l = new M.HostLimiter({ framesPerSecond: 10, bytesPerSecond: 1000, frameMaxBytes: 500 }, () => t);
    expect(l.take(600)).toBe('too_big');
    for (let i = 0; i < 10; i++) expect(l.take(10)).toBe('ok');
    expect(l.take(10)).toBe('rate');
    t += 1000;
    expect(l.take(10)).toBe('ok');
    t += 1000;
    expect(l.take(499)).toBe('ok');
    expect(l.take(499)).toBe('ok');
    expect(l.take(499)).toBe('rate'); // bytes
  });
});

describe('hosted Worker routes', () => {
  async function hostedEnv(over: Record<string, unknown> = {}) {
    const { b } = await budgetWith({ POW_BITS: '4' });
    const calls: string[] = [];
    const roomFetch = vi.fn(async (req: Request) => {
      calls.push(`${req.method} ${new URL(req.url).pathname} install=${req.headers.get('x-lw-install')} ip=${req.headers.get('x-lw-ip')}`);
      return new Response(JSON.stringify({ ok: true }), { status: req.method === 'POST' ? 201 : 200, headers: { 'content-type': 'application/json' } });
    });
    const env = {
      HOSTED: '1', RELAY_KEY: KEY, POW_BITS: '4',
      BUDGET: { idFromName: () => 'global', get: () => b },
      ROOM: { idFromName: (n: string) => n, get: () => ({ fetch: roomFetch, endBy: async () => null }) },
      ...over,
    };
    return { env: env as never, b, calls, roomFetch };
  }
  async function solve(bits: number) {
    const ts = Date.now();
    let n = 0;
    while (H.leadingZeroBits(await H.powHash(ts, String(n))) < bits) n++;
    return { ts, nonce: String(n) };
  }
  const call = (env: never, path: string, init: RequestInit & { ip?: string } = {}) =>
    worker.fetch(new Request(`https://relay.test${path}`, { ...init, headers: { 'cf-connecting-ip': init.ip ?? '198.51.100.7', ...(init.headers as Record<string, string> | undefined) } }), env, {} as never);

  it('M3: a registration needs a JSON body and no Origin header (no browser page can register)', async () => {
    const { env } = await hostedEnv();
    const body = JSON.stringify(await solve(4));
    expect((await call(env, '/api/installs', { method: 'POST', body })).status).toBe(415);
    expect((await call(env, '/api/installs', { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status).toBe(415);
    expect((await call(env, '/api/installs', { method: 'POST', headers: { ...JSONH, origin: 'https://evil.example' }, body })).status).toBe(403);
    expect((await call(env, '/api/installs', { method: 'POST', headers: JSONH, body })).status).toBe(201);
  });

  it('the Budget keeps a keyed hash of the registering address, never the /64', async () => {
    const { env, b } = await hostedEnv();
    expect((await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)), ip: '2001:db8:1:2::9' })).status).toBe(201);
    const day = (b as unknown as { ctx: { storage: { map: Map<string, { regsByIp: Record<string, number> }> } } }).ctx.storage.map.get('day')!;
    const keys = Object.keys(day.regsByIp);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{32}$/);
  });

  it('a body over 64 KB is refused by its length before it is read', async () => {
    const { env } = await hostedEnv();
    let pulled = 0;
    const big = new ReadableStream<Uint8Array>({
      pull(c) { pulled++; if (pulled > 200) { c.close(); return; } c.enqueue(new Uint8Array(16 * 1024)); },
    });
    const r = await worker.fetch(new Request('https://relay.test/api/installs', {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.9' }, body: big, duplex: 'half',
    } as RequestInit), env, {} as never);
    expect(r.status).toBe(400);
    expect(pulled).toBeLessThan(10); // the read stopped near 64 KB, not at 3 MB
    const declared = await call(env, '/api/installs', { method: 'POST', headers: { ...JSONH, 'content-length': String(200 * 1024) }, body: 'x'.repeat(200 * 1024) });
    expect(declared.status).toBe(400);
  });

  it('M3: the operator bans a registration day', async () => {
    const op = 'o'.repeat(40);
    const { env, b } = await hostedEnv({ OPERATOR_SECRET: op });
    const r = await call(env, '/api/operator/ban-day', { method: 'POST', headers: { authorization: `Bearer ${op}` }, body: JSON.stringify({ day: '2026-11-20' }) });
    expect(r.status).toBe(200);
    expect((await b.admit(H.newInstallId(Date.UTC(2026, 10, 20, 3)), 'q', Date.now() + 60_000)).ok).toBe(false);
    expect((await call(env, '/api/operator/unban-day', { method: 'POST', headers: { authorization: `Bearer ${op}` }, body: JSON.stringify({ day: '2026-11-20' }) })).status).toBe(200);
  });

  it('registers with a proof of work; refuses a missing one', async () => {
    const { env } = await hostedEnv();
    expect((await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: '{}' })).status).toBe(400);
    const r = await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) });
    expect(r.status).toBe(201);
    const body = await r.json() as { installId: string; token: string };
    expect(await H.verifyInstallToken(KEY, body.token)).toBe(body.installId);
  });

  it('creates a share with a relay-signed id; refuses an unknown id without waking a room', async () => {
    const { env, calls, roomFetch } = await hostedEnv();
    const { token, installId } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string; installId: string };
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const body = { v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 3_600_000, title: 'T', pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) };
    const r = await call(env, '/api/shares', { method: 'POST', headers: auth, body: JSON.stringify(body) });
    expect(r.status).toBe(201);
    const { id } = await r.json() as { id: string };
    expect(await H.shareIdValid(KEY, id)).toBe(true);
    expect(calls[0]).toBe(`POST /api/shares/${id} install=${installId} ip=null`);
    roomFetch.mockClear();
    expect((await call(env, '/api/shares/aaaaaaaaaaaa/info')).status).toBe(404);
    expect((await call(env, '/api/shares/aaaaaaaaaaaa/host', { headers: auth })).status).toBe(404);
    expect(roomFetch).not.toHaveBeenCalled();
    // A known id reaches its room; the viewer IP goes on as a keyed hash of its /64, never the address.
    await call(env, `/api/shares/${id}/info`, { ip: '2001:db8:1:2::9' });
    const ipSent = calls.at(-1)!.split('ip=')[1];
    expect(ipSent).toMatch(/^[0-9a-f]{32}$/);
    await call(env, `/api/shares/${id}/info`, { ip: '2001:db8:1:2::ffff' });
    expect(calls.at(-1)!.split('ip=')[1]).toBe(ipSent);
  });

  it('owner routes need a valid install token; a forged one is 401 before any storage', async () => {
    const { env, roomFetch } = await hostedEnv();
    const id = await H.signedShareId(KEY);
    const forged = `lw1.${H.newInstallId(Date.now())}.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`;
    expect((await call(env, `/api/shares/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${forged}` } })).status).toBe(401);
    expect((await call(env, '/api/shares', { method: 'POST', headers: { authorization: `Bearer ${forged}` }, body: '{}' })).status).toBe(401);
    expect(roomFetch).not.toHaveBeenCalled();
  });

  it('caps the link lifetime: View only 24 h, Interact 8 h, no "until I end it"', async () => {
    const { env } = await hostedEnv();
    const { token } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string };
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const base = { v: 2, id: '', kind: 'pretty', tools: [], title: 'T', pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) };
    const post = (o: Record<string, unknown>) => call(env, '/api/shares', { method: 'POST', headers: auth, body: JSON.stringify({ ...base, ...o }) });
    expect((await post({ mode: 'view', expiresAt: null })).status).toBe(400);
    expect((await post({ mode: 'view', expiresAt: Date.now() + 25 * 3_600_000 })).status).toBe(400);
    expect((await post({ mode: 'interact', expiresAt: Date.now() + 9 * 3_600_000 })).status).toBe(400);
    expect((await post({ mode: 'interact', expiresAt: Date.now() + 7 * 3_600_000 })).status).toBe(201);
  });

  it('Budget unreachable: creates are refused with relay_budget', async () => {
    const { env } = await hostedEnv();
    const { token } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string };
    const broken = { ...(env as object), BUDGET: { idFromName: () => 'g', get: () => ({ admit: async () => { throw new Error('down'); } }) } } as never;
    const r = await call(broken, '/api/shares', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 60_000, title: 'T', pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) }) });
    expect(r.status).toBe(503);
    expect(r.headers.get('x-lw-error')).toBe('relay_budget');
    expect(await r.json()).toMatchObject({ error: 'relay_budget' });
  });

  it('the host socket of a banned install gets 403 with x-lw-error before its room wakes', async () => {
    const { env, b, roomFetch } = await hostedEnv();
    const { token, installId } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string; installId: string };
    await b.ban(installId);
    const id = await H.signedShareId(KEY);
    const r = await call(env, `/api/shares/${id}/host`, { headers: { authorization: `Bearer ${token}` } });
    expect(r.status).toBe(403);
    expect(r.headers.get('x-lw-error')).toBe('banned');
    expect(roomFetch).not.toHaveBeenCalled();
  });

  it('H2: owner operations are rate limited per install, not only per IP', async () => {
    const keys: string[] = [];
    const API_LIMIT = { limit: async ({ key }: { key: string }) => { keys.push(key); return { success: !key.startsWith('install:') || keys.filter((k) => k === key).length <= 2 }; } };
    const { env } = await hostedEnv({ API_LIMIT });
    const { token, installId } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string; installId: string };
    const id = await H.signedShareId(KEY);
    const auth = { authorization: `Bearer ${token}` };
    expect((await call(env, `/api/shares/${id}`, { method: 'PATCH', headers: auth, body: '{}', ip: '203.0.113.1' })).status).toBe(200);
    expect((await call(env, `/api/shares/${id}`, { method: 'DELETE', headers: auth, ip: '203.0.113.2' })).status).toBe(200);
    expect((await call(env, `/api/shares/${id}/host`, { headers: auth, ip: '203.0.113.3' })).status).toBe(429);
    expect(keys.filter((k) => k === `install:${installId}`)).toHaveLength(3);
  });

  it('Fable M4: the owner takes a viewer image (the five-part path) with the install token; a viewer upload needs our Origin and a Content-Length within the cap', async () => {
    const { env, calls, roomFetch } = await hostedEnv();
    const { token, installId } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string; installId: string };
    const id = await H.signedShareId(KEY);
    const img = 'c'.repeat(32);
    // The owner's GET reaches the room as the owner, with its install.
    const own = await call(env, `/api/shares/${id}/images/${img}`, { headers: { authorization: `Bearer ${token}` } });
    expect(own.status).toBe(200);
    expect(calls.at(-1)).toBe(`GET /api/shares/${id}/images/${img} install=${installId} ip=null`);
    expect(roomFetch.mock.calls.at(-1)![0].headers.get('x-lw-owner')).toBe('1');
    roomFetch.mockClear();
    // No token, a forged one, or a bad image id: refused before the room wakes.
    expect((await call(env, `/api/shares/${id}/images/${img}`)).status).toBe(401);
    expect((await call(env, `/api/shares/${id}/images/not-an-id`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    expect((await call(env, `/api/shares/${id}/images/${img}/x`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(404);
    expect(roomFetch).not.toHaveBeenCalled();
    // A viewer upload: our Origin is required, and a Content-Length within the cap.
    const up = (headers: Record<string, string>) => call(env, `/api/shares/${id}/images`, { method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': '100', ...headers }, body: new Uint8Array(100) });
    expect((await up({})).status).toBe(403);
    expect((await up({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await call(env, `/api/shares/${id}/images`, { method: 'POST', headers: { origin: 'https://relay.test', 'content-length': String(2 * 1024 * 1024) }, body: new Uint8Array(10) })).status).toBe(413);
    expect(roomFetch).not.toHaveBeenCalled();
    expect((await up({ origin: 'https://relay.test' })).status).toBe(201); // the fake room's answer
    expect(calls.at(-1)).toMatch(new RegExp(`^POST /api/shares/${id}/images install=null ip=[0-9a-f]{32}$`));
    // A viewer may not GET an image, and may not upload to the five-part path.
    expect((await call(env, `/api/shares/${id}/images/${img}`, { method: 'POST', headers: { origin: 'https://relay.test' }, body: new Uint8Array(4) })).status).toBe(401);
  });

  it('Fable M4: the hosted upload refuses a missing Content-Length (411)', async () => {
    const { env, roomFetch } = await hostedEnv();
    const id = await H.signedShareId(KEY);
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(10)); c.close(); } });
    const r = await worker.fetch(new Request(`https://relay.test/api/shares/${id}/images`, {
      method: 'POST', headers: { origin: 'https://relay.test', 'cf-connecting-ip': '198.51.100.7' }, body: stream, duplex: 'half',
    } as RequestInit), env, {} as never);
    expect(r.status).toBe(411);
    expect(roomFetch).not.toHaveBeenCalled();
  });

  it('M5: /api/health keeps the level for 30 s in the Worker', async () => {
    const { env, b } = await hostedEnv();
    H.resetHealthCache();
    const spy = vi.spyOn(b, 'health');
    await call(env, '/api/health');
    await call(env, '/api/health');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('M5: a Budget that does not answer: a create is refused with relay_budget after 2 s', async () => {
    const { env } = await hostedEnv();
    const { token } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string };
    const stuck = { ...(env as object), BUDGET: { idFromName: () => 'g', get: () => ({ admit: () => new Promise(() => {}) }) } } as never;
    const t0 = Date.now();
    const r = await call(stuck, '/api/shares', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 60_000, title: 'T', pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) }) });
    expect(r.status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(3500);
  }, 6000);

  it('health reports the day state', async () => {
    const { env } = await hostedEnv();
    const h = await (await call(env, '/api/health')).json();
    expect(h).toMatchObject({ ok: true, hosted: true, relay: 'normal' });
  });

  it('DELETE /api/installs/me revokes the token: creates are refused after', async () => {
    const { env } = await hostedEnv();
    const { token } = await (await call(env, '/api/installs', { method: 'POST', headers: JSONH, body: JSON.stringify(await solve(4)) })).json() as { token: string };
    expect((await call(env, '/api/installs/me', { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const r = await call(env, '/api/shares', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ v: 2, id: '', kind: 'pretty', mode: 'view', tools: [], expiresAt: Date.now() + 60_000, title: 'T', pinHash: 'a'.repeat(64), pinSalt: 'b'.repeat(32) }) });
    expect(r.status).toBe(403);
  });

  it('operator routes: 404 without OPERATOR_SECRET or with a wrong one; ban and end-room with it', async () => {
    const { env } = await hostedEnv();
    expect((await call(env, '/api/operator/status', { headers: { authorization: 'Bearer x' } })).status).toBe(404);
    const op = 'o'.repeat(40);
    const { env: env2, b } = await hostedEnv({ OPERATOR_SECRET: op });
    expect((await call(env2, '/api/operator/status', { headers: { authorization: 'Bearer wrong' } })).status).toBe(404);
    const inst = H.newInstallId(Date.now() - 30 * DAY);
    const ban = await call(env2, '/api/operator/ban', { method: 'POST', headers: { authorization: `Bearer ${op}` }, body: JSON.stringify({ installId: inst }) });
    expect(ban.status).toBe(200);
    expect((await b.admit(inst, 'q', Date.now() + 60_000)).ok).toBe(false);
    const id = await H.signedShareId(KEY);
    const end = await call(env2, '/api/operator/end', { method: 'POST', headers: { authorization: `Bearer ${op}` }, body: JSON.stringify({ shareId: id, ban: true }) });
    expect(end.status).toBe(200);
    expect(await end.json()).toMatchObject({ ok: true });
  });
});
