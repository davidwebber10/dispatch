import { pluginFactsOf } from './plugin-facts.js';
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Request, RequestHandler } from 'express';
import { GATE_DEVICE, GATE_VIA, resolveCredential } from './access-gate.js';
import type { DeviceStore } from './devices.js';
import { BOX_TOKEN_HEADER, tokenMatches } from './box-token.js';
import { bearerKey, type KeyPrincipal, type KeyRegistry } from './principals.js';
import type { KeyScope } from './key-scope.js';
import type { NoCredentialStats } from './no-credential-stats.js';
import { redactKeys } from './redact-keys.js';
import { KEY_NOT_BOUND_MESSAGE } from '../privsep/key-binding.js';

export { bearerKey } from './principals.js';

/**
 * Attaches one principal to every request (spec 6.4). A request that carries a key is judged as
 * the key, whatever other credential it also carries.
 */
export type Principal =
  | KeyPrincipal
  | { kind: 'owner'; via: 'cookie' | 'token' | 'box'; /** The signed-in device, when the cookie names one. */ deviceId?: string }
  | { kind: 'none'; via: 'local' | 'tailscale' | 'test' };

const PRINCIPAL = Symbol('dispatch.principal');
const SCOPE = Symbol('dispatch.keyScope');
type Tagged = Record<symbol, unknown>;

export function principalOf(req: Request): Principal {
  const p = (req as unknown as Tagged)[PRINCIPAL] as Principal | undefined;
  if (!p) throw new Error('principalOf called before the principal middleware ran');
  return p;
}

export function scopeOf(req: Request): KeyScope {
  const s = (req as unknown as Tagged)[SCOPE] as KeyScope | undefined;
  if (!s) throw new Error('scopeOf called before the principal middleware ran');
  return s;
}

const INVALID_KEY_MESSAGE = 'This Dispatch key is not valid any more. Start a new thread.';
const REFUSAL_WINDOW_MS = 60_000;

/** Rate-limited refusal lines: the first per key hash, then one per minute with a count. Never the key. */
function createRefusalLog(log: (line: string) => void, now: () => number) {
  const seen = new Map<string, { last: number; suppressed: number }>();
  return (key: string, method: string, rawPath: string) => {
    const p = redactKeys(rawPath); // a caller can write a key into the URL
    const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
    const t = now();
    const e = seen.get(id);
    if (!e) {
      if (seen.size > 1000) seen.clear();
      seen.set(id, { last: t, suppressed: 0 });
      log(`[keys] refused unknown or revoked key ${id} ${method} ${p}`);
      return;
    }
    if (t - e.last >= REFUSAL_WINDOW_MS) {
      log(`[keys] refused unknown or revoked key ${id} ${method} ${p} (${e.suppressed + 1} more)`);
      e.last = t;
      e.suppressed = 0;
    } else {
      e.suppressed++;
    }
  };
}

export interface PrincipalOptions {
  registry: KeyRegistry;
  scope: KeyScope;
  /** Current access token, or null. Absent in createApp. */
  getToken?: () => string | null;
  /** Signed-in devices (daemon only). */
  devices?: DeviceStore;
  boxToken?: string;
  /** Privilege separation: the owner credential counts only from a peer outside the box. */
  ownerPeerOk?: (remoteAddress: string | undefined) => boolean;
  stats?: NoCredentialStats;
  log?: (line: string) => void;
  now?: () => number;
  /** How a credential-free request is labeled when the access gate did not run. Default 'test'. */
  via?: 'test';
  /**
   * Thread-key binding (privsep/key-binding.ts): false refuses a thread or shell key that comes from a
   * process outside its own thread. Absent: every live key counts (a local install).
   */
  keyBinding?: (principal: KeyPrincipal, req: Request) => boolean;
}

const isApiPath = (p: string) => p.toLowerCase().startsWith('/api/');
const isLoginPath = (req: Request) => req.method === 'POST' && req.path.toLowerCase() === '/api/access/login';

function headerOf(req: Pick<Request, 'headers'>, name: string): string | undefined {
  const raw = req.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

export function createPrincipalMiddleware(opts: PrincipalOptions): RequestHandler {
  const log = opts.log ?? ((l: string) => console.log(l));
  const now = opts.now ?? Date.now;
  const refusal = createRefusalLog(log, now);
  // A bound key from the wrong process: one line per thread per minute, never the key.
  const unboundSeen = new Map<string, number>();
  const unbound = (p: KeyPrincipal, method: string, rawPath: string) => {
    const who = p.kind === 'thread' || p.kind === 'shell' ? `${p.kind} ${p.terminalId}` : p.kind;
    const t = now();
    if (t - (unboundSeen.get(who) ?? -Infinity) < REFUSAL_WINDOW_MS) return;
    if (unboundSeen.size > 1000) unboundSeen.clear();
    unboundSeen.set(who, t);
    log(`[keys] refused the key of ${who} from a process outside that thread: ${method} ${redactKeys(rawPath).slice(0, 200)}`);
  };
  return (req, res, next) => {
    (req as unknown as Tagged)[SCOPE] = opts.scope;
    const set = (p: Principal) => { (req as unknown as Tagged)[PRINCIPAL] = p; next(); };
    const auth = headerOf(req, 'authorization');
    const key = bearerKey(auth);
    if (key !== null) {
      const principal = opts.registry.resolve(key);
      if (!principal) {
        refusal(key, req.method, req.path);
        return void res.status(401).json({ error: 'auth_required', message: INVALID_KEY_MESSAGE });
      }
      if (!isApiPath(req.path) || isLoginPath(req)) {
        return void res.status(403).json({ error: 'owner_only', message: `A key cannot use ${req.method} ${redactKeys(req.path).slice(0, 200)}: keys work on /api routes only. This refusal covers only this route.` });
      }
      if (opts.keyBinding && !opts.keyBinding(principal, req)) {
        unbound(principal, req.method, req.path);
        return void res.status(403).json({ error: 'key_not_bound', message: KEY_NOT_BOUND_MESSAGE });
      }
      return set(principal);
    }
    const ownerPeer = !opts.ownerPeerOk || opts.ownerPeerOk(req.socket?.remoteAddress);
    if (ownerPeer && opts.boxToken && tokenMatches(opts.boxToken, headerOf(req, BOX_TOKEN_HEADER))) {
      return set({ kind: 'owner', via: 'box' });
    }
    const token = ownerPeer ? (opts.getToken?.() ?? null) : null;
    if (token) {
      const cred = resolveCredential(auth, headerOf(req, 'cookie'), token, opts.devices);
      if (cred) {
        // The gate may have just made a device for an old cookie; it records the id on the request.
        const deviceId = cred.kind === 'cookie' ? (cred.deviceId ?? ((req as unknown as Tagged)[GATE_DEVICE] as string | undefined)) : undefined;
        return set({ kind: 'owner', via: cred.kind, ...(deviceId ? { deviceId } : {}) });
      }
    }
    const gateVia = (req as unknown as Tagged)[GATE_VIA];
    if (gateVia === 'local' || gateVia === 'tailscale') {
      if (gateVia === 'local') opts.stats?.record(req);
      return set({ kind: 'none', via: gateVia });
    }
    return set({ kind: 'none', via: opts.via ?? 'test' });
  };
}

/**
 * Mount on `POST /api/access/login`, before the access gate (the gate has no login exemption).
 * A live key gets 403 and no cookie; a revoked key gets 401; no key goes on unchanged.
 */
export function createLoginKeyCheck(opts: {
  registry: KeyRegistry; log?: (line: string) => void; now?: () => number;
}): RequestHandler {
  const refusal = createRefusalLog(opts.log ?? ((l: string) => console.log(l)), opts.now ?? Date.now);
  return (req, res, next) => {
    const key = bearerKey(headerOf(req, 'authorization'));
    if (key === null) return next();
    res.setHeader('Cache-Control', 'no-store');
    if (!opts.registry.resolve(key)) {
      refusal(key, req.method, req.path);
      return void res.status(401).json({ error: 'auth_required', message: INVALID_KEY_MESSAGE });
    }
    res.status(403).json({ error: 'owner_only', message: 'A thread key cannot sign in. Ask the owner.' });
  };
}

/** True when a WebSocket upgrade carries a key. Every such upgrade is refused (spec 6.4). */
export function refuseKeyUpgrade(req: Pick<IncomingMessage, 'headers'>): boolean {
  return bearerKey(headerOf(req as Pick<Request, 'headers'>, 'authorization')) !== null;
}

/** GET /api/whoami: any principal. */
export const whoamiHandler: RequestHandler = (req, res) => {
  const p = principalOf(req);
  if (p.kind === 'thread') {
    const c = scopeOf(req).caller(p.terminalId);
    return void res.json({
      kind: 'thread', terminalId: p.terminalId,
      sessionId: c?.sessionId ?? null, role: c?.role ?? null, depth: c?.depth ?? null,
      spawnedBy: c?.spawnedBy ?? null, roleRun: c?.roleRun ?? false, overseer: c?.overseer ?? false,
    });
  }
  if (p.kind === 'chat') return void res.json({ kind: 'chat', startedBy: p.startedBy });
  if (p.kind === 'shell') return void res.json({ kind: 'shell', terminalId: p.terminalId });
  if (p.kind === 'plugin') return void res.json({ kind: 'plugin', pluginId: p.pluginId, permissions: pluginFactsOf(p.pluginId)?.permissions ?? [] });
  // The owner's signed-in device (design 5.2): the iPhone app checks that the answer names its own device.
  if (p.kind === 'owner' && p.deviceId) return void res.json({ kind: 'owner', deviceId: p.deviceId });
  res.json({ kind: p.kind });
};

/** GET /api/access/no-credential-stats: not for key principals. */
export function noCredentialStatsHandler(stats: NoCredentialStats): RequestHandler {
  return (req, res) => {
    const p = principalOf(req);
    if (p.kind === 'thread' || p.kind === 'chat' || p.kind === 'shell' || p.kind === 'plugin') {
      return void res.status(403).json({ error: 'owner_only', message: 'Only the owner can read these counts.' });
    }
    res.json(stats.snapshot());
  };
}
