import type { Router } from 'express';
import { keyRoute, policyRouter, ownerOnlyStrict, requireOwnerProof } from '../auth/route-policy.js';
import { allowRule, isKeyRequest, projectListRule, workerDefaultsRule } from '../auth/key-rules.js';
import { needs } from '../auth/route-policy.js';
import type Database from 'better-sqlite3';
import type { SessionService } from '../sessions/service.js';
import type { EventBroadcaster } from '../ws/events.js';
import { listRecentSessions } from '../sessions/cc-sessions.js';
import { listRecentCodexSessions } from '../sessions/codex-sessions.js';
import { AGENT_CLI, isAgentType } from '../providers/agent-types.js';
import { PERSONA_TYPES, type PersonaType, readOverseerWorkers } from '../settings/overseer-workers.js';
import { resolveWorker } from '../overseer/worker-matrix.js';
import { harnessCapabilities } from '../providers/capabilities.js';
import { detectProvider } from '../setup/detect.js';
import { claudeSignedIn } from '../auth/claude-login-sources.js';
import { clientMessage } from '../http/client-message.js';
import os from 'node:os';
import { PATH_REFUSALS, type PathPolicy } from '../files/path-policy.js';
import { pathPolicyFor } from '../files/path-policy-default.js';
import { expandHome } from '../sessions/project-dir.js';
import { harnessFeatures } from '../providers/catalog.js';

export function createSessionsRouter(sessionService: SessionService, broadcaster: EventBroadcaster | undefined, db: Database.Database, opts: { policy?: PathPolicy; onDeleted?: (sessionId: string) => void } = {}): Router {
  const router = policyRouter();
  const policy = opts.policy ?? pathPolicyFor(db);

  // POST /api/sessions/reorder — reorder sessions (before parameterized routes)
  router.post('/reorder', (req, res) => {
    const { order } = req.body;
    if (!Array.isArray(order)) return res.status(400).json({ error: 'order must be an array' });
    sessionService.reorderSessions(order);
    res.json({ ok: true });
  });

  // POST /api/sessions — create a new session
  router.post('/', (req, res) => {
    try {
      // A project's folder is a folder of the person (files/path-policy.ts): never a system tree; on a hosted
      // box never Dispatch's own folder or an agent program's settings folder. Every file route of the project
      // then works inside it.
      const given = typeof req.body?.workingDir === 'string' ? req.body.workingDir.trim() : '';
      if (given) {
        const dir = expandHome(given);
        const why = policy.problem(dir, { project: os.homedir(), use: 'write' });
        if (why) return res.status(403).json({ error: PATH_REFUSALS[why], code: 'path_refused', reason: why });
      }
      const session = sessionService.create(req.body);
      broadcaster?.broadcast({ type: 'session:created', session });
      const warning = req.body.workingDir?.startsWith('/mnt/')
        ? 'This project lives on the Windows filesystem (/mnt/*): expect slow file I/O and case-insensitive names. Prefer a path inside the Linux filesystem (~/…).'
        : undefined;
      res.status(201).json({ ...session, ...(warning ? { warning } : {}) });
    } catch (err: any) {
      res.status(400).json({ error: clientMessage(err) });
    }
  });

  // GET /api/sessions — list sessions
  router.get('/', keyRoute({ thread: projectListRule, plugin: needs('read:projects') }), (req, res) => {
    const status = req.query.status as string | undefined;
    const sessions = sessionService.list(status);
    // A key (any thread, PK-5) sees only the project list it needs to find other projects and their overseers.
    if (isKeyRequest(req)) {
      return res.json(sessions.map((p) => ({ id: p.id, name: p.name, coordinatorId: sessionService.findCoordinator(p.id)?.id ?? null })));
    }
    res.json(sessions);
  });

  // GET /api/sessions/:id — get a session
  router.get('/:id', (req, res) => {
    const session = sessionService.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(session);
  });

  // GET /api/sessions/:id/cc-recent — recent Claude Code sessions in this project's
  // folder, for the new-thread "resume" picker.
  router.get('/:id/cc-recent', async (req, res) => {
    const session = sessionService.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    try { res.json(await listRecentSessions(session.workingDir)); }
    catch { res.json([]); }
  });

  // GET /api/sessions/:id/codex-recent — recent Codex sessions in this project's
  // folder, for the new-thread "resume" picker.
  router.get('/:id/codex-recent', async (req, res) => {
    const session = sessionService.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    try { res.json(await listRecentCodexSessions(session.workingDir)); }
    catch { res.json([]); }
  });

  // POST /api/sessions/:id/overseer/coordinator — find-or-create this project's
  // Overseer coordinator thread (structured, config.role='coordinator'). Idempotent.
  const ensureCoordinator = (req: import('express').Request, res: import('express').Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const opts: { model?: string; workerHarness?: import('../providers/agent-types.js').AgentType; coordinatorHarness?: import('../providers/agent-types.js').AgentType } = {};
      if (typeof body.model === 'string' && body.model.trim()) opts.model = body.model.trim();
      if (body.workerHarness !== undefined) {
        if (typeof body.workerHarness !== 'string' || !isAgentType(body.workerHarness)) {
          return res.status(400).json({ error: 'workerHarness must be one of the agent harness types' });
        }
        opts.workerHarness = body.workerHarness;
      }
      if (body.coordinatorHarness !== undefined) {
        const coordinatorCapable = typeof body.coordinatorHarness === 'string' && isAgentType(body.coordinatorHarness)
          && harnessCapabilities().find((h) => h.type === body.coordinatorHarness)?.capabilities.coordinator === true;
        if (!coordinatorCapable) {
          return res.status(400).json({ error: 'coordinatorHarness must be an agent harness type with coordinator capability (claude-code or codex)' });
        }
        opts.coordinatorHarness = body.coordinatorHarness as import('../providers/agent-types.js').AgentType;
      }
      const terminal = sessionService.ensureCoordinator(req.params.id, opts);
      broadcaster?.broadcast({ type: 'session:tabs-changed', sessionId: req.params.id });
      res.json({ terminalId: terminal.id });
    } catch (err: any) {
      res.status(err?.message === 'Session not found' ? 404 : 400).json({ error: clientMessage(err) });
    }
  };
  // POST creates and spawns a coordinator when the project has none, so it counts as starting a thread (SEC-05 middle).
  // GET only looks: it answers the live coordinator, or 404, and never creates one.
  router.post('/:id/overseer/coordinator', ownerOnlyStrict, ensureCoordinator);
  router.get('/:id/overseer/coordinator', (req, res) => {
    try {
      const existing = sessionService.findCoordinator(req.params.id);
      if (!existing) return res.status(404).json({ error: 'This project has no coordinator yet. POST to create one.' });
      res.json({ terminalId: existing.id });
    } catch (err: any) {
      res.status(400).json({ error: clientMessage(err) });
    }
  });

  // GET /api/sessions/:id/overseer/worker-defaults?agentType=&harness= — the resolved
  // harness/model a spawned worker of this type would get. `harness`, when present, is the
  // caller's own explicit pick (agency-mcp's spawn_agent/queue_agent `harness` arg) — it is
  // fed through resolveWorker's `explicit` precedence rather than bypassing resolution, so
  // the availability guard below still runs for it. agency-mcp calls this before creating a
  // worker thread.
  router.get('/:id/overseer/worker-defaults', keyRoute({ thread: workerDefaultsRule, chat: allowRule, summarizer: allowRule }), async (req, res) => {
    const agentType = req.query.agentType;
    if (typeof agentType !== 'string' || !(PERSONA_TYPES as readonly string[]).includes(agentType)) {
      return res.status(400).json({ error: `agentType must be one of: ${PERSONA_TYPES.join(', ')}` });
    }
    const harnessParam = req.query.harness;
    let explicitHarness: import('../providers/agent-types.js').AgentType | undefined;
    if (harnessParam !== undefined) {
      if (typeof harnessParam !== 'string' || !isAgentType(harnessParam)) {
        return res.status(400).json({ error: 'harness must be one of the agent harness types' });
      }
      explicitHarness = harnessParam;
    }
    const coordinator = sessionService.findCoordinator(req.params.id);
    const sessionDefault = coordinator?.config?.workerHarness;
    const resolved = resolveWorker({
      agentType: agentType as PersonaType,
      explicit: explicitHarness ? { harness: explicitHarness } : undefined,
      matrix: readOverseerWorkers(db),
      sessionDefault: typeof sessionDefault === 'string' && isAgentType(sessionDefault) ? sessionDefault : undefined,
    });
    const cap = harnessCapabilities().find((h) => h.type === resolved.harness);
    const structurallyAvailable = !!cap && cap.modes.length > 0;
    if (!structurallyAvailable) {
      return res.json({ ...resolved, available: false, reason: `${resolved.harness} structured transport is disabled on this server` });
    }
    // Structured transport is enabled, but that doesn't mean the CLI is actually installed
    // and signed in — spec says "installed/authenticated". An uninstalled binary or a signed-
    // out session would still create a thread that dead-ends the moment it spawns. An
    // INCONCLUSIVE sign-in probe (signedIn === 'unknown') never blocks — only a definitive
    // "signed out" does.
    const status = await detectProvider(AGENT_CLI[resolved.harness]);
    // opencode never carries its own sign-in: Dispatch injects OPENROUTER_API_KEY from
    // Doppler into every opencode child (server.ts's refreshOpencodeKeyEnv), so
    // `opencode auth list` legitimately reports 0 credentials while workers run fine.
    // NewThreadModal exempts opencode from its login gate for the same reason — mirror
    // that here so this route doesn't false-block it.
    // For Claude the question is the account a worker will run on (the default Claude account), not
    // whichever login happens to work (spec 2026-11-23, "One source for the Claude login").
    const signedIn = resolved.harness === 'claude-code' ? await claudeSignedIn().catch(() => 'unknown' as const) : status.signedIn;
    const signedInOk = harnessFeatures(resolved.harness).signIn === 'api-key' || signedIn !== false;
    const available = status.installed && signedInOk;
    let reason: string | undefined;
    if (!status.installed) reason = `${resolved.harness} CLI is not installed on this server`;
    else if (!signedInOk) reason = `${resolved.harness} CLI is not signed in on this server`;
    res.json({ ...resolved, available, ...(reason ? { reason } : {}) });
  });

  // PATCH /api/sessions/:id — update session fields
  router.patch('/:id', (req, res) => {
    const session = sessionService.update(req.params.id, req.body);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    broadcaster?.broadcast({ type: 'session:updated', sessionId: session.id });
    res.json(session);
  });

  // POST /api/sessions/:id/relaunch — re-spawn PTY for an existing session
  // Relaunching a project that has a tab restarts that tab (open, like a tab relaunch). A project with NO tab falls back to
  // spawning a fresh process in the project folder, which is starting a thread, so that case needs the web page or the token (SEC-05 middle).
  router.post('/:id/relaunch', (req, res, next) => {
    let hasTab = true;
    try { hasTab = sessionService.listTerminals(req.params.id).length > 0; } catch { /* unknown project: the handler answers 404 */ }
    if (hasTab) return next();
    requireOwnerProof(req, res, next);
  }, (req, res) => {
    const session = sessionService.relaunch(req.params.id);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    res.json(session);
  });

  // POST /api/sessions/:id/stop — stop a session
  router.post('/:id/stop', (req, res) => {
    sessionService.stop(req.params.id);
    res.status(204).end();
  });

  // DELETE /api/sessions/:id — archive a session
  router.delete('/:id', (req, res) => {
    sessionService.archive(req.params.id);
    // Its threads are deleted with it; what else belongs only to the project goes too (the memory event log).
    try { opts.onDeleted?.(req.params.id); } catch (err) { console.warn(`[sessions] clean-up after deleting ${req.params.id} failed:`, err); }
    broadcaster?.broadcast({ type: 'session:archived', sessionId: req.params.id });
    res.status(204).end();
  });

  return router;
}
