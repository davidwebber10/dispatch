import express from 'express';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isLoopbackAddress } from '../files/reveal.js';
import { tokenMatches } from './box-token.js';
import { COOKIE_MAX_AGE_SECONDS, COOKIE_NAME, cookieValue, deviceCookieValue, parseCookies } from './access-token.js';
import { describePeer, legacyKey, type DeviceStore, type Peer } from './devices.js';
import { signInPage, signInPageCsp } from './signin-page.js';
import type { PairCodes } from './pair-code.js';
import {
  isLoopbackName, normalizeHostHeader, originHostPort, type AccessConfig,
} from './known-hosts.js';
import { isTailscaleAddress, type TailscaleAccess } from './tailscale-access.js';
import { serveOriginsFor } from './tailscale-serve.js';
import { cfAccessVerifierFor, type CfAccessVerifier, type CloudflareAccessConfig } from './cf-access.js';

/**
 * The Phase 1 request gate (network exposure spec, section 7). `decide` is a pure function of
 * the facts of one request; the Express middleware and the WebSocket upgrade handler only
 * collect those facts and act on the answer.
 */

export interface GateRequest {
  /** req.socket.remoteAddress. Never req.ip: that can come from X-Forwarded-For. */
  remoteAddress: string | undefined;
  /**
   * req.socket.localAddress: the address of this machine that the connection came in on. The direct Tailscale rule
   * needs it to be one of this machine's tailnet addresses (security review 1, finding 2): a source address alone
   * can be forged by a LAN route injection.
   */
  localAddress?: string;
  /** The single X-Forwarded-Proto value (`http` or `https`), when present. Believed from every peer for the Origin scheme (review 2, finding 1). */
  forwardedProto?: string;
  /** The connection itself is TLS (the daemon serves https). */
  encrypted?: boolean;
  /** req.socket.localPort: the daemon's own port. The serve rule admits only a serve origin that proxies to it. */
  localPort?: number;
  host: string | undefined;
  origin: string | undefined;
  secFetchSite: string | undefined;
  authorization: string | undefined;
  cookie: string | undefined;
  tailscaleUserLogin: string | undefined;
  tailscaleFunnel: string | undefined;
  /** Path starts with /api (after the base-path strip). */
  /** x-forwarded-for, forwarded, cf-connecting-ip or x-real-ip present: a proxy on this machine relayed the request. */
  proxied: boolean;
  /** The single X-Forwarded-For entry (undefined for a chain or an empty header). `tailscale serve` sets it to the tailnet client. */
  forwardedFor: string | undefined;
  /** The nearest proxy's view of the client (last X-Forwarded-For entry), for the device list only. */
  nearestForwardedFor?: string;
  userAgent?: string;
  /** `Cf-Access-Jwt-Assertion`: the JWT that Cloudflare Access adds after its own sign-in. Checked only when the owner turned the check on. */
  cfAccessJwt?: string;
  isApi: boolean;
  isUpgrade: boolean;
}

export interface GateDeps {
  getToken(): string;
  /** Called at the start of each decision (wire-auth: reads the switch, so a hand edit of access.json takes effect). */
  beforeDecide?(): void;
  isGatewayPeer(addr: string | undefined): boolean;
  config: AccessConfig;
  /** The reader of the serve rule (`isKnownLocalHost`). Production gives the one that the owner's switch gates (auth/tailscale-mode.ts). */
  tailscale: TailscaleAccess;
  /**
   * The reader of the direct rule in `decide`. Production gives the gated one (wire-auth.ts). Absent: `tailscale`
   * (unit tests of the rules themselves).
   */
  tailscaleDirect?: TailscaleAccess;
  /** Signed-in devices. Absent on a hosted box and in tests that predate the device list: the cookie is then the old shared one. */
  devices?: DeviceStore;
  /** The Cloudflare Access verifier for a saved config. Tests pass a fake; the default keeps one per config, with its key cache. */
  cfAccess?: (config: CloudflareAccessConfig) => CfAccessVerifier;
}

/** What a request proved. A cookie names a device, or (deviceId null) is the shared cookie from before the device list. */
export type Credential = { kind: 'token' } | { kind: 'cookie'; deviceId: string | null };

/** Which Tailscale rule admitted a request that has no credential: the serve identity headers, or the direct tailnet address. */
export type TailscalePath = 'serve' | 'direct';

export type Decision =
  | { ok: true; via: 'credential' | 'local' | 'tailscale'; credential?: Credential; tailscalePath?: TailscalePath }
  | { ok: false; status: 401 | 403; error: 'auth_required' | 'origin_refused' };

const DENY_AUTH: Decision = { ok: false, status: 401, error: 'auth_required' };
const DENY_ORIGIN: Decision = { ok: false, status: 403, error: 'origin_refused' };

/**
 * Which owner credential a request carries. With a device store, a cookie counts when it names a
 * live device, or when it is the shared cookie from before the device list and the owner has not
 * ended those. Without one, only the shared cookie exists.
 */
export function resolveCredential(
  authorization: string | undefined, cookieHeader: string | undefined, token: string, devices?: DeviceStore,
): Credential | null {
  if (authorization && /^Bearer /i.test(authorization) && tokenMatches(token, authorization.slice(7).trim())) return { kind: 'token' };
  const cookie = parseCookies(cookieHeader)[COOKIE_NAME];
  if (!cookie) return null;
  if (devices) {
    const d = devices.verify(cookie);
    if (d) return { kind: 'cookie', deviceId: d.id };
    return tokenMatches(cookieValue(token), cookie) && devices.legacyAllowed() ? { kind: 'cookie', deviceId: null } : null;
  }
  return tokenMatches(cookieValue(token), cookie) ? { kind: 'cookie', deviceId: null } : null;
}

/** Which owner credential a request carries: the Bearer access token, the cookie, or neither. */
export function ownerCredentialKind(
  authorization: string | undefined, cookieHeader: string | undefined, token: string, devices?: DeviceStore,
): 'token' | 'cookie' | null {
  return resolveCredential(authorization, cookieHeader, token, devices)?.kind ?? null;
}

export function hasOwnerCredential(authorization: string | undefined, cookie: string | undefined, token: string): boolean {
  return ownerCredentialKind(authorization, cookie, token) !== null;
}

/** Symbol under which the gate middleware records how it admitted a request (read by the principal middleware). */
export const GATE_VIA = Symbol('dispatch.gateVia');
/** The device id the gate settled on for this request (a device cookie, or a device it just made from the old cookie). */
export const GATE_DEVICE = Symbol('dispatch.gateDevice');
/** Set when a request with no credential got in by a Tailscale rule ('serve' or 'direct'): the owner's switch governs it. */
export const GATE_TAILSCALE_PATH = Symbol('dispatch.gateTailscalePath');

/** Why a loopback (or gateway) peer counts as this machine: its own name, a name the owner vouched for, or `tailscale serve`. */
async function knownLocalHost(req: GateRequest, host: string, deps: GateDeps): Promise<'host' | 'serve' | false> {
  // A loopback name does not prove the caller is local when a proxy relayed the request: some
  // tunnels rewrite Host to `localhost`. Such a request needs a name the owner vouched for.
  if (!req.proxied && isLoopbackName(host)) return 'host';
  if (deps.config.allowedHosts().includes(host)) {
    // No Cloudflare Access check saved: the name alone vouches, as before.
    const cf = deps.config.cloudflareAccess();
    if (!cf) return 'host';
    // Check on: the name counts only with an assertion that Cloudflare signed for the owner's team
    // and application. Without one the host is not vouched for here, and the request goes on to the
    // normal sign-in (cookie or token). This is never a hard refusal.
    if (cf.teamDomain && cf.aud && req.cfAccessJwt) {
      try {
        if ((await (deps.cfAccess ?? cfAccessVerifierFor)(cf).verify(req.cfAccessJwt)).ok) return 'host';
      } catch { /* not vouched */ }
    }
  }
  // A Tailscale name counts for a loopback peer only when `tailscale serve` vouched for the
  // caller. Funnel traffic (public internet) carries no identity header, so it falls through.
  // The login must be the owner's: a coworker on a shared tailnet reaches `tailscale serve` too (NE-3).
  if (req.tailscaleUserLogin && req.tailscaleFunnel === undefined) { // Funnel: any value, even empty, means public
    const me = await deps.tailscale.self();
    if (me && me.login && req.tailscaleUserLogin.trim().toLowerCase() === me.login && (me.names.includes(host) || me.ips.includes(host))) {
      // Only the shape that `tailscale serve` itself sends (security review 3, B1). A same-origin page after a DNS
      // rebind of this machine's name can set Tailscale-User-Login itself, so the login alone proves nothing:
      // 1. X-Forwarded-Proto https (one value): an `--http` listener of serve never counts.
      if (req.forwardedProto?.trim().toLowerCase() !== 'https') return false;
      // 2. The Host is one of the https serve origins that proxy to THIS daemon's port (443 has no port in Host,
      //    8443 has `:8443`). A Host with the daemon's own port, or the short name, is what a rebinding page has.
      if (!(await isServeOriginHost(req, me.names, deps))) return false;
      // 3. Serve sets one X-Forwarded-For: the tailnet client. It must be one of the owner's own devices. A relay
      //    header without it (Forwarded, X-Real-IP, CF-Connecting-IP) is refused. `whois` runs last (cached).
      if (!req.forwardedFor || !isTailscaleAddress(req.forwardedFor)) return false;
      return (await deps.tailscale.isOwnerPeer(req.forwardedFor)) ? 'serve' : false;
    }
  }
  return false;
}

/**
 * Is the Host header one of the https serve origins that lead to this daemon's port? It reads the cached serve config
 * of the reader (60 s; no CLI process per request) and fails closed when there is none.
 */
async function isServeOriginHost(req: GateRequest, names: string[], deps: GateDeps): Promise<boolean> {
  const port = req.localPort;
  if (!port || !deps.tailscale.serveStatus || !req.host) return false;
  const status = await deps.tailscale.serveStatus().catch(() => null);
  if (!status) return false;
  let given = req.host.trim().toLowerCase();
  const m = /^(.*?)\.?(:\d+)?$/.exec(given);
  if (m) given = `${m[1]}${m[2] === ':443' ? '' : (m[2] ?? '')}`;
  for (const o of serveOriginsFor(status, port, names)) {
    // Funnel: public. A clash (security review 4, A-1): a page on http://<name>:<daemon port> sends the same Host.
    if (o.funnel || o.clash) continue;
    try { if (new URL(o.origin).host === given) return true; } catch { /* not a name */ }
  }
  return false;
}

/**
 * The scheme the browser used (security review 2, finding 1).
 * - A TLS connection to the daemon itself: https.
 * - A single X-Forwarded-Proto of `http` or `https`, from ANY peer: that value. A TLS proxy may run on the
 *   Windows host of WSL2, in a container or on another machine. Believing it protects as much as before: the
 *   Origin rule guards against a browser page, and a page cannot add X-Forwarded-Proto to a WebSocket or to a
 *   request with no preflight (the daemon answers no preflight). `tailscale serve` always sets `https` and drops a
 *   client's own value.
 * - No such header: a loopback or gateway peer, or a request with a relay header, is a proxy that names no scheme:
 *   null (unknown; the old port rule decides). A direct peer with no relay header: http.
 */
function requestScheme(req: GateRequest, isGatewayPeer?: (a: string | undefined) => boolean): 'http' | 'https' | null {
  if (req.encrypted) return 'https';
  const p = req.forwardedProto?.trim().toLowerCase();
  if (p === 'https' || p === 'http') return p;
  const viaProxy = isLoopbackAddress(req.remoteAddress) || !!isGatewayPeer?.(req.remoteAddress) || req.proxied;
  return viaProxy ? null : 'http';
}

function originScheme(origin: string): 'http' | 'https' | null {
  const m = /^(https?):\/\//i.exec(origin.trim());
  return m ? (m[1].toLowerCase() as 'http' | 'https') : null;
}

/** Port of a Host header, or null when it has none. */
function hostPort(host: string): string | null {
  const m = /:(\d+)$/.exec(host.trim());
  return m ? m[1] : null;
}

export function originAllowed(req: GateRequest, config: AccessConfig, isGatewayPeer?: (a: string | undefined) => boolean): boolean {
  const site = req.secFetchSite;
  if (!req.origin) {
    // No Origin: scripts, hooks and plain navigations. A browser still labels cross-site and
    // same-site subresource loads (img, no-cors GET) of the API, and those are refused.
    const crossish = site === 'cross-site' || site === 'same-site';
    return !(crossish && (req.isApi || req.isUpgrade));
  }
  if (config.allowedOrigins().includes(req.origin.trim().toLowerCase())) return true;
  const o = originHostPort(req.origin);
  if (!o) return false; // `null` and junk
  const host = normalizeHostHeader(req.host);
  if (!host) return false;
  const port = hostPort(req.host ?? '');
  // The scheme must match too (security review 1, finding 3): through `tailscale serve` on 443 the Host has no
  // port, and before this an `http://<name>` page (port 80) passed for the https site.
  const scheme = requestScheme(req, isGatewayPeer);
  const oScheme = originScheme(req.origin);
  const schemeOk = scheme === null || oScheme === scheme;
  const portOk = port ? port === o.port : (oScheme === 'https' ? o.port === '443' : o.port === '80');
  if (o.host === host && schemeOk && portOk) return true;
  // Vite dev server: page on localhost:5173, daemon on localhost:3456. Allowed only when the
  // browser says the page is the same origin as whatever it talked to (the dev proxy forwards
  // that label), so a page on another local port (same-site) is still refused.
  if (isLoopbackName(o.host) && isLoopbackName(host) && (!site || site === 'same-origin')) return true;
  return false;
}

export async function decide(req: GateRequest, deps: GateDeps): Promise<Decision> {
  deps.beforeDecide?.();
  const host = normalizeHostHeader(req.host);
  const peer = req.remoteAddress;

  let via: 'credential' | 'local' | 'tailscale' | null = null;
  let tailscalePath: TailscalePath | undefined;
  const credential = resolveCredential(req.authorization, req.cookie, deps.getToken(), deps.devices);
  const direct = deps.tailscaleDirect ?? deps.tailscale;
  const local = !credential && host && (isLoopbackAddress(peer) || deps.isGatewayPeer(peer)) ? await knownLocalHost(req, host, deps) : false;
  if (credential) {
    via = 'credential';
  } else if (local) {
    via = 'local';
    if (local === 'serve') tailscalePath = 'serve';
  } else if (host && isTailscaleAddress(peer) && req.localAddress) {
    // The cheap checks first (security review 2, finding 5): `self()` is cached, `whois` starts a CLI process.
    const me = await direct.self();
    // The connection must have come in on this machine's tailnet address, not on a LAN address with a forged
    // tailnet source (security review 1, finding 2).
    const onTailnet = !!me && me.ips.includes(stripMapped(req.localAddress));
    if (me && onTailnet && (me.names.includes(host) || me.ips.includes(host)) && (await direct.isOwnerPeer(peer))) {
      via = 'tailscale'; tailscalePath = 'direct';
    }
  }
  if (!via) return DENY_AUTH;
  if (!originAllowed(req, deps.config, deps.isGatewayPeer)) return DENY_ORIGIN;
  return { ok: true, via, ...(via === 'credential' ? { credential: credential! } : {}), ...(tailscalePath ? { tailscalePath } : {}) };
}

const stripMapped = (a: string) => (a.startsWith('::ffff:') ? a.slice(7) : a);

type Headers = IncomingMessage['headers'];
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** Last X-Forwarded-For entry. Earlier entries are whatever the client sent; the last is the nearest proxy's view. */
function lastForwarded(h: Headers): string | undefined {
  return one(h['x-forwarded-for'])?.split(',').pop()?.trim() || undefined;
}

/** The single X-Forwarded-Proto value, or undefined when absent, empty or a list. */
function soleForwardedProto(h: Headers): string | undefined {
  const raw = one(h['x-forwarded-proto']);
  if (raw === undefined) return undefined;
  const parts = raw.split(',').map((x) => x.trim());
  return parts.length === 1 && parts[0] ? parts[0] : undefined;
}

/** The single X-Forwarded-For entry, or undefined when the header is absent, empty or a chain. */
function soleForwarded(h: Headers): string | undefined {
  const raw = one(h['x-forwarded-for']);
  if (raw === undefined) return undefined;
  // `tailscale serve` sets exactly one entry. A chain means a client-supplied entry went through a
  // proxy that appended or kept it, so no entry can be trusted to name the real caller.
  const parts = raw.split(',').map((x) => x.trim());
  return parts.length === 1 && parts[0] ? parts[0] : undefined;
}

/**
 * `Secure` on the sign-in cookie (security review 3, A1): the socket is TLS, or the single X-Forwarded-Proto is
 * `https`, from every peer, as the Origin scheme rule believes it (a TLS proxy on the WSL2 gateway or another host).
 */
export function browserUsedHttps(req: { socket: unknown; headers: Headers }): boolean {
  return (req.socket as { encrypted?: boolean }).encrypted === true || soleForwardedProto(req.headers)?.toLowerCase() === 'https';
}

function factsFrom(
  req: { socket: { remoteAddress?: string; localAddress?: string; localPort?: number; encrypted?: boolean }; headers: Headers },
  isApi: boolean,
  isUpgrade: boolean,
): GateRequest {
  const h = req.headers;
  return {
    remoteAddress: req.socket.remoteAddress,
    localAddress: req.socket.localAddress,
    forwardedProto: soleForwardedProto(h),
    encrypted: (req.socket as { encrypted?: boolean }).encrypted === true,
    localPort: req.socket.localPort,
    host: one(h.host),
    origin: one(h.origin),
    secFetchSite: one(h['sec-fetch-site']),
    authorization: one(h.authorization),
    cookie: one(h.cookie),
    tailscaleUserLogin: one(h['tailscale-user-login']),
    tailscaleFunnel: one(h['tailscale-funnel-request']),
    // Presence, not truthiness: an empty relay header still says a proxy relayed the request.
    proxied: ['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip'].some((n) => h[n] !== undefined),
    forwardedFor: soleForwarded(h),
    nearestForwardedFor: lastForwarded(h),
    userAgent: one(h['user-agent']),
    cfAccessJwt: one(h['cf-access-jwt-assertion']),
    isApi,
    isUpgrade,
  };
}

const LOGIN_PATH = '/api/access/login';
const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;

/** Upper bound on the sign-in failure map: a flood of callers cannot grow it without limit. */
const LOGIN_MAX_BUCKETS = 1000;

/**
 * POST /api/access/prove for the whole daemon (security review 2, C2): a loopback caller (a tunnel on this Mac)
 * gets one bucket per X-Forwarded-For value, so a caller on this Mac can name a new client per request. This
 * window bounds the total, whatever the headers say. The phone makes one proof per address check.
 * The bound is high on purpose (100 a second): one proof costs about 0.15 ms, so this is a guard of the CPU,
 * and a low bound would let any caller that reaches the port block the proofs of the owner's phone.
 */
export const PROVE_GLOBAL_MAX = 6000;

/**
 * POST /api/access/prove for one caller in a minute (security check 4, F6). The sign-in rule's 10 was too low for
 * a real phone: three returns to the foreground with one thread page open make 9 proofs, and then the page shows
 * "Cannot reach your Mac". The proof key has 256 bits, so this bound does not protect a secret: it limits the work
 * that one caller can ask for.
 */
export const PROVE_CALLER_MAX = 30;

/** The sign-in failure count for each caller (a bucket: the peer, or the peer and the proxy's view of the client). */
export interface LoginLimiter {
  /** True while the caller has `max` failures (default `LOGIN_MAX_FAILURES`) in the current window. An ended window is forgotten. */
  blocked(bucket: string): boolean;
  /** Count one failed try. */
  fail(bucket: string): void;
  /** A good sign-in: forget the caller. */
  clear(bucket: string): void;
  has(bucket: string): boolean;
  size(): number;
}

/**
 * The map never holds more than `cap` entries. When it is full and a NEW caller fails, room is made in this order:
 * entries whose window ended, then the oldest entries that are not blocked, then the oldest blocked entries.
 * It is never cleared as a whole: that let anyone free every blocked caller by failing from 1,000 other addresses.
 * A blocked caller is evicted only when every entry in the map is blocked.
 */
export function createLoginLimiter(now: () => number = Date.now, cap: number = LOGIN_MAX_BUCKETS, max: number = LOGIN_MAX_FAILURES): LoginLimiter {
  // Insertion order is age order: `start` is set when the entry is made and kept on every later failure.
  const failures = new Map<string, { n: number; start: number }>();
  const live = (bucket: string) => {
    const rec = failures.get(bucket);
    if (rec && now() - rec.start >= LOGIN_WINDOW_MS) { failures.delete(bucket); return undefined; }
    return rec;
  };
  const makeRoom = () => {
    for (const [k, v] of failures) if (now() - v.start >= LOGIN_WINDOW_MS) failures.delete(k);
    for (const [k, v] of failures) {
      if (failures.size < cap) return;
      if (v.n < max) failures.delete(k);
    }
    for (const k of failures.keys()) {
      if (failures.size < cap) return;
      failures.delete(k);
    }
  };
  return {
    blocked: (bucket) => (live(bucket)?.n ?? 0) >= max,
    fail(bucket) {
      const rec = live(bucket);
      if (!rec && failures.size >= cap) makeRoom();
      failures.set(bucket, { n: (rec?.n ?? 0) + 1, start: rec?.start ?? now() });
    },
    clear: (bucket) => { failures.delete(bucket); },
    has: (bucket) => failures.has(bucket),
    size: () => failures.size,
  };
}

export interface AccessGateOptions extends GateDeps {
  /** Mount prefix (already stripped from req.url upstream). Used for the cookie Path and the sign-in page. */
  basePath: string;
  /** One-time pairing codes from Settings → Devices & access; the login route takes `{ code }` as well as `{ token }`. */
  pairCodes?: PairCodes;
  now?: () => number;
}

export interface AccessGate {
  /** Mount after the box-token gate and the base-path strip, before body parsing. */
  middleware: express.RequestHandler;
  /** Mount as `app.post('/api/access/login', ...gate.loginRoute)` before the middleware. */
  loginRoute: (express.RequestHandler | express.ErrorRequestHandler)[];
  /** Mount as `app.post('/api/access/prove', ...gate.proveRoute)` before the middleware, as the sign-in route. */
  proveRoute: (express.RequestHandler | express.ErrorRequestHandler)[];
  /** Decision for a WebSocket upgrade. */
  upgradeDecision(req: IncomingMessage, strippedUrl: string): Promise<Decision>;
  /** Key that ties an upgrade made with the shared cookie to the device later made from that cookie. */
  legacyKey(req: IncomingMessage): string;
}

export function createAccessGate(opts: AccessGateOptions): AccessGate {
  const now = opts.now ?? Date.now;
  const cookiePath = opts.basePath || '/';
  const failures = createLoginLimiter(now);
  // POST /api/access/prove: the same limiter, its own counters (a proof never locks out a sign-in) and its own
  // bound for one caller (PROVE_CALLER_MAX).
  const proveTries = createLoginLimiter(now, undefined, PROVE_CALLER_MAX);
  // And one fixed window of a minute for every proof of the daemon (PROVE_GLOBAL_MAX).
  const proveAll = { start: 0, n: 0 };
  // The HMAC key for a device id that is not in the device list: random, made once per process run.
  const proveDecoyKey = crypto.randomBytes(32);

  const peerOf = (f: GateRequest): Peer => describePeer(f.remoteAddress, f.nearestForwardedFor, opts.isGatewayPeer);

  /** The Set-Cookie line for a device cookie: same attributes the old cookie had. */
  const deviceCookieHeader = (req: { socket: unknown; headers: Headers }, id: string): string => {
    const https = browserUsedHttps(req);
    return `${COOKIE_NAME}=${deviceCookieValue(opts.getToken(), id)}; Path=${cookiePath}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}`;
  };

  /**
   * After a request passed with a cookie: record the device as seen, or, for the shared cookie
   * from before the device list, make a device for this browser and hand it its own cookie
   * (HTTP only; a WebSocket upgrade cannot set one). Returns the device id, or null.
   */
  const noteDevice = (f: GateRequest, d: Extract<Decision, { ok: true }>, setCookie: ((id: string) => void) | null): string | null => {
    const devices = opts.devices;
    const c = d.credential;
    if (!devices || !c || c.kind !== 'cookie') return null;
    if (c.deviceId) { devices.touch(c.deviceId, peerOf(f), f.userAgent); return c.deviceId; }
    if (!setCookie) return null;
    const adopted = devices.adoptLegacy(f.userAgent, peerOf(f));
    setCookie(adopted.id);
    return adopted.id;
  };

  const middleware: express.RequestHandler = (req, res, next) => {
    // Express routes case-insensitively, so /API/x reaches the same handlers as /api/x.
    const lower = req.path.toLowerCase();
    const isApi = lower === '/api' || lower.startsWith('/api/');
    const facts = factsFrom(req, isApi, false);
    decide(facts, opts).then((d) => {
      if (d.ok) {
        const tagged = req as unknown as Record<symbol, unknown>;
        tagged[GATE_VIA] = d.via;
        if (d.tailscalePath) tagged[GATE_TAILSCALE_PATH] = d.tailscalePath;
        const deviceId = noteDevice(facts, d, (id) => res.append('Set-Cookie', deviceCookieHeader(req, id)));
        if (deviceId) tagged[GATE_DEVICE] = deviceId;
        return next();
      }
      res.setHeader('Cache-Control', 'no-store');
      if (d.status === 401 && !isApi && (req.method === 'GET' || req.method === 'HEAD')) {
        res.setHeader('Content-Security-Policy', signInPageCsp(opts.basePath));
        return void res.status(401).type('html').send(signInPage(opts.basePath, req.socket.localPort));
      }
      res.status(d.status).json({ error: d.error });
    }).catch(next);
  };

  const login: express.RequestHandler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const peer = req.socket.remoteAddress ?? '?';
    // Behind a same-machine proxy every client has the same peer address, so a visitor's failed
    // tries must not lock the owner out: also key on the proxy's view of the client.
    const proxied = isLoopbackAddress(peer) || opts.isGatewayPeer(peer);
    const bucket = proxied ? `${peer}|${lastForwarded(req.headers)}` : peer;
    // Login needs no credential, but the Origin rule still applies: a web page cannot post to it.
    if (!originAllowed(factsFrom(req, true, false), opts.config, opts.isGatewayPeer)) {
      return void res.status(403).json({ error: 'origin_refused' });
    }
    if (failures.blocked(bucket)) return void res.status(429).json({ error: 'too_many_tries' });

    const given = (req.body as { token?: unknown; code?: unknown } | undefined) ?? {};
    const token = opts.getToken();
    // `{ code }` is a one-time pairing code (pair-code.ts); `{ token }` the long-lived token. A
    // failed code counts against the same per-caller budget as a failed token.
    const codeOk = typeof given.code === 'string' && !!opts.pairCodes && opts.pairCodes.redeem(given.code);
    const tokenOk = typeof given.token === 'string' && tokenMatches(token, given.token);
    if (!codeOk && !tokenOk) {
      failures.fail(bucket);
      return void res.status(401).json({ error: typeof given.code === 'string' ? 'bad_code' : 'bad_token' });
    }
    failures.clear(bucket);
    if (opts.devices) {
      // Each sign-in is a device. A browser that signs in again keeps the device it has.
      const facts = factsFrom(req, true, false);
      const held = opts.devices.verify(parseCookies(facts.cookie)[COOKIE_NAME]);
      const id = held?.id ?? opts.devices.create({ userAgent: facts.userAgent, via: codeOk ? 'code' : 'token', peer: peerOf(facts) }).id;
      res.setHeader('Set-Cookie', deviceCookieHeader(req, id));
    } else {
      const https = browserUsedHttps(req);
      res.setHeader('Set-Cookie',
        `${COOKIE_NAME}=${cookieValue(token)}; Path=${cookiePath}; Max-Age=${COOKIE_MAX_AGE_SECONDS}; HttpOnly; SameSite=Lax${https ? '; Secure' : ''}`);
    }
    res.json({ ok: true });
  };

  /**
   * POST /api/access/prove (4.22.0 security review, S1). Before the iPhone app sends its cookie over plain
   * http, it asks the address to prove that it knows the cookie: `proof = HMAC-SHA256(SHA-256(cookie value),
   * "dispatch-prove-v1|<nonce>|<deviceId>")`, hex. No credential: like the sign-in route it passes no gate, and
   * it reads no cookie and sets none. A device id that is not in the list (never made, revoked, or of an older
   * token) gets the same answer made with a random key of this process, so the route says nothing about which
   * ids exist. Each request counts against a limiter of the sign-in route's rule.
   */
  const prove: express.RequestHandler = (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const peer = req.socket.remoteAddress ?? '?';
    const proxied = isLoopbackAddress(peer) || opts.isGatewayPeer(peer);
    const bucket = proxied ? `${peer}|${lastForwarded(req.headers)}` : peer;
    if (!originAllowed(factsFrom(req, true, false), opts.config, opts.isGatewayPeer)) {
      return void res.status(403).json({ error: 'origin_refused' });
    }
    if (proveTries.blocked(bucket)) return void res.status(429).json({ error: 'too_many_tries' });
    if (now() - proveAll.start >= LOGIN_WINDOW_MS) { proveAll.start = now(); proveAll.n = 0; }
    if (proveAll.n >= PROVE_GLOBAL_MAX) return void res.status(429).json({ error: 'too_many_tries' });
    proveAll.n++;
    proveTries.fail(bucket);
    const given = (req.body as { deviceId?: unknown; nonce?: unknown } | undefined) ?? {};
    const { deviceId, nonce } = given;
    if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce) || typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) {
      return void res.status(400).json({ error: 'bad_request' });
    }
    // Both keys are made on every request, then one is picked: no early return that a timer could see.
    const realKey = crypto.createHash('sha256').update(deviceCookieValue(opts.getToken(), deviceId), 'utf8').digest();
    const known = opts.devices ? opts.devices.has(deviceId) : false;
    const key = known ? realKey : proveDecoyKey;
    const proof = crypto.createHmac('sha256', key).update(`dispatch-prove-v1|${nonce}|${deviceId}`, 'utf8').digest('hex');
    res.json({ proof });
  };

  /** A malformed or oversized body must not reach the default handler: it prints a stack trace. */
  const badBody = ((err, _req, res, _next) => {
    void err;
    res.status(typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 400).json({ error: 'bad_request' });
  }) as express.ErrorRequestHandler;

  return {
    middleware,
    proveRoute: [express.json({ limit: '4kb' }), badBody, prove],
    loginRoute: [
      express.json({ limit: '4kb' }),
      // A malformed or oversized body must not reach the default handler: it prints a stack trace.
      ((err, _req, res, _next) => {
        void err;
        res.status(typeof err?.status === 'number' && err.status >= 400 && err.status < 500 ? err.status : 400).json({ error: 'bad_request' });
      }) as express.ErrorRequestHandler,
      login,
    ],
    legacyKey: (req) => { const f = factsFrom(req, true, true); return legacyKey(f.userAgent, peerOf(f)); },
    upgradeDecision: async (req, strippedUrl) => {
      const facts = factsFrom(req, strippedUrl.toLowerCase().startsWith('/api/'), true);
      const d = await decide(facts, opts);
      if (d.ok) noteDevice(facts, d, null);
      return d;
    },
  };
}
