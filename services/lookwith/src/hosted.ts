// The hosted relay (lookwith.me for everybody, docs/superpowers/specs/2026-12-01-hosted-relay-design.md).
// Pure helpers: the config check, install tokens, relay-signed share ids, the registration proof of work
// and the rate keys. Every check here runs in the Worker with no storage read (Fable review items 2, 3, 11).
import { SHARE_ID_RE } from './protocol';
import { randomId, safeEqual, sha256Hex, toHex } from './crypto';
import type { Env } from './env';

export const DAY_MS = 86_400_000;

/** The limits of the hosted relay (spec §5). A self-hosted relay keeps the protocol LIMITS. */
export const HOSTED_CAPS = {
  liveSharesPerInstall: 3,
  viewersPerShare: 10,
  viewMaxMs: 24 * 3_600_000,
  interactMaxMs: 8 * 3_600_000,
  /**
   * Host frames (Fable 5), counted before parse: a frame above this closes the socket. The frame rate covers the
   * sum of the throttled kinds (presence 20, draft 10, live 10, scroll 10, files and older answers 2 each) plus 20
   * for items, busy, state, tabs and prompt states. Each message is still charged to the install's quota.
   */
  hostFrameMaxBytes: 3 * 1024 * 1024,
  hostFramesPerSecond: 80,
  hostBytesPerSecond: 4 * 1024 * 1024,
  /** Each viewer socket (Fable M4): presence 20/s + drafts 10/s + activity fit; a flood closes the socket (1008). */
  viewerFramesPerSecond: 40,
  viewerBytesPerSecond: 128 * 1024,
  /** Installs younger than this share the small new-install pool (Fable 3). */
  youngDays: 7,
  /** The proof of work: leading zero bits of SHA-256 (about a second of one CPU core at 20). */
  powBits: 20,
  powMaxAgeMs: 10 * 60_000,
  /** A clock ahead of ours by more than this is refused (Fable low: a proof dated 10 minutes ahead lived 20). */
  powFutureMs: 60_000,
} as const;

export function isHosted(env: Pick<Env, 'HOSTED'>): boolean {
  return env.HOSTED === '1' || env.HOSTED === 'true';
}

/** Why this Worker must not serve, or null. The relay refuses to start with both HOSTED and OWNER_SECRET. */
export function configProblem(env: Env): string | null {
  if (!isHosted(env)) return null;
  if (env.OWNER_SECRET) return 'HOSTED and OWNER_SECRET are both set: a hosted relay has no owner secret.';
  if (!env.RELAY_KEY || env.RELAY_KEY.length < 32) return 'HOSTED needs RELAY_KEY (wrangler secret, 32+ characters).';
  if (!env.BUDGET) return 'HOSTED needs the BUDGET Durable Object binding.';
  return null;
}

/** The rate-limit key of a client: the IPv6 /64 (one customer gets a whole /64) or the IPv4 address. */
export function ipKey(ip: string): string {
  const raw = (ip ?? '').trim().toLowerCase();
  if (!raw) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return mapped[1];
  if (!raw.includes(':')) return raw;
  const [head, tail = ''] = raw.split('::');
  const h = head ? head.split(':') : [];
  const t = raw.includes('::') && tail ? tail.split(':') : [];
  const groups = raw.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  const first = groups.slice(0, 4).map((g) => (g.replace(/^0+(?=.)/, '') || '0'));
  while (first.length < 4) first.push('0');
  return `${first.join(':')}::/64`;
}

/** The network of a client (Fable M3): the IPv6 /48 (one site) or the IPv4 /24. Registrations are capped by it. */
export function netKey(ip: string): string {
  const k = ipKey(ip);
  if (k.endsWith('::/64')) return `${k.split(':').slice(0, 3).join(':')}::/48`;
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.\d+$/.exec(k);
  return v4 ? `${v4[1]}.${v4[2]}.${v4[3]}.0/24` : k;
}

/** The proof of work's bits today: one more per `perBit` registrations of the day (Fable M3), at most 28. */
export function powBitsFor(base: number, regsToday: number, perBit: number): number {
  const extra = perBit > 0 ? Math.floor(regsToday / perBit) : 0;
  return Math.min(POW_MAX_BITS, Math.max(base, base + extra));
}
/** The daemon solves up to this many bits (about 4 minutes of one core). */
export const POW_MAX_BITS = 28;

// ---- HMAC ----------------------------------------------------------------------------------------

const enc = new TextEncoder();
const keyCache = new Map<string, Promise<CryptoKey>>();
function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keyCache.set(secret, k);
  }
  return k;
}
async function hmac(secret: string, label: string, msg: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(`${label}:${msg}`)));
}
function b64url(b: Uint8Array): string {
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(b: Uint8Array, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += B32[b[i] & 31];
  return s;
}

/** A keyed hash of the client's /64 (or IPv4): the room keeps PIN locks by it, never the address (Fable 11). */
export async function ipTag(secret: string, ip: string): Promise<string> {
  return toHex(await hmac(secret, 'ip', ipKey(ip))).slice(0, 32);
}

/** A keyed hash of any rate key (a network, an ASN): the Budget stores these, never the plain value. */
export async function keyTag(secret: string, label: string, value: string): Promise<string> {
  return toHex(await hmac(secret, label, value)).slice(0, 32);
}

// ---- installs ------------------------------------------------------------------------------------

const INSTALL_ID_RE = /^[0-9a-z]{1,8}-[a-z2-7]{16}$/;

/** `<UTC day number, base 36>-<16 random>`: the HMAC covers the day, so the age needs no storage. */
export function newInstallId(now: number): string {
  return `${Math.floor(now / DAY_MS).toString(36)}-${randomId(16)}`;
}

/** Whole days since the install registered, or null for an id of another shape. */
export function installAgeDays(id: string, now: number): number | null {
  const m = /^([0-9a-z]{1,8})-/.exec(id);
  if (!m) return null;
  const day = parseInt(m[1], 36);
  return Number.isFinite(day) ? Math.floor(now / DAY_MS) - day : null;
}

/** The install token: `lw1.<installId>.<HMAC>`. It fits the daemon's owner-secret shape (SECRET_RE). */
export async function installToken(secret: string, installId: string): Promise<string> {
  return `lw1.${installId}.${b64url(await hmac(secret, 'install', installId))}`;
}

/** The install id of a valid token, or null. HMAC only: no storage read (Fable 11). */
export async function verifyInstallToken(secret: string, token: string): Promise<string | null> {
  if (typeof token !== 'string' || token.length > 200) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'lw1' || !INSTALL_ID_RE.test(parts[1])) return null;
  const want = b64url(await hmac(secret, 'install', parts[1]));
  return (await safeEqual(parts[2], want)) ? parts[1] : null;
}

/** The install id from `Authorization: Bearer <token>`, or null. */
export async function installFromRequest(req: Request, secret: string): Promise<string | null> {
  const h = req.headers.get('authorization') ?? '';
  return h.startsWith('Bearer ') ? verifyInstallToken(secret, h.slice(7)) : null;
}

// ---- share ids -----------------------------------------------------------------------------------

/** 7 random characters + a 5-character tag (25 bits of HMAC): an unknown id is refused in the Worker (Fable 2). */
export async function signedShareId(secret: string): Promise<string> {
  const head = randomId(7);
  return head + base32(await hmac(secret, 'share', head), 5);
}

export async function shareIdValid(secret: string, id: string): Promise<boolean> {
  if (!SHARE_ID_RE.test(id)) return false;
  const want = base32(await hmac(secret, 'share', id.slice(0, 7)), 5);
  return safeEqual(id.slice(7), want);
}

// ---- proof of work -------------------------------------------------------------------------------

export function powHash(ts: number, nonce: string): Promise<string> {
  return sha256Hex(`lookwith-install:${ts}:${nonce}`);
}

export function leadingZeroBits(hex: string): number {
  let bits = 0;
  for (const c of hex) {
    const v = parseInt(c, 16);
    if (v === 0) { bits += 4; continue; }
    return bits + (Math.clz32(v) - 28);
  }
  return bits;
}

/** A registration's proof of work: fresh (10 minutes back, 60 s ahead), solved to `bits`. `key` lets the Budget refuse a reuse. */
export async function checkPow(body: { ts?: unknown; nonce?: unknown } | null, now: number, bits: number): Promise<{ ok: true; key: string } | { ok: false }> {
  const ts = body?.ts;
  const nonce = body?.nonce;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || typeof nonce !== 'string' || nonce.length < 1 || nonce.length > 64) return { ok: false };
  if (now - ts > HOSTED_CAPS.powMaxAgeMs || ts - now > HOSTED_CAPS.powFutureMs) return { ok: false };
  const h = await powHash(ts, nonce);
  return leadingZeroBits(h) >= bits ? { ok: true, key: h } : { ok: false };
}

export function powBits(env: Pick<Env, 'POW_BITS'>): number {
  const n = Number(env.POW_BITS);
  return Number.isInteger(n) && n >= 0 && n <= 32 ? n : HOSTED_CAPS.powBits;
}

// ---- /api/health: the day state, kept 30 s in the Worker (Fable M5) --------------------------------

const HEALTH_TTL_MS = 30_000;
let health: { state: string; at: number } | null = null;
/** HEALTH_CACHE_MS (env) changes the 30 s; the live test sets 0. */
export function cachedHealth(now: number, env: Pick<Env, 'HEALTH_CACHE_MS'> = {}): string | null {
  const n = Number(env.HEALTH_CACHE_MS);
  const ttl = env.HEALTH_CACHE_MS !== undefined && Number.isFinite(n) && n >= 0 ? n : HEALTH_TTL_MS;
  return health && now - health.at < ttl ? health.state : null;
}
export function keepHealth(state: string, now: number): void { health = { state, at: now }; }
export function resetHealthCache(): void { health = null; }
