// The budget meter of the hosted relay (spec §3, Fable review items 1, 3 and 4; owner decision: the meter counts
// only the relay). One singleton Durable Object keeps, per UTC DAY: the relay's usage and its estimated cost, a
// separate small pool for installs younger than 7 days, each install's usage against its quota, the live rooms of
// each install, the registrations, and the revoked or banned installs.
//
// Levels (the day budget, default $0.50, scaled from the monthly $8 / $11 / $13 of $15):
//   normal   < 8/15 of the day budget
//   degraded ≥ 8/15  (presence ≤ 5/s, drafts ≤ 2/s; /api/health says degraded)
//   full     ≥ 11/15 (no new shares: 503 relay_budget; live shares go on)
//   end      ≥ 13/15 (every room ends with reason `budget`)
// Rooms report every N messages and at close (meter.ts); the reply carries the level. No timer, no alarm here.
import { DurableObject } from 'cloudflare:workers';
import { DAY_MS, HOSTED_CAPS, installAgeDays, newInstallId, powBits, powBitsFor } from './hosted';
import type { Env } from './env';

export type Level = 'normal' | 'degraded' | 'full' | 'end';
const ORDER: Level[] = ['normal', 'degraded', 'full', 'end'];
export const maxLevel = (...ls: Level[]): Level => ls.reduce((a, b) => (ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a), 'normal' as Level);
export const atLeast = (l: Level, min: Level): boolean => ORDER.indexOf(l) >= ORDER.indexOf(min);

/** What a room counts. `activeMs`: active wall-clock time (not hibernated); `bytes`: host frame bytes. */
export interface Usage { msgs: number; reqs: number; writes: number; activeMs: number; bytes: number }
export const ZERO: Usage = { msgs: 0, reqs: 0, writes: 0, activeMs: 0, bytes: 0 };
export function addUsage(a: Usage, b: Usage): Usage {
  return { msgs: a.msgs + b.msgs, reqs: a.reqs + b.reqs, writes: a.writes + b.writes, activeMs: a.activeMs + b.activeMs, bytes: a.bytes + b.bytes };
}
/** A report from a room, made safe: finite, not negative, capped (a room never sends more in one report). */
export function cleanUsage(u: Partial<Usage> | null | undefined): Usage {
  const n = (v: unknown, max: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, max) : 0);
  return { msgs: n(u?.msgs, 1e7), reqs: n(u?.reqs, 1e7), writes: n(u?.writes, 1e7), activeMs: n(u?.activeMs, DAY_MS), bytes: n(u?.bytes, 1e11) };
}

/** Prices in dollars (env vars, from the Cloudflare pricing page; included amounts are not subtracted). */
export interface Prices {
  dailyUsd: number;
  newPoolUsd: number;
  /** A request: Durable Object ($0.15/M) + Worker ($0.30/M). */
  requestPerM: number;
  /** An incoming WebSocket message: billed 20:1 as a Durable Object request ($0.15/M ÷ 20). */
  wsMessagePerM: number;
  /** Durable Object duration: $12.50 per million GB-s, at 128 MB. */
  gbSecondPerM: number;
  memoryGb: number;
  /** A storage row written (SQLite-backed): $1.00/M. */
  writePerM: number;
}

const num = (v: string | undefined, d: number): number => {
  if (v === undefined || v === '') return d;
  const x = Number(v);
  return Number.isFinite(x) && x >= 0 ? x : d;
};

export function pricesFrom(env: Partial<Env>): Prices {
  return {
    dailyUsd: num(env.DAILY_BUDGET_USD, 0.5),
    newPoolUsd: num(env.NEW_POOL_USD, 0.1),
    requestPerM: num(env.PRICE_REQUEST_PER_MILLION, 0.45),
    wsMessagePerM: num(env.PRICE_WS_MESSAGE_PER_MILLION, 0.0075),
    gbSecondPerM: num(env.PRICE_GB_SECOND_PER_MILLION, 12.5),
    memoryGb: num(env.DO_MEMORY_GB, 0.128),
    writePerM: num(env.PRICE_WRITE_PER_MILLION, 1),
  };
}

export function costOf(u: Usage, p: Prices): number {
  return (u.msgs * p.wsMessagePerM + u.reqs * p.requestPerM + u.writes * p.writePerM + (u.activeMs / 1000) * p.memoryGb * p.gbSecondPerM) / 1e6;
}

/** The monthly $8 / $11 / $13 of $15 (spec §3) as fractions of any budget. */
export const LEVEL_FRACTIONS = { degraded: 8 / 15, full: 11 / 15, end: 13 / 15 } as const;

export function levelFor(cost: number, budget: number): Level {
  if (budget <= 0) return 'end';
  const f = cost / budget;
  if (f >= LEVEL_FRACTIONS.end) return 'end';
  if (f >= LEVEL_FRACTIONS.full) return 'full';
  if (f >= LEVEL_FRACTIONS.degraded) return 'degraded';
  return 'normal';
}

/**
 * Per install per day (Fable H4): a share of the dollars, so every billed thing counts (messages, requests, writes,
 * time awake). An older install may use 5 % of the day budget; an install younger than 7 days 10 % of the
 * new-install pool. Host bytes keep their own cap (they are not billed, but they are the room's load).
 */
export interface Quotas {
  dayShare: number; poolShare: number; hostBytes: number; createsPerDay: number;
  registrationsPerDay: number; registrationsPerIp: number; registrationsPerNet: number; registrationsPerAsn: number; registrationsPerPowBit: number;
}
export function quotasFrom(env: Partial<Env>): Quotas {
  return {
    dayShare: num(env.INSTALL_SHARE_OF_DAY, 0.05),
    poolShare: num(env.INSTALL_SHARE_OF_POOL, 0.1),
    hostBytes: num(env.INSTALL_HOST_BYTES_PER_DAY, 70 * 1024 * 1024),
    createsPerDay: num(env.INSTALL_CREATES_PER_DAY, 50),
    registrationsPerDay: num(env.REGISTRATIONS_PER_DAY, 500),
    registrationsPerIp: num(env.REGISTRATIONS_PER_IP_PER_DAY, 3),
    registrationsPerNet: num(env.REGISTRATIONS_PER_NET_PER_DAY, 10),
    registrationsPerAsn: num(env.REGISTRATIONS_PER_ASN_PER_DAY, 100),
    registrationsPerPowBit: num(env.REGISTRATIONS_PER_POW_BIT, 100),
  };
}

/** The dollars one install may use today. */
export function installCapUsd(young: boolean, q: Quotas, p: Prices): number {
  return young ? q.poolShare * p.newPoolUsd : q.dayShare * p.dailyUsd;
}

/** An install at its quota gets no new share; at 150 % its rooms end. */
export function installLevel(u: Usage, capUsd: number, q: Quotas, p: Prices): Level {
  const ratio = Math.max(
    capUsd > 0 ? costOf(u, p) / capUsd : Infinity,
    q.hostBytes > 0 ? u.bytes / q.hostBytes : 0,
  );
  if (ratio >= 1.5) return 'end';
  if (ratio >= 1) return 'full';
  return 'normal';
}

export const dayOf = (t: number): string => new Date(t).toISOString().slice(0, 10);

/**
 * `usage` / `pool`: what all installs / the new installs used. `cost` / `poolCost`: the dollar sums the levels
 * read. A new install adds to `cost` only what the pool had left (Fable H2): new installs cannot fill the day.
 */
interface DayRec {
  day: string; usage: Usage; pool: Usage; cost: number; poolCost: number;
  regs: number; regsByIp: Record<string, number>; regsByNet: Record<string, number>; regsByAsn: Record<string, number>;
  /** The proofs of work used, with their time: kept across the day rollover while they are fresh (Fable low). */
  pow: PowUse[];
}
interface PowUse { k: string; t: number }
interface InstRec { day: string; usage: Usage; creates?: number }

export type Refusal = { ok: false; status: number; error: string; bits?: number };
export type AdmitResult = { ok: true; level: Level } | Refusal;
export type RegisterResult = { ok: true; installId: string } | Refusal;
export type HealthState = 'normal' | 'degraded' | 'full';

/** At most this many rooms are ended per sweep (one create), so a create stays quick. */
const SWEEP_MAX = 25;

/** `YYYY-MM-DD` (UTC) as the day part of an install id (base 36), or null. */
function dayKey(day: string): string | null {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(t) ? Math.floor(t / DAY_MS).toString(36) : null;
}

/** A Budget call gives up after this long (Fable M5): a slow meter never holds a room or a request. */
export const BUDGET_TIMEOUT_MS = 2000;

export function withTimeout<P extends PromiseLike<unknown>>(p: P, ms = BUDGET_TIMEOUT_MS): Promise<Awaited<P>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('budget_timeout')), ms); });
  return (Promise.race([p, t]) as Promise<Awaited<P>>).finally(() => clearTimeout(timer));
}

export function budgetStub(env: Env): DurableObjectStub<Budget> {
  return env.BUDGET!.get(env.BUDGET!.idFromName('global'));
}

export class Budget extends DurableObject<Env> {
  /** The clock (tests set it). */
  now: () => number = () => Date.now();
  private dayRec: DayRec | null = null;

  private get prices(): Prices { return pricesFrom(this.env); }
  private get quotas(): Quotas { return quotasFrom(this.env); }

  private async day(): Promise<DayRec> {
    const today = dayOf(this.now());
    if (!this.dayRec) {
      this.dayRec = (await this.ctx.storage.get<DayRec>('day')) ?? null;
      if (this.dayRec) { // a record of an older build
        this.dayRec.cost ??= 0; this.dayRec.poolCost ??= 0; this.dayRec.regsByNet ??= {}; this.dayRec.regsByAsn ??= {};
        this.dayRec.pow = (this.dayRec.pow ?? []).map((p) => (typeof p === 'string' ? { k: p, t: this.now() } : p));
      }
    }
    if (!this.dayRec || this.dayRec.day !== today) {
      // A new UTC day: a new budget. Yesterday's per-install counts go (unused budget does not carry over).
      const old = await this.ctx.storage.list({ prefix: 'inst:' });
      if (old.size) await this.ctx.storage.delete([...old.keys()]);
      const keep = this.now() - HOSTED_CAPS.powMaxAgeMs - HOSTED_CAPS.powFutureMs;
      const pow = (this.dayRec?.pow ?? []).filter((p) => p.t >= keep);
      this.dayRec = { day: today, usage: { ...ZERO }, pool: { ...ZERO }, cost: 0, poolCost: 0, regs: 0, regsByIp: {}, regsByNet: {}, regsByAsn: {}, pow };
      await this.ctx.storage.put('day', this.dayRec);
    }
    return this.dayRec;
  }

  private async inst(id: string): Promise<InstRec> {
    const today = dayOf(this.now());
    const r = await this.ctx.storage.get<InstRec>(`inst:${id}`);
    return r && r.day === today ? r : { day: today, usage: { ...ZERO } };
  }

  private young(id: string): boolean {
    const age = installAgeDays(id, this.now());
    return age === null || age < HOSTED_CAPS.youngDays;
  }

  private instLevel(id: string, u: Usage): Level {
    return installLevel(u, installCapUsd(this.young(id), this.quotas, this.prices), this.quotas, this.prices);
  }

  private globalLevel(d: DayRec): Level { return levelFor(d.cost, this.prices.dailyUsd); }
  private poolLevel(d: DayRec): Level { return levelFor(d.poolCost, this.prices.newPoolUsd); }
  private relayLevel(d: DayRec, id: string): Level { return this.young(id) ? maxLevel(this.globalLevel(d), this.poolLevel(d)) : this.globalLevel(d); }

  private async live(id: string): Promise<Record<string, number>> {
    const all = (await this.ctx.storage.get<Record<string, number>>(`live:${id}`)) ?? {};
    const now = this.now();
    for (const [k, exp] of Object.entries(all)) if (exp <= now) delete all[k];
    return all;
  }
  private async saveLive(id: string, l: Record<string, number>) {
    if (Object.keys(l).length) await this.ctx.storage.put(`live:${id}`, l);
    else await this.ctx.storage.delete(`live:${id}`);
  }

  private async endRoom(shareId: string, reason: 'budget' | 'banned' | 'revoked'): Promise<void> {
    try { await this.env.ROOM.get(this.env.ROOM.idFromName(shareId)).endBy(reason); } catch { /* it ends on its next wake */ }
  }

  /** End the live rooms (hibernated ones too): the top level reaches a room that never wakes by itself. */
  private async sweep(reason: 'budget'): Promise<number> {
    let n = 0;
    const lists = await this.ctx.storage.list<Record<string, number>>({ prefix: 'live:' });
    for (const [key, rooms] of lists) {
      for (const shareId of Object.keys(rooms)) {
        if (n >= SWEEP_MAX) return n;
        await this.endRoom(shareId, reason);
        n++;
      }
      await this.ctx.storage.delete(key);
    }
    return n;
  }

  // ---- RPC ------------------------------------------------------------------------------------------

  /**
   * A new install. The Worker checked the proof of work at the base bits; `o.bits` is what it solved, `o.ts` its
   * time. `ipKey`, `o.net` and `o.asn` are keyed hashes of its /64, network and ASN (Fable M3 and low): the Budget
   * never stores an address. `powKey`: the solved hash, refused when seen.
   */
  async register(ipKey: string, powKey: string, o: { net: string; asn: string; bits: number; ts?: number }): Promise<RegisterResult> {
    const d = await this.day();
    const q = this.quotas;
    if (d.pow.some((p) => p.k === powKey)) return { ok: false, status: 400, error: 'bad_pow' };
    const need = powBitsFor(powBits(this.env), d.regs, q.registrationsPerPowBit);
    if (o.bits < need) return { ok: false, status: 400, error: 'bad_pow', bits: need };
    if (d.regs >= q.registrationsPerDay) return { ok: false, status: 429, error: 'registration_full' };
    if ((d.regsByIp[ipKey] ?? 0) >= q.registrationsPerIp || (d.regsByNet[o.net] ?? 0) >= q.registrationsPerNet
      || (d.regsByAsn[o.asn] ?? 0) >= q.registrationsPerAsn) return { ok: false, status: 429, error: 'rate_limited' };
    d.regs += 1;
    d.regsByIp[ipKey] = (d.regsByIp[ipKey] ?? 0) + 1;
    d.regsByNet[o.net] = (d.regsByNet[o.net] ?? 0) + 1;
    d.regsByAsn[o.asn] = (d.regsByAsn[o.asn] ?? 0) + 1;
    d.pow.push({ k: powKey, t: o.ts ?? this.now() });
    await this.ctx.storage.put('day', d);
    return { ok: true, installId: newInstallId(this.now()) };
  }

  /** The deny state of an install: its own (revoked or banned), or a ban of its registration day (Fable M3). */
  private async denied(installId: string): Promise<'revoked' | 'banned' | undefined> {
    const own = await this.ctx.storage.get<'revoked' | 'banned'>(`deny:${installId}`);
    if (own) return own;
    const day = /^([0-9a-z]{1,8})-/.exec(installId)?.[1];
    return day && (await this.ctx.storage.get(`denyday:${day}`)) ? 'banned' : undefined;
  }

  /** DELETE /api/installs/me: the token makes no more shares, and its live rooms end (Fable M2). */
  async revoke(installId: string): Promise<{ ok: true; ended: number }> {
    await this.ctx.storage.put(`deny:${installId}`, 'revoked');
    return { ok: true, ended: await this.endInstallRooms(installId, 'revoked') };
  }

  private async endInstallRooms(installId: string, reason: 'banned' | 'revoked'): Promise<number> {
    const live = await this.live(installId);
    for (const shareId of Object.keys(live)) await this.endRoom(shareId, reason);
    await this.ctx.storage.delete(`live:${installId}`);
    return Object.keys(live).length;
  }

  /** May this install make a share now? Records it as live until `expiresAt`. */
  async admit(installId: string, shareId: string, expiresAt: number): Promise<AdmitResult> {
    if (await this.denied(installId)) return { ok: false, status: 403, error: 'banned' };
    const d = await this.day();
    if (this.globalLevel(d) === 'end') await this.sweep('budget');
    const relay = this.relayLevel(d, installId);
    if (atLeast(relay, 'full')) return { ok: false, status: 503, error: 'relay_budget' };
    const inst = await this.inst(installId);
    if (atLeast(this.instLevel(installId, inst.usage), 'full')) return { ok: false, status: 429, error: 'install_quota' };
    if ((inst.creates ?? 0) >= this.quotas.createsPerDay) return { ok: false, status: 429, error: 'install_quota' }; // Fable low
    const live = await this.live(installId);
    if (Object.keys(live).length >= HOSTED_CAPS.liveSharesPerInstall) return { ok: false, status: 429, error: 'install_quota' };
    live[shareId] = expiresAt;
    inst.creates = (inst.creates ?? 0) + 1;
    await this.saveLive(installId, live);
    await this.ctx.storage.put(`inst:${installId}`, inst);
    return { ok: true, level: relay };
  }

  /**
   * May this install's host socket (re)connect? No for a banned or revoked install (Fable M2), at the relay's top
   * level, or with the install at 150 % of its quota: the daemon gets a final code and stops retrying (Fable 5).
   */
  async hostCheck(installId: string): Promise<{ ok: true } | Refusal> {
    if (await this.denied(installId)) return { ok: false, status: 403, error: 'banned' };
    const d = await this.day();
    if (this.relayLevel(d, installId) === 'end') return { ok: false, status: 503, error: 'relay_budget' };
    if (this.instLevel(installId, (await this.inst(installId)).usage) === 'end') return { ok: false, status: 429, error: 'install_quota' };
    return { ok: true };
  }

  /** A room's end time changed (PATCH or the host config frame): only a room still on the list is moved. */
  async setLive(installId: string, shareId: string, expiresAt: number): Promise<void> {
    const live = await this.live(installId);
    if (!(shareId in live)) return;
    live[shareId] = expiresAt;
    await this.saveLive(installId, live);
  }

  /** The room did not come up after admit: free the slot. */
  async release(installId: string, shareId: string): Promise<void> {
    const live = await this.live(installId);
    delete live[shareId];
    await this.saveLive(installId, live);
  }

  /** A room's counts (every N messages and at close). The reply carries this room's level. */
  async report(installId: string, shareId: string, delta: Usage, final: boolean): Promise<{ level: Level }> {
    const u = cleanUsage(delta);
    const d = await this.day();
    const c = costOf(u, this.prices);
    d.usage = addUsage(d.usage, u);
    if (this.young(installId)) {
      d.cost += Math.min(c, Math.max(0, this.prices.newPoolUsd - d.poolCost));
      d.pool = addUsage(d.pool, u);
      d.poolCost += c;
    } else d.cost += c;
    const inst = await this.inst(installId);
    inst.usage = addUsage(inst.usage, u);
    await this.ctx.storage.put({ day: d, [`inst:${installId}`]: inst });
    if (final) await this.release(installId, shareId);
    // A banned install's room that the ban did not reach ends at its next report (Fable H3).
    if ((await this.denied(installId)) === 'banned') return { level: 'end' };
    return { level: maxLevel(this.relayLevel(d, installId), this.instLevel(installId, inst.usage)) };
  }

  /** /api/health: the day state of the whole relay. */
  async health(): Promise<{ state: HealthState }> {
    const l = this.globalLevel(await this.day());
    return { state: l === 'normal' ? 'normal' : l === 'degraded' ? 'degraded' : 'full' };
  }

  /** The operator: ban an install (no new shares) and end its live rooms. */
  async ban(installId: string): Promise<{ ended: number }> {
    await this.ctx.storage.put(`deny:${installId}`, 'banned');
    return { ended: await this.endInstallRooms(installId, 'banned') };
  }

  async unban(installId: string): Promise<{ ok: true }> {
    await this.ctx.storage.delete(`deny:${installId}`);
    return { ok: true };
  }

  /** The operator: ban every install that registered on `day` (YYYY-MM-DD, UTC) and end their live rooms. */
  async banDay(day: string): Promise<{ ok: true; ended: number } | Refusal> {
    const key = dayKey(day);
    if (!key) return { ok: false, status: 400, error: 'bad_request' };
    await this.ctx.storage.put(`denyday:${key}`, 'banned');
    let ended = 0;
    const lists = await this.ctx.storage.list<Record<string, number>>({ prefix: `live:${key}-` });
    for (const k of lists.keys()) ended += await this.endInstallRooms(k.slice('live:'.length), 'banned');
    return { ok: true, ended };
  }

  async unbanDay(day: string): Promise<{ ok: true } | Refusal> {
    const key = dayKey(day);
    if (!key) return { ok: false, status: 400, error: 'bad_request' };
    await this.ctx.storage.delete(`denyday:${key}`);
    return { ok: true };
  }

  /** The operator: today's numbers. */
  async status(): Promise<Record<string, unknown>> {
    const d = await this.day();
    const p = this.prices;
    const lives = await this.ctx.storage.list<Record<string, number>>({ prefix: 'live:' });
    let rooms = 0;
    for (const r of lives.values()) rooms += Object.keys(r).length;
    return {
      day: d.day, level: this.globalLevel(d), costUsd: Number(d.cost.toFixed(4)), budgetUsd: p.dailyUsd,
      newPoolCostUsd: Number(d.poolCost.toFixed(4)), newPoolUsd: p.newPoolUsd, usage: d.usage,
      registrations: d.regs, liveInstalls: lives.size, liveRooms: rooms, topInstalls: await this.topInstalls(10),
    };
  }

  /** The installs that cost the most today (Fable M3): the operator's first look at abuse. */
  private async topInstalls(n: number): Promise<Array<{ installId: string; costUsd: number; young: boolean; registered: string }>> {
    const today = dayOf(this.now());
    const out: Array<{ installId: string; costUsd: number; young: boolean; registered: string }> = [];
    for (const [k, r] of await this.ctx.storage.list<InstRec>({ prefix: 'inst:' })) {
      if (r.day !== today) continue;
      const id = k.slice('inst:'.length);
      const age = installAgeDays(id, this.now());
      out.push({ installId: id, costUsd: Number(costOf(r.usage, this.prices).toFixed(5)), young: this.young(id), registered: age === null ? '?' : dayOf(this.now() - age * DAY_MS) });
    }
    return out.sort((a, b) => b.costUsd - a.costUsd).slice(0, n);
  }
}
