/**
 * The APNs sender (design 6.1): one HTTP/2 POST to Apple for each notification, with an ES256 provider token.
 * Pure: no database and no settings. It uses only `node:http2` and `node:crypto`.
 *
 * `send` never rejects, and no result, log line or error holds the key or the device token: a result carries
 * Apple's status and reason, or one of the reasons this module makes (`timeout`, `unreachable`, `bad_key`,
 * `unknown`).
 */
import crypto from 'node:crypto';
import http2 from 'node:http2';

export type ApnsEnvironment = 'sandbox' | 'production';
export interface ApnsKey { keyId: string; teamId: string; bundleId: string; key: string }
export interface ApnsMessage { token: string; environment: ApnsEnvironment; payload: string; collapseId?: string }
export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string };
export type ApnsSend = (key: ApnsKey, msg: ApnsMessage) => Promise<ApnsResult>;

export const APNS_HOSTS: Record<ApnsEnvironment, string> = {
  production: 'api.push.apple.com',
  sandbox: 'api.sandbox.push.apple.com',
};

/** Apple refuses a provider token older than one hour and asks for a new one at most each 20 minutes. */
export const PROVIDER_TOKEN_MAX_AGE_MS = 50 * 60_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const COLLAPSE_ID_MAX_BYTES = 64;

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/**
 * The provider token: a JWT with `{alg: 'ES256', kid}` and `{iss: teamId, iat}`, signed with the .p8 key.
 * The signature is in the raw r||s form (IEEE P1363); the default DER form makes a JWT that Apple refuses.
 * Throws when the key cannot sign.
 */
export function providerToken(key: ApnsKey, nowMs: number): string {
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: key.keyId }));
  const claims = b64url(JSON.stringify({ iss: key.teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${head}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key: key.key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(sig)}`;
}

/** Apple takes an `apns-collapse-id` of at most 64 bytes. A longer tag becomes its SHA-256 in hex (64 characters). */
export function collapseIdOf(tag: string): string {
  if (Buffer.byteLength(tag, 'utf8') <= COLLAPSE_ID_MAX_BYTES) return tag;
  return crypto.createHash('sha256').update(tag, 'utf8').digest('hex');
}

/**
 * `DISPATCH_APNS_ORIGIN`, a test seam (D13): only `http://127.0.0.1:<port>` or `http://localhost:<port>`.
 * Any other value gives null, so the daemon cannot be pointed at a host that is not this computer.
 */
export function apnsOriginFromEnv(value: string | undefined): string | null {
  if (!value) return null;
  const m = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(value.trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return `http://${m[1]}:${port}`;
}

type Outcome = ApnsResult | { ok: false; status: 0; reason: 'stale_session' };

/** A result that says the connection, not Apple, failed: worth one more try on a new connection when it was a reused one. */
const isConnectionFailure = (r: Outcome): r is { ok: false; status: 0; reason: string } =>
  !r.ok && r.status === 0 && (r.reason === 'timeout' || r.reason === 'unreachable' || r.reason === 'stale_session');

export function createApnsSender(opts: { origin?: (env: ApnsEnvironment) => string; now?: () => number; timeoutMs?: number } = {}): { send: ApnsSend; close(): void } {
  const originOf = opts.origin ?? ((env: ApnsEnvironment) => `https://${APNS_HOSTS[env]}`);
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sessions = new Map<string, http2.ClientHttp2Session>();
  const tokens = new Map<string, { token: string; issuedAt: number }>();

  const cacheKey = (key: ApnsKey) => `${key.keyId}\n${key.teamId}\n${crypto.createHash('sha256').update(key.key).digest('hex')}`;

  /** The cached provider token, or a new one when it is 50 minutes old or `fresh` is set. Null when the key cannot sign. */
  function tokenFor(key: ApnsKey, fresh: boolean): string | null {
    const id = cacheKey(key);
    const t = now();
    const hit = tokens.get(id);
    if (!fresh && hit && t - hit.issuedAt <= PROVIDER_TOKEN_MAX_AGE_MS && t >= hit.issuedAt) return hit.token;
    try {
      const token = providerToken(key, t);
      tokens.set(id, { token, issuedAt: t });
      return token;
    } catch {
      tokens.delete(id);
      return null;
    }
  }

  function drop(origin: string, s: http2.ClientHttp2Session): void {
    if (sessions.get(origin) === s) sessions.delete(origin);
  }

  /** Drop a session and end it, so no later send waits on a connection whose packets vanish. */
  function kill(origin: string, s: http2.ClientHttp2Session | undefined): void {
    if (!s) return;
    drop(origin, s);
    try { s.destroy(); } catch { /* already gone */ }
  }

  /** The cached session for the origin, or a new one. `reused` says whether it was in the cache. */
  function sessionFor(origin: string): { s: http2.ClientHttp2Session; reused: boolean } {
    const have = sessions.get(origin);
    if (have && !have.closed && !have.destroyed) return { s: have, reused: true };
    const s = http2.connect(origin);
    s.unref();
    s.on('error', () => drop(origin, s));
    s.on('close', () => drop(origin, s));
    s.on('goaway', () => drop(origin, s));
    sessions.set(origin, s);
    return { s, reused: false };
  }

  /**
   * One POST. A timeout destroys the session (its packets may vanish for hours: the Mac slept, a router dropped
   * the flow), so the next send connects again. `reused` says whether the POST went on a cached session.
   */
  function post(origin: string, key: ApnsKey, token: string, msg: ApnsMessage): Promise<{ r: Outcome; reused: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      let s: http2.ClientHttp2Session | undefined;
      let reused = false;
      let req: http2.ClientHttp2Stream;
      const finish = (r: Outcome) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ r, reused }); };
      const timer = setTimeout(() => {
        finish({ ok: false, status: 0, reason: 'timeout' });
        try { req?.close(http2.constants.NGHTTP2_CANCEL); } catch { /* already gone */ }
        kill(origin, s);
      }, timeoutMs);
      try {
        ({ s, reused } = sessionFor(origin));
        const headers: http2.OutgoingHttpHeaders = {
          ':method': 'POST',
          ':path': `/3/device/${msg.token}`,
          authorization: `bearer ${token}`,
          'apns-topic': key.bundleId,
          'apns-push-type': 'alert',
          'apns-priority': '10',
          'content-type': 'application/json',
        };
        if (msg.collapseId) headers['apns-collapse-id'] = msg.collapseId;
        req = s.request(headers);
      } catch {
        // The cached session closed between the check and the request (a GOAWAY on its way).
        if (s) drop(origin, s);
        finish({ ok: false, status: 0, reason: 'stale_session' });
        return;
      }
      let status = 0;
      const chunks: Buffer[] = [];
      req.on('response', (h) => { status = Number(h[':status']) || 0; });
      req.on('data', (c: Buffer) => { if (chunks.length < 64) chunks.push(c); });
      req.on('end', () => {
        if (status === 200) return finish({ ok: true });
        let reason = 'unknown';
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (j && typeof j.reason === 'string' && /^[A-Za-z0-9_ .-]{1,100}$/.test(j.reason)) reason = j.reason;
        } catch { /* keep unknown */ }
        finish({ ok: false, status, reason });
      });
      req.on('error', () => { if (s) drop(origin, s); finish({ ok: false, status: 0, reason: 'unreachable' }); });
      req.on('close', () => { if (!settled) { if (s) drop(origin, s); finish({ ok: false, status: 0, reason: 'unreachable' }); } });
      req.end(msg.payload);
    });
  }

  async function sendOnce(key: ApnsKey, msg: ApnsMessage, fresh: boolean): Promise<ApnsResult> {
    const token = tokenFor(key, fresh);
    if (!token) return { ok: false, status: 0, reason: 'bad_key' };
    const origin = originOf(msg.environment);
    const first = await post(origin, key, token, msg);
    let r = first.r;
    // The connection failed on a session that sat in the cache: it may have died while idle. Try exactly one
    // time more; that try is on a new session (the failure dropped the old one), and it does not try again.
    if (isConnectionFailure(r) && (first.reused || r.reason === 'stale_session')) r = (await post(origin, key, token, msg)).r;
    if (!r.ok && r.reason === 'stale_session') return { ok: false, status: 0, reason: 'unreachable' };
    return r;
  }

  const send: ApnsSend = async (key, msg) => {
    try {
      const r = await sendOnce(key, msg, false);
      if (!r.ok && r.status === 403 && r.reason === 'ExpiredProviderToken') return await sendOnce(key, msg, true);
      return r;
    } catch {
      return { ok: false, status: 0, reason: 'unknown' };
    }
  };

  return {
    send,
    close() {
      for (const s of sessions.values()) { try { s.close(); } catch { /* already closed */ } }
      sessions.clear();
    },
  };
}
