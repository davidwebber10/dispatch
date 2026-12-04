// The /api routes of the hosted relay (HOSTED=1). index.ts sends every /api request here when hosted; a
// self-hosted relay never reaches this file. Order in each route (Fable 2, 3, 11): the cheap checks first (the
// token's HMAC, the share id's signature, the per-IP limits), then the Budget, then the room. An unknown share
// id never wakes a Durable Object.
import { IMAGE_ID_RE, IMAGE_LIMITS, PROTOCOL_VERSION, SHARE_ID_RE, type CreateShareBody } from './protocol';
import { safeEqual } from './crypto';
import { budgetStub, withTimeout } from './budget';
import {
  HOSTED_CAPS, cachedHealth, checkPow, installFromRequest, keepHealth, installToken, ipKey, ipTag, keyTag, leadingZeroBits, netKey, powBits, shareIdValid, signedShareId,
} from './hosted';
import type { Env } from './env';

/** The refusals the daemon treats as final (it stops retrying): also in the `x-lw-error` header. */
const FINAL = new Set(['relay_budget', 'install_quota', 'banned']);

function json(body: unknown, status = 200): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  const err = (body as { error?: unknown } | null)?.error;
  if (typeof err === 'string' && FINAL.has(err)) headers['x-lw-error'] = err;
  return new Response(JSON.stringify(body), { status, headers });
}

async function limited(rl: RateLimit | undefined, key: string): Promise<boolean> {
  return !!rl && !(await rl.limit({ key })).success;
}

const SMALL_BODY = 64 * 1024;

/** Read a small JSON body (64 KB at most): a larger Content-Length is refused unread, a stream stops at the cap (Fable low). */
async function smallJson<T>(req: Request): Promise<T | null> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > SMALL_BODY) return null;
  if (!req.body) return null;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SMALL_BODY) { await reader.cancel().catch(() => {}); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(all)) as T; } catch { return null; }
}

export async function hostedApi(req: Request, env: Env, url: URL, parts: string[], ip: string): Promise<Response> {
  const key = env.RELAY_KEY!;
  const rateKey = ipKey(ip);

  if (url.pathname === '/api/health') {
    if (await limited(env.API_LIMIT, rateKey)) return json({ error: 'rate_limited' }, 429);
    let relay = cachedHealth(Date.now(), env) ?? 'unknown';
    if (relay === 'unknown') {
      try { relay = (await withTimeout(budgetStub(env).health())).state; keepHealth(relay, Date.now()); } catch { /* the meter is down: say so */ }
    }
    return json({ ok: true, version: env.VERSION ?? 'dev', protocol: PROTOCOL_VERSION, hosted: true, relay });
  }

  if (url.pathname === '/api/owner' && req.method === 'GET') {
    return (await installFromRequest(req, key)) ? json({ ok: true }) : json({ error: 'unauthorized' }, 401);
  }

  // ---- installs ----
  if (url.pathname === '/api/installs' && req.method === 'POST') {
    // The daemon only (Fable M3): a JSON body (a page cannot send it without a preflight) and no Origin header.
    if (!(req.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return json({ error: 'bad_request' }, 415);
    if (req.headers.has('origin')) return json({ error: 'bad_origin' }, 403);
    if (await limited(env.REGISTER_LIMIT, rateKey) || await limited(env.API_LIMIT, rateKey)) return json({ error: 'rate_limited' }, 429);
    const body = await smallJson<{ ts?: unknown; nonce?: unknown }>(req);
    const pow = await checkPow(body, Date.now(), powBits(env));
    if (!pow.ok) return json({ error: 'bad_pow', bits: powBits(env) }, 400);
    const asn = String((req as Request & { cf?: { asn?: unknown } }).cf?.asn ?? 'unknown');
    let r;
    try {
      r = await withTimeout(budgetStub(env).register(await ipTag(key, ip), pow.key, {
        net: await keyTag(key, 'net', netKey(ip)), asn: await keyTag(key, 'asn', asn), bits: leadingZeroBits(pow.key), ts: (body as { ts: number }).ts,
      }));
    } catch { return json({ error: 'relay_unavailable' }, 503); }
    if (!r.ok) return json({ error: r.error, ...(r.bits ? { bits: r.bits } : {}) }, r.status);
    return json({ installId: r.installId, token: await installToken(key, r.installId) }, 201);
  }
  if (url.pathname === '/api/installs/me' && req.method === 'DELETE') {
    const installId = await installFromRequest(req, key);
    if (!installId) return json({ error: 'unauthorized' }, 401);
    try { await withTimeout(budgetStub(env).revoke(installId)); } catch { return json({ error: 'relay_unavailable' }, 503); }
    return json({ ok: true });
  }

  // ---- create: the relay picks and signs the id ----
  if (url.pathname === '/api/shares' && req.method === 'POST') {
    const installId = await installFromRequest(req, key);
    if (!installId) return json({ error: 'unauthorized' }, 401);
    if (await limited(env.API_LIMIT, rateKey)) return json({ error: 'rate_limited' }, 429);
    const body = await smallJson<CreateShareBody>(req);
    if (!body || typeof body !== 'object') return json({ error: 'bad_request' }, 400);
    // Protocol 2 only (end-to-end encryption): refused before a live slot is taken.
    if (body.v !== PROTOCOL_VERSION) return new Response(JSON.stringify({ error: 'upgrade_required' }), { status: 426, headers: { 'content-type': 'application/json', 'x-lw-error': 'upgrade_required' } });
    const now = Date.now();
    const max = body.mode === 'interact' ? HOSTED_CAPS.interactMaxMs : HOSTED_CAPS.viewMaxMs;
    if (typeof body.expiresAt !== 'number' || body.expiresAt <= now || body.expiresAt > now + max + 60_000) {
      return json({ error: 'bad_request', message: 'On the free relay a link ends within 24 hours (View only) or 8 hours (Interact).' }, 400);
    }
    const id = await signedShareId(key);
    const budget = budgetStub(env);
    let admit;
    try { admit = await withTimeout(budget.admit(installId, id, body.expiresAt)); } catch { return json({ error: 'relay_budget' }, 503); }
    if (!admit.ok) return json({ error: admit.error }, admit.status);
    const headers = new Headers({ 'content-type': 'application/json', 'x-lw-id': id, 'x-lw-owner': '1', 'x-lw-install': installId });
    const res = await env.ROOM.get(env.ROOM.idFromName(id)).fetch(new Request(`${url.origin}/api/shares/${id}`, {
      method: 'POST', headers, body: JSON.stringify({ ...body, id }),
    }));
    if (res.status !== 201) {
      try { await withTimeout(budget.release(installId, id)); } catch { /* it expires */ }
      return res;
    }
    return json({ ok: true, id, protocol: PROTOCOL_VERSION }, 201);
  }

  // ---- one share: /api/shares/:id[/op], and the owner's /api/shares/:id/images/:imageId (Fable M4) ----
  const ownerImage = parts[3] === 'images' && parts.length === 5 && IMAGE_ID_RE.test(parts[4] ?? '');
  if (parts[1] === 'shares' && parts[2] && (parts.length <= 4 || ownerImage)) {
    const id = parts[2];
    if (!(await shareIdValid(key, id))) return json({ error: 'not_found' }, 404); // no Durable Object wakes
    const op = parts[3] ?? '';
    const ownerOps = op === '' || op === 'host' || ownerImage;
    const headers = new Headers(req.headers);
    for (const h of ['x-lw-owner', 'x-lw-install', 'x-lw-ip', 'x-lw-id']) headers.delete(h);
    headers.set('x-lw-id', id);
    if (ownerOps) {
      const installId = await installFromRequest(req, key);
      if (!installId) return json({ error: 'unauthorized' }, 401);
      if (op === '' && req.method === 'POST') return json({ error: 'not_found' }, 404); // creates go to POST /api/shares
      // Per install, not only per IP (Fable H2): one token from many addresses is still one install.
      if (await limited(env.API_LIMIT, `install:${installId}`)) return json({ error: 'rate_limited' }, 429);
      if (op === 'host') {
        // A final refusal here stops the daemon's retries (relay_budget, install_quota, banned in x-lw-error).
        let check: Awaited<ReturnType<ReturnType<typeof budgetStub>['hostCheck']>> | null = null;
        try { check = await withTimeout(budgetStub(env).hostCheck(installId)); } catch { /* the meter is down: a live share goes on */ }
        if (check && !check.ok) return json({ error: check.error }, check.status);
      }
      headers.set('x-lw-owner', '1');
      headers.set('x-lw-install', installId); // the room checks it against the install that made it
    } else {
      if (await limited(env.API_LIMIT, rateKey)) return json({ error: 'rate_limited' }, 429);
      if (op === 'join' && await limited(env.JOIN_LIMIT, rateKey)) return json({ error: 'rate_limited' }, 429);
      if (op === 'join' || op === 'ws') {
        const origin = req.headers.get('origin');
        if (origin && origin !== url.origin) return json({ error: 'bad_origin' }, 403);
      }
      // A viewer's image upload, as on a self-hosted relay (index.ts, Fable review M1 and M4): POST to the four-part
      // path only, an equal Origin required, a Content-Length within the cap, before any Durable Object work.
      if (op === 'images') {
        if (req.method !== 'POST' || parts.length !== 4) return json({ error: 'not_found' }, 404);
        if (req.headers.get('origin') !== url.origin) return json({ error: 'bad_origin' }, 403);
        const len = req.headers.get('content-length');
        if (len === null || !/^\d{1,9}$/.test(len)) return json({ error: 'length_required' }, 411);
        if (Number(len) > IMAGE_LIMITS.uploadMaxBytes) return json({ error: 'too_large' }, 413);
      }
      headers.set('x-lw-ip', await ipTag(key, ip)); // a keyed hash of the /64, never the address
    }
    return env.ROOM.get(env.ROOM.idFromName(id)).fetch(new Request(req, { headers }));
  }

  // ---- the operator (scripts/operator.mjs): 404 unless OPERATOR_SECRET is set and matches ----
  if (parts[1] === 'operator') {
    const secret = env.OPERATOR_SECRET;
    const h = req.headers.get('authorization') ?? '';
    if (!secret || secret.length < 32 || !h.startsWith('Bearer ') || !(await safeEqual(h.slice(7), secret))) return json({ error: 'not_found' }, 404);
    const budget = budgetStub(env);
    const op = parts[2] ?? '';
    if (op === 'status' && req.method === 'GET') return json(await budget.status());
    const body = await smallJson<{ installId?: unknown; shareId?: unknown; ban?: unknown; day?: unknown }>(req);
    if ((op === 'ban-day' || op === 'unban-day') && req.method === 'POST' && typeof body?.day === 'string') {
      const r = op === 'ban-day' ? await budget.banDay(body.day) : await budget.unbanDay(body.day);
      return r.ok ? json(r) : json({ error: r.error }, r.status);
    }
    const installId = typeof body?.installId === 'string' && body.installId.length <= 64 ? body.installId : null;
    if (op === 'ban' && req.method === 'POST' && installId) return json({ ok: true, ...(await budget.ban(installId)) });
    if (op === 'unban' && req.method === 'POST' && installId) return json(await budget.unban(installId));
    if (op === 'end' && req.method === 'POST' && typeof body?.shareId === 'string' && SHARE_ID_RE.test(body.shareId)) {
      const owner = await env.ROOM.get(env.ROOM.idFromName(body.shareId)).endBy('banned');
      const banned = body.ban === true && owner ? await budget.ban(owner) : null;
      return json({ ok: true, installId: owner, ...(banned ? { banned: true, ended: banned.ended } : {}) });
    }
    return json({ error: 'bad_request' }, 400);
  }

  return json({ error: 'not_found' }, 404);
}
