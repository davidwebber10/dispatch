import type { Router } from 'express';
import { keyRoute, policyRouter } from '../auth/route-policy.js';
import { eventsRule } from '../auth/key-rules.js';
import type { StatusService } from '../status/service.js';

/** Receives provider lifecycle events: POST /api/events/:provider/:terminalId (claude|codex|grok). */
/**
 * The share tool gate (share/service.ts hookEvent): a deny JSON for a Claude PreToolUse in a viewer turn,
 * else null. `gateOnly`: a Pretty thread's own PreToolUse hook (`?gate=1`), which is not a status event.
 */
export type HookGate = (terminalId: string, payload: unknown, gateOnly: boolean) => object | null;

export function createEventsRouter(status: StatusService, gate?: HookGate): Router {
  const router = policyRouter();
  router.post('/:provider/:terminalId', keyRoute({ thread: eventsRule, roleRun: eventsRule }), (req, res) => {
    const gateOnly = req.query.gate === '1';
    if (!gateOnly) { try { status.ingest(req.params.provider, req.params.terminalId, req.body ?? {}); } catch { /* never fail the hook */ } }
    // Claude Code reads a 2xx JSON body as the hook's output: the deny of a tool outside a share's allowlist.
    let out: object | null = null;
    if (gate && req.params.provider === 'claude') { try { out = gate(req.params.terminalId, req.body ?? {}, gateOnly); } catch { out = null; } }
    if (out) return void res.status(200).json(out);
    res.status(204).end();
  });
  return router;
}
