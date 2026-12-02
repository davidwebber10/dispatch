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
  /** The resource indicator the server names (RFC 8707), when it names one. */
  resource?: string;
  authorizationServers: string[];
  scopesSupported?: string[];
}

export interface AuthServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenAuthMethods?: string[];
}

export type DirectSignInFailure = 'no_metadata' | 'bad_metadata' | 'port_busy' | 'timeout' | 'aborted' | 'denied' | 'token_failed' | 'save_failed';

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
}

/** mcp-remote's default callback path and its default callback port for a server hash. */
export const CALLBACK_PATH = '/oauth/callback';
export function defaultCallbackPort(serverUrlHash: string): number {
  return 3335 + (parseInt(serverUrlHash.substring(0, 4), 16) % 45816);
}

const FETCH_TIMEOUT_MS = 15_000;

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

async function getJson(url: string, f: FetchFn, signal?: AbortSignal): Promise<Json | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  const onAbort = () => ac.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await f(url, { headers: { accept: 'application/json', 'MCP-Protocol-Version': '2025-06-18' }, signal: ac.signal, redirect: 'error' });
    if (!res.ok) return null;
    const body = await res.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Json) : null;
  } catch { return null; } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

/**
 * The server's protected-resource metadata: `/.well-known/oauth-protected-resource<path>` first,
 * then `/.well-known/oauth-protected-resource`. Null when neither names an authorization server.
 */
export async function discoverProtectedResource(serverUrl: string, f: FetchFn = fetch, signal?: AbortSignal): Promise<ResourceMetadata | null> {
  const u = safeUrl(serverUrl);
  if (!u) return null;
  const pathPart = u.pathname.replace(/\/+$/, '');
  const urls = [
    ...(pathPart ? [`${u.origin}/.well-known/oauth-protected-resource${pathPart}`] : []),
    `${u.origin}/.well-known/oauth-protected-resource`,
  ];
  for (const url of urls) {
    const body = await getJson(url, f, signal);
    const servers = strings(body?.authorization_servers)?.filter((s) => safeUrl(s));
    if (!body || !servers?.length) continue;
    return {
      ...(typeof body.resource === 'string' && safeUrl(body.resource) ? { resource: body.resource } : {}),
      authorizationServers: servers,
      ...(strings(body.scopes_supported) ? { scopesSupported: strings(body.scopes_supported) } : {}),
    };
  }
  return null;
}

/** RFC 8414 issuers match with or without one trailing slash. */
function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/$/, '') === b.replace(/\/$/, '');
}

/**
 * The authorization server's metadata: RFC 8414 first, then OpenID Connect discovery (both the
 * inserted and the appended form for an issuer with a path). The issuer it names must be the one asked.
 */
export async function discoverAuthServer(issuer: string, f: FetchFn = fetch, signal?: AbortSignal): Promise<AuthServerMetadata | null> {
  const u = safeUrl(issuer);
  if (!u) return null;
  const p = u.pathname.replace(/\/+$/, '');
  const urls = p
    ? [`${u.origin}/.well-known/oauth-authorization-server${p}`, `${u.origin}/.well-known/openid-configuration${p}`, `${u.origin}${p}/.well-known/openid-configuration`]
    : [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  for (const url of urls) {
    const m = await getJson(url, f, signal);
    if (!m) continue;
    if (typeof m.issuer !== 'string' || !sameIssuer(m.issuer, issuer)) continue;
    const authz = safeUrl(m.authorization_endpoint);
    const token = safeUrl(m.token_endpoint);
    if (!authz || !token) continue;
    // PKCE with S256 is always sent; a server that lists its methods without S256 cannot take it.
    const pkce = strings(m.code_challenge_methods_supported);
    if (pkce && !pkce.includes('S256')) continue;
    return { issuer: m.issuer, authorizationEndpoint: authz.href, tokenEndpoint: token.href, ...(strings(m.token_endpoint_auth_methods_supported) ? { tokenAuthMethods: strings(m.token_endpoint_auth_methods_supported) } : {}) };
  }
  return null;
}

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The page the browser shows after the callback. */
function page(title: string, text: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui,sans-serif;margin:3rem">`
    + `<h2>${title}</h2><p>${text}</p></body></html>`;
}

/** An OAuth error code is a short token (RFC 6749 appendix A.7); anything else is not shown. */
function errorCode(v: unknown): string {
  return typeof v === 'string' && /^[\x20-\x21\x23-\x5B\x5D-\x7E]{1,64}$/.test(v) ? v : 'unknown_error';
}

/**
 * Wait for the browser to come back to the callback with this state. Resolves with the code, or
 * with the server's error code. Requests to other paths, or with another state, are refused and the
 * wait goes on.
 */
function awaitCallback(port: number, state: string, timeoutMs: number, signal: AbortSignal | undefined, ready: () => void):
  Promise<{ code: string } | { error: string } | { failure: 'port_busy' | 'timeout' | 'aborted' }> {
  return new Promise((resolve) => {
    let done = false;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== CALLBACK_PATH) { res.writeHead(404).end(); return; }
      if (url.searchParams.get('state') !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in link not recognized', 'This link does not belong to the sign-in Dispatch is waiting for. Close this tab.'));
        return;
      }
      const code = url.searchParams.get('code');
      const err = url.searchParams.get('error');
      if (code) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('Signed in', 'Dispatch has the sign-in. You can close this tab.'));
        finish({ code });
      } else {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page('Sign-in not complete', 'The sign-in was not completed. Close this tab and click Sign in again in Dispatch.'));
        finish({ error: errorCode(err) });
      }
    });
    const timer = setTimeout(() => finish({ failure: 'timeout' }), timeoutMs);
    timer.unref?.();
    const onAbort = () => finish({ failure: 'aborted' });
    function finish(r: { code: string } | { error: string } | { failure: 'port_busy' | 'timeout' | 'aborted' }) {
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

const fail = (reason: DirectSignInFailure, message: string): DirectSignInResult => ({ ok: false, reason, message });

/** The whole sign-in. Resolves; never throws. */
export async function runDirectSignIn(input: DirectSignInInput): Promise<DirectSignInResult> {
  const f = input.fetch ?? fetch;
  const log = input.log ?? (() => {});
  const status = input.onStatus ?? (() => {});

  const prm = await discoverProtectedResource(input.serverUrl, f, input.signal);
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
  if (!prm) {
    log('no OAuth protected-resource metadata at the path or the root of the server URL');
    return fail('no_metadata', 'The server publishes no OAuth protected-resource metadata.');
  }
  const issuer = prm.authorizationServers[0];
  const meta = await discoverAuthServer(issuer, f, input.signal);
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');
  if (!meta) {
    log(`no usable authorization server metadata for ${new URL(issuer).origin}`);
    return fail('bad_metadata', `Could not read the sign-in server's settings at ${new URL(issuer).origin}.`);
  }
  log(`authorization server ${meta.issuer}; callback port ${input.callbackPort}`);

  const host = input.host ?? (process.platform === 'win32' ? '127.0.0.1' : 'localhost');
  const redirectUri = `http://${host}:${input.callbackPort}${CALLBACK_PATH}`;
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  const scope = input.scopes?.trim() || prm.scopesSupported?.join(' ') || '';
  const resource = prm.resource ?? input.serverUrl;

  const authUrl = new URL(meta.authorizationEndpoint);
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', input.clientId);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  if (scope) authUrl.searchParams.set('scope', scope);
  authUrl.searchParams.set('resource', resource);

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

  // The code for a token. The secret goes in the body when the server takes that, else in Basic auth.
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: back.code, redirect_uri: redirectUri, code_verifier: verifier, resource });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (input.clientSecret) {
    // RFC 8414: no list means client_secret_basic.
    if (meta.tokenAuthMethods?.includes('client_secret_post')) {
      body.set('client_id', input.clientId);
      body.set('client_secret', input.clientSecret);
    } else {
      const enc = (s: string) => encodeURIComponent(s);
      headers.authorization = `Basic ${Buffer.from(`${enc(input.clientId)}:${enc(input.clientSecret)}`).toString('base64')}`;
    }
  } else {
    body.set('client_id', input.clientId);
  }
  let tokens: Json;
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
    let res: Response;
    try { res = await f(meta.tokenEndpoint, { method: 'POST', headers, body: body.toString(), signal: ac.signal, redirect: 'error' }); } finally { clearTimeout(timer); }
    const json = await res.json().catch(() => null) as Json | null;
    if (!res.ok || !json || typeof json.access_token !== 'string' || typeof json.token_type !== 'string') {
      const code = errorCode(json?.error);
      log(`the token endpoint refused the code: HTTP ${res.status}, ${code}`);
      return fail('token_failed', `The sign-in server refused the code (HTTP ${res.status}, ${code}). Click Sign in to try again.`);
    }
    tokens = json;
  } catch {
    log('the token endpoint did not answer');
    return fail('token_failed', 'The sign-in server did not answer the token request. Click Sign in to try again.');
  }
  if (input.signal?.aborted) return fail('aborted', 'The sign-in was stopped.');

  // mcp-remote's format: its expires_at, the scope request it compares (only when the row pins one),
  // and the issuer stamp it checks.
  const expiresIn = typeof tokens.expires_in === 'number' ? tokens.expires_in : Number(tokens.expires_in);
  const record: Json = {
    ...tokens,
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expires_in: expiresIn, expires_at: Date.now() + expiresIn * 1000 } : {}),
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
