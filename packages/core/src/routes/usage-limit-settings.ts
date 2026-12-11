import type { Router } from 'express';
import { policyRouter } from '../auth/route-policy.js';
import type Database from 'better-sqlite3';
import * as gaugeSettings from '../limits/gauge-settings.js';

/**
 * GET/PUT /api/settings/usage-limits: the warning threshold and the push switch (#127), and the text switch of
 * the notifications (`notificationText`, 4.22.0). PUT takes any of the fields. `warnPercent` must be a number
 * (rounded, then clamped to 50..99); `pushOnWarn`, `notificationText`, `browserChatReplies` and `browserInboxItems`
 * (final review D1: whether Web Push gets Chat replies and Inbox items) and `chatReportAlerts` (whether a Chat reply
 * to a thread report alerts, on every device) a boolean. `onChange` applies the new values live (the gauge recolors every client).
 */
export function createUsageLimitSettingsRouter(db: Database.Database, opts: { onChange?: () => void } = {}): Router {
  const router = policyRouter();
  router.get('/', (_req, res) => { res.json(gaugeSettings.get(db)); });
  router.put('/', (req, res) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const patch: Partial<gaugeSettings.UsageLimitSettings> = {};
    if ('warnPercent' in b) {
      const w = gaugeSettings.sanitizeWarn(b.warnPercent);
      if (w === null) { res.status(400).json({ error: 'warnPercent must be a number' }); return; }
      patch.warnPercent = w;
    }
    if ('pushOnWarn' in b) {
      if (typeof b.pushOnWarn !== 'boolean') { res.status(400).json({ error: 'pushOnWarn must be a boolean' }); return; }
      patch.pushOnWarn = b.pushOnWarn;
    }
    if ('notificationText' in b) {
      if (typeof b.notificationText !== 'boolean') { res.status(400).json({ error: 'notificationText must be a boolean' }); return; }
      patch.notificationText = b.notificationText;
    }
    // Final review D1: the browser kinds of notification (Web Push only). And Chat replies to thread reports (every device).
    for (const f of ['browserChatReplies', 'browserInboxItems', 'chatReportAlerts'] as const) {
      if (!(f in b)) continue;
      if (typeof b[f] !== 'boolean') { res.status(400).json({ error: `${f} must be a boolean` }); return; }
      patch[f] = b[f];
    }
    if (Object.keys(patch).length === 0) { res.status(400).json({ error: 'warnPercent, pushOnWarn, notificationText, browserChatReplies, browserInboxItems or chatReportAlerts is required' }); return; }
    const next = gaugeSettings.set(db, patch);
    try { opts.onChange?.(); } catch (err) { console.warn('[usage-limit] settings change hook failed:', err); }
    res.json(next);
  });
  return router;
}
