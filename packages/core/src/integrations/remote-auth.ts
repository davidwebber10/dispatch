/**
 * Sign-in settings of a remote integration (docs/integrations.md "Sign-in"), and the rules of the
 * pinned `mcp-remote` (launcher.ts MCP_REMOTE_PACKAGE) that Dispatch must follow to find its token file.
 *
 *   oauth         the row signs in with OAuth in a browser. Only such a row is held back (no tools,
 *                 a notice) when its token file says it has no usable sign-in.
 *   clientId      our own OAuth client, for a server without dynamic client registration.
 *   clientSecret  only ever a `${NAME}` reference. mcp-remote expands `${NAME}` inside the client
 *                 info JSON from its own environment, so the template rides the command line and the
 *                 value goes into that one process's environment, as for a header reference.
 *   scopes        the scope request, pinned (`--static-oauth-client-metadata {"scope": ...}`).
 *   callbackPort  the fixed callback port (the argument after the URL), to match a registered redirect URI.
 *   hiddenTools   tool names or `*` patterns the threads never see (`--ignore-tool`, plus the shared proxy).
 *
 * None of these change mcp-remote's token file name: it is the MD5 of the URL plus the header
 * templates (and options Dispatch does not pass). Changing the scopes does make mcp-remote drop the
 * old token and sign in again.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface RemoteAuth {
  oauth?: boolean;
  clientId?: string;
  clientSecret?: string;
  scopes?: string;
  callbackPort?: number;
  hiddenTools?: string[];
}

const KEYS = new Set(['oauth', 'clientId', 'clientSecret', 'scopes', 'callbackPort', 'hiddenTools']);
const ONE_REF = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;
const CLIENT_ID = /^[A-Za-z0-9._:@\-/+=~]{1,512}$/;
// Not starting with "-": mcp-remote would read such a name as one of its own flags (--silent, --debug).
const TOOL_PATTERN = /^[A-Za-z0-9_.:*][A-Za-z0-9_.:*\-]{0,127}$/;

/** An error for the person, or null. `undefined`/`null` is "no settings". */
export function validateRemoteAuth(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) return 'auth must be an object';
  const a = input as Record<string, unknown>;
  for (const k of Object.keys(a)) if (!KEYS.has(k)) return `unknown sign-in setting: ${k}`;
  if (a.oauth !== undefined && typeof a.oauth !== 'boolean') return 'oauth must be true or false';
  const id = typeof a.clientId === 'string' ? a.clientId.trim() : a.clientId;
  if (id !== undefined && id !== '' && (typeof id !== 'string' || !CLIENT_ID.test(id))) return 'the client id has characters a client id cannot have';
  const secret = typeof a.clientSecret === 'string' ? a.clientSecret.trim() : a.clientSecret;
  if (secret !== undefined && secret !== '') {
    if (typeof secret !== 'string' || !ONE_REF.test(secret)) {
      return 'the client secret must be a ${NAME} reference to a secret in Doppler, such as ${MY_CLIENT_SECRET}. Do not type its value here';
    }
    if (!id) return 'a client secret needs a client id';
  }
  if (a.scopes !== undefined && (typeof a.scopes !== 'string' || /[\r\n\0"\\]/.test(a.scopes) || a.scopes.length > 2000)) return 'scopes must be one line of scope names separated by spaces';
  if (a.callbackPort !== undefined && a.callbackPort !== null) {
    const p = a.callbackPort;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 1024 || p > 65535) return 'the callback port must be a number from 1024 to 65535';
  }
  if (a.hiddenTools !== undefined) {
    if (!Array.isArray(a.hiddenTools)) return 'hidden tools must be a list of tool names';
    for (const t of a.hiddenTools) {
      if (typeof t !== 'string') return 'hidden tools must be a list of tool names';
      if (t.trim() && !TOOL_PATTERN.test(t.trim())) return `hidden tool "${t.slice(0, 40)}" is not a tool name (letters, digits, _ . : - and *, not starting with -)`;
    }
  }
  return null;
}

/** The stored form: trimmed, empty parts dropped; null when nothing is set. Call after validateRemoteAuth. */
export function normalizeRemoteAuth(input: unknown): RemoteAuth | null {
  if (!input || typeof input !== 'object') return null;
  const a = input as RemoteAuth;
  const out: RemoteAuth = {};
  if (a.oauth === true) out.oauth = true;
  if (typeof a.clientId === 'string' && a.clientId.trim()) out.clientId = a.clientId.trim();
  if (typeof a.clientSecret === 'string' && a.clientSecret.trim()) out.clientSecret = a.clientSecret.trim();
  if (typeof a.scopes === 'string' && a.scopes.trim()) out.scopes = a.scopes.trim();
  if (typeof a.callbackPort === 'number') out.callbackPort = a.callbackPort;
  const hidden = Array.isArray(a.hiddenTools) ? a.hiddenTools.map((t) => String(t).trim()).filter(Boolean) : [];
  if (hidden.length) out.hiddenTools = hidden;
  return Object.keys(out).length ? out : null;
}

/**
 * mcp-remote's arguments after the package name: the URL, the callback port, the headers, then the
 * sign-in options. `authTimeoutSec`: a sign-in run, where a person answers in the browser.
 */
export function mcpRemoteArgs(url: string, headers: Record<string, string>, auth: RemoteAuth | null | undefined, opts: { authTimeoutSec?: number } = {}): string[] {
  const out = [url];
  if (auth?.callbackPort) out.push(String(auth.callbackPort));
  for (const [k, v] of Object.entries(headers ?? {})) out.push('--header', `${k}:${v}`);
  if (auth?.clientId) {
    out.push('--static-oauth-client-info', JSON.stringify({ client_id: auth.clientId, ...(auth.clientSecret ? { client_secret: auth.clientSecret } : {}) }));
  }
  if (auth?.scopes) out.push('--static-oauth-client-metadata', JSON.stringify({ scope: auth.scopes }));
  for (const t of auth?.hiddenTools ?? []) out.push('--ignore-tool', t);
  if (opts.authTimeoutSec) out.push('--auth-timeout', String(opts.authTimeoutSec));
  return out;
}

/**
 * mcp-remote 0.14.3 getServerUrlHash for what Dispatch passes: the URL and, when there are headers,
 * the header map (as mcp-remote parsed it from `--header K:V`) in sorted key order, joined with "|".
 */
export function serverUrlHash(url: string, headers: Record<string, string>): string {
  const parts = [url];
  const parsed: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    // No `s` flag, as in mcp-remote: a value with a line break does not parse, so it is not in the hash.
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(`${k}:${v}`);
    if (m) parsed[m[1]] = m[2];
  }
  if (Object.keys(parsed).length) parts.push(JSON.stringify(parsed, Object.keys(parsed).sort()));
  return crypto.createHash('md5').update(parts.join('|')).digest('hex');
}

/** Where mcp-remote keeps its files for this OS user. */
export function mcpRemoteConfigDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
  return path.join(env.MCP_REMOTE_CONFIG_DIR || path.join(home, '.mcp-auth'), 'mcp-remote-v1');
}

export type SignInReason = 'none' | 'expired' | 'scopes_changed';
export interface SignInFacts {
  state: 'signed_in' | 'needs_sign_in';
  reason?: SignInReason;
  /** When the token file was last written (a sign-in or a refresh), epoch ms. */
  savedAt?: number;
  /** When the access token ends, epoch ms (it is refreshed before then when there is a refresh token). */
  expiresAt?: number;
}

/** mcp-remote's TOKEN_EXPIRY_MARGIN_MS: a token this close to its end counts as ended. */
const EXPIRY_MARGIN_MS = 60_000;

/**
 * mcp-remote's own test (hasUsableTokens, plus its scope-change rule): a token file, not expired, or
 * expired with a refresh token; and the pinned scope request the same as when it signed in. Never
 * returns a token value.
 */
export function readSignIn(url: string, headers: Record<string, string>, auth: RemoteAuth | null | undefined, configDir: string, now = Date.now()): SignInFacts {
  const file = path.join(configDir, `${serverUrlHash(url, headers)}_tokens.json`);
  let tokens: Record<string, unknown>;
  let savedAt: number | undefined;
  try {
    tokens = JSON.parse(fs.readFileSync(file, 'utf8'));
    savedAt = fs.statSync(file).mtimeMs;
  } catch { return { state: 'needs_sign_in', reason: 'none' }; }
  // mcp-remote's schema needs access_token and token_type, and reads expires_at as a number.
  if (!tokens || typeof tokens !== 'object' || typeof tokens.access_token !== 'string' || typeof tokens.token_type !== 'string') return { state: 'needs_sign_in', reason: 'none' };
  // As mcp-remote: expires_at is coerced to a number (a value that is not one makes the file unusable),
  // and an expiry of 0 or none skips the expiry check.
  const rawExp = tokens.expires_at;
  let expiresAt: number | undefined;
  if (rawExp !== undefined && rawExp !== null) {
    const n = typeof rawExp === 'number' ? rawExp : typeof rawExp === 'string' && rawExp.trim() ? Number(rawExp) : NaN;
    if (!Number.isFinite(n)) return { state: 'needs_sign_in', reason: 'none', savedAt };
    expiresAt = n || undefined;
  }
  // Pinned scopes and a token with no record of what it asked for (a sign-in made before the pin):
  // mcp-remote would keep it, so the pin would never take effect. Dispatch asks for a new sign-in.
  if (auth?.scopes && tokens.requested_scope !== auth.scopes) {
    return { state: 'needs_sign_in', reason: 'scopes_changed', savedAt, expiresAt };
  }
  if (expiresAt !== undefined && now >= expiresAt - EXPIRY_MARGIN_MS && !tokens.refresh_token) {
    return { state: 'needs_sign_in', reason: 'expired', savedAt, expiresAt };
  }
  return { state: 'signed_in', savedAt, expiresAt };
}

/** mcp-remote's --ignore-tool match: `*` is any text, the whole name, any case. */
export function toolHidden(patterns: readonly string[] | undefined, name: string): boolean {
  for (const p of patterns ?? []) {
    const re = new RegExp(`^${p.split('*').map((part) => part.replace(/\W/g, '\\$&')).join('.*')}$`, 'i');
    if (re.test(name)) return true;
  }
  return false;
}

export function filterHiddenTools<T>(tools: readonly T[], patterns: readonly string[] | undefined): T[] {
  if (!patterns?.length) return [...tools];
  return tools.filter((t) => {
    const name = t && typeof t === 'object' ? (t as unknown as { name?: unknown }).name : undefined;
    return !(typeof name === 'string' && toolHidden(patterns, name));
  });
}
