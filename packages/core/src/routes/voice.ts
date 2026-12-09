import type { Router } from 'express';
import { policyRouter, ownerOnlyStrict } from '../auth/route-policy.js';
import { VoiceError, type VoiceService } from '../voice/service.js';

/**
 * Chat voice mode (2026-11-28). Every route is owner only: a thread key, a plugin key or Chat's own
 * key cannot open a voice session, read its state or change its settings. The routes that start,
 * steer or end a session are owner-strict, like `/api/endless/send`.
 *
 *   GET  /api/voice/status                  key set or not, settings, the open session, usage
 *   PUT  /api/voice/settings                { provider?, model?, secretName? }   (the NAME of a secret, never a value)
 *   POST /api/voice/session                 { sdp, target } -> 201 { id, sdp (the answer), provider, model, target }
 *                                           target: { kind: 'chat', project } | { kind: 'thread', id }; `project` alone means Chat (4.17.0)
 *   POST /api/voice/session/:id/target      { target } -> { ok, target }: the same call moves to another target (4.18.0)
 *   POST /api/voice/session/:id/ping        the browser's heartbeat
 *   POST /api/voice/session/:id/interrupt   stop the voice mid-sentence
 *   POST /api/voice/session/:id/end         end the session (also sent as a beacon when the page closes)
 *
 * The browser sends its SDP offer and gets the SDP answer. It never gets the key or a token.
 */
export function createVoiceRouter(svc: VoiceService): Router {
  const router = policyRouter();
  const fail = (res: any, err: unknown) => {
    if (err instanceof VoiceError) { res.status(err.status).json({ error: err.message, code: err.code, ...(err.extra ?? {}) }); return; }
    console.error('[voice] request failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  };

  router.get('/status', async (_req, res) => {
    try { res.json(await svc.status()); } catch (err) { fail(res, err); }
  });

  router.put('/settings', ownerOnlyStrict, async (req, res) => {
    try { res.json({ settings: await svc.updateSettings(req.body ?? {}) }); } catch (err) { fail(res, err); }
  });

  // 4.18.0: the voices of a provider (its API, or a curated list), and a short WAV preview of one.
  router.get('/voices', async (req, res) => {
    try { res.json(await svc.voices(req.query.provider)); } catch (err) { fail(res, err); }
  });

  router.post('/preview', ownerOnlyStrict, async (req, res) => {
    try {
      const wav = await svc.preview(req.body?.provider, req.body?.voice);
      res.status(200).type('audio/wav').set('Cache-Control', 'no-store').send(wav);
    } catch (err) { fail(res, err); }
  });

  router.post('/session', ownerOnlyStrict, async (req, res) => {
    try { res.status(201).json(await svc.start({ sdp: req.body?.sdp, project: req.body?.project ?? null, target: req.body?.target, transport: req.body?.transport })); } catch (err) { fail(res, err); }
  });

  router.post('/session/:id/target', ownerOnlyStrict, (req, res) => {
    try { res.json(svc.retarget(req.params.id, req.body?.target)); } catch (err) { fail(res, err); }
  });

  router.post('/session/:id/ping', ownerOnlyStrict, (req, res) => {
    try { res.json(svc.ping(req.params.id)); } catch (err) { fail(res, err); }
  });

  router.post('/session/:id/interrupt', ownerOnlyStrict, (req, res) => {
    try { res.json(svc.interrupt(req.params.id)); } catch (err) { fail(res, err); }
  });

  router.post('/session/:id/end', ownerOnlyStrict, async (req, res) => {
    try { res.json(await svc.end(req.params.id)); } catch (err) { fail(res, err); }
  });

  return router;
}
