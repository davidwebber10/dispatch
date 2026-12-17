import type { Router } from 'express';
import { ownerOnlyStrict, policyRouter } from '../auth/route-policy.js';
import { questionRules } from '../structured/question-rules.js';

/**
 * GET /api/settings/server-questions — the "Always allow" rules for MCP servers' questions
 * (structured/question-rules.ts). DELETE /:id removes one: the next question of that tool shows its card again.
 */
export function createServerQuestionsRouter(): Router {
  const router = policyRouter();
  router.get('/', (_req, res) => { res.json({ rules: questionRules()?.list() ?? [] }); });
  router.delete('/:id', ownerOnlyStrict, (req, res) => {
    if (!questionRules()?.remove(req.params.id)) { res.status(404).json({ error: 'no such rule' }); return; }
    res.json({ rules: questionRules()?.list() ?? [] });
  });
  return router;
}
