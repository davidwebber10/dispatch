/**
 * `/api/push/apns` (design 6.1, the Contract of the 4.22.0 plan): the APNs key of the iPhone app.
 *
 * GET answers the key's ids, never the key. PUT and DELETE are owner-strict (D16): a local call with no
 * credential must look like the web page. No answer, log line or error holds the key.
 */
import type { Request, Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import { ApnsKeyError, type ApnsKeyStore } from '../push/apns-key.js';
import type { PushService } from '../push/service.js';

export function createApnsRouter(deps: { keys: ApnsKeyStore; push: PushService; deviceOf?: (req: Request) => string | null }): Router {
  const { keys } = deps;
  const router = policyRouter();
  router.get('/', (_req, res) => {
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
  return router;
}
