import { IMAGE_ID_RE, IMAGE_LIMITS, PROTOCOL_VERSION, SHARE_ID_RE } from './protocol';
import { safeEqual } from './crypto';
import type { Env } from './env';
import { configProblem, isHosted } from './hosted';
import { hostedApi } from './hosted-routes';

export { ShareRoom } from './room';
export { Budget } from './budget';

const SECURITY_HEADERS: Record<string, string> = {
  'x-robots-tag': 'noindex, nofollow',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
};

function withHeaders(res: Response, extra: Record<string, string> = SECURITY_HEADERS): Response {
  if (res.status === 101) return res; // WebSocket upgrade: headers are immutable and irrelevant
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(extra)) out.headers.set(k, v);
  return out;
}

const isLocal = (host: string) => host === 'localhost' || host.startsWith('127.') || host === '[::1]';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function isOwner(req: Request, env: Env): Promise<boolean> {
  if (!env.OWNER_SECRET || env.OWNER_SECRET.length < 32) return false; // an unset secret never matches
  const h = req.headers.get('authorization') ?? '';
  if (!h.startsWith('Bearer ')) return false;
  return safeEqual(h.slice(7), env.OWNER_SECRET);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.protocol === 'http:' && !isLocal(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    // The hosted relay refuses to start with a wrong config (both HOSTED and OWNER_SECRET, or no RELAY_KEY).
    const problem = configProblem(env);
    if (problem) { console.error('[lookwith]', problem); return withHeaders(json({ error: 'misconfigured' }, 500)); }
    const parts = url.pathname.split('/').filter(Boolean);
    const ip = req.headers.get('cf-connecting-ip') ?? 'local';

    if (parts[0] !== 'api') {
      const res = await env.ASSETS.fetch(req);
      if (parts[0] === 'assets') {
        // A build file is either there (hashed name: cache it for good) or missing — never the HTML page,
        // which a browser would keep and then fail to run as a script during a deploy rollout.
        if ((res.headers.get('content-type') ?? '').startsWith('text/html')) {
          return withHeaders(new Response('Not found', { status: 404, headers: { 'cache-control': 'no-store' } }));
        }
        return withHeaders(res, { ...SECURITY_HEADERS, 'cache-control': 'public, max-age=31536000, immutable' });
      }
      return withHeaders(res, { ...SECURITY_HEADERS, 'cache-control': 'no-cache' });
    }

    // lookwith.me for everybody: installs, the budget meter and quotas (hosted-routes.ts).
    if (isHosted(env)) return withHeaders(await hostedApi(req, env, url, parts, ip), { ...SECURITY_HEADERS, 'cache-control': 'no-store' });

    if (url.pathname === '/api/health') {
      return withHeaders(json({ ok: true, version: env.VERSION ?? 'dev', protocol: PROTOCOL_VERSION }));
    }

    // Owner check: does the secret match? (Dispatch's Settings → Sharing → Test connection.)
    if (url.pathname === '/api/owner' && req.method === 'GET') {
      return withHeaders(await isOwner(req, env) ? json({ ok: true }) : json({ error: 'unauthorized' }, 401));
    }

    // /api/shares/:id[/op]
    // /api/shares/:id/images/:imageId is the owner's one five-part path (the bytes of a viewer's image).
    const ownerImage = parts[3] === 'images' && parts.length === 5 && IMAGE_ID_RE.test(parts[4] ?? '');
    if (parts[1] === 'shares' && parts[2] && SHARE_ID_RE.test(parts[2]) && (parts.length <= 4 || ownerImage)) {
      const op = parts[3] ?? '';
      const ownerOps = op === '' || op === 'host' || ownerImage;
      const owner = await isOwner(req, env);
      if (ownerOps && !owner) return withHeaders(json({ error: 'unauthorized' }, 401));
      if (!owner) {
        // Per-IP limits before any Durable Object work (cost and brute-force guard).
        if (env.API_LIMIT && !(await env.API_LIMIT.limit({ key: ip })).success) return withHeaders(json({ error: 'rate_limited' }, 429));
        if (op === 'join' && env.JOIN_LIMIT && !(await env.JOIN_LIMIT.limit({ key: ip })).success) {
          return withHeaders(json({ error: 'rate_limited' }, 429));
        }
      }
      // Viewer browser calls must come from our own page (CSRF guard for join/ws).
      if (!owner && (op === 'join' || op === 'ws')) {
        const origin = req.headers.get('origin');
        if (origin && origin !== url.origin) return withHeaders(json({ error: 'bad_origin' }, 403));
      }
      // A viewer's image upload (Fable review M1): an equal Origin is required (not only checked when sent), and a
      // Content-Length within the cap, before any Durable Object work. The room counts the bytes again as it reads.
      if (!owner && op === 'images') {
        if (req.method !== 'POST' || parts.length !== 4) return withHeaders(json({ error: 'not_found' }, 404));
        if (req.headers.get('origin') !== url.origin) return withHeaders(json({ error: 'bad_origin' }, 403));
        const len = req.headers.get('content-length');
        if (len === null || !/^\d{1,9}$/.test(len)) return withHeaders(json({ error: 'length_required' }, 411));
        if (Number(len) > IMAGE_LIMITS.uploadMaxBytes) return withHeaders(json({ error: 'too_large' }, 413));
      }
      const headers = new Headers(req.headers);
      headers.delete('x-lw-owner');
      headers.delete('x-lw-install'); // only the hosted Worker sets it
      headers.set('x-lw-ip', ip); // the room never trusts a client-sent value: this one always overwrites it
      headers.set('x-lw-id', parts[2]);
      if (owner) headers.set('x-lw-owner', '1');
      const stub = env.ROOM.get(env.ROOM.idFromName(parts[2]));
      const res = await stub.fetch(new Request(req, { headers }));
      return withHeaders(res, { ...SECURITY_HEADERS, 'cache-control': 'no-store' });
    }

    return withHeaders(json({ error: 'not_found' }, 404));
  },
} satisfies ExportedHandler<Env>;
