/**
 * `/api/push/apns` (design 6.1, the Contract of the 4.22.0 plan): the APNs key of the iPhone app.
 *
 * GET answers the key's ids, never the key. GET, PUT and DELETE are owner-strict (D16, security review S8):
 * a key gets 403, and a call with no credential passes only with an `Origin` header or `Sec-Fetch-Site:
 * same-origin` (SEC-05: a drift check, not a lock; a process on this computer that sets the header passes).
 * No answer, log line or error holds the key.
 */
import type { Request, Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import { principalOf } from '../auth/request-principal.js';
import { ApnsKeyError, type ApnsKeyStore } from '../push/apns-key.js';
import type { ApnsEnvironment } from '../push/apns.js';
import { deviceLabelFromUserAgent } from '../push/label.js';
import type { PushService } from '../push/service.js';

const TOKEN_RE = /^[0-9a-f]{64,200}$/i;

/** An APNs device token: hex, 64 to 200 characters, an even length. Lower case, or null. Never echoed. */
export function normalizeApnsToken(raw: unknown): string | null {
  if (typeof raw !== 'string' || !TOKEN_RE.test(raw) || raw.length % 2 !== 0) return null;
  return raw.toLowerCase();
}

/**
 * The signed-in device of the request: only an owner that the device cookie admitted. A bearer token, the
 * old shared cookie, a tailnet or local admission with no credential, and a key give null.
 */
export function cookieDeviceOf(req: Request): string | null {
  try {
    const p = principalOf(req);
    return p.kind === 'owner' && p.via === 'cookie' && p.deviceId ? p.deviceId : null;
  } catch {
    return null;
  }
}

export function createApnsRouter(deps: { keys: ApnsKeyStore; push: PushService; deviceOf?: (req: Request) => string | null }): Router {
  const { keys, push } = deps;
  const deviceOf = deps.deviceOf ?? cookieDeviceOf;
  const router = policyRouter();
  // Owner-strict as PUT and DELETE (security review S8): a key gets 403, and a local call with no credential must look like the web page.
  router.get('/', ownerOnlyStrict, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(keys.info());
  });
  router.put('/', ownerOnlyStrict, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(keys.set(req.body));
    } catch (err) {
      if (err instanceof ApnsKeyError) return void res.status(400).json({ error: 'bad_apns_key', message: err.message });
      throw err;
    }
  });
  router.delete('/', ownerOnlyStrict, (_req, res) => {
    keys.clear();
    res.status(204).end();
  });

  // The device routes. The device id is the cookie's, never a value in the body: one signed-in device holds
  // at most one token, and a revoke of that device removes it (daemon/build.ts, the onRevoke wire).
  router.post('/devices', (req, res) => {
    const deviceId = deviceOf(req);
    if (!deviceId) return void res.status(403).json({ error: 'device_required' });
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    const token = normalizeApnsToken(body.token);
    if (!token) return void res.status(400).json({ error: 'bad_token' });
    const environment = body.environment;
    if (environment !== 'sandbox' && environment !== 'production') return void res.status(400).json({ error: 'bad_environment' });
    push.registerApnsDevice(deviceId, token, environment as ApnsEnvironment, deviceLabelFromUserAgent(req.headers['user-agent']));
    res.json({ ok: true, deviceId });
  });
  router.delete('/devices', (req, res) => {
    const deviceId = deviceOf(req);
    if (!deviceId) return void res.status(403).json({ error: 'device_required' });
    push.removeApnsDevice(deviceId);
    res.status(204).end();
  });

  // Settings > Notifications > "Send a test": every APNs device, presence ignored. The answer names a failed
  // device by its id and Apple's reason, never by its token.
  router.post('/test', ownerOnlyStrict, (_req, res, next) => {
    push.sendApnsTest().then((r) => {
      if (!r) return void res.status(409).json({ error: 'apns_not_configured' });
      res.json(r);
    }).catch(next);
  });
  return router;
}
