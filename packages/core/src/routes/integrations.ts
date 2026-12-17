import type { Request, Response, Router } from 'express';
import { keyRoute, policyRouter, ownerOnlyStrict, looksLikeBrowser } from '../auth/route-policy.js';
import { ownerOnlyStrictRead, sameOriginReferer } from '../auth/owner-read-proof.js';
import { allowRule } from '../auth/key-rules.js';
import { creatorOf } from '../auth/creator.js';
import { principalOf } from '../auth/request-principal.js';
import { maskIntegration, type IntegrationsService, type AddIntegrationInput, type IntegrationsExport } from '../integrations/service.js';
import { MAX_BATCH, type SharedIntegrations } from '../integrations/shared-proxy.js';
import type { IntegrationHealth } from '../integrations/health.js';
import type { LiveIntegrations, LiveReport } from '../integrations/live-servers.js';
import { isLoopbackAddress } from '../files/reveal.js';
import { randomUUID } from 'node:crypto';
import { questionTimeoutMs } from '../structured/elicitation.js';
import type { Rule } from '../auth/route-policy.js';

/**
 * A request made on this machine to this daemon directly: a loopback peer, no header a proxy adds
 * (a tunnel or `tailscale serve` on this machine also connects from loopback), and a loopback Host.
 */
export function directLoopback(req: Request): boolean {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
  const h = req.headers;
  if (['x-forwarded-for', 'forwarded', 'cf-connecting-ip', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-server', 'via', 'tailscale-user-login', 'tailscale-funnel-request', 'cf-access-jwt-assertion'].some((n) => h[n] !== undefined)) return false;
  const host = String(h.host ?? '').toLowerCase().replace(/:\d+$/, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

/** The MCP route of a shared integration answers only a direct request on this machine. */
const onLoopback: Rule = (req) => (directLoopback(req as Request)
  ? { ok: true }
  : { ok: false, status: 403, error: 'out_of_scope', message: 'The integration route answers only on this machine.' });

/**
 * `health`: every row's status and the check (integrations/health.ts). `live`: what a new or
 * turned-on integration does for the threads that already run (integrations/live-servers.ts).
 */
export function createIntegrationsRouter(integrations: IntegrationsService, shared: SharedIntegrations | null = null,
  extra: { health?: IntegrationHealth | null; live?: LiveIntegrations | null } = {}): Router {
  const router = policyRouter();
  const health = extra.health ?? null;
  const statusOf = (r: any) => (health ? health.status(r) : shared?.status(r) ?? null);
  const withStatus = <T extends { id: string; type: string }>(rows: T[]) => ((health || shared)
    ? rows.map((r) => { const st = statusOf(r); return st ? { ...r, status: st } : r; })
    : rows);
  /** The row as it is now (a check may have marked it OAuth), with its status. */
  const fresh = (id: string) => { const r = integrations.getById(id); return r ? withStatus([r])[0] : null; };
  /** Start a check and let it run on its own: the page asks for the result with POST /:id/check. */
  const kick = (id: string) => { const r = integrations.getById(id); if (r && health) void health.check(r).catch(() => null); };
  /** A new or turned-on row reaches the threads that run now, or they are named for a restart. */
  const reachLive = async (name: string): Promise<LiveReport | null> => {
    if (!extra.live) return null;
    try { return await extra.live.added([name]); } catch { return null; }
  };

  // A thread key may list (so it can tell "I may add one" from "I may not look"), but never reads a secret value:
  // every header and env value is masked, and a `${NAME}` reference is shown as it is. The owner and a
  // credential-free local caller (the browser UI before a token exists) see everything. /export stays owner only.
  // A local program with no credential that does not look like the web page also gets the masked list
  // (engineering program, Wave 1 integration): before this, any program on the machine read every value here.
  router.get('/', keyRoute({ thread: allowRule }), (req, res) => {
    let masked = false;
    try {
      const p = principalOf(req);
      if (['thread', 'chat', 'shell'].includes(p.kind)) masked = true;
      else if (p.kind === 'none' && p.via !== 'test' && !looksLikeBrowser(req.headers) && !sameOriginReferer(req.headers)) masked = true;
    } catch { /* no principal: a bare test app */ }
    const all = integrations.list();
    // The status (sign-in, last start) is for the owner's card; a masked caller does not get it (it names log paths).
    res.json({ integrations: masked ? all.map(maskIntegration) : withStatus(all) });
  });

  // SEC-20: a thread with its own key may create this (never blocked); the route records the thread as the creator.
  // Only `thread` has a rule, so a role run, a shell and Chat stay owner only and a scheduled run cannot add the next schedule.
  router.post('/', keyRoute({ thread: allowRule }), async (req, res) => {
    const err = integrations.validateInput(req.body);
    if (err) return res.status(400).json({ error: err });
    let row;
    try {
      row = integrations.add(req.body as AddIntegrationInput, creatorOf(req));
    } catch (e: any) {
      const msg = String(e?.message ?? 'add failed');
      return res.status(/exists/.test(msg) ? 409 : 502).json({ error: /exists/.test(msg) ? msg : 'Could not add the integration.' });
    }
    // Checked at once, with no thread involved: a server that needs a sign-in shows Sign in now.
    kick(row.id);
    // A thread that added a row gets the row as before: the status and the other threads are the owner's page.
    let ownerPage = true;
    try { ownerPage = !['thread', 'chat', 'shell', 'roleRun'].includes(principalOf(req).kind); } catch { /* a bare test app */ }
    const live = row.enabled ? await reachLive(row.name) : null;
    if (!ownerPage) return res.json(row);
    res.json({ ...(fresh(row.id) ?? row), ...(live ? { live } : {}) });
  });

  // `enabled` (boolean) and/or `auth` (a remote row's sign-in settings, null to clear them).
  router.patch('/:id', ownerOnlyStrict, async (req, res) => {
    const hasEnabled = typeof req.body?.enabled === 'boolean';
    const hasAuth = !!req.body && typeof req.body === 'object' && 'auth' in req.body;
    if (!hasEnabled && !hasAuth) return res.status(400).json({ error: 'enabled (boolean) or auth required' });
    if (!integrations.getById(req.params.id)) return res.status(404).json({ error: 'not found' });
    let updated;
    try {
      if (hasAuth) updated = integrations.updateAuth(req.params.id, req.body.auth);
      if (hasEnabled) updated = integrations.setEnabled(req.params.id, req.body.enabled);
    } catch (e: any) {
      return res.status(400).json({ error: String(e?.message ?? 'invalid sign-in settings') });
    }
    if (!updated) return res.status(404).json({ error: 'not found' });
    shared?.sync(); // a changed or turned-off row's shared copy stops; the next use starts it with the new settings
    let live: LiveReport | null = null;
    if (updated.enabled) {
      kick(updated.id); // turned on, or new sign-in settings: what the card says comes from a check, not from a thread
      if (hasEnabled && req.body.enabled === true) live = await reachLive(updated.name);
    }
    res.json({ ...(fresh(updated.id) ?? updated), ...(live ? { live } : {}) });
  });

  router.delete('/:id', ownerOnlyStrict, (req, res) => {
    try { const out = integrations.remove(req.params.id); shared?.sync(); health?.forget(req.params.id); res.json(out); }
    catch { res.status(500).json({ error: 'Could not remove the integration.' }); }
  });

  // The Sign in button: runs mcp-remote once with a browser on this computer (shared-proxy.ts signIn).
  router.post('/:id/sign-in', ownerOnlyStrict, (req, res) => {
    const row = integrations.getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (row.type !== 'remote' || !row.url) return res.status(400).json({ error: 'Only a remote integration signs in.' });
    if (!shared) return res.status(503).json({ error: 'Sign in needs the built Dispatch daemon (it is not available under a development run).' });
    if (!row.enabled) return res.status(409).json({ error: 'Turn the integration on first.' });
    res.json({ status: shared.signIn(row) });
  });

  // ── The MCP route of a shared integration (shared-proxy.ts) ───────────────────────────────────
  // A thread (or Chat, or Talk's tool runner) on this machine with its own key. The owner and a
  // caller with no key get 403: the route exists for threads.
  const mcpRules = { thread: onLoopback, roleRun: onLoopback, chat: onLoopback, summarizer: onLoopback };
  const callerOk = (req: Request, res: Response): boolean => {
    try {
      const p = principalOf(req);
      // A thread or role run, and any Chat key (a turn, a report turn that may resume a full turn after a
      // usage limit, Talk's runner). Which servers a process gets is its tools file; this route is not a
      // boundary inside one OS user, whose processes can read mcp-remote's token files anyway.
      const kindOk = p.kind === 'thread' || p.kind === 'chat';
      if (kindOk && directLoopback(req)) return true;
    } catch { /* below */ }
    res.status(403).json({ error: 'thread_only', message: 'Only a thread on this machine calls the integration route.' });
    return false;
  };
  const rowFor = (req: Request, res: Response) => {
    const row = shared?.rowNamed(String(req.params.name ?? '')) ?? null;
    if (!row) res.status(404).json({ error: 'unknown_integration', message: 'No such integration is on.' });
    return row;
  };
  // Questions passed on to an older caller (shared-proxy relayQuestions), waiting for its answer: by the request id
  // Dispatch gave the question. Only the caller (key) that got a question may answer it.
  const asked = new Map<string, { key: string; done: (answer: Record<string, unknown> | null) => void }>();
  router.post('/mcp/:name', keyRoute(mcpRules), async (req: Request, res: Response) => {
    if (!callerOk(req, res)) return;
    const row = rowFor(req, res);
    if (!row || !shared) return;
    const body = req.body;
    // Who asked, for the shared copy's log: the thread id (its first 8 characters) or the chat key.
    let caller = 'unknown';
    let key: string | undefined;
    try {
      const p = principalOf(req);
      caller = p.kind === 'thread' ? `thread ${p.terminalId.slice(0, 8)}` : p.kind;
      key = 'handle' in p && typeof p.handle === 'string' ? p.handle : undefined;
    } catch { /* stays unknown */ }
    // The caller's answer to a question Dispatch passed on: a JSON-RPC response, not a request.
    if (body && typeof body === 'object' && !Array.isArray(body) && body.method === undefined && typeof body.id === 'string' && ('result' in body || 'error' in body)) {
      const q = asked.get(body.id);
      if (!q || !key || q.key !== key) return void res.status(202).end();
      asked.delete(body.id);
      q.done(body.result && typeof body.result === 'object' ? body.result : { action: 'cancel' });
      return void res.status(202).end();
    }
    const ids = (Array.isArray(body) ? body : [body]).map((m) => (m && typeof m === 'object' ? m.id : undefined)).filter((x) => x !== undefined && x !== null).slice(0, 8);
    // A caller that hangs up before its answer: the answer has nowhere to go. Say so in the log.
    res.on('close', () => { if (!res.writableFinished && ids.length) shared.noteClosed(row, caller, ids); });
    if (Array.isArray(body)) {
      if (body.length > MAX_BATCH) return void res.status(400).json({ error: 'batch_too_large', message: `At most ${MAX_BATCH} messages in one batch.` });
      const out = (await Promise.all(body.map((m) => shared.handle(row, m, caller)))).filter((x) => x !== null);
      return void (out.length ? res.json(out) : res.status(202).end());
    }
    // A question for an older caller goes on this call's own event stream (MCP 2025-06-18), so the answer is
    // sent as an event too once the stream is open.
    let stream = false;
    const mine = new Set<string>();
    res.on('close', () => { for (const id of mine) { const q = asked.get(id); asked.delete(id); q?.done(null); } });
    const ask = (params: Record<string, unknown>) => new Promise<Record<string, unknown> | null>((resolve) => {
      if (res.writableEnded || res.destroyed || !key) return resolve(null);
      if (!stream) {
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.flushHeaders();
        stream = true;
      }
      const id = `dispatch-question-${randomUUID()}`;
      // Nobody answers: no, as on every card. The thread's own card ends at the same time.
      const timer = setTimeout(() => { if (asked.delete(id)) { mine.delete(id); resolve({ action: 'decline' }); } }, questionTimeoutMs() + 5_000);
      timer.unref?.();
      mine.add(id);
      asked.set(id, { key, done: (a) => { clearTimeout(timer); mine.delete(id); resolve(a); } });
      res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, method: 'elicitation/create', params })}\n\n`);
    });
    const one = await shared.handle(row, body, caller, { ...(key ? { key } : {}), ...(body && typeof body === 'object' && body.method === 'tools/call' ? { ask } : {}) });
    if (stream) {
      if (one !== null && !res.writableEnded) res.write(`event: message\ndata: ${JSON.stringify(one)}\n\n`);
      return void res.end();
    }
    if (one === null) return void res.status(202).end();
    res.json(one);
  });
  // Server-to-client: `notifications/tools/list_changed` when the row's tools change (it connected, signed in, or lost its sign-in).
  const streams = new Map<string, Set<Response>>();
  const LIST_CHANGED = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}\n\n`;
  shared?.onListChanged((name) => { for (const r of streams.get(name) ?? []) { try { r.write(LIST_CHANGED); } catch { /* removed on close */ } } });
  const noStream = (_req: Request, res: Response) => { res.setHeader('Allow', 'POST, GET'); res.status(405).json({ error: 'method_not_allowed', message: 'POST, or GET with Accept: text/event-stream.' }); };
  router.get('/mcp/:name', keyRoute(mcpRules), (req: Request, res: Response) => {
    if (!/text\/event-stream/i.test(String(req.headers.accept ?? ''))) return noStream(req, res);
    if (!callerOk(req, res)) return;
    const row = rowFor(req, res);
    if (!row) return;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    res.write(': open\n\n');
    const set = streams.get(row.name) ?? new Set<Response>();
    set.add(res);
    streams.set(row.name, set);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* closed */ } }, 25_000);
    ping.unref?.();
    req.on('close', () => { clearInterval(ping); set.delete(res); if (set.size === 0) streams.delete(row.name); });
  });
  router.delete('/mcp/:name', keyRoute(mcpRules), noStream);

  // The check of one row (Retry, Check now, and the add sheet's result step): waits for the answer.
  // After the MCP routes, so `/mcp/check` stays the MCP route of a row named "check".
  router.post('/:id/check', ownerOnlyStrict, async (req, res) => {
    const row = integrations.getById(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (!health) return res.status(503).json({ error: 'The check needs the built Dispatch daemon.' });
    try { await health.check(row, { retry: req.body?.retry === true }); } catch { /* the status says what went wrong */ }
    res.json(fresh(row.id));
  });

  // The check of every row that is on, when Settings > Integrations opens. At most about 25 s: a row
  // still starting then answers "Connecting…" and the page follows it.
  router.post('/check', ownerOnlyStrict, async (_req, res) => {
    if (health) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        health.checkAll(integrations.list()),
        new Promise<void>((r) => { timer = setTimeout(r, 25_000); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    res.json({ integrations: withStatus(integrations.list()) });
  });

  // The export carries every header and env value unmasked. Strict: a local call with no credential must look like the web page (W1-B).
  router.get('/export', ownerOnlyStrictRead, (_req, res) => res.json(integrations.export()));

  router.post('/import', ownerOnlyStrict, (req, res) => {
    if (!Array.isArray(req.body?.integrations)) return res.status(400).json({ error: 'Invalid import document.' });
    try {
      res.json(integrations.import(req.body as IntegrationsExport, creatorOf(req)));
    } catch {
      res.status(400).json({ error: 'Invalid import document.' });
    }
  });

  return router;
}
