/**
 * One shared copy of each remote integration, run by the daemon (docs/integrations.md "One shared copy").
 *
 * Before this, every thread (and Chat, and Talk) ran its own `npx mcp-remote` pair per remote row. Now
 * the daemon runs ONE mcp-remote per enabled remote row and speaks MCP to it over stdio. A thread reaches
 * it through the loopback route POST /api/integrations/mcp/<name> with its own key, the same pattern as
 * the company tools on a hosted box (os/tools-proxy.ts):
 *
 *   thread CLI --HTTP + thread key (or the stdio bridge)--> daemon route --stdio JSON-RPC--> mcp-remote --> server
 *
 * The daemon owns the connection, so it is also the one place that:
 *   - signs in (signIn: a run that may open a browser on this Mac, then the normal copy starts),
 *   - knows when a sign-in is missing or ended, and shows it on the card (status),
 *   - hides the tools the row hides (and passes --ignore-tool too).
 *
 * The normal copy never opens a browser: its PATH starts with a folder whose `open` does nothing, and
 * when mcp-remote asks for a sign-in anyway (a refresh that failed, access taken back) the daemon stops
 * it and marks the row "needs sign-in". Only the Sign in button starts a run with a real browser.
 *
 * JSON-RPC ids: every request a thread sends gets a daemon id on the way in and its own id back on the
 * way out, so many threads share one session. Each thread's `initialize` is answered from the shared
 * session's own answer; `notifications/tools/list_changed` from the server goes to every open event
 * stream of that row.
 */
import { execFile, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import type { Integration } from '../db/integrations.js';
import type { McpServerSpec } from '../mcp/injection.js';
import { buildLaunch, integrationLogPath, openIntegrationLog, pipeRedacted, pruneIntegrationLogs, redactor, unsafeValues, type LaunchSpec } from './launcher.js';
import { filterHiddenTools, serverUrlHash, toolHidden, type SignInFacts } from './remote-auth.js';
import { defaultCallbackPort, runDirectSignIn } from './oauth-sign-in.js';
import { findSecretRefs, substituteSecretRefs } from './secret-refs.js';
import { probeRemote } from './probe.js';
import { inheritedEnv } from '../platform/inherited-env.js';

type Json = Record<string, any>;

export type SharedState = 'idle' | 'starting' | 'connected' | 'needs_sign_in' | 'signing_in' | 'error';

/** What the card shows. No value from a token or a secret is ever in it. */
export interface IntegrationStatus {
  state: SharedState;
  /** Plain words for the person. */
  message?: string;
  /** When the state last changed (ISO). */
  since?: string;
  /** The last start of the shared copy: when, and whether it connected. */
  lastStart?: { at: string; ok: boolean };
  /** When mcp-remote last wrote this row's sign-in (a sign-in or a refresh), ISO. */
  signedInAt?: string;
  /** When the current access token ends (it is refreshed before then if it can be), ISO. */
  tokenExpiresAt?: string;
  /** How many tools threads get (after the hidden ones). */
  tools?: number;
  /** The last problem with a refresh, while the connection still works. */
  warning?: string;
}

export interface SharedProxyDeps {
  /** The current rows (read at each use, so a change applies at the next start). */
  list: () => Integration[];
  /** mcp-remote's sign-in facts for a row (IntegrationsService.signInOf). */
  signInOf: (i: Integration) => SignInFacts;
  /** Each `${NAME}` the row references, resolved (Doppler first, then the daemon env). Names it could not find are left out. */
  resolve: (names: string[]) => Promise<Record<string, string>>;
  /** The daemon's data folder: logs go to <dir>/logs/integrations, the no-browser folder to <dir>/run. */
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
  /** Tests: replace `npx -y mcp-remote@…` with another command (args after it are mcp-remote's). */
  command?: { command: string; args: string[] };
  /** Wait for the server's `initialize` answer (ms). */
  startTimeoutMs?: number;
  /** Wait for the person to finish a sign-in in the browser (ms). */
  signInTimeoutMs?: number;
  /** Wait for one forwarded request other than a tool call (ms). */
  callTimeoutMs?: number;
  /** Wait for one tool call (ms). Default: toolCallTimeoutMs(env), 2 minutes. */
  toolCallTimeoutMs?: number;
  /** Tests: the most a thread request waits for its row to start (ms). */
  ensureWaitMs?: number;
  /** Whether threads use the shared copy now (false under DISPATCH_SHARED_INTEGRATIONS=0): Sign in then starts no copy after it. */
  serving?: () => boolean;
  /** After a failed start, wait this long before the next try (ms). */
  retryAfterMs?: number;
  /**
   * mcp-remote's sign-in folder for a row (IntegrationsService.signInDirOf). With it, Sign in on an
   * OAuth row with a client id runs the sign-in in the daemon (oauth-sign-in.ts) and saves the token there.
   */
  signInDirOf?: (i: Integration) => string;
  /** Tests: the fetch of the daemon's own sign-in. */
  fetch?: typeof fetch;
  /** Tests: open a sign-in page; resolves false when no browser started. */
  openBrowser?: (url: string) => Promise<boolean>;
  /**
   * Record on the row that it signs in with OAuth (IntegrationsService.markOAuth), when a check or a
   * start finds that the server asks for a sign-in. The card then keeps its Sign in button and a
   * thread never starts a copy that can only fail. Returns the updated row.
   */
  markOAuth?: (i: Integration) => Integration | null;
}

/** The default wait for one tool call: a stuck call returns an error to the thread instead of holding it. */
export const TOOL_CALL_TIMEOUT_MS = 120_000;

/** The wait for one tool call: DISPATCH_INTEGRATION_CALL_TIMEOUT_MS (1 s or more), else 2 minutes. */
export function toolCallTimeoutMs(env: NodeJS.ProcessEnv): number {
  const n = Number(env.DISPATCH_INTEGRATION_CALL_TIMEOUT_MS);
  // Above 2^31 - 1 ms Node fires a timer at once: such a value is ignored.
  return Number.isFinite(n) && n >= 1000 && n <= 2_147_483_647 ? Math.floor(n) : TOOL_CALL_TIMEOUT_MS;
}

/** A caller's value in a log line: one line, at most 80 characters. */
export function logSafe(v: unknown): string {
  let t: string;
  try { t = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); } catch { t = '?'; }
  return t.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').slice(0, 80);
}

const waited = (ms: number): string => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

/** The protocol version the daemon's own session asks for, and the versions it answers a thread with. */
const PROTOCOL = '2025-06-18';
/** The most requests that may wait on one shared session, and the most messages in one batch. */
const MAX_PENDING = 256;
export const MAX_BATCH = 32;
/** The requests besides tools/call whose result can be a question with a state (MCP 2026-07-28). */
const QUESTION_METHODS = new Set(['prompts/get', 'resources/read']);
const KNOWN_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const CAPS_KEY = 'io.modelcontextprotocol/clientCapabilities';
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
/** The version that brought questions in a result (`input_required`). Its fields go only to a server that supports it. */
const QUESTION_PROTOCOL = '2026-07-28';
/** The wait for a server's `server/discover` answer, and how long a "no" counts (a server can be updated while the copy runs). */
const DISCOVER_TIMEOUT_MS = 5_000;
const DISCOVER_AGAIN_MS = 10 * 60_000;
/** How many question rounds one call may take before Dispatch gives up on it (a server that asks again after each answer). */
const MAX_QUESTION_ROUNDS = 3;

/**
 * The way back to the caller of one request (the route). `key`: the caller's own key handle, the same for all
 * its requests. `ask`: send the caller a question as an older client knows it (an `elicitation/create` request
 * on the call's event stream, MCP 2025-06-18) and wait for its answer; null when the caller went away.
 */
export interface CallerChannel {
  key?: string;
  ask?: (params: Json) => Promise<Json | null>;
}

/** The marker mcp-remote 0.14.3 prints before it opens a browser for a sign-in. */
const AUTH_MARKER = /Please authorize this client by visiting/;
const REFRESH_FAILED = /Proactive token refresh failed|Token refresh failed|refresh.*(invalid_grant|failed)/i;
const NO_BROWSER = /Could not open a browser automatically/;

/** A row's start settings: a change means the shared copy starts again. */
function fingerprint(i: Integration): string {
  return JSON.stringify([i.url, i.headers, i.env, i.auth]);
}

/** The words a person reads when a row needs a sign-in. */
export function signInNeededMessage(name: string, reason?: string): string {
  const why = reason === 'expired' ? 'The sign-in ended' : reason === 'scopes_changed' ? 'The requested scopes changed since the last sign-in' : reason === 'refused' ? 'The server asked for a new sign-in' : 'It is not signed in yet';
  return `${why}. Open Settings > Integrations > ${name} and click Sign in.`;
}

/** The instructions a thread's server gets while the row needs a sign-in. */
function signInNotice(name: string): string {
  return `The "${name}" integration needs a sign-in, so it has no tools right now. If a request needs it, tell the person to open Settings > Integrations > ${name} in Dispatch and click Sign in. Its tools then reach new threads (and this one, if the harness loads new tools while it runs).`;
}

class Connection {
  state: SharedState = 'idle';
  message: string | undefined;
  since = new Date().toISOString();
  lastStart: { at: string; ok: boolean } | undefined;
  warning: string | undefined;
  tools: number | undefined;
  child: ChildProcess | null = null;
  init: Json | null = null;
  /** Whether the server behind this child supports QUESTION_PROTOCOL (takesQuestionFields): asked once, and again after `until`. */
  questionFields: { child: ChildProcess; until: number; answer: Promise<boolean> } | null = null;
  print = '';
  mode: 'normal' | 'sign_in' = 'normal';
  failedAt = 0;
  /** When the server refused the sign-in (the marker): no new start until a newer sign-in is saved. */
  refusedAt = 0;
  /** Who asks a question now (sealQuestion): new at every start of the child, and at a sign-in to the same address. */
  asks = randomUUID();
  private nextId = 1;
  private pending = new Map<number, { resolve: (m: Json) => void; timer: NodeJS.Timeout; at: number; what: string }>();
  /** The shared copy's log, one timestamped line per request and reply (no arguments, no results). */
  trace: ((line: string) => void) | null = null;
  ready: Promise<void> | null = null;
  stopping = false;
  /** Moves on at every start and stop; a start whose generation is gone stops where it is. */
  gen = 0;
  /** The daemon's own sign-in in flight (Sign in on a row with a client id); a stop ends it. */
  abort: AbortController | null = null;

  constructor(readonly id: string, readonly name: string) {}

  send(m: Json): void { try { this.child?.stdin?.write(JSON.stringify(m) + '\n'); } catch { /* the exit handler ends the pending */ } }

  request(method: string, params: unknown, timeoutMs: number, meta: { caller?: string; callerId?: unknown } = {}): Promise<Json> {
    // One shared session serves every thread: a bound on what may wait at once.
    if (this.pending.size >= MAX_PENDING) return Promise.resolve({ error: { code: -32000, message: `Too many requests to the ${this.name} server at once. Try again shortly.` } });
    return new Promise((resolve) => {
      const id = this.nextId++;
      const tool = method === 'tools/call' && typeof (params as Json | undefined)?.name === 'string' ? ` ${this.safe((params as Json).name)}` : '';
      const who = meta.caller ? ` from ${meta.caller}${'callerId' in meta ? ` id ${this.safe(meta.callerId)}` : ''}` : '';
      const what = `${this.safe(method)}${tool}${who}`;
      const at = Date.now();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.note(`no answer to #${id} ${what} after ${Date.now() - at} ms: gave up`);
        if (method !== 'tools/call') return resolve({ error: { code: -32001, message: `No answer from the ${this.name} server in ${waited(timeoutMs)}.` } });
        // Tell the server the call is given up on (it may stop it), and say plainly that it may still happen.
        this.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'Dispatch stopped waiting for this call' } });
        resolve({ error: { code: -32001, message: `No answer from the ${this.name} server in ${waited(timeoutMs)}, so Dispatch stopped waiting. The call may still finish on the server: check its result before you repeat a change.` } });
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, timer, at, what });
      this.note(`-> #${id} ${what} (${this.pending.size} waiting)`);
      this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  /** Redacts the row's resolved secret values (set at each start). */
  redact: (text: string) => string = (text) => text;

  /** A caller's value for a log line: redacted first (a cut secret would not match), then one short line. */
  safe(v: unknown): string {
    let t: string;
    try { t = typeof v === 'string' ? v : JSON.stringify(v) ?? String(v); } catch { t = '?'; }
    return logSafe(this.redact(t));
  }

  /** One timestamped line in the shared copy's log. */
  note(text: string): void { try { this.trace?.(`${new Date().toISOString()} [dispatch] ${text}\n`); } catch { /* logging never breaks a call */ } }

  /** The daemon id of a request a thread sent, for `notifications/cancelled`. */
  answer(m: Json): boolean {
    const p = typeof m.id === 'number' ? this.pending.get(m.id) : undefined;
    if (!p) { this.note(`<- a reply for #${this.safe(m.id)} that nothing waits for (answered late, or not a daemon id)`); return false; }
    clearTimeout(p.timer);
    this.pending.delete(m.id);
    this.note(`<- #${m.id} ${p.what} in ${Date.now() - p.at} ms: ${m.error ? `error ${typeof m.error.code === 'number' ? m.error.code : ''}`.trim() : m.result?.isError ? 'tool error' : 'ok'}`);
    p.resolve(m);
    return true;
  }

  failAll(message: string): void {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); this.note(`ended #${id} ${p.what} after ${Date.now() - p.at} ms: ${message}`); p.resolve({ error: { code: -32000, message } }); this.pending.delete(id); }
  }

}

export class SharedIntegrations {
  private conns = new Map<string, Connection>();
  /** Per row: the exit of the last stopped child's process group. A new copy of the row waits for it (the callback port). */
  private exiting = new Map<string, Promise<void>>();
  /** Per row: the thread requests held right now (admission bound, MAX_PENDING). */
  private held = new Map<string, number>();
  private listeners = new Set<(name: string) => void>();
  /** The sign-ins that run now: until they end, no answer goes out on a row with the same address (openAnswer). */
  private signIns = new Set<{ url: string }>();
  /** Callers (key handles) whose `initialize` said they can show a form question (MCP 2025-06-18 elicitation). */
  private formCallers = new Map<string, true>();
  /** Per row: the check in flight (check), so two at once make one probe. */
  private checks = new Map<string, Promise<IntegrationStatus | null>>();
  private readonly startTimeoutMs: number;
  private readonly signInTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly retryAfterMs: number;
  private readonly toolCallTimeoutMs: number;

  constructor(private deps: SharedProxyDeps) {
    this.startTimeoutMs = deps.startTimeoutMs ?? 90_000;
    this.signInTimeoutMs = deps.signInTimeoutMs ?? 330_000;
    this.callTimeoutMs = deps.callTimeoutMs ?? 180_000;
    this.retryAfterMs = deps.retryAfterMs ?? 30_000;
    // A call given up on may still happen on the server: the error says so. Two minutes covers the
    // slowest answers measured (Gmail search 46 s, 2026-12-03); a stuck call no longer holds a thread.
    this.toolCallTimeoutMs = deps.toolCallTimeoutMs ?? toolCallTimeoutMs(deps.env ?? process.env);
  }

  /** A thread's server entry for a remote row: loopback HTTP with the key, or the stdio bridge. */
  specFor(i: Integration, daemonApi: string, bridgePath: string): McpServerSpec | null {
    if (i.type !== 'remote' || !i.url || !daemonApi) return null;
    const route = `/api/integrations/mcp/${encodeURIComponent(i.name)}`;
    return {
      name: i.name,
      command: process.execPath,
      args: [bridgePath],
      env: { DISPATCH_API: daemonApi, DISPATCH_MCP_PATH: route, DISPATCH_MCP_NAME: i.name },
      authEnv: true,
      http: { url: `${daemonApi.replace(/\/+$/, '')}${route}` },
    };
  }

  /** The row a name serves: enabled and remote, else null. */
  rowNamed(name: string): Integration | null {
    return this.deps.list().find((r) => r.name === name && r.enabled && r.type === 'remote' && !!r.url) ?? null;
  }

  /** A log line for a caller that hung up before its answer (the route): its request ids, redacted and cut. */
  noteClosed(i: Integration, caller: string, ids: unknown[]): void {
    const c = this.conns.get(i.id);
    c?.note(`${caller} closed its request (id ${ids.slice(0, 8).map((x) => c.safe(x)).join(', ')}) before the answer was sent`);
  }


  /**
   * A sign-in to this address started or ended: every row with it can have another account now, so their open questions
   * end. By the address alone: two rows can use one saved sign-in through two names of one folder, and a question too
   * many is better than an answer under another account.
   */
  private endQuestions(url: string): void {
    for (const r of this.deps.list()) { const c = r.url === url ? this.conns.get(r.id) : undefined; if (c) c.asks = randomUUID(); }
  }

  onListChanged(cb: (name: string) => void): () => void { this.listeners.add(cb); return () => this.listeners.delete(cb); }
  private listChanged(name: string): void { for (const cb of this.listeners) { try { cb(name); } catch { /* a listener never breaks the proxy */ } } }

  private conn(i: Integration): Connection {
    let c = this.conns.get(i.id);
    if (c && c.name !== i.name) { void this.stopConn(c); c = undefined; }
    if (!c) { c = new Connection(i.id, i.name); this.conns.set(i.id, c); }
    return c;
  }

  private set(c: Connection, state: SharedState, message?: string): void {
    if (c.state !== state || c.message !== message) c.since = new Date().toISOString();
    c.state = state;
    c.message = message;
  }

  /** The card's facts for a remote row (null for a local command row). */
  status(i: Integration): IntegrationStatus | null {
    if (i.type !== 'remote') return null;
    const c = this.conns.get(i.id);
    let facts: SignInFacts | null = null;
    try { facts = this.deps.signInOf(i); } catch { facts = null; }
    let state: SharedState = c?.state ?? 'idle';
    let message = c?.message;
    // Not started yet: an OAuth row with no usable sign-in says so before any thread asks.
    if ((!c || c.state === 'idle') && i.auth?.oauth && facts?.state === 'needs_sign_in') {
      state = 'needs_sign_in';
      message = signInNeededMessage(i.name, facts.reason);
    }
    const iso = (n?: number) => (typeof n === 'number' && Number.isFinite(n) ? new Date(n).toISOString() : undefined);
    const hasTokens = facts && (facts.state === 'signed_in' || facts.savedAt !== undefined);
    return {
      state,
      ...(message ? { message } : {}),
      ...(c?.since && c.state !== 'idle' ? { since: c.since } : {}),
      ...(c?.lastStart ? { lastStart: c.lastStart } : {}),
      ...(hasTokens && facts?.savedAt ? { signedInAt: iso(facts.savedAt) } : {}),
      ...(hasTokens && facts?.expiresAt ? { tokenExpiresAt: iso(facts.expiresAt) } : {}),
      ...(c?.tools !== undefined && c.state === 'connected' ? { tools: c.tools } : {}),
      ...(c?.warning ? { warning: c.warning } : {}),
    };
  }

  /** Stop the copies of rows that are gone, off, renamed or changed; the next use starts them again. */
  sync(): void {
    const rows = new Map(this.deps.list().map((r) => [r.id, r]));
    for (const c of [...this.conns.values()]) {
      const r = rows.get(c.id);
      if (!r || !r.enabled || r.type !== 'remote' || r.name !== c.name || (c.print !== '' && c.print !== fingerprint(r))) {
        const name = c.name;
        void this.stopConn(c);
        this.conns.delete(c.id);
        this.listChanged(name);
      }
    }
  }

  stopAll(): void { for (const c of this.conns.values()) void this.stopConn(c); this.conns.clear(); }

  /**
   * Stop the connection's child and every start in flight (the generation moves on). The child runs
   * in its own process group (npx, then mcp-remote under it), so the whole group gets the signal, and
   * a KILL after a grace period. Resolves when the group leader has exited.
   */
  private stopConn(c: Connection, opts: { keepReady?: boolean } = {}): Promise<void> {
    c.gen++;
    c.stopping = true;
    c.abort?.abort();
    c.abort = null;
    const child = c.child;
    c.child = null;
    c.init = null;
    // Inside a chain that starts the next copy itself (Sign in), `ready` stays set, so a thread's
    // request waits for that copy instead of starting one of its own.
    if (!opts.keepReady) c.ready = null;
    c.failAll(`The ${c.name} connection stopped.`);
    if (!child) return this.exiting.get(c.id) ?? Promise.resolve();
    return this.trackExit(c.id, endChild(child));
  }

  /** Remember a row's process group cleanup; the next copy of the row waits for all of it. */
  private trackExit(id: string, ending: Promise<void>): Promise<void> {
    const before = this.exiting.get(id) ?? Promise.resolve();
    const tracked: Promise<void> = Promise.all([before, ending]).then(() => { if (this.exiting.get(id) === tracked) this.exiting.delete(id); });
    this.exiting.set(id, tracked);
    return tracked;
  }

  /** The connection is still the one for its row, and the row is still on: the current row, else null. */
  private ownRow(c: Connection): Integration | null {
    if (this.conns.get(c.id) !== c) return null;
    const r = this.deps.list().find((x) => x.id === c.id);
    return r && r.enabled && r.type === 'remote' && r.url && r.name === c.name ? r : null;
  }

  /** Run `start` as the connection's one start in flight. */
  private run(c: Connection, body: () => Promise<void>): Promise<void> {
    const p: Promise<void> = body().finally(() => { if (c.ready === p) c.ready = null; });
    c.ready = p;
    return p;
  }

  /**
   * Start the shared copy if it is not running (and not held back), and wait for it up to `waitMs`.
   * Returns the connection; its state says whether it is usable.
   */
  async ensure(i: Integration, waitMs: number): Promise<Connection> {
    const c = this.conn(i);
    if (c.child && c.print !== fingerprint(i)) await this.stopConn(c);
    if (c.state === 'connected' && c.child) return c;
    if (c.state === 'signing_in') return c; // the sign-in run starts the normal copy when it ends
    if (c.state === 'needs_sign_in' && c.refusedAt) {
      const saved = this.deps.signInOf(i).savedAt ?? 0;
      if (saved <= c.refusedAt) return c;
      c.refusedAt = 0;
    }
    if (!c.ready) {
      if (c.state === 'error' && Date.now() - c.failedAt < this.retryAfterMs) return c;
      void this.run(c, () => this.start(c, i, 'normal'));
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([c.ready, new Promise<void>((r) => { timer = setTimeout(r, waitMs); timer.unref?.(); })]);
    if (timer) clearTimeout(timer);
    return c;
  }

  /**
   * The check (docs/integrations.md "Check"): what the row's card should say, found now, with no
   * thread involved. Called when a row is added, turned on or changed, when Settings > Integrations
   * opens, and by Retry. `retry`: ask again now, also inside the wait after a failed start.
   *
   *   - A signed-in row: its shared copy starts (or is already up), and the card gets its tool count;
   *     a sign-in the server no longer takes shows as "needs sign-in" (the marker, in start).
   *   - An OAuth row with no usable sign-in: "needs sign-in" at once, no request.
   *   - Any other row: one bare `initialize` (probe.ts). A 401 means a sign-in: the row is marked
   *     OAuth and shows Sign in. No answer is an error with the reason. Any other answer starts the
   *     shared copy, as a thread's first use would.
   */
  check(i: Integration, opts: { retry?: boolean; waitMs?: number } = {}): Promise<IntegrationStatus | null> {
    if (i.type !== 'remote' || !i.url) return Promise.resolve(null);
    const running = this.checks.get(i.id);
    if (running) return running;
    const p: Promise<IntegrationStatus | null> = this.checkOnce(i, opts).finally(() => { if (this.checks.get(i.id) === p) this.checks.delete(i.id); });
    this.checks.set(i.id, p);
    return p;
  }

  private async checkOnce(i: Integration, opts: { retry?: boolean; waitMs?: number }): Promise<IntegrationStatus | null> {
    const current = (): Integration => this.deps.list().find((r) => r.id === i.id) ?? i;
    if (!i.enabled) return this.status(i);
    const c = this.conn(i);
    if (c.state === 'signing_in') return this.status(i);
    if (c.state === 'connected' && c.child && c.print === fingerprint(i)) return this.status(i);
    if (opts.retry && c.state === 'error') { c.failedAt = 0; this.set(c, 'idle', undefined); }
    let facts: SignInFacts | null = null;
    try { facts = this.deps.signInOf(i); } catch { facts = null; }
    if (facts?.state !== 'signed_in') {
      if (i.auth?.oauth) return this.status(i); // known: it needs a sign-in, and Sign in is on the card
      const names = findSecretRefs(i);
      let values: Record<string, string> = {};
      try { values = names.length ? await this.deps.resolve(names) : {}; } catch { values = {}; }
      const missing = names.filter((n) => !Object.hasOwn(values, n));
      if (missing.length) { this.failStart(c, `Cannot resolve ${missing.map((n) => '${' + n + '}').join(', ')}: not set in Doppler or the daemon environment.`); return this.status(current()); }
      const headers = Object.fromEntries(Object.entries(i.headers ?? {}).map(([k, v]) => [k, substituteSecretRefs(v, values)]));
      const probe = await probeRemote(i.url!, headers, this.deps.fetch ?? fetch);
      if (this.conns.get(c.id) !== c) return this.status(current()); // the row was removed, changed or turned off while it waited
      let host = i.url!;
      try { host = new URL(i.url!).host; } catch { /* the whole URL */ }
      if (probe.kind === 'unreachable') {
        this.failStart(c, `Dispatch could not reach ${host}: ${probe.reason}. Check the URL and the network, then click Retry.`);
        c.failedAt = 0; // only a failed start holds back a thread's own try; a probe that got no answer does not
        return this.status(current());
      }
      if (probe.kind === 'auth_required') {
        const keyed = Object.keys(i.headers ?? {}).some((k) => /^(authorization|x-api-key|api-key)$/i.test(k));
        if (!probe.oauth && keyed) {
          this.failStart(c, `The server at ${host} refused the key in the headers (HTTP 401). Check the header value, then click Retry.`);
          return this.status(current());
        }
        let row: Integration | null = i;
        try { row = this.deps.markOAuth?.(i) ?? i; } catch { row = i; }
        this.set(c, 'needs_sign_in', signInNeededMessage(i.name, 'none'));
        return this.status(row ?? current());
      }
    }
    await this.ensure(current(), opts.waitMs ?? 20_000);
    return this.status(current());
  }

  /**
   * The Sign in button: stop the shared copy, sign in, and then start the normal copy again. Returns
   * at once. A second click while a sign-in runs changes nothing.
   *
   * A row with OAuth on and its own client id signs in in the daemon (oauth-sign-in.ts): the server
   * need not ask for a sign-in first. Every other row, and a server with no protected-resource
   * metadata, gets one mcp-remote run with a real browser and a long sign-in wait.
   */
  signIn(i: Integration): IntegrationStatus | null {
    if (i.type !== 'remote' || !i.url) return null;
    const c = this.conn(i);
    if (c.state === 'signing_in') return this.status(i);
    const stopped = this.stopConn(c);
    const gen = c.gen; // any later stop (row off, removed, changed) moves it on
    c.refusedAt = 0;
    this.set(c, 'signing_in', 'Starting the sign-in…');
    const run = { url: i.url };
    this.signIns.add(run);
    this.endQuestions(run.url);
    /** The generation to go on with after the sign-in, or null when there is none. */
    const steps = async (): Promise<number | null> => {
      await stopped;
      const row = this.ownRow(c);
      if (c.gen !== gen || !row) return null;
      if (row.auth?.oauth && row.auth.clientId && this.deps.signInDirOf) {
        const direct = await this.directSignIn(c, row, gen);
        if (direct === 'stopped' || direct === 'failed') return null;
        if (direct === 'signed_in') return gen;
        // 'fallback': the server publishes no metadata; mcp-remote's own run is the way left.
      }
      const stuck = this.dropStaleToken(row);
      if (stuck) { this.failStart(c, stuck); return null; }
      await this.start(c, row, 'sign_in');
      return c.gen !== gen + 1 || c.state !== 'connected' || c.mode !== 'sign_in' ? null : gen + 1;
    };
    void this.run(c, async () => {
      let next: number | null = null;
      try { next = await steps(); } finally {
        // Also after a failure or a stop: the new sign-in may be saved, until the stopped process is gone.
        if (next === null) await this.exiting.get(c.id);
        this.signIns.delete(run);
        this.endQuestions(run.url);
      }
      if (next !== null) await this.afterSignIn(c, next);
    });
    return this.status(i);
  }

  /**
   * Signed in: the normal copy starts with the new sign-in. `gen` is the connection's generation now
   * (any stop in between moves it on). `starting` and the kept `ready` make a thread's request in
   * this gap wait for that copy.
   */
  private async afterSignIn(c: Connection, gen: number): Promise<void> {
    if (this.deps.serving && !this.deps.serving()) {
      // Threads run their own copies (the way back): no shared copy would have a user.
      await this.stopConn(c, { keepReady: true });
      this.set(c, 'idle', undefined);
      return;
    }
    this.set(c, 'starting', undefined);
    await this.stopConn(c, { keepReady: true });
    const now = this.ownRow(c);
    if (c.gen !== gen + 1 || !now) return;
    await this.start(c, now, 'normal');
  }

  /**
   * Before mcp-remote's sign-in run: a token Dispatch counts as "scopes changed" may be one mcp-remote
   * still accepts (no record of its scopes), and then the run would keep it and save nothing new. The
   * person asked to sign in, so that token goes.
   */
  private dropStaleToken(i: Integration): string | null {
    if (!this.deps.signInDirOf || !i.url) return null;
    let facts: SignInFacts | null = null;
    try { facts = this.deps.signInOf(i); } catch { return null; }
    if (facts?.reason !== 'scopes_changed') return null;
    try { fs.unlinkSync(path.join(this.deps.signInDirOf(i), `${serverUrlHash(i.url, i.headers)}_tokens.json`)); } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') return `The old sign-in for this row could not be removed (${code ?? 'error'}), so a new one cannot replace it. Check the sign-in folder's permissions.`;
    }
    return null;
  }

  /** The daemon's own sign-in for a row with a client id. 'fallback': no metadata, use mcp-remote's run. */
  private async directSignIn(c: Connection, i: Integration, gen: number): Promise<'signed_in' | 'fallback' | 'failed' | 'stopped'> {
    const live = () => c.gen === gen && this.conns.get(c.id) === c;
    const auth = i.auth!;
    c.print = fingerprint(i); // a change of the row from now on stops this sign-in
    const names = findSecretRefs(i);
    let values: Record<string, string> = {};
    try { values = names.length ? await this.deps.resolve(names) : {}; } catch { values = {}; }
    if (!live()) return 'stopped';
    const missing = names.filter((n) => !Object.hasOwn(values, n));
    if (missing.length) { this.failStart(c, `Cannot resolve ${missing.map((n) => '${' + n + '}').join(', ')}: not set in Doppler or the daemon environment.`); return 'failed'; }
    const secretRef = auth.clientSecret ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(auth.clientSecret)?.[1] : undefined;
    const clientSecret = secretRef ? values[secretRef] : undefined;

    const hash = serverUrlHash(i.url!, i.headers);
    const headers = Object.fromEntries(Object.entries(i.headers ?? {}).map(([k, v]) => [k, substituteSecretRefs(v, values)]));
    const logFile = integrationLogPath(this.deps.dataDir, `${i.name}-shared`, process.pid);
    let log: ReturnType<typeof openIntegrationLog> | null = null;
    try { pruneIntegrationLogs(this.deps.dataDir, `${i.name}-shared`); } catch { /* best effort */ }
    try { log = openIntegrationLog(logFile); } catch { log = null; }
    const redact = redactor(Object.values(values));
    const write = (line: string) => log?.write(redact(`${line}\n`));
    write(`--- ${new Date().toISOString()} sign-in in the daemon started ---`);
    const abort = new AbortController();
    c.abort = abort;
    try {
      const r = await runDirectSignIn({
        serverUrl: i.url!,
        clientId: auth.clientId!,
        ...(clientSecret ? { clientSecret } : {}),
        ...(auth.scopes ? { scopes: auth.scopes } : {}),
        headers,
        callbackPort: auth.callbackPort ?? defaultCallbackPort(hash),
        tokenFile: path.join(this.deps.signInDirOf!(i), `${hash}_tokens.json`),
        timeoutMs: this.signInTimeoutMs,
        signal: abort.signal,
        openBrowser: this.deps.openBrowser ?? openBrowser,
        onStatus: (text) => { if (live() && c.state === 'signing_in') this.set(c, 'signing_in', text.replace("the row's log", logFile)); },
        log: write,
        ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      });
      if (!live() || abort.signal.aborted) return 'stopped';
      if (r.ok) return 'signed_in';
      if (r.reason === 'no_metadata') { write('--- falling back to the sign-in run of mcp-remote ---'); return 'fallback'; }
      this.failStart(c, r.message.replace("the row's log", logFile));
      return 'failed';
    } finally {
      if (c.abort === abort) c.abort = null;
      write(`--- ${new Date().toISOString()} sign-in in the daemon ended ---`);
      log?.close();
    }
  }

  /** A tool list the thread may see (the row's hidden tools left out). */
  private visibleTools(i: Integration, result: Json | undefined): Json {
    const tools = Array.isArray(result?.tools) ? filterHiddenTools(result!.tools as Json[], i.auth?.hiddenTools) : [];
    return { ...(result ?? {}), tools };
  }

  private async start(c: Connection, i: Integration, mode: 'normal' | 'sign_in'): Promise<void> {
    // This start's generation: a stop (row changed, turned off, removed, Sign in) moves it on, and
    // every step below checks it after each wait, so a stale start never spawns or publishes.
    const gen = ++c.gen;
    const live = () => c.gen === gen && this.conns.get(c.id) === c;
    c.mode = mode;
    c.print = fingerprint(i); // from now on a change of the row stops this start
    c.stopping = false;
    c.warning = undefined;
    if (mode === 'normal' && i.auth?.oauth) {
      const facts = this.deps.signInOf(i);
      if (facts.state !== 'signed_in') { this.set(c, 'needs_sign_in', signInNeededMessage(i.name, facts.reason)); return; }
    }
    this.set(c, mode === 'sign_in' ? 'signing_in' : 'starting', mode === 'sign_in' ? 'Starting the sign-in…' : undefined);
    const exiting = this.exiting.get(c.id);
    if (exiting) await exiting; // the previous copy's process group (and its callback port) is gone first
    if (!live()) return;

    const tpl: LaunchSpec = { name: i.name, type: 'remote', url: i.url, headers: i.headers, env: i.env, ...(i.auth ? { auth: i.auth } : {}) };
    const names = findSecretRefs(i);
    let values: Record<string, string> = {};
    try { values = names.length ? await this.deps.resolve(names) : {}; } catch { values = {}; }
    if (!live()) return;
    const missing = names.filter((n) => !Object.hasOwn(values, n));
    if (missing.length) return this.failStart(c, `Cannot resolve ${missing.map((n) => '${' + n + '}').join(', ')}: not set in Doppler or the daemon environment.`);
    const unsafe = unsafeValues(tpl, values);
    if (unsafe.length) return this.failStart(c, `Refusing to start: ${unsafe.join('; ')}.`);

    const plan = buildLaunch(tpl, values);
    const pkgArgs = plan.args.slice(2); // after `-y mcp-remote@…`
    const head = this.deps.command ?? { command: npxPath(), args: plan.args.slice(0, 2) };
    const args = [...head.args, ...pkgArgs, ...(mode === 'sign_in' ? ['--auth-timeout', String(Math.ceil(this.signInTimeoutMs / 1000) - 30)] : [])];
    // The daemon's environment without its own credentials (the same rule as every child it starts).
    const base = inheritedEnv(this.deps.env ?? process.env);
    const nodeDir = path.dirname(process.execPath);
    // The row's own PATH (a literal env entry) is kept, behind the no-browser folder and node's folder.
    const pathParts = [...(mode === 'normal' ? [noBrowserDir(this.deps.dataDir)] : []), nodeDir, plan.env.PATH ?? base.PATH ?? ''].filter(Boolean);
    const env = { ...base, ...plan.env, PATH: pathParts.join(path.delimiter) };

    let child: ChildProcess;
    try {
      // Its own process group, so a stop reaches mcp-remote behind npx too.
      child = (this.deps.spawn ?? nodeSpawn)(head.command, args, { stdio: ['pipe', 'pipe', 'pipe'], env, detached: process.platform !== 'win32' });
    } catch (e) {
      return this.failStart(c, `Could not start mcp-remote (${(e as NodeJS.ErrnoException)?.code ?? 'failed'}).`);
    }
    c.child = child;
    c.asks = randomUUID(); // a new start can have another secret, so another account
    c.print = fingerprint(i);
    c.init = null;
    c.tools = undefined;
    // One log per child (named by its pid), so a later start never removes the details the card points to.
    const logFile = integrationLogPath(this.deps.dataDir, `${i.name}-shared`, child.pid ?? process.pid);

    // stderr: to the row's 0600 log, redacted; and read for the sign-in markers.
    let log: ReturnType<typeof openIntegrationLog> | null = null;
    try { pruneIntegrationLogs(this.deps.dataDir, `${i.name}-shared`); } catch { /* best effort */ }
    try { log = openIntegrationLog(logFile); } catch { log = null; }
    const redact = redactor(Object.values(values));
    log?.write(`--- ${new Date().toISOString()} ${mode === 'sign_in' ? 'sign-in run' : 'shared copy'} started ---\n`);
    c.trace = (line) => log?.write(redact(line));
    c.redact = redact;
    if (child.stderr) {
      pipeRedacted(child.stderr, redact, (text) => {
        log?.write(text);
        if (c.child !== child) return;
        if (AUTH_MARKER.test(text)) {
          if (mode === 'normal') {
            // A refresh failed or access was taken back, or (no token was ever saved) the row was never
            // signed in: never a browser tab from a thread.
            let saved: number | undefined;
            try { saved = this.deps.signInOf(i).savedAt; } catch { saved = undefined; }
            c.refusedAt = Date.now();
            this.set(c, 'needs_sign_in', signInNeededMessage(i.name, saved === undefined ? 'none' : 'refused'));
            if (!i.auth?.oauth) { try { this.deps.markOAuth?.(i); } catch { /* the card still says it */ } }
            void this.stopConn(c);
            this.listChanged(i.name);
          } else {
            this.set(c, 'signing_in', 'Finish the sign-in in the browser window that opened on this computer.');
          }
        } else if (mode === 'sign_in' && NO_BROWSER.test(text)) {
          this.set(c, 'signing_in', `No browser opened on this computer. The sign-in link is in ${logFile}.`);
        } else if (REFRESH_FAILED.test(text)) {
          c.warning = `A token refresh failed at ${new Date().toISOString()}. If the sign-in ends, the card says so.`;
        }
      });
    }
    child.stdin?.on('error', () => { /* exit handles it */ });
    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on('line', (line) => this.fromServer(c, child, line));
    }
    const exited = new Promise<void>((resolve) => {
      child.once('error', (e) => {
        if (c.child === child) { c.child = null; c.failAll(`The ${i.name} connection could not start.`); this.failStart(c, `Could not start mcp-remote (${(e as NodeJS.ErrnoException)?.code ?? 'failed'}).`); }
        log?.close();
        resolve();
      });
      child.once('close', () => log?.close());
      child.once('exit', (code, signal) => {
        log?.write(`--- ${new Date().toISOString()} exited ${signal ? `on ${signal}` : `with code ${code}`} ---\n`);
        if (c.child === child) {
          c.child = null;
          c.init = null;
          c.failAll(`The ${i.name} connection stopped.`);
          // npx may exit while mcp-remote under it lives on (and holds the callback port): end the group.
          void this.trackExit(c.id, endChild(child));
          if (!c.stopping && c.state !== 'needs_sign_in') {
            c.failedAt = Date.now();
            this.set(c, 'error', `The connection stopped (${signal ? `signal ${signal}` : `exit code ${code}`}). Dispatch starts it again at the next use. Details are in ${logFile}.`);
            this.listChanged(i.name);
          }
        }
        log?.close(); // after failAll: the ended calls get their log lines
        resolve();
      });
    });

    const init = await Promise.race([
      c.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'dispatch', version: '1' } }, mode === 'sign_in' ? this.signInTimeoutMs : this.startTimeoutMs),
      exited.then(() => ({ error: { message: 'exited' } }) as Json),
    ]);
    if (c.child !== child || !live()) {
      c.lastStart = { at: new Date().toISOString(), ok: false };
      if (c.child !== child) void endChild(child); // a stale start ends the child it spawned
      return; // stopped, or it exited (the exit handler set the state)
    }
    if (!init.result) {
      // Not the server's words, not even in the log: an upstream error can echo a literal header.
      const code = typeof init.error?.code === 'number' ? init.error.code : 'none';
      log?.write(`--- initialize failed: ${init.error?.message === 'exited' ? 'the process exited' : `JSON-RPC error code ${code}`} ---\n`);
      void this.stopConn(c);
      return this.failStart(c, mode === 'sign_in'
        ? 'The sign-in did not finish in time. Click Sign in to try again.'
        : `The server did not answer the start request. Details are in ${logFile}.`);
    }
    c.init = init.result;
    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await c.request('tools/list', {}, this.startTimeoutMs);
    // The child may have gone (or asked for a sign-in) while the list was on its way.
    if (c.child !== child || !live()) {
      c.lastStart = { at: new Date().toISOString(), ok: false };
      if (c.child !== child) void endChild(child);
      return;
    }
    if (mode === 'sign_in' && i.auth?.oauth && this.deps.signInOf(i).state !== 'signed_in') {
      // The server let the run in without a sign-in, so no token was saved; an OAuth row would stay held back.
      c.lastStart = { at: new Date().toISOString(), ok: false };
      void this.stopConn(c);
      return this.failStart(c, i.auth.clientId
        // A row with a client id came here only because the server publishes no metadata to sign in with.
        ? 'The sign-in is not complete: the server answered without asking for one, and it publishes no OAuth sign-in details '
          + '(protected-resource metadata), so Dispatch could not start the sign-in itself. Check the URL, then click Sign in again.'
        : 'The sign-in is not complete: the server answered without asking for one, so no token was saved. '
          + 'If this server needs no sign-in, turn off "Signs in with OAuth" for this row. If it needs one, add your own '
          + 'client ID in its sign-in settings, so Dispatch can start the sign-in itself.');
    }
    c.lastStart = { at: new Date().toISOString(), ok: true };
    if (Array.isArray(list.result?.tools)) c.tools = filterHiddenTools(list.result.tools, i.auth?.hiddenTools).length;
    this.set(c, 'connected', undefined);
    this.listChanged(i.name);
  }

  private failStart(c: Connection, message: string): void {
    c.failedAt = Date.now();
    c.lastStart = { at: new Date().toISOString(), ok: false };
    this.set(c, 'error', message);
  }

  /** One line from mcp-remote's stdout. */
  private fromServer(c: Connection, child: ChildProcess, line: string): void {
    let m: Json;
    try { m = JSON.parse(line); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.id !== undefined && m.id !== null && (m.result !== undefined || m.error !== undefined)) { c.answer(m); return; }
    if (typeof m.method !== 'string') return;
    if (m.id !== undefined && m.id !== null) {
      // A request from the server. The daemon declared no client capability, so only ping and roots answer.
      if (m.method !== 'ping') c.note(`server asked ${c.safe(m.method)} (id ${c.safe(m.id)}): ${m.method === 'roots/list' ? 'answered with no roots' : 'refused, method not found'}`);
      const reply = m.method === 'ping' ? { result: {} } : m.method === 'roots/list' ? { result: { roots: [] } } : { error: { code: -32601, message: 'Method not found' } };
      if (c.child === child) c.send({ jsonrpc: '2.0', id: m.id, ...reply });
      return;
    }
    if (m.method === 'notifications/tools/list_changed') {
      void c.request('tools/list', {}, this.startTimeoutMs).then((list) => {
        const row = this.deps.list().find((r) => r.id === c.id);
        if (Array.isArray(list.result?.tools)) c.tools = filterHiddenTools(list.result.tools, row?.auth?.hiddenTools).length;
      });
      this.listChanged(c.name);
    }
  }

  /**
   * One JSON-RPC message from a thread for row `i`. Null: a notification (nothing to answer). A
   * thread's `notifications/cancelled` is not passed on: the request runs to its end and the answer
   * is dropped by the harness. `caller` is for the log.
   */
  async handle(i: Integration, msg: Json, caller?: string, channel?: CallerChannel): Promise<Json | null> {
    // Admission: every request held for a row counts, also while it waits for the row to start.
    const held = this.held.get(i.id) ?? 0;
    if (held >= MAX_PENDING) {
      const id = msg && typeof msg === 'object' ? msg.id : null;
      return id === undefined || id === null ? null : { jsonrpc: '2.0', id, error: { code: -32000, message: `Too many requests to the ${i.name} server at once. Try again shortly.` } };
    }
    this.held.set(i.id, held + 1);
    try { return await this.handleOne(i, msg, caller, channel); } finally {
      const n = (this.held.get(i.id) ?? 1) - 1;
      if (n <= 0) this.held.delete(i.id); else this.held.set(i.id, n);
    }
  }

  /** The params with the server's own state, or null for an answer that must not go out: this connection did not ask, or its account is changing. */
  private openAnswer(i: Integration, mark: string, params: Json): Json | null {
    if (params.requestState === undefined && params.inputResponses === undefined) return params;
    const { requestState, ...rest } = params;
    if (typeof requestState !== 'string' || !requestState.startsWith(mark)) return null;
    if ([...this.signIns].some((s) => s.url === i.url)) return null;
    const own = requestState.slice(mark.length);
    if (!own) return rest;
    try { return { ...rest, requestState: JSON.parse(own) }; } catch { return null; }
  }

  /**
   * Whether the server takes the fields of MCP 2026-07-28. The daemon's `initialize` cannot tell: it asks for an older
   * version, and a server of the new version names it in `server/discover`. mcp-remote also copies the version in `_meta`
   * to the `mcp-protocol-version` header, so a server that did not agree to it can refuse the whole call (HTTP 400).
   */
  private async takesQuestionFields(c: Connection): Promise<boolean> {
    const child = c.child;
    if (c.state !== 'connected' || !child) return false;
    if (c.init?.protocolVersion === QUESTION_PROTOCOL) return true;
    let known = c.questionFields;
    if (!known || known.child !== child || Date.now() >= known.until) {
      const params = { _meta: { [VERSION_KEY]: QUESTION_PROTOCOL, [CAPS_KEY]: {}, 'io.modelcontextprotocol/clientInfo': { name: 'dispatch', version: '1' } } };
      const asked = { child, until: Infinity, answer: Promise.resolve(false) };
      asked.answer = c.request('server/discover', params, Math.min(this.callTimeoutMs, DISCOVER_TIMEOUT_MS)).then((a) => {
        const yes = Array.isArray(a.result?.supportedVersions) && a.result.supportedVersions.includes(QUESTION_PROTOCOL);
        if (!yes) asked.until = Date.now() + DISCOVER_AGAIN_MS;
        return yes;
      });
      c.questionFields = known = asked;
    }
    return (await known.answer) && c.child === child; // a copy that started meanwhile did not answer
  }

  /**
   * One tool call for an older caller that can show a form question (MCP 2025-06-18, e.g. Codex). The call goes
   * to the server in the new form (MCP 2026-07-28: the caller's capabilities in `_meta`), so only to a server that
   * supports it (takesQuestionFields). A question that comes back
   * (`input_required`) goes to the caller as an `elicitation/create` request; its answer goes to the server with the
   * server's own state, in the same call again. Dispatch never answers a question itself here: the caller's answer
   * (the card in the thread, or the thread's own rule) goes as it is. A link question (url mode), any other request,
   * a sign-in or a restart while the person decides: the call ends with an error and nothing is sent.
   */
  private async relayQuestions(i: Integration, c: Connection, mark: string, params: Json, ask: (p: Json) => Promise<Json | null>, who: { caller: string; callerId: unknown }): Promise<{ result?: Json; error?: Json } | { refuse: string }> {
    const name = typeof params.name === 'string' ? params.name : '';
    const meta = { ...(params._meta ?? {}), [VERSION_KEY]: QUESTION_PROTOCOL, [CAPS_KEY]: { elicitation: { form: {} } } };
    let call: Json = { ...params, _meta: meta };
    for (let round = 0; ; round++) {
      const a = await c.request('tools/call', call, this.toolCallTimeoutMs, who);
      if (a.result?.resultType !== 'input_required') return a;
      if (round >= MAX_QUESTION_ROUNDS) {
        c.note(`${c.safe(name)} asked ${who.caller} again after ${MAX_QUESTION_ROUNDS} answers: the call ended`);
        return { refuse: `The ${i.name} server kept asking questions, so Dispatch ended the call. It did not finish. Do not report it as done.` };
      }
      const asked = a.result.inputRequests && typeof a.result.inputRequests === 'object' ? Object.entries(a.result.inputRequests as Json) : [];
      if (!asked.length || asked.some(([, q]) => q?.method !== 'elicitation/create' || q.params?.mode === 'url')) {
        c.note(`the server asked ${who.caller} something about ${c.safe(name)} that Dispatch cannot pass on: answered with an error`);
        return { refuse: `The ${i.name} server asks for something this agent cannot show (a link or another request), so the call did not finish. Do not report it as done. Ask the person to do this step in the app.` };
      }
      c.note(`the server asked the person to confirm ${c.safe(name)}: passed on to ${who.caller}`);
      const responses: Json = {};
      for (const [k, q] of asked) {
        const p = q.params ?? {};
        const answer = await ask({ message: typeof p.message === 'string' ? p.message : '', requestedSchema: p.requestedSchema && typeof p.requestedSchema === 'object' ? p.requestedSchema : { type: 'object', properties: {} } });
        if (!answer) return { refuse: `The question of the ${i.name} server got no answer, so the call did not finish. Do not report it as done.` };
        const action = answer.action === 'accept' || answer.action === 'decline' ? answer.action : 'cancel';
        responses[k] = action === 'accept' && answer.content && typeof answer.content === 'object' ? { action, content: answer.content } : { action };
      }
      // The answer belongs to the connection that asked: not after a restart or a sign-in (another account can be on it now).
      if (this.conns.get(i.id) !== c || stateMark(c) !== mark || [...this.signIns].some((s) => s.url === i.url)) {
        c.note(`${who.caller} answered a question of ${c.safe(name)} after the connection changed: not sent`);
        return { refuse: `The ${i.name} integration changed, started again or had a sign-in after it asked this question, so Dispatch did not send the answer. The call did not finish. Do not report it as done. Call the tool again to get a new question.` };
      }
      call = { ...call, inputResponses: responses, ...(a.result.requestState !== undefined ? { requestState: a.result.requestState } : {}) };
    }
  }

  private async handleOne(i: Integration, msg: Json, caller?: string, channel?: CallerChannel): Promise<Json | null> {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } };
    const id = msg.id;
    const method = typeof msg.method === 'string' ? msg.method : '';
    if (id === undefined || id === null) return null; // notifications (initialized, cancelled) end here
    const ok = (result: Json): Json => ({ jsonrpc: '2.0', id, result });
    // For the log: the caller and its own JSON-RPC id, so a line matches the thread's request.
    const who = { caller: caller ?? 'a caller', callerId: id };
    const toolError = (text: string): Json => ok({ isError: true, content: [{ type: 'text', text }] });

    if (method === 'ping') return ok({});
    if (method === 'initialize') {
      if (channel?.key) {
        // An older client (Codex speaks 2025-06-18) says here, once, that it can show a form question.
        const e = msg.params?.capabilities?.elicitation;
        this.formCallers.delete(channel.key);
        if (e && typeof e === 'object' && (e.form || !e.url)) {
          this.formCallers.set(channel.key, true);
          if (this.formCallers.size > 2000) this.formCallers.delete(this.formCallers.keys().next().value as string);
        }
      }
      const c = await this.ensure(i, this.deps.ensureWaitMs ?? 10_000);
      const asked = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL;
      const proto = KNOWN_PROTOCOLS.has(asked) ? asked : PROTOCOL;
      if (c.state === 'connected' && c.init) {
        return ok({
          // The version the shared session agreed with the server: the proxy speaks that one.
          protocolVersion: typeof c.init.protocolVersion === 'string' ? c.init.protocolVersion : PROTOCOL,
          capabilities: forwardedCapabilities(c.init.capabilities),
          serverInfo: c.init.serverInfo ?? { name: i.name, version: '1' },
          ...(typeof c.init.instructions === 'string' ? { instructions: c.init.instructions } : {}),
        });
      }
      const pending = c.state === 'needs_sign_in' || c.state === 'signing_in';
      return ok({
        protocolVersion: proto,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: i.name, version: '1' },
        instructions: pending ? signInNotice(i.name) : `The "${i.name}" integration is still connecting. Its tools arrive when it is ready.`,
      });
    }

    const c = await this.ensure(i, this.deps.ensureWaitMs ?? (method === 'tools/call' ? 30_000 : 25_000));
    const caps = msg.params?._meta?.[CAPS_KEY];
    // An older caller that can show a form question (Codex, or Claude Code after it fell back to `initialize`): Dispatch
    // asks the server in the new form for it, and passes each question on as the caller knows it (relayQuestions). Only a
    // server that supports the new form gets it. Before `live`: the connection can stop while the server is asked.
    const relay = method === 'tools/call' && !caps && !!channel?.ask && !!channel.key && this.formCallers.has(channel.key) && await this.takesQuestionFields(c);
    const live = c.state === 'connected' && !!c.child;
    if (method === 'tools/list') {
      if (!live) return ok({ tools: [] });
      const a = await c.request('tools/list', msg.params ?? {}, this.callTimeoutMs, who);
      return a.result ? ok(this.visibleTools(i, a.result)) : { jsonrpc: '2.0', id, error: a.error ?? { code: -32000, message: 'tools/list failed' } };
    }
    if (method === 'tools/call') {
      const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
      if (toolHidden(i.auth?.hiddenTools, name)) return toolError(`The tool "${name}" is turned off for the ${i.name} integration in Dispatch.`);
      if (!live) {
        return toolError(c.state === 'needs_sign_in' || c.state === 'signing_in'
          ? `The ${i.name} integration needs a sign-in. ${signInNeededMessage(i.name)}`
          : `The ${i.name} integration is not connected: ${c.message ?? 'it did not start'}.`);
      }
      const refuse = (text: string): Json => {
        const r = toolError(text);
        if (caps) r.result.resultType = 'complete'; // a 2026-07-28 caller needs it; an older one does not know it
        return r;
      };
      const mark = stateMark(c); // before the request: the question belongs to the connection that asked it
      const params = this.openAnswer(i, mark, msg.params ?? {});
      if (!params) {
        c.note(`${who.caller} answered a question of ${c.safe(name)} that this connection did not ask, or during a sign-in: not sent`);
        return refuse(`The ${i.name} integration changed, started again or had a sign-in after it asked this question, so Dispatch did not send the answer. The call did not finish. Do not report it as done. Call the tool again to get a new question.`);
      }
      if (relay) {
        const a = await this.relayQuestions(i, c, mark, params, channel!.ask!, who);
        if ('refuse' in a) return refuse(a.refuse);
        if (a.result) { const { resultType: _rt, ...rest } = a.result; return ok(rest); }
        return { jsonrpc: '2.0', id, error: a.error ?? { code: -32000, message: 'tools/call failed' } };
      }
      const a = await c.request('tools/call', params, this.toolCallTimeoutMs, who);
      // A confirmation question (MCP 2026-07-28) for a caller that did not say it can show one: some clients read it as an
      // empty answer, others as a broken one. The question's own text stays out of the error.
      const questions = questionModes(a.result);
      if (questions.some((mode) => !canShow(caps?.elicitation, mode))) {
        c.note(`the server asked the person to confirm ${c.safe(name)}, and ${who.caller} cannot show a question: answered with an error`);
        return refuse(`The ${i.name} server asks the person to confirm this call, and this agent cannot show the question, so the call did not finish. Do not report it as done. Ask the person to do this step in the app, or use a thread whose agent can show the question (for example Claude Code).`);
      }
      if (a.result) return ok(sealQuestion(mark, a.result));
      return { jsonrpc: '2.0', id, error: a.error ?? { code: -32000, message: 'tools/call failed' } };
    }
    const emptyLists: Record<string, Json> = { 'resources/list': { resources: [] }, 'resources/templates/list': { resourceTemplates: [] }, 'prompts/list': { prompts: [] } };
    if (!live) {
      if (emptyLists[method]) return ok(emptyLists[method]);
      return { jsonrpc: '2.0', id, error: { code: -32000, message: `The ${i.name} integration is not connected.` } };
    }
    const mark = QUESTION_METHODS.has(method) ? stateMark(c) : null;
    const params = mark ? this.openAnswer(i, mark, msg.params ?? {}) : msg.params;
    if (mark && !params) return { jsonrpc: '2.0', id, error: { code: -32000, message: `The ${i.name} integration changed, started again or had a sign-in after it asked this question, so Dispatch did not send the answer. Ask again.` } };
    const a = await c.request(method, params, this.callTimeoutMs, who);
    if (a.result !== undefined) return ok(mark ? sealQuestion(mark, a.result) : a.result);
    if (emptyLists[method] && a.error?.code === -32601) return ok(emptyLists[method]);
    return { jsonrpc: '2.0', id, error: a.error ?? { code: -32000, message: `${method} failed` } };
  }
}

/** The modes of the questions to the person (elicitations) in a tool result. Roots and sampling requests are not one: the client answers those by itself. */
function questionModes(result: Json | undefined): ('form' | 'url')[] {
  const asked = result?.resultType === 'input_required' ? result.inputRequests : null;
  if (!asked || typeof asked !== 'object') return [];
  return Object.values(asked as Json).filter((q) => q?.method === 'elicitation/create').map((q) => (q.params?.mode === 'url' ? 'url' : 'form'));
}

/**
 * A question's `requestState` comes back with the answer (MCP 2026-07-28). A thread names a row only by its name, and
 * another server, or another account, can have that name by the time the person answers. So the state a thread gets starts
 * with a mark of the connection that asked, and an answer without that mark never leaves Dispatch: the thread calls the
 * tool again. The server gets its own state back.
 */
const stateMark = (c: Connection): string => `dispatch1.${c.asks}.`;

function sealQuestion(mark: string, result: Json): Json {
  if (result?.resultType !== 'input_required') return result;
  return { ...result, requestState: mark + (result.requestState === undefined ? '' : JSON.stringify(result.requestState)) };
}

/** The caller's elicitation capability covers this mode. An empty one means forms only (MCP 2026-07-28). */
function canShow(elicitation: Json | undefined, mode: 'form' | 'url'): boolean {
  if (!elicitation || typeof elicitation !== 'object') return false;
  return mode === 'url' ? !!elicitation.url : !!elicitation.form || !elicitation.url;
}

/**
 * The server's capabilities, cut to what the proxy passes on: tools (with list_changed, which it
 * forwards), resources and prompts without subscriptions or change notices (it does not route those),
 * completions. Logging and experimental parts are left out.
 */
export function forwardedCapabilities(raw: unknown): Json {
  const caps = raw && typeof raw === 'object' ? (raw as Json) : {};
  const out: Json = { tools: { listChanged: true } };
  if (caps.resources && typeof caps.resources === 'object') out.resources = {};
  if (caps.prompts && typeof caps.prompts === 'object') out.prompts = {};
  if (caps.completions && typeof caps.completions === 'object') out.completions = {};
  return out;
}

/**
 * End a child and its process group (npx, then mcp-remote under it): TERM, then KILL after a grace
 * period. Resolves when the group leader exited (or after 5 s).
 */
function endChild(child: ChildProcess): Promise<void> {
  try { child.stdin?.end(); } catch { /* gone */ }
  const signal = (sig: NodeJS.Signals) => {
    try { if (child.pid) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
  };
  // The group, not only its leader: npx can exit before mcp-remote under it lets go of the callback port.
  const groupAlive = (): boolean => {
    if (!child.pid || process.platform === 'win32') return child.exitCode === null && child.signalCode === null;
    try { process.kill(-child.pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  signal('SIGTERM');
  return new Promise<void>((resolve) => {
    const startedAt = Date.now();
    let killed = false;
    const tick = setInterval(() => {
      if (!groupAlive()) { clearInterval(tick); resolve(); return; }
      const waited = Date.now() - startedAt;
      if (!killed && waited >= 3_000) { killed = true; signal('SIGKILL'); }
      if (waited >= 6_000) { clearInterval(tick); resolve(); }
    }, 100);
    // Referenced on purpose: at daemon shutdown the process stays until the group is gone or the deadline passes.
  });
}

/** Open a page in the default browser of this computer. Resolves false when no browser started. */
export function openBrowser(url: string): Promise<boolean> {
  const [cmd, args] = process.platform === 'darwin' ? ['/usr/bin/open', [url]]
    : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : ['xdg-open', [url]];
  return new Promise((resolve) => {
    try { execFile(cmd, args as string[], { timeout: 10_000 }, (err) => resolve(!err)); } catch { resolve(false); }
  });
}

/** npx next to the node that runs the daemon (launchd's PATH may not have it), else from PATH. */
function npxPath(): string {
  const beside = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'npx.cmd' : 'npx');
  return fs.existsSync(beside) ? beside : 'npx';
}

/**
 * A folder whose `open` (and `xdg-open`) does nothing and fails, put first on the shared copy's PATH:
 * the `open` package mcp-remote uses on macOS runs `open` from PATH, so the normal copy can never pop
 * a browser tab. (On Linux the package runs its own bundled xdg-open; there the daemon's stop on the
 * sign-in marker is the guard.)
 */
export function noBrowserDir(dataDir: string): string {
  const dir = path.join(dataDir, 'run', 'no-browser');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of ['open', 'xdg-open']) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    }
  } catch { /* the marker guard still applies */ }
  return dir;
}
