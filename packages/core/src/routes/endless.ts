import path from 'node:path';
import type { Router } from 'express';
import { keyRoute, policyRouter, ownerOnlyStrict } from '../auth/route-policy.js';
import { allowRule, chatArmRule } from '../auth/key-rules.js';
import { LedgerError } from '../overseer/ledger-service.js';
import { EndlessService, UserError, CLIENT_ID_RE } from '../endless/service.js';
import { DocTimeoutError } from '../docs/service.js';
import { setFileHeaders } from '../http/active-content.js';
import { isSignedOutProvider } from '../endless/signed-out.js';
import { ThreadRefError } from '../endless/thread-read.js';

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const int = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Number(v);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Endless Chat HTTP surface (spec 2026-10-13, section 2). Live events ride the events socket. */
export function createEndlessRouter(svc: EndlessService): Router {
  const router = policyRouter();
  const readKey = keyRoute({ chat: allowRule, summarizer: allowRule });
  router.use((_req, res, next) => {
    if (svc.available) next();
    else res.status(503).json({ error: 'Chat is unavailable' });
  });
  // An unexpected error: the detail goes to the daemon log; the client gets a fixed message (no path, no stack).
  const serverError = (res: any, err: unknown) => {
    console.error('[endless] request failed:', err);
    res.status(500).json({ error: 'Internal server error' });
  };
  const fail = (res: any, err: unknown) => {
    if (err instanceof UserError) res.status(400).json({ error: err.message });
    else serverError(res, err);
  };

  router.get('/messages', (req, res) => {
    const project = str(req.query.project);
    const limit = int(req.query.limit, 50, 1, 200);
    if (req.query.around !== undefined) { res.json(svc.around(int(req.query.around, 0, 0, Number.MAX_SAFE_INTEGER), limit, project)); return; }
    // The newer page of a window (4.22.0, capability `chat-after-page`): the rows after `after`, oldest first.
    if (req.query.after !== undefined) { res.json(svc.after({ after: int(req.query.after, 0, 0, Number.MAX_SAFE_INTEGER), limit, project })); return; }
    const before = req.query.before !== undefined ? int(req.query.before, 0, 0, Number.MAX_SAFE_INTEGER) : undefined;
    res.json(svc.page({ before, limit, project }));
  });

  router.post('/send', ownerOnlyStrict, (req, res) => {
    const { text, project, images, files, clientId, purpose } = req.body ?? {};
    // 4.22.0: an optional clientId (the iPhone app). A Retry with the same id inside 10 minutes starts no turn.
    if (clientId !== undefined && (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId))) {
      res.status(400).json({ error: 'clientId must be 1 to 64 characters: letters, digits, _ or -' });
      return;
    }
    // An optional purpose: 'memory' is a question from the Memory view. Its turn's usage has the surface `memory`.
    if (purpose !== undefined && purpose !== 'memory') {
      res.status(400).json({ error: "purpose must be 'memory' when it is given" });
      return;
    }
    try {
      const r = svc.send({
        text: typeof text === 'string' ? text : '', project: str(project), images: Array.isArray(images) ? images : [], files: Array.isArray(files) ? files : [],
        ...(typeof clientId === 'string' ? { clientId } : {}),
        ...(purpose === 'memory' ? { purpose } : {}),
      });
      if (r === 'duplicate') res.status(200).json({ ok: true, duplicate: true });
      else res.status(202).json({ ok: true });   // D4: the first send stays 202
    } catch (err) { fail(res, err); }
  });

  router.post('/retry', (_req, res) => {
    if (svc.retry()) res.status(202).json({ ok: true });
    else res.status(409).json({ error: 'a turn is running, or there is no message to retry' });
  });

  router.post('/stop', (_req, res) => {
    if (svc.stopTurn()) res.status(202).json({ ok: true });
    else res.status(409).json({ error: 'no turn is running' });
  });

  router.get('/state', (_req, res) => { res.json(svc.state()); });

  // An MCP server's question open in Chat's turn (structured/elicitation.ts): the person's answer on its card.
  // { requestId, decision: 'allow' | 'deny', always?, content? }. 404: the question is gone, or a form's values do not fit.
  router.post('/question', ownerOnlyStrict, (req, res) => {
    const { requestId, decision, always, content } = req.body ?? {};
    if (typeof requestId !== 'string' || !requestId || (decision !== 'allow' && decision !== 'deny')) return void res.status(400).json({ error: "send a requestId and a decision ('allow' or 'deny')" });
    if (always !== undefined && (typeof always !== 'boolean' || decision !== 'allow')) return void res.status(400).json({ error: "always must be a boolean, with decision 'allow'" });
    if (content !== undefined && (content === null || typeof content !== 'object' || Array.isArray(content))) return void res.status(400).json({ error: 'content must be an object' });
    const ok = svc.answerQuestion(requestId, decision === 'allow'
      ? { behavior: 'allow', ...(always ? { always: true } : {}), ...(content !== undefined ? { content } : {}) }
      : { behavior: 'deny', message: 'Denied' });
    if (!ok) return void res.status(404).json({ error: 'no such question, or the answer does not fit it' });
    res.status(204).end();
  });

  // Chat's sign-in pill (endless/signed-out.ts). `signed-in`: a sign-in flow of the page finished for that
  // account (the CLI login and Codex have no daemon hook of their own). `dismiss`: the X, until the next failure.
  const signedOutBody = (req: any, res: any): { provider: 'claude' | 'codex'; accountId: string } | null => {
    const { provider, accountId } = req.body ?? {};
    if (!isSignedOutProvider(provider) || typeof accountId !== 'string' || !accountId) {
      res.status(400).json({ error: 'send a provider (claude or codex) and an accountId' });
      return null;
    }
    return { provider, accountId };
  };
  router.post('/signed-out/signed-in', ownerOnlyStrict, (req, res) => {
    const b = signedOutBody(req, res);
    if (!b) return;
    svc.signedOut.signedIn(b.provider, b.accountId);
    res.json({ signedOut: svc.signedOut.list() });
  });
  router.post('/signed-out/dismiss', ownerOnlyStrict, (req, res) => {
    const b = signedOutBody(req, res);
    if (!b) return;
    svc.signedOut.dismiss(b.provider, b.accountId);
    res.json({ signedOut: svc.signedOut.list() });
  });

  router.get('/search', (req, res) => {
    res.json({ results: svc.search(String(req.query.q ?? ''), str(req.query.project), int(req.query.limit, 50, 1, 200)) });
  });

  router.get('/view', (_req, res) => { res.json(svc.viewLines()); });
  router.get('/projects', (_req, res) => { res.json(svc.projects()); });
  // Read only: a spec or plan doc under a registered project folder (main, a worktree or an unmerged branch).
  // `worktree` names a worktree by its path in the project (`.worktrees/x`); a bare name that one worktree has works too.
  router.get('/doc', async (req, res) => {
    try {
      const r = await svc.docs.doc(String(req.query.project ?? ''), String(req.query.path ?? ''), str(req.query.branch), str(req.query.worktree));
      if (!r) { res.status(400).json({ error: 'unknown project' }); return; }
      if (r.kind === 'doc') res.json(r.doc);
      else if (r.kind === 'refused') res.status(403).json({ reason: r.reason });
      else if (r.kind === 'too_large') res.status(413).json({ error: 'This doc is too large to open here.', path: r.path, size: r.size });
      else res.status(404).json({ looked: r.looked });
    } catch (err) {
      if (err instanceof DocTimeoutError) res.status(503).json({ error: err.message });
      else serverError(res, err);
    }
  });
  // Read only: the in-progress docs of a project, and their totals for the projects the pane shows.
  router.get('/docs', async (req, res) => {
    try {
      const r = await svc.docs.list(String(req.query.project ?? ''));
      if (!r) { res.status(400).json({ error: 'unknown project' }); return; }
      res.json(r);
    } catch (err) { fail(res, err); }
  });
  router.get('/docs/counts', async (req, res) => {
    try {
      const ids = String(req.query.projects ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      res.json({ counts: await svc.docs.counts(ids) });
    } catch (err) { fail(res, err); }
  });
  // With no query: every thread (the old answer). With any query (memory-mcp sends view=list): a filtered,
  // newest-first list with totals (Chat list_threads, 2026-12-08: the full list was about 101k characters).
  router.get('/threads', readKey, (req, res) => {
    if (!Object.keys(req.query).length) { res.json(svc.threads()); return; }
    const q = (k: string) => (typeof req.query[k] === 'string' ? String(req.query[k]) : undefined);
    try {
      res.json(svc.threadList({
        project: q('project'), status: q('status'), since: q('since'), query: q('query'),
        limit: q('limit') ? Number(q('limit')) : undefined, all: q('all') === '1' || q('all') === 'true',
      }));
    } catch (err) {
      if (err instanceof ThreadRefError) res.status(400).json({ error: err.message });
      else fail(res, err);
    }
  });
  // One thread's newest messages for Chat's read_thread and read_agent. The id may be a unique prefix.
  router.get('/thread', readKey, async (req, res) => {
    try {
      res.json(await svc.readThread(String(req.query.id ?? ''), req.query.tail != null ? Number(req.query.tail) : undefined));
    } catch (err) {
      if (err instanceof ThreadRefError) res.status(/^No thread/.test(err.message) ? 404 : 400).json({ error: err.message });
      else fail(res, err);
    }
  });
  router.get('/project', readKey, (req, res) => {
    try { res.json(svc.project(String(req.query.ref ?? ''))); } catch (err) { fail(res, err); }
  });
  router.post('/arm', keyRoute({ chat: chatArmRule }), (req, res) => {
    try { res.json(svc.arm(String(req.body?.terminalId ?? ''))); } catch (err) { fail(res, err); }
  });
  router.post('/disarm', keyRoute({ chat: chatArmRule }), (req, res) => {
    try { res.json(svc.disarm(String(req.body?.terminalId ?? ''))); } catch (err) { fail(res, err); }
  });

  router.post('/ledger/:action', keyRoute({ chat: allowRule }), (req, res) => {
    try { res.json(svc.ledger(req.params.action, req.body ?? {})); }
    catch (err) {
      if (err instanceof LedgerError) res.status(err.status).json({ error: err.message, ...err.body });
      else fail(res, err);
    }
  });

  router.get('/zoom', readKey, (req, res) => {
    try { res.json(svc.zoom(Number(req.query.id), Number(req.query.n))); } catch (err) { fail(res, err); }
  });

  router.get('/date', readKey, (req, res) => {
    try { res.json({ text: svc.date(Number(req.query.id)) }); } catch (err) { fail(res, err); }
  });

  router.get('/instructions', (_req, res) => { res.json({ text: svc.instructions() }); });
  router.put('/instructions', ownerOnlyStrict, (req, res) => {
    svc.setInstructions(typeof req.body?.text === 'string' ? req.body.text : '');
    res.json({ ok: true });
  });

  // Chat-wide harness, model, effort, account and fast mode. One setting for all of Chat; a change applies from the next turn.
  router.get('/settings', (_req, res) => { res.json(svc.chatSettings()); });
  router.put('/settings', ownerOnlyStrict, (req, res) => {
    const { harness, model, effort, accountId, fast } = req.body ?? {};
    const ok = (v: unknown) => v === undefined || v === null || typeof v === 'string';
    if (!ok(harness) || !ok(model) || !ok(effort) || !ok(accountId)) { res.status(400).json({ error: 'harness, model, effort and accountId must be strings or null' }); return; }
    if (fast !== undefined && typeof fast !== 'boolean') { res.status(400).json({ error: 'fast must be true or false' }); return; }
    try { svc.setChatSettings({ harness, model, effort, accountId, fast }); res.json(svc.chatSettings()); } catch (err) { fail(res, err); }
  });

  router.get('/media/:name', (req, res) => {
    const file = svc.mediaFile(req.params.name);
    if (!file) { res.status(404).end(); return; }
    res.type(path.extname(file) || 'bin'); // the type sendFile would pick, so the headers can match it
    setFileHeaders(res, String(res.getHeader('Content-Type') ?? ''));
    res.sendFile(file);
  });

  return router;
}
