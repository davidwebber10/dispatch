import type { Router } from 'express';
import { keyRoute, policyRouter } from '../auth/route-policy.js';
import { allowRule } from '../auth/key-rules.js';
import type Database from 'better-sqlite3';
import { readHarnessSettings, updateHarnessSettings, opencodeKeySecretName, opencodeModels, withHostedDefaults } from '../settings/harness-settings.js';
import { readOverseerWorkers, updateOverseerWorkers } from '../settings/overseer-workers.js';
import { loadCatalog, searchCatalog } from '../settings/openrouter-catalog.js';
import { clientMessage } from '../http/client-message.js';
import { codexMenuPayload } from '../providers/codex-models.js';

/** The narrow secrets surface this router needs (SecretsService satisfies it). */
export interface SecretsLike {
  getSecret(name: string): Promise<string | null>;
}

export interface HarnessSettingsRouterOptions {
  /** Test seam for the OpenRouter catalog fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * GET  /api/settings/harnesses — the per-harness settings, plus `opencodeKey`: which secret
 *      name is in effect and whether it currently RESOLVES in Doppler (`present`). The key's
 *      VALUE never crosses this wire — presence is a boolean, per the transcription pattern.
 *      Also `opencodeModels`: the EFFECTIVE picker list (the user's, else the curated
 *      defaults), so the web never has to know the defaults.
 *      Also `codexModels`: the Codex models the installed CLI offers (its model cache, else the
 *      built-in list), and `codexDefaultModel`: the model its config runs for "Default", or null.
 * PUT  /api/settings/harnesses — field-wise merge per harness (null clears a field). Fires
 *      `onChanged` so the server wiring re-resolves the opencode spawn env immediately —
 *      renaming the secret takes effect on the very next spawn, no restart.
 * GET  /api/settings/harnesses/opencode/catalog?q= — search OpenRouter's public catalog for
 *      the "add a model" box. 502 when OpenRouter is unreachable, so the UI can say so
 *      rather than show an empty result.
 */
export function createHarnessSettingsRouter(db: Database.Database, secrets?: SecretsLike, onChanged?: () => void, opts: HarnessSettingsRouterOptions = {}): Router {
  const router = policyRouter();

  const keyStatus = async () => {
    const secret = opencodeKeySecretName(db);
    let present = false;
    try { present = !!secrets && !!(await secrets.getSecret(secret)); } catch { /* not connected → absent */ }
    return { secret, present };
  };

  const payload = async () => ({ settings: withHostedDefaults(readHarnessSettings(db)), opencodeKey: await keyStatus(), opencodeModels: opencodeModels(db), ...codexMenuPayload(), overseerWorkers: readOverseerWorkers(db) });

  router.get('/', async (_req, res) => {
    res.json(await payload());
  });

  router.put('/', async (req, res) => {
    updateHarnessSettings(db, req.body);
    onChanged?.();
    res.json(await payload());
  });

  router.get('/opencode/catalog', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    try {
      const entries = await loadCatalog(opts.fetchImpl);
      res.json(searchCatalog(entries, q));
    } catch (err) {
      res.status(502).json({ error: `Could not reach the OpenRouter catalog: ${clientMessage(err)}` });
    }
  });

  // The Control Plane worker matrix (per-agent-type harness/model). Plumbing only —
  // no picker UI edits this yet; spawn-time resolution reads it (overseer/worker-matrix).
  // Owner only, except a Chat key, which may set it (not the summarizer). Thread, shell and plugin keys stay refused.
  router.put('/overseer-workers', keyRoute({ chat: allowRule }), (req, res) => {
    res.json(updateOverseerWorkers(db, req.body));
  });

  return router;
}
