import type { Request, Response, Router } from 'express';
import { keyRoute, ownerOnlyStrict, policyRouter, type Rule } from '../auth/route-policy.js';
import { MemoryError, isScope, type MemoryScope } from '../db/memory.js';
import { ENTRY_REF, type MemoryService, type ThreadCaller } from '../memory/service.js';
import { isLogProject } from '../memory/event-log.js';
import { clientMessage } from '../http/client-message.js';

/**
 * /api/memory (spec 2026-11-17-memory-design.md, part 6; phase 1 routes).
 *
 *   the person (owner)   every route. Writes from the page are ownerOnlyStrict.
 *   a thread key         GET /pages, /pages/:id, /read, /search, /log/describe, /log/read and POST
 *                        /log/sql, always inside "you" and its own project's scope and log. Read-only.
 *                        The rule takes the caller from the key, never from the body, and puts it in
 *                        res.locals.memoryCaller.
 *
 *   a Chat key           (a turn the owner started; never a turn a thread report started, which the
 *                        rule refuses, and never a compaction or a voice lookup, whose summarizer key
 *                        has no rule here) READS memory across every
 *                        remembered project: GET /search, /read, /log/projects, /log/describe, /log/read
 *                        and POST /log/sql, each naming the project it wants. It writes nothing: no route
 *                        that writes has a Chat rule. The rule puts `memoryReader` in res.locals.
 *
 *   an Ask key           (the Memory tab's Ask process, memory/ask.ts) has the reader's rule on the same read
 *                        routes as Chat's key, and no rule anywhere else.
 *
 * A thread key's successful call of a memory tool route is recorded as a retrieval ("Recently retrieved",
 * GET /retrievals); the person's own calls, Chat's and Ask's are not.
 *
 * Every route has a row in profile/business-routes.ts (refused there: memory waits for the host).
 */

/** A thread key (also a role run) may use the route; its project and harness come from the daemon's records. */
export const memoryThreadRule: Rule = (req, ctx) => {
  if (!ctx.caller) return { ok: false, status: 403, error: 'owner_only', message: 'Only a thread may use memory with a key.' };
  if (req.res) req.res.locals.memoryCaller = { terminalId: ctx.caller.id, sessionId: ctx.caller.sessionId, harness: ctx.caller.type } satisfies ThreadCaller;
  return { ok: true };
};
const threadKey = keyRoute({ thread: memoryThreadRule, roleRun: memoryThreadRule });

/** Chat's key reads memory across projects (spec 5.5). Only the read routes carry this rule. */
export const memoryReaderRule: Rule = (req, ctx) => {
  // Security review 2026-12-10: a turn that a thread report started reads nothing. The report is text a
  // hostile page may have shaped; it must not make Chat collect raw tool output from every project.
  if (ctx.principal.kind === 'chat' && ctx.principal.startedBy === 'report') {
    return { ok: false, status: 403, error: 'owner_only', message: 'A turn that a thread report started cannot read memory.' };
  }
  if (req.res) req.res.locals.memoryReader = true;
  return { ok: true };
};
/** A read route: a thread key (its own project), or Chat's key (any remembered project). */
const readKey = keyRoute({ thread: memoryThreadRule, roleRun: memoryThreadRule, chat: memoryReaderRule, ask: memoryReaderRule });
const readerKey = keyRoute({ chat: memoryReaderRule, ask: memoryReaderRule });
/**
 * Reader mode: Chat's key, or a caller with no key (the person, or Chat's memory server, which runs with
 * no DISPATCH_API and so sends no key) that asks for it with `reader=1`. The reader rules are narrower
 * than the person's (memory must be on; only remembered projects), so asking for them widens nothing. A
 * thread key never gets reader mode: its own-project rule stays.
 */
const isReader = (res: Response): boolean => {
  if (res.locals.memoryReader === true) return true;
  const req = res.req as Request;
  if (res.locals.memoryCaller) return false;
  return req.query?.reader === '1' || req.body?.reader === true;
};

const callerOf = (res: Response): ThreadCaller | null => (res.locals.memoryCaller as ThreadCaller | undefined) ?? null;
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const idOf = (v: unknown): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new MemoryError('bad id', 404);
  return n;
};
const scopeParam = (v: unknown): MemoryScope => {
  if (!isScope(v)) throw new MemoryError('bad scope: "you" or "project:<project id>"');
  return v;
};

export function createMemoryRouter(svc: MemoryService): Router {
  const router = policyRouter();

  const fail = (res: Response, err: unknown) => {
    if (err instanceof MemoryError) { res.status(err.status).json({ error: err.message }); return; }
    console.error('[memory] request failed:', err);
    res.status(500).json({ error: clientMessage(err) });
  };
  /** A thread that is off the record does not use memory (security review 2026-12-10). True when refused. */
  const offRecordRefused = (res: Response): boolean => {
    const c = callerOf(res);
    if (!c || !svc.offRecord(c.terminalId)) return false;
    res.status(403).json({ error: 'This thread is off the record: it does not use memory.' });
    return true;
  };
  const handle = (status: number, run: (req: Request, res: Response) => unknown) => (req: Request, res: Response) => {
    if (offRecordRefused(res)) return;
    try {
      const out = run(req, res);
      res.status(status).json(out ?? { ok: true });
    } catch (err) {
      if (err instanceof MemoryError) { res.status(err.status).json({ error: err.message }); return; }
      console.error('[memory] request failed:', err);
      res.status(500).json({ error: clientMessage(err) });
    }
  };
  /** A thread may touch only You and its own project; the person anything. */
  const guardScope = (res: Response, scope: MemoryScope) => {
    const caller = callerOf(res);
    if (caller) svc.checkThreadScope(caller, scope);
  };
  const threadNeedsMemory = (res: Response) => {
    if (callerOf(res) && !svc.available()) throw new MemoryError('Memory is off.', 403);
  };

  /** A thread key's memory tool call, once it succeeded: a retrieval. The person, Chat and Ask are not recorded. */
  const record = (res: Response, call: Parameters<MemoryService['recordRetrieval']>[1]) => {
    const caller = callerOf(res);
    if (caller && !isReader(res)) svc.recordRetrieval(caller, call);
  };
  const logRef = (h: { project: string; thread: string; threadName: string; ord: number }) => ({ project: h.project, thread: h.thread, threadName: h.threadName, from: h.ord, to: h.ord });

  router.get('/scopes', handle(200, () => ({ scopes: svc.scopes() })));

  router.get('/pages', threadKey, handle(200, (req, res) => {
    threadNeedsMemory(res);
    const scope = scopeParam(req.query.scope);
    guardScope(res, scope);
    return { pages: svc.listPages(scope) };
  }));
  router.get('/pages/:id', threadKey, handle(200, (req, res) => {
    threadNeedsMemory(res);
    const out = svc.page(idOf(req.params.id));
    guardScope(res, out.page.scope);
    return out;
  }));
  router.post('/pages', ownerOnlyStrict, handle(201, (req) => {
    const b = req.body ?? {};
    return svc.createPage({ scope: scopeParam(b.scope), slug: String(b.slug ?? ''), description: b.description, body: b.body, pinned: b.pinned === true });
  }));
  router.put('/pages/:id', ownerOnlyStrict, handle(200, (req) => {
    const b = req.body ?? {};
    return svc.updatePage(idOf(req.params.id), {
      description: b.description, body: b.body, expectedSha: str(b.expectedSha), pinned: typeof b.pinned === 'boolean' ? b.pinned : undefined,
    });
  }));
  router.delete('/pages/:id', ownerOnlyStrict, handle(200, (req) => svc.deletePage(idOf(req.params.id))));
  router.get('/pages/:id/versions', handle(200, (req) => ({ versions: svc.versions(idOf(req.params.id)) })));
  router.post('/pages/:id/restore', ownerOnlyStrict, handle(200, (req) => svc.restore(idOf(req.params.id), idOf(req.body?.versionId))));

  // memory_read: a page by slug, in the thread's own scopes (the person may name any scope).
  router.get('/read', readKey, handle(200, (req, res) => {
    const slug = String(req.query.slug ?? '');
    const caller = callerOf(res);
    if (isReader(res)) {
      svc.checkReader();
      const ref = ENTRY_REF.exec(slug);
      if (ref) {
        const e = svc.entry(Number(ref[2]), null, true);
        if (e.provider !== ref[1]) throw new MemoryError('no such entry', 404);
        return { entry: e };
      }
      return svc.readForReader(slug, str(req.query.project) || null);
    }
    // A mirrored entry from another provider: `<provider>:<id>`, as memory_search names it.
    const ref = ENTRY_REF.exec(slug);
    if (ref) {
      threadNeedsMemory(res);
      const e = svc.entry(Number(ref[2]), caller);
      if (e.provider !== ref[1]) throw new MemoryError('no such entry', 404);
      record(res, { tool: 'memory_read', query: slug, resultCount: 1 });
      return { entry: e };
    }
    if (caller) {
      const which = req.query.scope === 'you' || req.query.scope === 'project' ? req.query.scope : undefined;
      const out = svc.readForThread(caller, slug, which);
      record(res, { tool: 'memory_read', query: slug, resultCount: 1 });
      return out;
    }
    const scope = scopeParam(req.query.scope);
    const page = svc.listPages(scope).find((p) => p.slug === slug && p.status === 'active');
    if (!page) throw new MemoryError(`no page "${slug}"`, 404);
    return svc.page(page.id);
  }));

  router.get('/notes', handle(200, (req) => {
    const status = req.query.status === 'new' || req.query.status === 'used' ? req.query.status : 'live';
    return { notes: svc.notes(scopeParam(req.query.scope), status) };
  }));
  // A note the person writes. Memory is read-only for a thread (owner, 2026-12-10): a thread key is refused.
  router.post('/notes', ownerOnlyStrict, handle(201, (req) => {
    const b = req.body ?? {};
    return svc.addUserNote({ scope: scopeParam(b.scope), text: String(b.text ?? ''), about: str(b.about) ?? null });
  }));
  router.delete('/notes/:id', ownerOnlyStrict, handle(200, (req) => { svc.deleteNote(idOf(req.params.id)); }));

  router.get('/search', readKey, handle(200, (req, res) => {
    threadNeedsMemory(res);
    const q = String(req.query.q ?? '');
    const limit = Number(req.query.limit) || 20;
    const caller = callerOf(res);
    // `in=log` (or the older name `conversations`): the event log, not pages and notes.
    const inLog = req.query.in === 'log' || req.query.in === 'conversations';
    if (isReader(res)) {
      // Chat: every remembered project, or the one it names; You's pages and notes too.
      const project = str(req.query.project) || null;
      const scopes = svc.readerScopes(project);
      if (!q.trim() && !inLog) return { index: svc.index(scopes), logs: svc.logProjects(true) };
      if (inLog) return { results: svc.searchLogAsReader(q, project, limit, { subagents: req.query.subagents === '1' }) };
      return { results: svc.search(q, scopes, limit) };
    }
    // No query: the index (pages, the newest notes, the mirrored entries), each with its source.
    if (!q.trim() && !inLog) {
      const scopes = caller ? svc.readableScopes(caller.sessionId) : req.query.scope === undefined ? svc.allScopes() : [scopeParam(req.query.scope)];
      const index = svc.index(scopes);
      record(res, { tool: 'memory_search', query: null, resultCount: index.pages.length + index.notes.length + index.entries.length });
      return { index, log: svc.logScent(caller ? caller.sessionId : str(req.query.project) || null) };
    }
    // Subagents' turns only when asked (subagents=1): by default search gives the threads' own turns.
    if (inLog) {
      const results = svc.searchLog(q, caller, str(req.query.project) || null, limit, { subagents: req.query.subagents === '1' });
      record(res, { tool: 'memory_search', query: q, resultCount: results.length, refs: results.map(logRef) });
      return { results };
    }
    if (caller) {
      const results = svc.search(q, svc.readableScopes(caller.sessionId), limit);
      record(res, { tool: 'memory_search', query: q, resultCount: results.length });
      return { results };
    }
    const scopes = req.query.scope === undefined ? svc.allScopes() : [scopeParam(req.query.scope)];
    return { results: svc.search(q, scopes, limit) };
  }));

  // What a thread of this project gets, exactly ("What threads see").
  router.get('/block', handle(200, (req) => {
    const project = str(req.query.project) || null;
    const text = svc.block(project, str(req.query.harness));
    return { text, chars: text.length, cap: svc.settings().blockChars };
  }));

  // Providers (spec 4.8): their state, "Dispatch reads it", and the mirrored entries. Opening the tab syncs.
  router.get('/providers', handle(200, (req) => {
    const project = str(req.query.project) || null;
    svc.syncProviders(project ? { sessionId: project } : {});
    return { providers: svc.providersInfo(project) };
  }));
  router.put('/providers/:id', ownerOnlyStrict, handle(200, (req) => {
    if (typeof req.body?.reading !== 'boolean') throw new MemoryError('reading is true or false');
    return { providers: svc.setProviderRead(req.params.id, req.body.reading) };
  }));
  router.get('/entries', threadKey, handle(200, (req, res) => {
    threadNeedsMemory(res);
    const caller = callerOf(res);
    const scopes = caller ? svc.readableScopes(caller.sessionId) : [scopeParam(req.query.scope)];
    return { entries: svc.entries(scopes, str(req.query.provider)) };
  }));
  router.get('/entries/:id', threadKey, handle(200, (req, res) => {
    threadNeedsMemory(res);
    return { entry: svc.entry(idOf(req.params.id), callerOf(res)) };
  }));
  // Write-through (the person only): a new entry, or an edit of the file the person saw (expectedSha).
  // A changed file answers 409 with its new text; nothing is overwritten.
  const writeAnswer = (res: Response, r: ReturnType<MemoryService['writeEntry']>) => {
    if (r.ok) return r;
    res.status(r.conflict ? 409 : 400);
    return r.conflict ? { error: 'The file changed since you opened it. Here is its new text.', current: r.current } : { error: r.error };
  };
  router.post('/providers/:id/entries', ownerOnlyStrict, (req, res) => {
    try {
      const b = req.body ?? {};
      const out = writeAnswer(res, svc.writeEntry(req.params.id, scopeParam(b.scope), { title: b.title, description: b.description, text: b.text }, null));
      res.status(res.statusCode === 200 ? 201 : res.statusCode).json(out);
    } catch (err) { fail(res, err); }
  });
  router.put('/entries/:id', ownerOnlyStrict, (req, res) => {
    try {
      const e = svc.entry(idOf(req.params.id), null);
      const b = req.body ?? {};
      res.json(writeAnswer(res, svc.writeEntry(e.provider, e.scope, { rel: e.rel, title: e.title, text: b.text }, str(b.expectedSha) ?? '')));
    } catch (err) { fail(res, err); }
  });
  router.delete('/entries/:id', ownerOnlyStrict, (req, res) => {
    try { res.json(writeAnswer(res, svc.removeEntry(idOf(req.params.id), str(req.query.expectedSha) ?? ''))); } catch (err) { fail(res, err); }
  });

  // The event log (L2): describe, ranged reads and read-only SQL. A thread: its own project only.
  const logProject = (req: Request, res: Response) => {
    const named = str(req.query.project) ?? str(req.body?.project) ?? null;
    return isReader(res) ? svc.readerProject(named) : svc.logProject(callerOf(res), named);
  };
  // The projects that have a log (the Memory browser's list; Chat's memory_describe with no project).
  router.get('/log/projects', readerKey, handle(200, (_req, res) => ({ projects: svc.logProjects(isReader(res)) })));
  // The threads of one project's log (the Memory browser; the person only).
  router.get('/log/threads', ownerOnlyStrict, handle(200, (req) => {
    const project = str(req.query.project) || '';
    if (!project) throw new MemoryError('project is required');
    return svc.logThreads(project, Number(req.query.limit) || 500, { subagents: req.query.subagents === '1' });
  }));
  // Every project log plus Chat, newest thread first (the Memory tab's left column; the person only).
  router.get('/log/recent', ownerOnlyStrict, handle(200, (req) => {
    const before = str(req.query.before) || null;
    // beforeProject + beforeThread: the last row of the page before (a tie-safe cursor; `before` is its time, if any).
    const bp = str(req.query.beforeProject);
    const bt = str(req.query.beforeThread);
    const after = bp && bt ? { project: bp.slice(0, 200), thread: bt.slice(0, 200) } : null;
    return svc.recentThreads(Number(req.query.limit) || 50, { before, after, subagents: req.query.subagents === '1' });
  }));
  router.get('/log/describe', readKey, handle(200, (req, res) => {
    // Chat with no project: the list of projects that have a log, with their counts.
    if (isReader(res) && !str(req.query.project)) return { projects: svc.logProjects(true), hint: 'Name a project (its id or name) to see its log\'s schema and threads.' };
    const out = svc.describeLog(logProject(req, res));
    record(res, { tool: 'memory_describe', query: null, resultCount: out.threads.length });
    return out;
  }));
  router.get('/log/read', readKey, handle(200, (req, res) => {
    const project = logProject(req, res);
    const thread = str(req.query.thread) ?? '';
    if (!thread) throw new MemoryError('thread is required');
    const from = req.query.from === undefined ? 1 : Number(req.query.from);
    const to = req.query.to === undefined ? from + 49 : Number(req.query.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1) throw new MemoryError('from and to are event numbers (ord), from 1');
    const out = svc.readLog(project, thread, from, to);
    const ev = out.events;
    record(res, {
      tool: 'memory_read_log', query: null, resultCount: ev.length,
      refs: ev.length ? [{ project: out.project.id, thread: out.thread.id, threadName: out.thread.name, from: ev[0].ord, to: ev[ev.length - 1].ord }] : [],
    });
    return out;
  }));
  router.post('/log/sql', readKey, async (req, res) => {
    if (offRecordRefused(res)) return;
    try {
      const project = logProject(req, res);
      const out = await svc.sqlLog(project, req.body?.query);
      record(res, { tool: 'memory_sql', query: typeof req.body?.query === 'string' ? req.body.query : null, resultCount: Array.isArray(out.rows) ? out.rows.length : 0 });
      res.json(out);
    } catch (err) { fail(res, err); }
  });
  // "Forget this project's log" (the person only): the file is deleted. Every project's log only with an
  // explicit all=1: a missing or empty project is a 400, never "all".
  router.delete('/log', ownerOnlyStrict, handle(200, (req) => {
    const project = str(req.query.project) || null;
    const all = req.query.all === '1';
    if (project && all) throw new MemoryError('Give project=<id> or all=1, not both.');
    if (!project && !all) throw new MemoryError('project=<id> is required (or all=1 to forget every project\'s log).');
    if (project && !isLogProject(project)) throw new MemoryError('bad project id');
    return project ? svc.forgetLog(project) : svc.forgetLog(null, { all: true });
  }));

  // "Recently retrieved": each memory tool call of a thread (the person only).
  router.get('/retrievals', ownerOnlyStrict, handle(200, (req) => svc.retrievals(Number(req.query.limit) || 50)));

  // In-page Ask (the person only): a read-only process answers from the log, with numbered sources.
  router.post('/ask', ownerOnlyStrict, async (req, res) => {
    try {
      const b = req.body ?? {};
      res.json(await svc.ask({ q: b.q, project: b.project, thread: b.thread }));
    } catch (err) { fail(res, err); }
  });

  router.get('/settings', handle(200, () => svc.settings()));
  router.put('/settings', ownerOnlyStrict, handle(200, (req) => svc.updateSettings(req.body)));

  // Off the record, for one thread (the thread menu).
  router.get('/threads/:terminalId', handle(200, (req) => ({ offRecord: svc.offRecord(req.params.terminalId), logEvents: svc.threadLogEvents(req.params.terminalId) })));
  router.put('/threads/:terminalId', ownerOnlyStrict, handle(200, (req) => {
    if (typeof req.body?.offRecord !== 'boolean') throw new MemoryError('offRecord is true or false');
    svc.setOffRecord(req.params.terminalId, req.body.offRecord);
    return { offRecord: req.body.offRecord };
  }));

  return router;
}
