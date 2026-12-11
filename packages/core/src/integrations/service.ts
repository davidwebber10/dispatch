import os from 'node:os';
import { v4 as uuid } from 'uuid';
import type Database from 'better-sqlite3';
import * as integrationsDb from '../db/integrations.js';
import type { Integration } from '../db/integrations.js';
import type { Creator } from '../auth/creator.js';
import type { McpServerSpec } from '../mcp/injection.js';
import { findSecretRefs, refsIn, literalSecretProblem, looksSecretName } from './secret-refs.js';
import { launcherArgs, MCP_REMOTE_PACKAGE, type LaunchSpec } from './launcher.js';
import { mcpRemoteArgs, mcpRemoteConfigDir, normalizeRemoteAuth, readSignIn, validateRemoteAuth, type RemoteAuth } from './remote-auth.js';

/** Where the integration launcher lives and which Doppler connection it reads (see launcher.ts). */
export interface IntegrationLauncher { nodePath: string; launcherPath: string; secretsDir: string }

export type AddIntegrationInput =
  | { type: 'remote'; name: string; url: string; headers?: Record<string, string>; env?: Record<string, string>; auth?: RemoteAuth | null }
  | { type: 'stdio'; name: string; command: string; args?: string[]; env?: Record<string, string> };

/**
 * The daemon's shared copy of remote integrations (shared-proxy.ts): the server entry a thread gets
 * for a row, or null to keep the per-thread server.
 */
export interface SharedIntegrationRoute { specFor(i: Integration): McpServerSpec | null }

export interface IntegrationsServiceOptions {
  /** mcp-remote's folder of sign-ins (remote-auth.ts mcpRemoteConfigDir); read at each check. */
  mcpRemoteConfigDir?: () => string;
  /** A folder whose `open` fails (shared-proxy.ts noBrowserDir): put first on PATH of a per-thread OAuth copy. */
  noBrowserDir?: () => string;
}

export type ExportedIntegration = Omit<Integration, 'id' | 'createdAt' | 'updatedAt' | 'createdBy'>;
export interface IntegrationsExport { version: 1; integrations: ExportedIntegration[] }

const NAME_RE = /^[a-zA-Z0-9_-]+$/;

/** What a key caller sees in place of a literal header or env value. */
export const HIDDEN_VALUE = '•••• (hidden)';
/** What stands in for the literal part around a `${NAME}` reference. */
export const HIDDEN_PART = '••••';
const REF_SPLIT = /(\$\{[A-Za-z_][A-Za-z0-9_]*\})/;
const AUTH_SCHEME = /^(Bearer|Basic|Token) $/i;

/**
 * One header or env value for a caller that is not the owner. A `${NAME}` reference is shown as it is
 * (it names a secret, it is not one). A value with no reference is hidden. A value that mixes a reference
 * with literal text keeps the reference and an auth scheme word (`Bearer `), and hides the rest.
 */
export function maskValue(value: unknown): string {
  const v = String(value ?? '');
  const parts = v.split(REF_SPLIT);
  if (parts.length === 1) return HIDDEN_VALUE;
  return parts.map((p, i) => (i % 2 === 1 || p === '' || AUTH_SCHEME.test(p) ? p : HIDDEN_PART)).join('');
}

/** Path words that are never secret. Any other path segment of a URL is hidden for a key caller. */
const SAFE_PATH_SEGMENT = /^(mcp|sse|v\d+|api|rpc|jsonrpc|http|https|ws|messages?|stream|streams|events?|server|servers|tools?|connect|public|openapi)$/i;

function maskUrl(url: string | null): string | null {
  if (!url) return url;
  try {
    const u = new URL(url);
    const params = new URLSearchParams();
    for (const k of new Set(u.searchParams.keys())) params.set(k, 'hidden');
    const path = u.pathname.split('/').map((seg) => (seg === '' || SAFE_PATH_SEGMENT.test(seg) ? seg : HIDDEN_PART)).join('/');
    const query = params.toString();
    // Built by hand: no user:password, no fragment, no percent-encoding of the hidden marker.
    return `${u.protocol}//${u.host}${path}${query ? `?${query}` : ''}`;
  } catch { return HIDDEN_VALUE; }
}

/**
 * A flag (or NAME=value name) whose value is a credential: a name that ends in token, secret, password, key,
 * credential and the like (`--access-token`, `--client-secret`, `--api-key`), plus auth, authorization, bearer,
 * cookie, passphrase, header(s) and env, and the one-letter curl/mysql/docker options -H, -e, -p, -P, -u.
 */
function isCredentialName(raw: string): boolean {
  const n = raw.replace(/^-+/, '');
  if (!n) return false;
  if (looksSecretName(n)) return true;
  if (/(^|[-_])(auth|authorization|bearer|cookie|passphrase|pass|pwd|header|headers|env|credentials?)$/i.test(n)) return true;
  return /^[HepPuU]$/.test(n);
}
/** A command-line word that is plainly not a secret: a package name or version, a path, a number. */
const SAFE_WORD = /^[@A-Za-z0-9_/.~][A-Za-z0-9_@.\/+~-]{0,63}$/;
const LOOKS_LIKE_TOKEN = /^(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9_-]{20,}$/;
const isSafeWord = (w: string) => SAFE_WORD.test(w) && !LOOKS_LIKE_TOKEN.test(w);

/**
 * One command-line argument for a key caller, given the argument before it. This is a mask, not a proof: a
 * word is shown only when it looks plainly safe, and the usual credential shapes are hidden. Hidden: the value
 * after a credential flag (`--header X`, `--access-token X`, even when the value starts with `-`), the value of
 * `--flag=value` and `NAME=value` for a credential name, an attached short option (`-pS3cr3t`, `-HAuth:x`),
 * a long token-like word, and free text. A URL goes through the URL mask. A `${NAME}` reference shows as written.
 * ACCEPTED LIMITS (documented, not claimed closed): a short secret in a position nothing marks (a bare
 * positional word under 20 characters that looks like a package name), unpadded base64 under 20 characters,
 * a host or port, a query parameter NAME, an unknown flag whose value is a secret, and the command path.
 */
function maskArg(arg: string, prev: string | undefined): string {
  const a = String(arg ?? '');
  if (refsIn(a).length) return maskValue(a);
  // The value of a credential flag, checked first: the value may itself look like a flag.
  if (prev !== undefined && /^-/.test(prev) && !/=/.test(prev) && isCredentialName(prev)) return HIDDEN_VALUE;
  const attached = /^(-[HepPuU])(.+)$/.exec(a); // -pS3cr3t, -HAuthorization:Bearer-x, -eKEY=v, -uuser:pw
  if (attached) return `${attached[1]}${HIDDEN_PART}`;
  const kv = /^(--?[A-Za-z][\w-]*|[A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(a);
  if (kv) {
    const shown = isCredentialName(kv[1]) || !isSafeWord(kv[2]) ? HIDDEN_PART : kv[2];
    return `${kv[1]}=${shown}`;
  }
  if (/^-/.test(a)) return /^--?[A-Za-z][\w-]*$/.test(a) ? a : HIDDEN_VALUE; // a plain flag shows
  if (/^https?:\/\//i.test(a)) return maskUrl(a) ?? HIDDEN_VALUE;
  return isSafeWord(a) ? a : HIDDEN_VALUE;
}

function maskCommand(command: string | null): string | null {
  if (!command) return command;
  return /[\s=]/.test(command) ? HIDDEN_VALUE : command; // an inline shell line can hold a secret; a program path cannot
}

/** An integration as a thread key may read it: header and env values masked, args and command stripped of secrets, the url cut to its safe parts. */
export function maskIntegration(i: Integration): Integration {
  const mask = (bag: Record<string, string>) => Object.fromEntries(Object.entries(bag).map(([k, v]) => [k, maskValue(v)]));
  return { ...i, command: maskCommand(i.command), args: i.args.map((a, n) => maskArg(a, i.args[n - 1])), url: maskUrl(i.url), headers: mask(i.headers), env: mask(i.env) };
}

export class IntegrationsService {
  /**
   * `refsAvailable`: true when a `${NAME}` reference can resolve (Doppler is connected). Without it a typed-in value is the only
   * way to give a server its key, so it is allowed (SEC-17 refuses a literal only where a reference can be used instead).
   */
  private shared: SharedIntegrationRoute | null = null;

  constructor(
    private db: Database.Database,
    private launcher: IntegrationLauncher | null = null,
    private refsAvailable: () => boolean = () => true,
    private opts: IntegrationsServiceOptions = {},
  ) {}

  /** Serve remote rows through the daemon's shared copy (null: every thread runs its own). */
  setShared(shared: SharedIntegrationRoute | null): void { this.shared = shared; }

  /** Whether mcp-remote has a usable sign-in for this remote row (remote-auth.ts readSignIn). */
  signInOf(i: Integration) {
    return readSignIn(i.url ?? '', i.headers, i.auth, this.signInDirOf(i));
  }

  /** Where mcp-remote keeps this row's sign-in: the row's own literal MCP_REMOTE_CONFIG_DIR or HOME wins, as in its process. */
  signInDirOf(i: Integration): string {
    const literal = (v: unknown) => (typeof v === 'string' && v.trim() && !refsIn(v).length ? v.trim() : undefined);
    const dir = literal(i.env?.MCP_REMOTE_CONFIG_DIR);
    if (dir) return mcpRemoteConfigDir({ MCP_REMOTE_CONFIG_DIR: dir });
    // The daemon's own MCP_REMOTE_CONFIG_DIR (inherited by the child) wins over a row's HOME, as in mcp-remote.
    const home = literal(i.env?.HOME);
    if (home && !this.opts.mcpRemoteConfigDir && !process.env.MCP_REMOTE_CONFIG_DIR) return mcpRemoteConfigDir({}, home);
    return this.opts.mcpRemoteConfigDir?.() ?? mcpRemoteConfigDir();
  }

  /** Returns an error string if the input is invalid, else null. */
  static validate(input: any): string | null {
    if (!input || typeof input !== 'object') return 'body required';
    if (typeof input.name !== 'string' || !NAME_RE.test(input.name)) return 'name must match ^[a-zA-Z0-9_-]+$ (no spaces)';
    if (input.type === 'remote') {
      if (typeof input.url !== 'string' || !/^https?:\/\//.test(input.url)) return 'remote requires an http(s) url';
      // The sign-in folder must be known before a start, so it cannot come from a secret reference.
      for (const k of ['MCP_REMOTE_CONFIG_DIR', 'HOME']) {
        const v = input.env && typeof input.env === 'object' ? (input.env as Record<string, unknown>)[k] : undefined;
        if (typeof v === 'string' && refsIn(v).length) return `env ${k} of a remote integration cannot be a \${NAME} reference`;
      }
      return validateRemoteAuth(input.auth);
    }
    if (input.type === 'stdio') {
      if (typeof input.command !== 'string' || !input.command.trim()) return 'stdio requires a command';
      if (input.auth !== undefined && input.auth !== null) return 'sign-in settings are for a remote integration only';
      return null;
    }
    return `unknown integration type: ${String(input.type)}`;
  }

  /** The static checks, then the SEC-17 check: no typed-in secret where a `${NAME}` reference can be used. */
  validateInput(input: any): string | null {
    const err = IntegrationsService.validate(input);
    if (err) return err;
    if (!this.refsAvailable()) return null;
    return literalSecretProblem(input.type === 'remote' ? input : { env: input.env });
  }

  list(): Integration[] { return integrationsDb.list(this.db); }

  add(input: AddIntegrationInput, createdBy?: Creator | null): Integration {
    const err = this.validateInput(input);
    if (err) throw new Error(err);
    if (this.list().some((i) => i.name.toLowerCase() === input.name.toLowerCase())) {
      throw new Error(`an integration named "${input.name}" already exists`);
    }
    return integrationsDb.create(this.db, {
      id: uuid(), name: input.name, type: input.type,
      command: input.type === 'stdio' ? input.command : null,
      args: input.type === 'stdio' ? (input.args ?? []) : [],
      url: input.type === 'remote' ? input.url : null,
      headers: input.type === 'remote' ? (input.headers ?? {}) : {},
      env: input.env ?? {},
      createdBy: createdBy ?? null,
      auth: input.type === 'remote' ? normalizeRemoteAuth(input.auth) : null,
    });
  }

  /** Replace a remote row's sign-in settings (null clears them). Null when there is no such row. */
  updateAuth(id: string, auth: unknown): Integration | null {
    const row = integrationsDb.getById(this.db, id);
    if (!row) return null;
    if (row.type !== 'remote') throw new Error('sign-in settings are for a remote integration only');
    const err = validateRemoteAuth(auth);
    if (err) throw new Error(err);
    return integrationsDb.setAuth(this.db, id, normalizeRemoteAuth(auth));
  }

  /**
   * A check found that this remote row's server asks for a sign-in: record `oauth: true` on it, so
   * the card keeps its Sign in button and threads never start a copy that can only fail. The other
   * sign-in settings stay as they are. The row as it is now (unchanged when it was already set).
   */
  markOAuth(id: string): Integration | null {
    const row = integrationsDb.getById(this.db, id);
    if (!row || row.type !== 'remote' || row.auth?.oauth) return row;
    return integrationsDb.setAuth(this.db, id, { ...(row.auth ?? {}), oauth: true });
  }

  getById(id: string): Integration | null { return integrationsDb.getById(this.db, id); }

  remove(id: string): { removed: boolean } { integrationsDb.remove(this.db, id); return { removed: true }; }

  setEnabled(id: string, enabled: boolean): Integration | null { return integrationsDb.setEnabled(this.db, id, enabled); }

  /**
   * Resolve every enabled integration to an McpServerSpec for composeInjection. One with
   * `${NAME}` refs in a header or env value runs through the launcher (when configured),
   * which resolves them from Doppler inside the server's own process. Env entries with a
   * ref go to the launcher as templates, never as spec `env`, since each harness treats
   * `${...}` in env differently; literal env entries keep today's spec `env` path.
   */
  getServerSpecs(): McpServerSpec[] {
    const specs: McpServerSpec[] = [];
    try {
      for (const i of this.list()) {
        if (!i.enabled) continue;
        try {
          if (i.type === 'stdio') {
            if (!i.command) continue;
            specs.push(this.launched(i) ?? { name: i.name, command: i.command, args: i.args, ...(Object.keys(i.env).length ? { env: i.env } : {}) });
          } else {
            if (!i.url) continue;
            // An OAuth row with no usable sign-in never runs per thread: mcp-remote would open a browser tab.
            const signedIn = !i.auth?.oauth || this.signInOf(i).state === 'signed_in';
            const perThread: McpServerSpec | null = signedIn
              ? this.launched(i) ?? { name: i.name, command: 'npx', args: ['-y', MCP_REMOTE_PACKAGE, ...mcpRemoteArgs(i.url, i.headers, i.auth)], ...(Object.keys(i.env).length ? { env: i.env } : {}) }
              : null;
            const shared = this.shared?.specFor(i) ?? null;
            if (shared) specs.push({ ...shared, integration: i.name, sharedFallback: perThread });
            else if (perThread) specs.push(perThread);
          }
        } catch { /* skip a malformed row rather than break a spawn */ }
      }
    } catch { /* DB-level failure — return whatever we collected; never break a spawn */ }
    return specs;
  }

  /**
   * The launcher spec for an integration with secret refs; null (plain spec) without refs or a launcher.
   * Only env entries WITH a ref ride the --spec (argv). Literal entries stay on the spec's `env`, the
   * same path a plain spec uses, and reach the server by inheritance through the launcher.
   */
  private launched(i: Integration): McpServerSpec | null {
    // An OAuth row always runs through the launcher (when there is one): it puts the no-browser folder first on PATH.
    const oauth = i.type === 'remote' && !!i.auth?.oauth;
    if (!this.launcher || (!findSecretRefs(i).length && !oauth)) return null;
    const refEnv: Record<string, string> = {};
    const literalEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(i.env)) (refsIn(String(v)).length ? refEnv : literalEnv)[k] = v;
    const tpl: LaunchSpec = i.type === 'stdio'
      ? { name: i.name, type: 'stdio', command: i.command, args: i.args, env: refEnv }
      : { name: i.name, type: 'remote', url: i.url, headers: i.headers, env: refEnv, ...(i.auth ? { auth: i.auth } : {}), ...(oauth && this.opts.noBrowserDir ? { noBrowserDir: this.opts.noBrowserDir() } : {}) };
    return {
      name: i.name, command: this.launcher.nodePath, args: launcherArgs(this.launcher.launcherPath, this.launcher.secretsDir, tpl),
      ...(Object.keys(literalEnv).length ? { env: literalEnv } : {}),
    };
  }

  export(): IntegrationsExport {
    return { version: 1, integrations: this.list().map(({ id, createdAt, updatedAt, createdBy: _by, ...rest }) => rest) };
  }

  import(doc: IntegrationsExport, createdBy?: Creator | null): { added: string[]; skipped: string[]; reasons: { name: string; reason: string }[] } {
    const added: string[] = []; const skipped: string[] = []; const reasons: { name: string; reason: string }[] = [];
    const existing = new Set(this.list().map((i) => i.name.toLowerCase()));
    for (const e of doc?.integrations ?? []) {
      if (!e || typeof e.name !== 'string' || existing.has(e.name.toLowerCase())) { if (e?.name) skipped.push(e.name); continue; }
      const input: AddIntegrationInput = e.type === 'stdio'
        ? { type: 'stdio', name: e.name, command: e.command ?? '', args: e.args, env: e.env }
        : { type: 'remote', name: e.name, url: e.url ?? '', headers: e.headers, env: e.env, ...(e.auth ? { auth: e.auth } : {}) };
      const problem = this.validateInput(input);
      if (problem) { skipped.push(e.name); reasons.push({ name: e.name, reason: problem }); continue; }
      this.add(input, createdBy); existing.add(e.name.toLowerCase()); added.push(e.name);
    }
    return { added, skipped, reasons };
  }
}
