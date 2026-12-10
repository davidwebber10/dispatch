import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import * as store from '../db/memory.js';
import { MemoryError, YOU, projectScope, scopeProject, type MemoryScope, type MemoryPage, type MemoryNote, type MemorySearchHit } from '../db/memory.js';
import { readMemorySettings, updateMemorySettings, projectRemembered, providerRead, type MemorySettings } from './settings.js';
import { buildBlock, type LogScent } from './block.js';
import { EventLog, LOG_SCHEMA_DESCRIPTION, isLogProject, type LogHit, type LogSearchOptions, type LogThread, type RecentCursor } from './event-log.js';
import { ChatLog, CHAT_SCHEMA_DESCRIPTION, CHAT_SCOPE, CHAT_THREAD } from './chat-log.js';
import { runLogSql, killLogSql, SqlRefused, type SqlAnswer } from './log-sql.js';
import { catalogModelChoices } from '../providers/slash-commands.js';
import { redactKeys } from '../auth/redact-keys.js';
import * as retrievalsDb from '../db/memory-retrievals.js';
import { ASK_DEFAULT_MODEL, ASK_MAX_QUESTION, ASK_SYSTEM_PROMPT, AskError, buildAskPrompt, parseAskAnswer, type AskSource, type MemoryAskRunner } from './ask.js';
import { HARNESS_PROVIDERS, type MemoryProvider, type ProviderId, type ProviderScope, type ProviderEntry, type ProviderStatus, type ProviderCapabilities } from './providers/index.js';

/**
 * Memory (docs/superpowers/specs/2026-11-17-memory-design.md). The composition root: scopes, pages,
 * notes, search, the event log, the block, and the rules for a thread. Routes and tools come here; only
 * db/memory.ts touches the tables and only memory/event-log.ts the log files. No model is called anywhere
 * (decision 9: no dreaming; the agent searches the log itself).
 *
 * Who may do what:
 *   the person   every scope; edits pages; adds and deletes notes; settings.
 *   a thread     reads and searches "You" and its own project's scope. Read-only: it adds no note (owner,
 *                2026-12-10; the route refuses a thread key). Never the Chat scope.
 *                Reads, searches and queries (read-only SQL) its own project's event log only.
 *                Never another project's scope or log. Never a page write. Refused when its thread is
 *                off the record (the route refuses it), when memory is off, or when its project is not remembered.
 */

export interface MemoryProject { id: string; name: string; archived: boolean }
/** A thread, as its key names it (the daemon's records, never the request body). */
export interface ThreadCaller { terminalId: string; sessionId: string; harness: string }
export interface ScopeInfo { scope: MemoryScope; label: string; projectId: string | null; pages: number; newNotes: number; remembered: boolean; archived: boolean }
/** One memory tool call of a thread ("Recently retrieved"; Memory tab redesign contract 2026-12-10, item 3). */
export interface Retrieval {
  id: number; at: string; tool: string; query: string | null; resultCount: number;
  thread: { terminalId: string | null; name: string | null; projectId: string | null; projectName: string | null };
  refs: Array<{ project: string; projectName: string | null; thread: string; threadName: string | null; from: number; to: number }>;
}
/** A thread of the recent list: a log thread with its project (contract item 1). */
export type RecentThread = LogThread & { project: { id: string; name: string; chat?: boolean } };
export interface AskAnswer { answer: string; sources: AskSource[]; model: string; accountId: string | null; ms: number }
export type MemoryEvent = { type: 'memory:changed'; scope: MemoryScope } | { type: 'memory:retrieval'; retrieval: Retrieval };
/**
 * Chat's key (a Chat turn the owner or a thread report started; never a compaction or a voice lookup):
 * it may READ the memory of every remembered project and of You (the Memory view's "Ask your memory"
 * sends its question to Chat). It never writes: no route that writes has a Chat rule.
 */
export interface MemoryReader { reader: 'chat' }
/** One project that has a log: the Memory browser's list, and memory_describe with no project for Chat. */
export interface LogProjectInfo {
  id: string; name: string; threads: number; events: number; since: string | null; last: string | null; remembered: boolean;
  /** The size readout: bytes on disk (Chat: the bytes of its text, stored once in Chat's own table), the oldest event, the share of tool results. */
  bytes?: number; oldest?: string | null; toolResultShare?: number;
  /** The Chat scope (memory/chat-log.ts): every project's Chat; never read by a thread. */
  chat?: true;
}

export interface MemoryDeps {
  db: Database.Database;
  /** Every project (session), for scope names. */
  projects: () => MemoryProject[];
  broadcast?: (e: MemoryEvent) => void;
  /** True under the hosted business profile: memory is off there until a host turns it on (phase 4). */
  business?: () => boolean;
  /** The newest journal seq of a thread, recorded with its notes as provenance. */
  lastSeq?: (terminalId: string) => number | null;
  /**
   * Memory became active (turned on, or no longer paused): the background work that waited runs once
   * now (the conversation catch-up and the Claude Code import), then as designed.
   */
  onActive?: () => void;
  /**
   * A switch went back on (a thread back on the record, a project remembered again, a pause ended): move these
   * threads' log cursors past what is there now, keeping nothing (TurnIndexer.skipAhead). Called in the same
   * tick as the switch, so a read under way keeps nothing of the time it was off.
   */
  onBackOn?: (threads: string[] | 'all') => void;
  /** The memory providers (memory/providers): Dispatch mirrors the harness ones. Absent: no mirror. */
  providers?: Partial<Record<ProviderId, MemoryProvider>>;
  /** The event log files, one for each project (memory/event-log.ts). Absent: no log (a bare test). */
  log?: EventLog;
  /** Chat's messages as the Chat scope (memory/chat-log.ts). Absent: no Chat scope. */
  chat?: ChatLog;
  /** The Claude accounts Ask may run on (accounts.json). Absent: only the default account (askAccountId null). */
  claudeAccounts?: { has: (id: string) => boolean; defaultId: () => string };
  /** Runs one Ask (EndlessService.memoryAsk). Absent: POST /ask answers 503. */
  ask?: MemoryAskRunner;
  /** Test seam: the clock of retrievals and Ask. */
  now?: () => number;
}

export interface ProviderInfo { id: ProviderId; label: string; status: ProviderStatus; capabilities: ProviderCapabilities; reading: boolean; entries: number }
export type EntryWriteAnswer = { ok: true; entry: store.MirrorRow | null } | { ok: false; conflict: true; current: ProviderEntry | null } | { ok: false; conflict: false; error: string };
/** An entry reference for a thread: `<provider>:<mirror id>` (a page slug never holds a colon). */
export const ENTRY_REF = /^(claude|codex|grok):(\d{1,12})$/;

/** Every project from the sessions table, archived ones too (their memory stays until the person deletes it). */
export function projectsFromDb(db: Database.Database): MemoryProject[] {
  return (db.prepare('SELECT id, name, archived_at FROM sessions ORDER BY sort_order ASC, last_activity_at DESC').all() as { id: string; name: string; archived_at: string | null }[])
    .map((r) => ({ id: r.id, name: r.name, archived: !!r.archived_at }));
}

export class MemoryService {
  constructor(private readonly deps: MemoryDeps) {}

  private get db() { return this.deps.db; }

  private changed(scope: MemoryScope): void {
    try { this.deps.broadcast?.({ type: 'memory:changed', scope }); } catch (err) { console.warn('[memory] broadcast failed:', err); }
  }

  settings(): MemorySettings & { available: boolean } { return { ...readMemorySettings(this.db), available: this.available() }; }

  updateSettings(patch: unknown): MemorySettings & { available: boolean } {
    this.checkAskSettings(patch);
    const prev = readMemorySettings(this.db);
    const wasAvailable = this.available();
    updateMemorySettings(this.db, patch);
    this.changed(YOU);
    const now = readMemorySettings(this.db);
    const backOn = (ids: string[] | 'all') => {
      try { this.deps.onBackOn?.(ids); } catch (err) { console.warn('[memory] could not move the log cursors on:', err); }
    };
    if (this.available() && !wasAvailable) {
      // Off to on: the catch-up reads the earlier threads of remembered projects once (the person opted in).
      try { this.deps.onActive?.(); } catch (err) { console.warn('[memory] catch-up failed to start:', err); }
    } else if (this.available()) {
      // A pause ended: nothing said during it comes in. A project remembered again: nothing of the time it was not.
      if (prev.paused && !now.paused) backOn('all');
      else {
        const back = prev.projectsOff.filter((id) => !now.projectsOff.includes(id));
        if (back.length) backOn(back.flatMap((sid) => this.threadsOf(sid)));
      }
      if (prev.paused && !now.paused) setImmediate(() => { try { this.syncProviders(); } catch (err) { console.warn('[memory] provider sync failed:', err); } });
    }
    return this.settings();
  }

  /**
   * Ask's account and model (contract item 5): a string must name an existing Claude account, and a Claude
   * model (an alias of the catalog or a `claude-` id). Null clears. Anything else is a 400; nothing is written.
   */
  private checkAskSettings(patch: unknown): void {
    if (!patch || typeof patch !== 'object') return;
    const p = patch as Record<string, unknown>;
    if (p.askAccountId !== undefined && p.askAccountId !== null) {
      const id = p.askAccountId;
      const known = typeof id === 'string' && (this.deps.claudeAccounts ? this.deps.claudeAccounts.has(id) : false);
      if (!known) throw new MemoryError('That account cannot run Ask. Pick a Claude account.');
    }
    if (p.askModel !== undefined && p.askModel !== null) {
      const m = p.askModel;
      const ok = typeof m === 'string' && (catalogModelChoices('claude-code').some((c) => c.value === m) || /^claude-[a-z0-9][a-z0-9.-]{0,60}(\[[a-z0-9]{1,8}\])?$/.test(m));
      if (!ok) throw new MemoryError('That model does not run Ask. Pick a Claude model.');
    }
  }

  private threadsOf(sessionId: string): string[] {
    return (this.db.prepare("SELECT id FROM terminals WHERE session_id = ? AND type != 'shell'").all(sessionId) as { id: string }[]).map((r) => r.id);
  }

  /** On, and not under the business profile. */
  available(): boolean {
    return readMemorySettings(this.db).enabled && !this.deps.business?.();
  }

  /** Available and not paused: new things are saved (notes from threads, conversation words). */
  active(): boolean {
    return this.available() && !readMemorySettings(this.db).paused;
  }

  /** A thread whose words memory does not keep: off the record, or its project is not remembered. */
  keepsOut(terminalId: string): boolean {
    if (this.offRecord(terminalId)) return true;
    const t = terminalsDb.getById(this.db, terminalId);
    return !t || !projectRemembered(readMemorySettings(this.db), t.session_id);
  }

  // ---- the event log (L2) ----

  private get log(): EventLog | null { return this.deps.log ?? null; }

  /**
   * The one project log a request may read. A thread: its own project, and only when memory is on and
   * the project is remembered (a `project` it names that is not its own is refused). The person: the
   * project named (required).
   */
  logProject(caller: ThreadCaller | null, project: string | null): string {
    if (caller) {
      // A thread never reads the Chat scope: only Chat (reader mode) and the person do.
      if (!this.available()) throw new MemoryError('Memory is off.', 403);
      if (project && project !== caller.sessionId) throw new MemoryError('This thread may read only its own project\'s log.', 403);
      if (!projectRemembered(readMemorySettings(this.db), caller.sessionId)) throw new MemoryError('Memory is off for this project: it keeps no log.', 403);
      return caller.sessionId;
    }
    if (!project) throw new MemoryError('project is required');
    if (!isLogProject(project)) throw new MemoryError('bad project id');
    return project;
  }

  private get chat(): ChatLog | null { return this.deps.chat ?? null; }
  /** Is this the Chat scope (and is there one)? */
  private isChat(project: string): boolean { return project === CHAT_SCOPE && !!this.chat; }

  private projectName(id: string): string {
    if (id === CHAT_SCOPE) return 'Chat';
    return this.deps.projects().find((p) => p.id === id)?.name ?? `Deleted project ${id.slice(0, 8)}`;
  }

  // ---- Chat, the reader of every project (spec 5.5) ----

  /** The projects whose log Chat may read: remembered, with a log file. */
  private readerProjects(): string[] {
    const s = readMemorySettings(this.db);
    return (this.log?.projects() ?? []).filter((p) => projectRemembered(s, p));
  }

  /** Chat may read memory only while it is on. */
  checkReader(): void {
    if (!this.available()) throw new MemoryError('Memory is off. The person turns it on in Settings → Memory.', 403);
  }

  /** The one project log Chat may read: one it names, remembered, with a log. */
  readerProject(project: string | null): string {
    this.checkReader();
    if (!project) throw new MemoryError('project is required: memory_describe with no project lists the projects that have a log');
    const id = this.resolveProject(project);
    if (!id) throw new MemoryError(`no project "${project}" with a log (memory_describe with no project lists them)`, 404);
    if (id !== CHAT_SCOPE && !projectRemembered(readMemorySettings(this.db), id)) throw new MemoryError('Memory is off for this project: it keeps no log.', 403);
    return id;
  }

  /** A project id, or a project's name (case does not matter), to the id of a project that has a log. */
  private resolveProject(project: string): string | null {
    if (this.chat && project.trim().toLowerCase() === CHAT_SCOPE) return CHAT_SCOPE;
    const logs = this.log?.projects() ?? [];
    if (logs.includes(project)) return project;
    const want = project.trim().toLowerCase();
    const named = this.deps.projects().filter((p) => p.name.trim().toLowerCase() === want && logs.includes(p.id));
    return named.length === 1 ? named[0].id : null;
  }

  /**
   * The projects that have a log, newest activity first: name, thread and event counts, first and last date.
   * The person sees every log; Chat (`reader`) only the remembered ones.
   */
  logProjects(reader = false): LogProjectInfo[] {
    if (!this.log && !this.chat) return [];
    if (reader) this.checkReader();
    const s = readMemorySettings(this.db);
    const out: LogProjectInfo[] = [];
    const share = (z: { toolResultChars: number; textChars: number } | null) => (z && z.textChars ? Math.round((z.toolResultChars / z.textChars) * 1000) / 1000 : 0);
    for (const id of this.log?.projects() ?? []) {
      if (id === CHAT_SCOPE) continue; // never a project's file
      const remembered = projectRemembered(s, id);
      if (reader && !remembered) continue;
      const st = this.log!.stats(id);
      if (!st) continue;
      const base = { id, name: this.projectName(id), threads: st.threads, events: st.events, since: st.since, last: st.last, remembered };
      // The size readout is the person's (the Memory view); Chat's reader calls skip its sums.
      if (reader) { out.push(base); continue; }
      const z = this.log!.size(id);
      out.push({ ...base, bytes: z?.bytes ?? 0, oldest: z?.oldest ?? st.since, toolResultShare: share(z) });
    }
    const sorted = out.sort((a, b) => (b.last ?? '').localeCompare(a.last ?? ''));
    const cs = this.chat?.stats();
    if (cs) {
      const base = { id: CHAT_SCOPE, name: 'Chat', threads: 1, events: cs.events, since: cs.since, last: cs.last, remembered: true, chat: true as const };
      const z = reader ? null : this.chat!.size();
      sorted.unshift(reader ? base : { ...base, bytes: z?.bytes ?? 0, oldest: z?.oldest ?? cs.since, toolResultShare: share(z) });
    }
    return sorted;
  }

  /** The threads of one project's log (the Memory browser), newest activity first. */
  logThreads(project: string, limit = 500, opts: { subagents?: boolean } = {}): { project: { id: string; name: string }; threads: ReturnType<EventLog['threads']>['threads']; more: number; subagentThreads: number } {
    if (!isLogProject(project)) throw new MemoryError('bad project id');
    if (this.isChat(project)) {
      const t = this.chat!.thread();
      return { project: { id: project, name: 'Chat' }, threads: t ? [t] : [], more: 0, subagentThreads: 0 };
    }
    const { threads, more, subagentThreads } = this.log?.threads(project, Math.max(1, Math.min(limit, 2000)), opts) ?? { threads: [], more: 0, subagentThreads: 0 };
    return { project: { id: project, name: this.projectName(project) }, threads, more, subagentThreads };
  }

  /** Chat's log search: one project it names, or every remembered project's log. Each hit names its project. */
  searchLogAsReader(q: string, project: string | null, limit?: number, opts: LogSearchOptions = {}): (LogHit & { projectName: string })[] {
    const ids = project ? [this.readerProject(project)] : (this.checkReader(), [...this.readerProjects(), ...(this.chat ? [CHAT_SCOPE] : [])]);
    return this.searchIds(ids, q, limit, opts).map((h) => ({ ...h, projectName: this.projectName(h.project) }));
  }

  /** Search project logs and, when named, the Chat scope; merged with the best hits first. */
  private searchIds(ids: string[], q: string, limit = 20, opts: LogSearchOptions = {}): LogHit[] {
    const projects = ids.filter((id) => id !== CHAT_SCOPE);
    const hits = this.log && projects.length ? this.log.searchMany(projects, q, limit, opts) : [];
    if (!ids.includes(CHAT_SCOPE) || !this.chat) return hits;
    const chat = this.chat.search(q, limit);
    if (!hits.length) return chat;
    // Interleave by rank: each list is already best first.
    const out: LogHit[] = [];
    for (let i = 0; out.length < limit && (i < hits.length || i < chat.length); i++) {
      if (i < hits.length) out.push(hits[i]);
      if (i < chat.length && out.length < limit) out.push(chat[i]);
    }
    return out;
  }

  /** The page and note scopes Chat reads: You and every remembered project, or You and the one project it names. */
  readerScopes(project: string | null): MemoryScope[] {
    this.checkReader();
    const s = readMemorySettings(this.db);
    if (project) {
      const p = this.deps.projects().find((x) => x.id === project || x.name.trim().toLowerCase() === project.trim().toLowerCase());
      if (!p) throw new MemoryError(`no project "${project}"`, 404);
      return projectRemembered(s, p.id) ? [YOU, projectScope(p.id)] : [YOU];
    }
    return [YOU, ...this.deps.projects().filter((p) => projectRemembered(s, p.id)).map((p) => projectScope(p.id))];
  }

  /** `memory_read` for Chat: a page by slug in the scopes it reads (the named project first, then You, then the others). */
  readForReader(slug: string, project: string | null): { page: MemoryPage; notes: MemoryNote[]; scopeName: string } {
    const scopes = this.readerScopes(project);
    const order = project ? [...scopes].reverse() : scopes;
    for (const sc of order) {
      const page = store.getPageBySlug(this.db, sc, slug);
      if (page && page.status === 'active') {
        store.markRead(this.db, page.id);
        const id = scopeProject(sc);
        return { page: store.getPage(this.db, page.id)!, notes: this.notesAbout(page), scopeName: id ? this.projectName(id) : 'You' };
      }
    }
    throw new MemoryError(`no page "${slug}" in memory`, 404);
  }

  /** The scent for the block and for describe: how much the project's log holds. */
  logScent(project: string | null): LogScent | null {
    if (!project || project === CHAT_SCOPE || !this.log || !projectRemembered(readMemorySettings(this.db), project)) return null;
    const st = this.log.stats(project);
    return st && st.events ? { events: st.events, threads: st.threads, since: st.since } : null;
  }

  /** `memory_describe`: the schema, the counts, the threads (the information scent) and a few rows. */
  describeLog(project: string) {
    if (this.isChat(project)) {
      const st = this.chat!.stats();
      const t = this.chat!.thread();
      return {
        project: { id: CHAT_SCOPE, name: 'Chat' },
        schema: CHAT_SCHEMA_DESCRIPTION,
        counts: st ? { events: st.events, threads: 1, since: st.since, last: st.last } : { events: 0, threads: 0, since: null, last: null },
        threads: t ? [t] : [],
        samples: [],
      };
    }
    const st = this.log?.stats(project) ?? null;
    const { threads, more, subagentThreads } = this.log?.threads(project, 100) ?? { threads: [], more: 0, subagentThreads: 0 };
    return {
      project: { id: project, name: this.projectName(project) },
      schema: LOG_SCHEMA_DESCRIPTION,
      counts: st ? { events: st.events, threads: st.threads, since: st.since, last: st.last } : { events: 0, threads: 0, since: null, last: null },
      threads,
      ...(more ? { moreThreads: more } : {}),
      ...(subagentThreads ? { subagentThreads, subagentHint: 'Subagents\' turns are threads of their own, left out of this list and of search; memory_search with subagents: true finds them, and memory_read_log names one on the tool call that started it.' } : {}),
      samples: this.log?.samples(project) ?? [],
    };
  }

  /**
   * Search the log. A thread: its own project's log only (nothing when its project is not remembered).
   * The person: one project, or every project's log.
   */
  searchLog(q: string, caller: ThreadCaller | null, project: string | null, limit?: number, opts: LogSearchOptions = {}): (LogHit & { projectName: string })[] {
    const named = (hits: LogHit[]) => hits.map((h) => ({ ...h, projectName: this.projectName(h.project) }));
    if (caller) {
      if (project && project !== caller.sessionId) throw new MemoryError('This thread may search only its own project\'s log.', 403);
      if (!this.log || !projectRemembered(readMemorySettings(this.db), caller.sessionId)) return [];
      return named(this.log.search(caller.sessionId, q, limit, opts));
    }
    if (project) return isLogProject(project) ? named(this.searchIds([project], q, limit, opts)) : [];
    return named(this.searchIds([...(this.log?.projects() ?? []).filter((p) => p !== CHAT_SCOPE), CHAT_SCOPE], q, limit, opts));
  }

  // ---- the Memory tab redesign (contract 2026-12-10) ----

  private nowMs(): number { return this.deps.now?.() ?? Date.now(); }

  /**
   * Every project log plus Chat, the newest thread first (`lastAt ?? createdAt`); `before` pages older
   * (strictly). Subagents' threads only with `subagents`. `more`: there are older threads.
   */
  recentThreads(limit = 50, opts: { before?: string | null; after?: { project: string; thread: string } | null; subagents?: boolean } = {}): { threads: RecentThread[]; more: boolean } {
    const n = Math.max(1, Math.min(Math.floor(limit) || 50, 200));
    const before = opts.before ?? null;
    if (before !== null && !Number.isFinite(Date.parse(before))) throw new MemoryError('before is a date (ISO 8601)');
    // With the last row's project and thread: a tie-safe cursor (no `before`: that row had no time).
    const cursor: RecentCursor | null = opts.after ? { at: before, project: opts.after.project, thread: opts.after.thread } : null;
    const out: RecentThread[] = [];
    for (const id of this.log?.projects() ?? []) {
      if (id === CHAT_SCOPE) continue;
      const project = { id, name: this.projectName(id) };
      for (const t of this.log!.recent(id, n + 1, { before, cursor, subagents: opts.subagents })) out.push({ ...t, project });
    }
    const chat = this.chat?.thread();
    const when = (t: LogThread) => { const v = Date.parse(t.lastAt ?? t.createdAt ?? ''); return Number.isFinite(v) ? v : -Infinity; };
    // Plain string order for the ties, as the log's SQL orders them, so a cursor means the same row everywhere.
    const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
    const order = (a: RecentThread, b: RecentThread) => when(b) - when(a) || cmp(a.project.id, b.project.id) || cmp(a.id, b.id);
    if (chat) {
      const row: RecentThread = { ...chat, project: { id: CHAT_SCOPE, name: 'Chat', chat: true } };
      const c = cursor ? { ...row, id: cursor.thread, project: { id: cursor.project, name: '' }, lastAt: cursor.at, createdAt: cursor.at } : null;
      if (c ? order(c, row) < 0 : before === null || when(chat) < Date.parse(before)) out.push(row);
    }
    out.sort(order);
    return { threads: out.slice(0, n), more: out.length > n };
  }

  /** A thread's name and project for a retrieval row: the daemon's records. */
  private threadInfo(terminalId: string): { name: string | null; projectId: string | null } {
    const t = terminalsDb.getById(this.db, terminalId);
    return { name: t?.label ?? null, projectId: t?.session_id ?? null };
  }

  private toRetrieval(r: retrievalsDb.RetrievalRow): Retrieval {
    return {
      id: r.id, at: r.at, tool: r.tool, query: r.query, resultCount: r.resultCount,
      thread: { terminalId: r.terminalId, name: r.threadName, projectId: r.projectId, projectName: r.projectId ? this.projectName(r.projectId) : null },
      refs: r.refs.map((x) => ({ project: x.project, projectName: this.projectName(x.project), thread: x.thread, threadName: x.threadName, from: x.from, to: x.to })),
    };
  }

  /**
   * One memory tool call of a thread, after it succeeded (routes/memory.ts). Not while memory is paused (nothing
   * new is kept then). memory_search sends two calls with one query (pages, then the log): a second call of
   * the same thread and query within a few seconds joins the first row. Never throws.
   */
  recordRetrieval(caller: ThreadCaller, call: { tool: string; query: string | null; resultCount: number; refs?: retrievalsDb.RetrievalRef[] }): Retrieval | null {
    try {
      if (!this.active() || !this.db.open) return null;
      const query = call.query === null ? null : redactKeys(call.query).slice(0, 500);
      const now = this.nowMs();
      const refs = (call.refs ?? []).slice(0, retrievalsDb.MAX_REFS);
      let row: retrievalsDb.RetrievalRow | null = null;
      if (call.tool === 'memory_search') {
        const last = retrievalsDb.newestRetrievalOf(this.db, caller.terminalId);
        if (last && last.tool === 'memory_search' && last.query === query && now - Date.parse(last.at) < 10_000) {
          row = retrievalsDb.extendRetrievalRow(this.db, last.id, call.resultCount, refs);
        }
      }
      if (!row) {
        const t = this.threadInfo(caller.terminalId);
        row = retrievalsDb.recordRetrievalRow(this.db, {
          at: new Date(now).toISOString(), tool: call.tool, query, resultCount: call.resultCount,
          terminalId: caller.terminalId, threadName: t.name, projectId: t.projectId ?? caller.sessionId, refs,
        });
      }
      const out = this.toRetrieval(row);
      try { this.deps.broadcast?.({ type: 'memory:retrieval', retrieval: out }); } catch (err) { console.warn('[memory] broadcast failed:', err); }
      return out;
    } catch (err) {
      console.warn('[memory] a retrieval could not be recorded:', err);
      return null;
    }
  }

  /** "Recently retrieved": the newest calls, and the last seven days in numbers. */
  retrievals(limit = 50): { items: Retrieval[]; week: { lookups: number; threads: number; empty: number } } {
    const n = Math.max(1, Math.min(Math.floor(limit) || 50, 500));
    const since = new Date(this.nowMs() - 7 * 86_400_000).toISOString();
    return { items: retrievalsDb.listRetrievals(this.db, n).map((r) => this.toRetrieval(r)), week: retrievalsDb.retrievalWeek(this.db, since) };
  }

  /** A thread of a log, by project and thread id (the Chat scope too), or null. */
  private logThread(project: string, thread: string): LogThread | null {
    if (this.isChat(project)) { const t = this.chat!.thread(); return t && t.id === thread ? t : null; }
    return isLogProject(project) ? this.log?.thread(project, thread) ?? null : null;
  }

  /**
   * In-page Ask (contract item 4): one question, answered by a read-only process from the log, with numbered
   * sources. Each source the model gives must name a thread of a log (by project id or name) and a range that
   * meets its events (clamped to them); the others go.
   * With `thread` (or `project`), only sources inside it stay.
   */
  async ask(input: { q: unknown; project?: unknown; thread?: unknown }): Promise<AskAnswer> {
    if (!this.available()) throw new MemoryError('Memory is off. Turn it on in Settings → Memory to ask it.', 409);
    const q = typeof input.q === 'string' ? input.q.replace(/\s+/g, ' ').trim().slice(0, ASK_MAX_QUESTION) : '';
    if (!q) throw new MemoryError('Ask needs a question.');
    let thread: { project: string; thread: string } | null = null;
    if (input.thread !== undefined && input.thread !== null) {
      const t = input.thread as Record<string, unknown>;
      if (!t || typeof t !== 'object' || !isLogProject(t.project) || typeof t.thread !== 'string' || !t.thread.trim() || t.thread.length > 200) {
        throw new MemoryError('thread is { project, thread }');
      }
      thread = { project: t.project, thread: t.thread.trim() };
      if (!this.logThread(thread.project, thread.thread)) throw new MemoryError('no such thread in the log', 404);
    }
    let project: string | null = null;
    if (!thread && input.project !== undefined && input.project !== null && input.project !== '') {
      if (!isLogProject(input.project)) throw new MemoryError('bad project id');
      project = input.project;
    }
    if (!this.deps.ask) throw new MemoryError('Ask is unavailable: Chat is not running.', 503);
    const s = readMemorySettings(this.db);
    const accountId = s.askAccountId && this.deps.claudeAccounts?.has(s.askAccountId) ? s.askAccountId : null;
    const model = s.askModel ?? ASK_DEFAULT_MODEL;
    const started = this.nowMs();
    let out;
    try {
      out = await this.deps.ask({ prompt: buildAskPrompt(q, { project, thread }), system: ASK_SYSTEM_PROMPT, model, accountId });
    } catch (err) {
      if (err instanceof AskError) throw new MemoryError(err.message, err.status);
      throw err;
    }
    const parsed = parseAskAnswer(redactKeys(out.text));
    const sources: AskSource[] = [];
    for (const src of parsed.sources) {
      const pid = this.resolveProject(src.project) ?? (this.isChat(src.project) ? CHAT_SCOPE : null);
      if (!pid) continue;
      if (thread && (pid !== thread.project || src.thread !== thread.thread)) continue;
      if (project && pid !== project) continue;
      const t = this.logThread(pid, src.thread);
      if (!t) continue;
      // The range must be inside the thread's real events: one entirely outside goes (as a source with no
      // thread does: its [n] keeps no source), one partly outside is clamped. parseAskAnswer gives from <= to.
      const range = this.isChat(pid) ? this.chat!.ordRange() : this.log?.ordRange(pid, t.id) ?? null;
      if (!range || src.to < range.first || src.from > range.last) continue;
      const from = Math.max(src.from, range.first);
      const to = Math.min(src.to, range.last);
      sources.push({ n: src.n, project: pid, projectName: this.projectName(pid), thread: t.id, threadName: t.name, from, to, quote: src.quote });
    }
    return {
      answer: parsed.answer, sources, model: out.model ?? model,
      accountId: accountId ?? this.deps.claudeAccounts?.defaultId() ?? null, ms: Math.max(0, this.nowMs() - started),
    };
  }

  /** `memory_read_log`: events `from`..`to` of one thread of the project, verbatim. */
  readLog(project: string, thread: string, from: number, to: number) {
    if (this.isChat(project)) {
      const t = this.chat!.thread();
      if (!t || thread !== CHAT_THREAD) throw new MemoryError(`no thread "${thread}" in Chat (its one thread is "${CHAT_THREAD}")`, 404);
      return { project: { id: CHAT_SCOPE, name: 'Chat' }, thread: t, ...this.chat!.read(from, to) };
    }
    if (!this.log) throw new MemoryError('no log', 404);
    const t = this.log.thread(project, thread);
    if (!t) throw new MemoryError(`no thread "${thread}" in this project's log (memory_describe lists them)`, 404);
    return { project: { id: project, name: this.projectName(project) }, thread: t, ...this.log.read(project, thread, from, to) };
  }

  /** `memory_sql`: one read-only statement against this project's log file, and nothing else. */
  async sqlLog(project: string, query: unknown): Promise<SqlAnswer> {
    if (project === CHAT_SCOPE) throw new MemoryError('memory_sql does not run on Chat: use memory_search and memory_read_log.', 400);
    if (!this.log || !this.log.ready(project)) throw new MemoryError('This project has no log yet.', 404);
    try {
      return await runLogSql(this.log.pathOf(project), query);
    } catch (err) {
      if (err instanceof SqlRefused) throw new MemoryError(err.message, 400);
      throw err;
    }
  }

  /**
   * The person forgets a project's log; every project's only with `all` (a null project alone is refused).
   * A memory_sql query still running on the file is killed first. The file is deleted; new events come in later.
   */
  forgetLog(project: string | null, opts: { all?: boolean } = {}): { erased: string[] } {
    if (!project && !opts.all) throw new MemoryError('project is required');
    if (project === CHAT_SCOPE) throw new MemoryError('Chat\'s messages are Chat\'s own: memory keeps no copy of them to forget.', 400);
    // "Recently retrieved" goes with the log: the project's threads' calls, and the calls that got a ref into it.
    this.forgetRetrievals(project ? [project] : null);
    if (!this.log) { this.changed(YOU); return { erased: [] }; }
    const ids = project ? [project] : this.log.projects();
    const erased = ids.filter((id) => {
      if (!isLogProject(id)) return false;
      killLogSql(this.log!.pathOf(id));
      return this.log!.erase(id);
    });
    this.changed(YOU);
    return { erased };
  }

  /** A Dispatch project was deleted (its threads went with it): its log file and its retrieval rows are erased. */
  projectDeleted(project: string): void {
    if (!this.log || !isLogProject(project) || !this.log.exists(project)) {
      // No log file: its retrieval rows still go.
      if (this.forgetRetrievals([project]) > 0) this.changed(YOU);
      return;
    }
    this.forgetLog(project);
  }

  private forgetRetrievals(projects: string[] | null): number {
    try { return this.db.open ? retrievalsDb.deleteRetrievalsOf(this.db, projects) : 0; } catch (err) { console.warn('[memory] forget retrievals failed:', err); return 0; }
  }

  // ---- scopes ----

  scopes(): ScopeInfo[] {
    const counts = new Map(store.scopeCounts(this.db).map((c) => [c.scope, c]));
    const s = readMemorySettings(this.db);
    const you = counts.get(YOU);
    const out: ScopeInfo[] = [{ scope: YOU, label: 'You', projectId: null, pages: you?.pages ?? 0, newNotes: you?.newNotes ?? 0, remembered: true, archived: false }];
    const seen = new Set<string>([YOU]);
    for (const p of this.deps.projects()) {
      const scope = projectScope(p.id);
      const c = counts.get(scope);
      if (p.archived && !c) continue;
      seen.add(scope);
      out.push({ scope, label: p.name, projectId: p.id, pages: c?.pages ?? 0, newNotes: c?.newNotes ?? 0, remembered: projectRemembered(s, p.id), archived: p.archived });
    }
    // A scope whose project was deleted keeps its memory until the person deletes it.
    for (const [scope, c] of counts) {
      if (seen.has(scope)) continue;
      const id = scopeProject(scope);
      out.push({ scope, label: id ? `Deleted project ${id.slice(0, 8)}` : scope, projectId: id, pages: c.pages, newNotes: c.newNotes, remembered: false, archived: true });
    }
    return out;
  }

  /** The scopes a thread of this project reads: You, and its project when remembered. */
  readableScopes(sessionId: string | null): MemoryScope[] {
    const out: MemoryScope[] = [YOU];
    if (sessionId && projectRemembered(readMemorySettings(this.db), sessionId)) out.push(projectScope(sessionId));
    return out;
  }

  /** Throws 403 unless a thread may read this scope. */
  checkThreadScope(caller: ThreadCaller, scope: MemoryScope): void {
    if (!this.readableScopes(caller.sessionId).includes(scope)) throw new MemoryError('This thread may use only the memory of "you" and of its own project.', 403);
  }

  // ---- pages (the person) ----

  listPages(scope: MemoryScope) { return store.listPages(this.db, scope); }

  /** A page with the newer notes about it (section 4.3: a correction is visible at once). */
  page(id: number): { page: MemoryPage; notes: MemoryNote[] } {
    const page = store.getPage(this.db, id);
    if (!page || page.status === 'deleted') throw new MemoryError('no such page', 404);
    return { page, notes: this.notesAbout(page) };
  }

  private notesAbout(page: MemoryPage): MemoryNote[] {
    return store.listNotes(this.db, page.scope, { status: 'new', aboutSlug: page.slug, limit: 50 });
  }

  createPage(input: { scope: MemoryScope; slug: string; description?: string; body?: string; pinned?: boolean }): MemoryPage {
    const page = store.createPage(this.db, input, 'user');
    this.changed(page.scope);
    return page;
  }

  updatePage(id: number, patch: { description?: string; body?: string; expectedSha?: string; pinned?: boolean }): MemoryPage {
    let page = store.updatePage(this.db, id, patch, 'user');
    if (typeof patch.pinned === 'boolean') page = store.setPinned(this.db, id, patch.pinned, 'user');
    this.changed(page.scope);
    return page;
  }

  deletePage(id: number): MemoryPage {
    const page = store.deletePage(this.db, id, 'user');
    this.changed(page.scope);
    return page;
  }

  versions(id: number) {
    if (!store.getPage(this.db, id)) throw new MemoryError('no such page', 404);
    return store.listVersions(this.db, id);
  }

  restore(id: number, versionId: number): MemoryPage {
    const page = store.restoreVersion(this.db, id, versionId, 'user');
    this.changed(page.scope);
    return page;
  }

  // ---- notes ----

  notes(scope: MemoryScope, status?: 'new' | 'used' | 'live') { return store.listNotes(this.db, scope, { status: status ?? 'live' }); }

  /** A note the person writes in the Memory tab (works while paused: pause stops automatic saves only). */
  addUserNote(input: { scope: MemoryScope; text: string; about?: string | null }): MemoryNote {
    const note = store.addNote(this.db, { scope: input.scope, text: input.text, aboutSlug: input.about ?? null, origin: 'user', askedByUser: true });
    this.changed(note.scope);
    return note;
  }

  deleteNote(id: number): void {
    const note = store.getNote(this.db, id);
    if (!note || !store.deleteNote(this.db, id)) throw new MemoryError('no such note', 404);
    this.changed(note.scope);
  }

  // ---- search ----

  search(q: string, scopes: MemoryScope[], limit?: number): MemorySearchHit[] { return store.search(this.db, q, scopes, limit); }

  /** Every scope that holds something, for the person's search across all of memory. */
  allScopes(): MemoryScope[] { return this.scopes().map((s) => s.scope); }

  // ---- threads ----

  offRecord(terminalId: string): boolean { return store.isOffRecord(this.db, terminalId); }

  /** How many events the log holds for this thread (the thread menu asks before off the record erases them). */
  threadLogEvents(terminalId: string): number { return this.log?.threadEvents(terminalId) ?? 0; }

  /** Off the record: nothing of the thread is kept from now on, and what its log holds is erased. */
  setOffRecord(terminalId: string, off: boolean): void {
    const t = terminalsDb.getById(this.db, terminalId);
    if (!t) throw new MemoryError('no such thread', 404);
    const was = store.isOffRecord(this.db, terminalId);
    store.setOffRecord(this.db, terminalId, off);
    if (was && !off) { try { this.deps.onBackOn?.([terminalId]); } catch (err) { console.warn('[memory] could not move the log cursor on:', err); } }
    if (off && this.log) {
      for (const project of new Set([t.session_id, ...this.log.projects()])) {
        if (this.log.thread(project, terminalId)) this.log.eraseThread(project, terminalId);
      }
    }
  }

  /** `memory_read` from a thread: a page of its readable scopes by slug (its project first), counted as a read. */
  readForThread(caller: ThreadCaller, slug: string, scope?: 'you' | 'project'): { page: MemoryPage; notes: MemoryNote[] } {
    if (!this.available()) throw new MemoryError('Memory is off.', 403);
    const readable = this.readableScopes(caller.sessionId);
    const order = scope === 'you' ? [YOU] : scope === 'project' ? readable.filter((s) => s !== YOU) : [...readable].reverse();
    for (const sc of order) {
      const page = store.getPageBySlug(this.db, sc, slug);
      if (page && page.status === 'active') {
        store.markRead(this.db, page.id);
        return { page: store.getPage(this.db, page.id)!, notes: this.notesAbout(page) };
      }
    }
    throw new MemoryError(`no page "${slug}" in this thread's memory`, 404);
  }

  // ---- the block ----

  /**
   * The exact text a thread of this project gets ('' when memory is not available): the pointer and the
   * pages the person pinned in You and in this project (design review 2026-11-19: tools first).
   */
  block(sessionId: string | null, _harness?: string): string {
    if (!this.available()) return '';
    const pinned = this.readableScopes(sessionId).flatMap((sc) => store.listPages(this.db, sc)
      .filter((p) => p.status === 'active' && p.pinned)
      .map((p) => ({ slug: p.slug, description: p.description, scope: (sc === YOU ? 'you' : 'project') as 'you' | 'project' })));
    return buildBlock({ pinned, scent: this.logScent(sessionId), cap: readMemorySettings(this.db).blockChars });
  }

  // ---- the index (memory_search with no query) ----

  /** What memory holds for these scopes: the pages, the newest notes, the mirrored entries; each with its source. */
  index(scopes: MemoryScope[]) {
    const pages = scopes.flatMap((sc) => store.listPages(this.db, sc).filter((p) => p.status === 'active')
      .map((p) => ({ kind: 'page' as const, slug: p.slug, description: p.description, scope: sc, pinned: p.pinned, source: 'dispatch' })));
    const notes = scopes.flatMap((sc) => store.listNotes(this.db, sc, { status: 'new', limit: 10 })).sort((a, b) => b.id - a.id).slice(0, 10)
      .map((n) => ({ kind: 'note' as const, id: n.id, text: n.text, about: n.aboutSlug, scope: n.scope, at: n.createdAt, source: 'dispatch' }));
    const entries = store.listMirror(this.db, scopes).slice(0, 50)
      .map((e) => ({ kind: 'entry' as const, ref: `${e.provider}:${e.id}`, title: e.title, description: e.description, scope: e.scope, source: e.provider }));
    return { pages, notes, entries };
  }

  // ---- providers and the mirror (spec 4.8) ----

  private provider(id: string): MemoryProvider {
    const p = this.deps.providers?.[id as ProviderId];
    if (!p) throw new MemoryError(`no memory provider "${id}"`, 404);
    return p;
  }

  /** The provider view of a scope: a project needs its working folder. */
  private providerScope(scope: MemoryScope): ProviderScope | null {
    if (scope === YOU) return { scope: 'you' };
    const id = scopeProject(scope);
    const row = id ? this.db.prepare('SELECT working_dir FROM sessions WHERE id = ?').get(id) as { working_dir: string } | undefined : undefined;
    return row ? { scope: scope as `project:${string}`, workingDir: row.working_dir } : null;
  }

  /** The providers with their state, the Dispatch switch, and how many entries the mirror holds. */
  providersInfo(sessionId: string | null): ProviderInfo[] {
    const s = readMemorySettings(this.db);
    const ref = sessionId ? this.providerScope(projectScope(sessionId)) : null;
    const scopes = this.readableScopes(sessionId);
    return Object.values(this.deps.providers ?? {}).map((p) => {
      const harness = p.id !== 'dispatch';
      return {
        id: p.id, label: p.label, status: p.status(ref), capabilities: p.capabilities,
        reading: !harness || (p.capabilities.scopes.length > 0 && providerRead(s, p.id)),
        entries: harness ? store.listMirror(this.db, scopes, p.id).length : scopes.reduce((n, sc) => n + store.listPages(this.db, sc).length, 0),
      };
    });
  }

  /**
   * Make the mirror equal to the files (spec 4.8): for each harness provider that Dispatch reads, each
   * scope (You and the remembered projects; only the given project when a thread settled). A provider that
   * Dispatch does not read loses its rows. Nothing is read while memory is off. Returns the rows changed.
   */
  syncProviders(opts: { sessionId?: string } = {}): number {
    if (!this.available() || !this.deps.providers || !this.db.open) return 0;
    const s = readMemorySettings(this.db);
    const scopes: MemoryScope[] = opts.sessionId
      ? this.readableScopes(opts.sessionId)
      : [YOU, ...this.deps.projects().filter((p) => !p.archived && projectRemembered(s, p.id)).map((p) => projectScope(p.id))];
    let changed = 0;
    for (const id of HARNESS_PROVIDERS) {
      const p = this.deps.providers[id];
      if (!p) continue;
      if (!providerRead(s, id)) { changed += store.clearMirror(this.db, id); continue; }
      for (const sc of scopes) {
        const kind = sc === YOU ? 'you' : 'project';
        if (!p.capabilities.scopes.includes(kind)) continue;
        const ref = this.providerScope(sc);
        if (!ref) continue;
        let entries: ProviderEntry[];
        try { entries = p.list(ref); } catch (err) { console.warn(`[memory] could not read ${id}:`, err); continue; }
        changed += store.syncMirror(this.db, id, sc, entries.map((e) => ({ ...e, path: null })));
      }
    }
    if (changed) this.changed(YOU);
    return changed;
  }

  /** "Dispatch reads this provider" (the harness's own switch is not touched). */
  setProviderRead(id: string, on: boolean): ProviderInfo[] {
    if (!(HARNESS_PROVIDERS as readonly string[]).includes(id) || id === 'opencode') throw new MemoryError('this provider has no memory to read');
    updateMemorySettings(this.db, { providers: { [id]: on } });
    if (on) this.syncProviders(); else if (store.clearMirror(this.db, id)) this.changed(YOU);
    return this.providersInfo(null);
  }

  entries(scopes: MemoryScope[], provider?: string) { return store.listMirror(this.db, scopes, provider); }

  /** One mirrored entry; a thread only in its own scopes; Chat (`reader`) in You and the remembered projects. */
  entry(id: number, caller: ThreadCaller | null, reader = false): store.MirrorRow {
    const e = store.getMirror(this.db, id);
    if (!e) throw new MemoryError('no such entry', 404);
    if (caller) this.checkThreadScope(caller, e.scope);
    if (reader && !this.readerScopes(null).includes(e.scope)) throw new MemoryError('no such entry', 404);
    return e;
  }

  /**
   * Write-through from the screen (the person only): the provider re-reads its file and compares the sha;
   * a changed file is a conflict and nothing is written (the file always wins). Then the scope is synced.
   */
  writeEntry(providerId: string, scope: MemoryScope, input: { rel?: string; title?: unknown; description?: unknown; text?: unknown }, expectedSha: string | null): EntryWriteAnswer {
    const p = this.provider(providerId);
    if (!p.write || p.capabilities.write === 'none') throw new MemoryError(`${p.label} cannot be written from Dispatch`, 400);
    const ref = this.providerScope(scope);
    if (!ref) throw new MemoryError('bad scope', 400);
    const text = typeof input.text === 'string' ? input.text : '';
    if (!text.trim()) throw new MemoryError('empty entry');
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : text.trim().split('\n')[0].slice(0, 60);
    const r = p.write(ref, { rel: input.rel, title, description: typeof input.description === 'string' ? input.description : '', text }, expectedSha);
    if (!r.ok) return r;
    this.syncProviders({ sessionId: scopeProject(scope) ?? undefined });
    const row = store.listMirror(this.db, [scope], providerId).find((e) => e.rel === r.rel) ?? null;
    return { ok: true, entry: row };
  }

  /** Delete through the provider (the file, and its index line for Claude), when the file is the one the person saw. */
  removeEntry(id: number, expectedSha: string): EntryWriteAnswer {
    const e = this.entry(id, null);
    const p = this.provider(e.provider);
    if (!p.remove || !p.capabilities.delete) throw new MemoryError(`${p.label} entries cannot be deleted from Dispatch`, 400);
    const ref = this.providerScope(e.scope);
    if (!ref) throw new MemoryError('bad scope', 400);
    const r = p.remove(ref, e.rel, expectedSha);
    if (!r.ok) return r;
    this.syncProviders({ sessionId: scopeProject(e.scope) ?? undefined });
    return { ok: true, entry: null };
  }

  /** The prompt parts for a spawn, beside the skills (daemon/build.ts). */
  injection(sessionId: string | null, harness: string): string[] {
    const text = this.block(sessionId, harness);
    return text ? [text] : [];
  }
}
