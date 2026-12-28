import type { Router } from 'express';
import { keyRoute, policyRouter } from '../auth/route-policy.js';
import { eventsRule } from '../auth/key-rules.js';
import type { StatusService } from '../status/service.js';

/**
 * The share tool gate (share/service.ts hookEvent): a deny JSON for a Claude PreToolUse in a viewer turn,
 * else null. `gateOnly`: the PreToolUse command hook (`?gate=1`, share/gate-hook.ts), which is not a
 * status event.
 */
export type HookGate = (terminalId: string, payload: unknown, gateOnly: boolean) => Promise<object | null> | object | null;

/** The hooks that ask the daemon something other than the share gate. */
export interface HookQuestions {
  /**
   * `?policy=1`: Dispatch's own rules for a Pretty thread in auto mode (providers/types.ts PolicyHook). The reason of a
   * deny, null for no objection. `undefined`: no such running thread, which the caller answers with an error.
   */
  policy(terminalId: string, toolName: string, input: unknown): string | null | undefined;
  /** `?approve=1`: hold an automation run's permission request (sessions/held-approvals.ts). Null: not a run. */
  approve(terminalId: string, payload: { tool_name?: unknown; tool_input?: unknown }): { output: Promise<object | null>; drop: () => void } | null;
}

/** Receives provider lifecycle events: POST /api/events/:provider/:terminalId (claude|codex|grok). */
export function createEventsRouter(status: StatusService, gate?: HookGate, questions?: HookQuestions): Router {
  const router = policyRouter();
  router.post('/:provider/:terminalId', keyRoute({ thread: eventsRule, roleRun: eventsRule }), async (req, res) => {
    const { terminalId } = req.params;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as { tool_name?: unknown; tool_input?: unknown };
    if (req.query.policy === '1') {
      // FAIL CLOSED: the command hook reads any answer but 204 as a deny. (The HTTP form of the hook, on a thread
      // with no policy of its own, lets the tool go to the CLI's own check on an error.)
      let deny: string | null | undefined;
      try { deny = req.params.provider === 'claude' ? questions?.policy(terminalId, typeof body.tool_name === 'string' ? body.tool_name : '', body.tool_input) : undefined; } catch { deny = undefined; }
      if (deny === undefined) return void res.status(500).json({ error: 'policy_failed' });
      if (deny === null) return void res.status(204).end();
      return void res.status(200).json({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: hookReason(deny) } });
    }
    if (req.query.approve === '1') {
      const held = req.params.provider === 'claude' ? questions?.approve(terminalId, body) : null;
      if (!held) return void res.status(204).end();
      res.on('close', () => { if (!res.writableEnded) held.drop(); });
      const out = await held.output;
      if (res.destroyed) return;
      return void (out ? res.status(200).json(out) : res.status(204).end());
    }
    const gateOnly = req.query.gate === '1';
    if (!gateOnly) { try { status.ingest(req.params.provider, terminalId, req.body ?? {}); } catch { /* never fail the hook */ } }
    // Claude Code reads a 2xx JSON body as the hook's output: the deny of a tool outside a share's allowlist.
    let out: object | null = null;
    if (gate && req.params.provider === 'claude') {
      try { out = await gate(terminalId, req.body ?? {}, gateOnly); } catch (err) {
        // FAIL CLOSED (security review 2026-12-01): an error is never an allow. The command hook reads any
        // answer but 204 as a deny; the status hook's 500 is a non-blocking error that the command hook covers.
        console.warn('[share] the tool gate failed:', err instanceof Error ? err.message : err);
        return void res.status(500).json({ error: 'gate_failed' });
      }
    }
    if (out) return void res.status(200).json(out);
    res.status(204).end();
  });
  return router;
}

/** A deny reason the command hook can carry: it reads the reason up to the first quote, so none may be inside. */
function hookReason(text: string): string { return text.replace(/["\\]/g, "'").replace(/\s+/g, ' '); }
