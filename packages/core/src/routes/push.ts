import type { Request, Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import { PushLimitError, type PushService } from '../push/service.js';
import { deviceLabelFromUserAgent } from '../push/label.js';
import { isAllowedPushEndpoint } from '../push/endpoints.js';
import { cookieDeviceOf } from './push-apns.js';

export function createPushRouter(push: PushService, deps: { deviceOf?: (req: Request) => string | null } = {}): Router {
  const deviceOf = deps.deviceOf ?? cookieDeviceOf;
  const router = policyRouter();
  router.get('/key', (_req, res) => res.json({ publicKey: push.getPublicKey() }));
  router.post('/subscribe', (req, res) => {
    const { deviceId, subscription } = req.body ?? {};
    if (typeof deviceId !== 'string' || !subscription?.endpoint || !subscription?.keys?.p256dh || !subscription?.keys?.auth) {
      return res.status(400).json({ error: 'deviceId and a full subscription are required' });
    }
    if (!isAllowedPushEndpoint(subscription.endpoint)) {
      return res.status(400).json({ error: 'That push address is not from a supported push service.' });
    }
    try {
      push.subscribe(deviceId, subscription, deviceLabelFromUserAgent(req.headers['user-agent']));
    } catch (err) {
      if (err instanceof PushLimitError) return res.status(429).json({ error: err.message });
      throw err;
    }
    res.json({ ok: true });
  });
  // Settings > Notifications: the stored subscriptions and a per-device revoke. Owner only (the policyRouter default), so a
  // thread key gets 403. The list shows the push service host, never the push address or keys.
  router.get('/subscriptions', (_req, res) => res.json({ subscriptions: push.listSubscriptions() }));
  router.delete('/subscriptions/:deviceId', (req, res) => {
    if (!push.revoke(req.params.deviceId)) return res.status(404).json({ error: 'That push subscription was not found.' });
    res.json({ ok: true });
  });
  router.post('/unsubscribe', (req, res) => {
    if (typeof req.body?.deviceId !== 'string') return res.status(400).json({ error: 'deviceId required' });
    push.unsubscribe(req.body.deviceId);
    res.json({ ok: true });
  });
  // Owner-strict (review B5): a report of Chat in the foreground silences the Chat notification on every device.
  // Who passes (route-policy.ts `ownerOnlyStrict`): the owner's credential (a device cookie, the access token);
  // a caller with no credential that the gate admitted (on this computer, or the owner's tailnet) only when it
  // sends an `Origin` header or `Sec-Fetch-Site: same-origin`. That is a drift check, not a lock (SEC-05): a
  // process on this computer that sets the header by hand passes, as the web page does. Any key gets 403.
  router.post('/presence', ownerOnlyStrict, (req, res) => {
    const { deviceId, foreground, activeTerminalId, view } = req.body ?? {};
    if (typeof deviceId !== 'string' || typeof foreground !== 'boolean') return res.status(400).json({ error: 'deviceId + foreground required' });
    if (activeTerminalId !== undefined && activeTerminalId !== null && typeof activeTerminalId !== 'string') {
      return res.status(400).json({ error: 'activeTerminalId must be a string or null' });
    }
    // 4.22.0: `view: 'chat'` while Chat is on the screen (design 6.3). No view, or null: not Chat.
    if (view !== undefined && view !== null && view !== 'chat') return res.status(400).json({ error: "view must be 'chat'" });
    // Security review S8: a signed-in device (a device cookie) reports for itself. A body id that differs is
    // ignored, except as the Web Push subscription of that browser (its own id in localStorage), so its thread
    // bells stay quiet while it views the thread. A caller with no device cookie keeps the id of its body.
    const own = deviceOf(req);
    const id = own ?? deviceId;
    const webPushId = own && deviceId !== own && push.hasWebPushDevice(deviceId) ? deviceId : null;
    push.setPresence(id, foreground, activeTerminalId ?? null, view === 'chat' ? 'chat' : null, webPushId);
    res.json({ ok: true });
  });
  return router;
}
