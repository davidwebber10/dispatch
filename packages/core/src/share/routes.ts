// The share routes (spec "Daemon REST API"). All owner only (`ownerOnlyStrict`): a thread key or a
// credential-free program never reaches them. Mounted at /api by server-routes.ts.
import type { NextFunction, Request, Response, Router } from 'express';
import { keyRoute, ownerOnlyStrict, policyRouter, type Rule } from '../auth/route-policy.js';
import { ownerOnlyStrictRead } from '../auth/owner-read-proof.js';
import { ShareInputError } from './config.js';
import { ShareError, type ShareService } from './service.js';
import type { ShareMode } from './protocol.js';
import { principalOf } from '../auth/request-principal.js';

type Handler = (req: Request, res: Response) => unknown;

/** Answers a ShareError / ShareInputError with its status; anything else goes to the JSON error handler. */
function handle(fn: Handler) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    Promise.resolve()
      .then(() => fn(req, res))
      .catch((err: unknown) => {
        if (err instanceof ShareError) return void res.status(err.status).json({ error: err.code, message: err.message });
        if (err instanceof ShareInputError) return void res.status(400).json({ error: 'bad_request', message: err.message });
        next(err);
      });
  };
}

/** The `:mode` path part: 'view' or 'interact'; anything else is 400. */
function modeParam(req: Request): ShareMode {
  const m = String(req.params.mode);
  if (m !== 'view' && m !== 'interact') throw new ShareError(400, 'bad_mode', 'mode must be "view" or "interact".');
  return m;
}

/** Share tabs (Fable review, item 3): a thread key publishes to its OWN thread's tab only. */
export const ownThreadRule: Rule = (req, ctx) => (ctx.principal.kind === 'thread' && ctx.principal.terminalId === String(req.params.terminalId)
  ? { ok: true }
  : { ok: false, status: 403, error: 'out_of_scope', message: 'A thread publishes to its own share tab only.' });

export function createShareRouter(share: ShareService): Router {
  const r = policyRouter();

  // Share tabs (2026-12-02): what the Share dialog can turn on for a thread, with the Inbox count and Files' reason.
  r.get('/terminals/:terminalId/share/tabs', ownerOnlyStrict, handle((req, res) => res.json({ tabs: share.availableTabs(String(req.params.terminalId)) })));
  // A plugin tab's cards for one thread: the owner, or that thread's own key (the plugin grants threads:publish-share).
  // Never a plugin key, a role run, a Chat or a shell key (no rule: owner only).
  r.put('/plugins/:id/share/:tab/:terminalId', keyRoute({ thread: ownThreadRule }), handle((req, res) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (!Array.isArray(body.cards)) return res.status(400).json({ error: 'bad_body', message: 'Send { "cards": [...] }.' });
    let byThread = false;
    try { byThread = principalOf(req).kind === 'thread'; } catch { byThread = false; }
    res.json(share.publishTab(String(req.params.id), String(req.params.tab), String(req.params.terminalId), body.cards, byThread));
  }));

  r.get('/settings/share-server', ownerOnlyStrict, handle((_req, res) => res.json(share.settings())));
  r.put('/settings/share-server', ownerOnlyStrict, handle((req, res) => {
    const b = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    res.json(share.updateSettings({
      ...(b.url !== undefined ? { url: b.url as string | null } : {}),
      ...(b.secret !== undefined ? { secret: b.secret as string | null } : {}),
      ...(b.defaults !== undefined ? { defaults: b.defaults as never } : {}),
    }));
  }));
  r.post('/settings/share-server/test', ownerOnlyStrict, handle(async (_req, res) => res.json(await share.testServer())));

  r.get('/shares', ownerOnlyStrict, handle((_req, res) => res.json({ shares: share.list() })));
  r.post('/shares/:id/prompts/:pid/approve', ownerOnlyStrict, handle((req, res) => {
    // `{ rev, text?, image? }`: the revision of the text the owner saw (required: 400 without it, 409 when the viewer
    // changed it since), the owner's optional edit (cleaned like a viewer prompt; empty or too long is 400), and
    // `image: false` to remove the viewer's image (it is never swapped).
    if (!share.approve(String(req.params.id), String(req.params.pid), req.body)) return res.status(404).json({ error: 'no_such_prompt' });
    res.json({ ok: true });
  }));
  // The canonical bytes of a viewer's image that waits (the owner's card shows exactly what the thread gets).
  // A GET: an <img> on a plain-http tailnet page sends no Origin and no Sec-Fetch-Site, so the read proof also takes a same-origin Referer.
  r.get('/shares/:id/prompts/:pid/image', ownerOnlyStrictRead, handle((req, res) => {
    const img = share.promptImage(String(req.params.id), String(req.params.pid));
    if (!img) return res.status(404).json({ error: 'no_such_image' });
    res.setHeader('Content-Type', img.mediaType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('Content-Disposition', 'inline; filename="viewer-image"');
    res.send(img.data);
  }));
  r.post('/shares/:id/prompts/:pid/decline', ownerOnlyStrict, handle((req, res) => {
    if (!share.decline(String(req.params.id), String(req.params.pid))) return res.status(404).json({ error: 'no_such_prompt' });
    res.json({ ok: true });
  }));

  // A thread has at most one live share per mode: a view link and an interact link (owner decision 2026-12-01).
  r.get('/terminals/:terminalId/share', ownerOnlyStrict, handle((req, res) => res.json(share.forTerminal(String(req.params.terminalId)))));
  r.post('/terminals/:terminalId/share', ownerOnlyStrict, handle(async (req, res) => res.json({ share: await share.create(String(req.params.terminalId), req.body) })));
  // The owner stops a shared viewer's running turn: every tool is denied until the owner's next turn.
  r.post('/terminals/:terminalId/share/stop-turn', ownerOnlyStrict, handle((req, res) => {
    if (!share.stopTurn(String(req.params.terminalId))) return res.status(404).json({ error: 'no_viewer_turn' });
    res.json({ ok: true });
  }));
  r.patch('/terminals/:terminalId/share/:mode', ownerOnlyStrict, handle(async (req, res) => {
    res.json({ share: await share.patch(String(req.params.terminalId), modeParam(req), req.body) });
  }));
  r.delete('/terminals/:terminalId/share/:mode', ownerOnlyStrict, handle(async (req, res) => {
    await share.stop(String(req.params.terminalId), modeParam(req));
    res.json({ ok: true });
  }));

  return r;
}
