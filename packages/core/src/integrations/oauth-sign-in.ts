/**
 * The daemon's own OAuth sign-in for a remote row with its own client id (docs/integrations.md "Sign-in").
 *
 * mcp-remote starts a sign-in only when the server answers 401. Some servers answer `initialize` and
 * `tools/list` without a sign-in and ask for one only at a tool call (Google's Workspace servers do),
 * so mcp-remote's sign-in run connects, saves nothing, and the row stays "needs sign-in". For a row
 * with a client id the Sign in button therefore runs the authorization code flow itself:
 *
 *   1. the server's OAuth protected-resource metadata (RFC 9728): the path form first, then the root;
 *   2. its authorization server's metadata (RFC 8414, then OpenID Connect discovery);
 *   3. a browser sign-in with PKCE (S256) and a state, back on mcp-remote's own callback address
 *      (http://localhost:PORT/oauth/callback, PORT the row's callback port or mcp-remote's default);
 *   4. the code for a token at the token endpoint, with the client secret when the row has one;
 *   5. the token written to mcp-remote's token file for this URL, in mcp-remote's format, so the
 *      normal copy starts signed in and refreshes the token itself.
 *
 * No value from a token, a code or a secret is ever logged or returned.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

type FetchFn = typeof fetch;
type Json = Record<string, unknown>;

export interface ResourceMetadata {
  /** The resource indicator the server names (RFC 8707); it is this server's. */
  resource: string;
  authorizationServers: string[];
  scopesSupported?: string[];
}

export interface AuthServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenAuthMethods?: string[];
  /** RFC 9207: the server puts `iss` in its authorization response. */
  issParameterSupported?: boolean;
}

export type DirectSignInFailure = 'no_metadata' | 'unreachable' | 'bad_metadata' | 'unsafe_refresh' | 'port_busy' | 'timeout' | 'aborted' | 'denied' | 'token_failed' | 'save_failed';

export type DirectSignInResult = { ok: true } | { ok: false; reason: DirectSignInFailure; message: string };

export interface DirectSignInInput {
  /** The MCP server URL of the row. */
  serverUrl: string;
  clientId: string;
  /** The resolved client secret (never a `${NAME}` reference), when the row has one. */
  clientSecret?: string;
  /** The row's pinned scope request. Unset: the scopes the server lists, and no scope pin in the file. */
  scopes?: string;
  callbackPort: number;
  /** mcp-remote's token file for this URL: <config dir>/<hash>_tokens.json. */
  tokenFile: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Opens the sign-in page; resolves false when no browser could be started. */
  openBrowser: (url: string) => Promise<boolean>;
  /** Plain words for the card, and lines for the row's log (no secret is ever in them). */
  onStatus?: (text: string) => void;
  log?: (line: string) => void;
  fetch?: FetchFn;
  /** The host in the redirect URI. mcp-remote's default: localhost, 127.0.0.1 on Windows. */
  host?: string;
  /** The row's headers, resolved: mcp-remote's start probe sends them, so the refresh-host check does too. */
  headers?: Record<string, string>;
  /** Tests: the most one metadata or token request may take (ms). */
  fetchTimeoutMs?: number;
}

/** mcp-remote's default callback path and its default callback port for a server hash. */
export const CALLBACK_PATH = '/oauth/callback';
export function defaultCallbackPort(serverUrlHash: string): number {
  return 3335 + (parseInt(serverUrlHash.substring(0, 4), 16) % 45816);
}

const FETCH_TIMEOUT_MS = 15_000;

/** A signal that ends at the deadline or with `outer`, whichever comes first; `done` clears the timer. */
function deadline(ms: number, outer?: AbortSignal): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onAbort = () => ac.abort();
  if (outer?.aborted) ac.abort(); else outer?.addEventListener('abort', onAbort, { once: true });
  return { signal: ac.signal, done: () => { clearTimeout(timer); outer?.removeEventListener('abort', onAbort); } };
}

/** https, or http on a loopback host (a local test server). */
function safeUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password || u.hash) return null;
  if (u.protocol === 'https:') return u;
  if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')) return u;
  return null;
}

/**
 * A metadata document: its body, or `missing` (a redirect, a 4xx answer, or a body that is not a
 * JSON object), or `error` (no answer, a 5xx, 408 or 429, or a deadline), which a retry may fix.
 */
type Fetched = { body: Json } | 'missing' | 'error';
async function getJson(url: string, f: FetchFn, signal?: AbortSignal, ms = FETCH_TIMEOUT_MS): Promise<Fetched> {
  const d = deadline(ms, signal);
  try {
    // A redirect is not followed: many servers send unknown paths to a login page.
    const res = await f(url, { headers: { accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, signal: d.signal, redirect: 'manual' });
    if (res.status === 408 || res.status === 429 || res.status >= 500 || res.status === 0) { await drop(res); return 'error'; }
    if (!res.ok) { await drop(res); return 'missing'; }
    let body: unknown;
    try { body = await res.json(); } catch { return d.signal.aborted ? 'error' : 'missing'; } // a stalled body ends with the deadline
    return body && typeof body === 'object' && !Array.isArray(body) ? { body: body as Json } : 'missing';
  } catch { return 'error'; } finally { d.done(); }
}

async function drop(res: Response): Promise<void> { try { await res.body?.cancel(); } catch { /* gone */ } }

/**
 * RFC 8707 as mcp-remote's SDK checks it: the resource the metadata names must be the server's own
 * origin, and the server URL must sit at or under its path.
 */
export function resourceAllowed(serverUrl: string, resource: string): boolean {
  let s: URL; let r: URL;
  try { s = new URL(serverUrl); r = new URL(resource); } catch { return false; }
  if (s.origin !== r.origin) return false;
  const rp = r.pathname.endsWith('/') ? r.pathname : `${r.pathname}/`;
  const sp = s.pathname.endsWith('/') ? s.pathname : `${s.pathname}/`;
  return sp.startsWith(rp);
}

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

/**
 * The server's protected-resource metadata: `/.well-known/oauth-protected-resource<path>` first,
 * then `/.well-known/oauth-protected-resource`. Null when neither names an authorization server.
 */
export async function discoverProtectedResource(serverUrl: string, f: FetchFn = fetch, signal?: AbortSignal, ms = FETCH_TIMEOUT_MS): Promise<ResourceMetadata | null> {
  const r = await findProtectedResource(serverUrl, f, signal, ms);
  return typeof r === 'string' ? null : r;
}

/**
 * As discoverProtectedResource, and why there is none: `missing` everywhere, `error` somewhere, or
 * `invalid`: a document names an authorization server but no resource that is this server's
 * (RFC 9728 requires the resource).
 */
async function findProtectedResource(serverUrl: string, f: FetchFn, signal: AbortSignal | undefined, ms: number): Promise<ResourceMetadata | 'missing' | 'error' | 'invalid'> {
  const u = safeUrl(serverUrl);
  if (!u) return 'missing';
  let failed = false;
  const pathPart = u.pathname.replace(/\/+$/, '');
  const urls = [
    ...(pathPart ? [`${u.origin}/.well-known/oauth-protected-resource${pathPart}`] : []),
    `${u.origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of urls) {
    const got = await getJson(url, f, signal, ms);
    if (got === 'error') { failed = true; continue; }
    const body = got === 'missing' ? null : got.body;
    const servers = strings(body?.authorization_servers)?.filter((s) => safeUrl(s));
    if (!body || !servers?.length) continue;
    if (typeof body.resource !== 'string' || !safeUrl(body.resource) || !resourceAllowed(serverUrl, body.resource)) return 'invalid';
    return {
      resource: body.resource,
      authorizationServers: servers,
      ...(strings(body.scopes_supported) ? { scopesSupported: strings(body.scopes_supported) } : {}),
    };
  }
  return failed ? 'error' : 'missing';
}

/** RFC 8414 issuers match with or without one trailing slash. */
function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, '') === b.replace(/\/$/, '');
}

/**
 * The authorization server's metadata: RFC 8414 first, then OpenID Connect discovery (both the
 * inserted and the appended form for an issuer with a path). The issuer it names must be the one asked.
 */
export async function discoverAuthServer(issuer: string, f: FetchFn = fetch, signal?: AbortSignal, ms = FETCH_TIMEOUT_MS): Promise<AuthServerMetadata | null> {
  const u = safeUrl(issuer);
  if (!u) return null;
  const p = u.pathname.replace(/\/+$/, '');
  const urls = p
    ? [`${u.origin}/.well-known/oauth-authorization-server${p}`, `${u.origin}/.well-known/openid-configuration${p}`, `${u.origin}${p}/.well-known/openid-configuration`]
    : [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  for (const url of urls) {
    const got = await getJson(url, f, signal, ms);
    if (typeof got === 'string') continue;
    const m = got.body;
    if (typeof m.issuer !== 'string' || !sameIssuer(m.issuer, issuer)) continue;
    const authz = safeUrl(m.authorization_endpoint);
    const token = safeUrl(m.token_endpoint);
    if (!authz || !token) continue;
    // PKCE with S256 is always sent; a server that lists its methods without S256 cannot take it.
    const pkce = strings(m.code_challenge_methods_supported);
    if (pkce && !pkce.includes('S256')) continue;
    return {
      issuer: m.issuer, authorizationEndpoint: authz.href, tokenEndpoint: token.href,
      ...(strings(m.token_endpoint_auth_methods_supported) ? { tokenAuthMethods: strings(m.token_endpoint_auth_methods_supported) } : {}),
      ...(m.authorization_response_iss_parameter_supported === true ? { issParameterSupported: true } : {}),
    };
  }
  return null;
}

/**
 * What a plain GET of the MCP server answers, as mcp-remote's startup probe sends it (the row's
 * headers): `ok` (2xx), `no`, `error` (no answer or a deadline), or `unsure`: a redirect to another
 * origin, or more than a few redirects. mcp-remote follows those (with the headers, up to 20) and
 * Dispatch does not, so it cannot tell what mcp-remote would see; the caller counts that as unsafe.
 */
async function probeGet(url: string, headers: Record<string, string>, f: FetchFn, signal: AbortSignal | undefined, ms: number): Promise<'ok' | 'no' | 'error' | 'unsure'> {
  const d = deadline(ms, signal);
  try {
    let at = new URL(url);
    const origin = at.origin;
    for (let hop = 0; hop < 6; hop++) {
      const res = await f(at.href, { method: 'GET', headers: { ...headers, accept: 'application/json, text/event-stream' }, signal: d.signal, redirect: 'manual' });
      await drop(res); // an SSE stream may stay open
      const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
      if (!next) return res.ok ? 'ok' : 'no';
      at = new URL(next, at);
      if (at.origin !== origin) return 'unsure';
    }
    return 'unsure';
  } catch { return 'error'; } finally { d.done(); }
}

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The page the browser shows after the callback. */
function page(title: string, text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;margin:3rem">`
    + `<h2>${title}</h2><p>${text}</p></body></html>`;
}

/** The OAuth error codes (RFC 6749 4.1.2.1 and 5.2) a card may show; any other text is never shown. */
const KNOWN_ERRORS = new Set(['invalid_request', 'unauthorized_client', 'access_denied', 'unsupported_response_type', 'invalid_scope',
  'server_error', 'temporarily_unavailable', 'invalid_client', 'invalid_grant', 'unsupported_grant_type', 'invalid_target', 'consent_required',
  'login_required', 'interaction_required', 'admin_policy_enforced', 'org_internal']);
function errorCode(v: unknown): string {
  return typeof v === 'string' && KNOWN_ERRORS.has(v) ? v : 'unknown_error';
}

/**
 * Wait for the browser to come back to the callback with this state. Resolves with the code, or
 * with the server's error code. Requests to other paths, or with another state, are refused and the
 * wait goes on.
 */
function awaitCallback(port: number, state: string, timeoutMs: number, signal: AbortSignal | undefined, ready: () => void):
  Promise<{ code: string; iss: string | null } | { error: string } | { failure: 'port_busy' | 'timeout' | 'aborted' }> {
  return new Promise((resolve) => {
    let done = false;
    const server = http.createServer((req, res) => {
      let url: URL;
      try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { res.writeHead(400).end(); return; }
      if (url.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in link not recognized', 'This link does not belong to the sign-in Dispatch is waiting for. Close this tab.'));
        return;
      }
      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      if (code) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('Signed in', 'Dispatch has the sign-in. You can close this tab.'));
        finish({ code, iss: url.searchParams.get('iss') });
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in not complete', 'The sign-in was not completed. Close this tab and click Sign in again in Dispatch.'));
        finish({ error: errorCode(err) });
      }
    });
    const timer = setTimeout(() => finish({ failure: 'timeout' }), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish({ failure: 'aborted' });
    function finish(r: { code: string; iss: string | null } | { error: string } | { failure: 'port_busy' | 'timeout' | 'aborted' }) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      server.close();
      server.closeAllConnections?.();
      resolve(r);
    }
    if (signal?.aborted) { finish({ failure: 'aborted' }); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    server.once('error', () => finish({ failure: 'port_busy' }));
    // As mcp-remote: the listener is on 127.0.0.1, the redirect URI says localhost.
    server.listen(port, '127.0.0.1', () => { if (!done) ready(); });
  });
}

/** Write mcp-remote's token file: atomic, 0600, in a 0700 folder it may not have made yet. */
function saveTokens(file: string, data: Json): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
    throw e;
  }
}

/** The token answer as mcp-remote's schema reads it: two strings, and each optional field of its type. */
function tokenShapeOk(t: Json): boolean {
  if (typeof t.access_token !== 'string' || typeof t.token_type !== 'string') return false;
  for (const k of ['refresh_token', 'id_token', 'scope']) if (t[k] !== undefined && typeof t[k] !== 'string') return false;
  // As mcp-remote's schema: expires_in may be numeric text.
  if (t.expires_in !== undefined && expiresInOf(t) === undefined) return false;
  return true;
}

function expiresInOf(t: Json): number | undefined {
  const v = typeof t.expires_in === 'string' && t.expires_in.trim() ? Number(t.expires_in) : t.expires_in;
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

const fail = (reason: DirectSignInFailure, message: string): DirectSignInResult => ({ ok: false, reason, message });

/** The whole sign-in. Resolves; never throws. */
export async function runDirectSignIn(input: DirectSignInInput): Promise<DirectSignInResult> {
  const f = input.fetch ?? fetch;
  const fetchMs = input.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
  const log = input.log ?? (() => {});
  const status = input.onStatus ?? (() => {});

  const prm = await findProtectedResource(input.serverUrl, f, input.signal, fetchMs);
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
  if (prm === 'error') {
    log('the OAuth protected-resource metadata could not be read (no answer, a server error or a redirect)');
    return fail('unreachable', 'Dispatch could not reach the server\'s sign-in details. Click Sign in to try again.');
  }
  if (prm === 'invalid') {
    log('the protected-resource metadata names no resource, or one that is not this server');
    return fail('bad_metadata', 'The server\'s sign-in details do not name this server. Check the URL.');
  }
  if (prm === 'missing') {
    log('no OAuth protected-resource metadata at the path or the root of the server URL');
    return fail('no_metadata', 'The server publishes no OAuth protected-resource metadata.');
  }
  const issuer = prm.authorizationServers[0];
  const meta = await discoverAuthServer(issuer, f, input.signal, fetchMs);
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
  if (!meta) {
    log(`no usable authorization server metadata for ${new URL(issuer).origin}`);
    return fail('bad_metadata', `Could not read the sign-in server's settings at ${new URL(issuer).origin}.`);
  }
  log(`authorization server ${meta.issuer}; callback port ${input.callbackPort}`);
  // mcp-remote 0.14.3 skips this discovery when a plain GET of the server answers 200, and then sends
  // refreshes to the server's own host. With the sign-in server on another host that would hand the
  // refresh token to the wrong host, so such a server is not signed in here. No answer counts as unsafe.
  // (mcp-remote also trusts what the server's own discovery says at each start; a server that lies
  // about its sign-in server is outside what Dispatch can check.)
  if (new URL(meta.issuer).origin !== new URL(input.serverUrl).origin) {
    const probe = await probeGet(input.serverUrl, input.headers ?? {}, f, input.signal, fetchMs);
    if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
    if (probe === 'error') {
      log('the server did not answer a plain GET');
      return fail('unreachable', 'Dispatch could not reach the server. Click Sign in to try again.');
    }
    if (probe === 'ok' || probe === 'unsure') {
      log(probe === 'ok' ? 'the server answers a plain GET with 200 and its sign-in server is on another host'
        : 'a plain GET of the server redirects to another origin or too many times, and its sign-in server is on another host');
      return fail('unsafe_refresh', 'This server cannot be signed in by Dispatch: mcp-remote would send its token refreshes to the wrong host.');
    }
  }
  // How the client proves itself at the token endpoint, settled before the browser opens.
  let clientAuth: 'post' | 'basic' | 'none' = 'none';
  if (input.clientSecret) {
    const methods = meta.tokenAuthMethods;
    if (methods?.includes('client_secret_post')) clientAuth = 'post';
    else if (!methods || methods.includes('client_secret_basic')) clientAuth = 'basic'; // RFC 8414: no list means basic
    else {
      log('the token endpoint takes neither client_secret_post nor client_secret_basic');
      return fail('bad_metadata', 'The sign-in server does not take a client secret the way Dispatch sends it.');
    }
  }

  const host = input.host ?? (process.platform === 'win32' ? '127.0.0.1' : 'localhost');
  const redirectUri = `http://${host}:${input.callbackPort}${CALLBACK_PATH}`;
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  const scope = input.scopes?.trim() || prm.scopesSupported?.join(' ') || '';
  const resource = prm.resource;

  const authUrl = new URL(meta.authorizationEndpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', input.clientId);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  if (scope) authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('resource', resource);
  // Google gives a refresh token only when asked for offline access, and again only with a new consent.
  if (new URL(meta.issuer).hostname === 'accounts.google.com') {
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
  }

  const back = await awaitCallback(input.callbackPort, state, input.timeoutMs, input.signal, () => {
    void input.openBrowser(authUrl.href).then((opened) => {
      if (opened) status('Finish the sign-in in the browser window that opened on this computer.');
      else {
        // The link holds no secret (client id, state, PKCE challenge), as in mcp-remote's own log.
        log(`no browser opened; the sign-in link: ${authUrl.href}`);
        status('No browser opened on this computer. The sign-in link is in the row\'s log.');
      }
    });
  });
  if ('failure' in back) {
    if (back.failure === 'port_busy') return fail('port_busy', `The sign-in port ${input.callbackPort} is in use by another program (often another sign-in). Close it and click Sign in again.`);
    if (back.failure === 'timeout') return fail('timeout', 'The sign-in did not finish in time. Click Sign in to try again.');
    return fail('aborted', 'The sign-in was stopped.');
  }
  if ('error' in back) {
    log(`the authorization server answered the callback with error ${back.error}`);
    return fail('denied', `The sign-in was not completed in the browser (${back.error}). Click Sign in to try again.`);
  }
  // RFC 9207: a callback that names an issuer must name this one, and a server that promises `iss` must send it.
  // Exact, as mcp-remote's SDK compares it.
  if ((back.iss !== null && back.iss !== meta.issuer) || (back.iss === null && meta.issParameterSupported)) {
    log('the callback did not come from the expected authorization server (iss)');
    return fail('denied', 'The sign-in answer did not come from the expected sign-in server. Click Sign in to try again.');
  }

  // The code for a token.
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: back.code, redirect_uri: redirectUri, code_verifier: verifier, resource });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (clientAuth === 'basic') {
    const enc = (v: string) => encodeURIComponent(v);
    headers.authorization = `Basic ${Buffer.from(`${enc(input.clientId)}:${enc(input.clientSecret!)}`).toString('base64')}`;
  } else {
    body.set('client_id', input.clientId);
    if (clientAuth === 'post') body.set('client_secret', input.clientSecret!);
  }
  let tokens: Json;
  const d = deadline(fetchMs, input.signal);
  try {
    const res = await f(meta.tokenEndpoint, { method: 'POST', headers, body: body.toString(), signal: d.signal, redirect: 'error' });
    const json = await res.json().catch(() => null) as Json | null; // the body too, inside the deadline
    if (res.ok && json && typeof json.access_token === 'string' && !tokenShapeOk(json)) {
      log('the token answer has a field of a type mcp-remote cannot read');
      return fail('token_failed', 'The sign-in server sent a token Dispatch cannot save (a field of the wrong type). Click Sign in to try again.');
    }
    if (!res.ok || !json || !tokenShapeOk(json)) {
      if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
      const code = errorCode(json?.error);
      log(`the token endpoint refused the code: HTTP ${res.status}, ${code}`);
      return fail('token_failed', `The sign-in server refused the code (HTTP ${res.status}, ${code}). Click Sign in to try again.`);
    }
    tokens = json;
  } catch {
    if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
    log('the token endpoint did not answer in time');
    return fail('token_failed', 'The sign-in server did not answer the token request. Click Sign in to try again.');
  } finally { d.done(); }
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');

  // mcp-remote's format: its expires_at, the scope request it compares, and the issuer stamp it checks.
  // Only the fields mcp-remote's schema reads, each of its type (tokenShapeOk checked them).
  const expiresIn = expiresInOf(tokens);
  const record: Json = {
    access_token: tokens.access_token,
    token_type: tokens.token_type,
    ...(typeof tokens.refresh_token === 'string' ? { refresh_token: tokens.refresh_token } : {}),
    ...(typeof tokens.id_token === 'string' ? { id_token: tokens.id_token } : {}),
    ...(typeof tokens.scope === 'string' ? { scope: tokens.scope } : {}),
    ...(typeof expiresIn === 'number' ? { expires_in: expiresIn, ...(expiresIn > 0 ? { expires_at: Date.now() + expiresIn * 1000 } : {}) } : {}),
    // As mcp-remote: the scope request it compares is the pinned one. Unpinned, it may come from the
    // server's 401 scope on mcp-remote's own probe, which this sign-in never sees, so none is recorded.
    ...(input.scopes?.trim() ? { requested_scope: input.scopes.trim() } : {}),
    issuer: meta.issuer,
  };
  try { saveTokens(input.tokenFile, record); } catch (e) {
    log(`could not write the token file (${(e as NodeJS.ErrnoException)?.code ?? 'error'})`);
    return fail('save_failed', 'Signed in, but the sign-in could not be saved. Details are in the row\'s log.');
  }
  log(`signed in; token saved${tokens.refresh_token ? ' with a refresh token' : ' without a refresh token'}`);
  return { ok: true };
}
