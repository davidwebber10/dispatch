import type { Router } from 'express';
import { keyRoute, policyRouter, requireOwnerProof } from '../auth/route-policy.js';
import { selfRule } from '../auth/key-rules.js';
import type { ThreadNotifier } from '../push/thread-notify.js';

/**
 * POST /api/terminals/:terminalId/notify, body `{text}`: the `notify` thread tool (4.22.0, design 6.2 rule 3).
 * A thread key (a role run's too, D11) may notify for its own thread only. `requireOwnerProof`: a local
 * process with no credential and no sign of the web page cannot send text to the owner's phone.
 * Answers `200 {ok: true}`, or the refusal's status with `{error, message}`.
 */
export function createNotifyRouter(notifier: ThreadNotifier): Router {
  const router = policyRouter();
  router.post('/terminals/:terminalId/notify', keyRoute({ thread: selfRule, roleRun: selfRule }), requireOwnerProof, (req, res) => {
    const r = notifier.notify(req.params.terminalId, req.body?.text);
    if (r.ok) { res.json({ ok: true }); return; }
    res.status(r.status).json({ error: r.error, message: r.message });
  });
  return router;
}
