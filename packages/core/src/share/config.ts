// The share server settings (spec "Daemon › config"): the relay URL and the share modal's defaults in
// `<dataDir>/share-server.json` (mode 0600), and the owner secret. The secret never leaves the daemon:
// the web sees `configured` and the URL only.
//
// The owner secret (security review 2026-12-01, item 10): on macOS it lives in the login Keychain
// (service "dispatch-share-server"). It goes to `security` on STDIN (`security -i`), never in argv,
// where ps shows it. Elsewhere (Linux, WSL), or when the Keychain fails, it stays in the 0600 file.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LIMITS, PROTOCOL_VERSION, type ShareMode } from './protocol.js';
import { DEFAULT_SHARE_TOOLS, toolsProblem } from './tool-gate.js';
import { APPROVAL_MODES, DEFAULT_APPROVAL, type ApprovalMode } from './pipeline.js';
import { RELAY_WORDS } from './install.js';

/** `maskSecrets`: the default of a new share's "Hide secrets" switch (true). */
export interface ShareDefaults { mode: ShareMode; minutes: number | null; tools: string[]; approval: ApprovalMode; maskSecrets: boolean }
/**
 * `hosted` and `hostedUrl` (the free relay, when the daemon has it on): `hosted` is true while the owner has no
 * server of their own, and then `configured` is true with `url` null (url is always the owner's own server).
 */
export interface ShareServerSettings { configured: boolean; url: string | null; defaults: ShareDefaults; hosted?: boolean; hostedUrl?: string | null }
/** `installUrl` / `installToken`: the free relay's install token and the relay it belongs to (the token only when no vault took it). */
export interface ShareServerFile { url: string | null; secret: string | null; defaults?: Partial<ShareDefaults>; installUrl?: string | null; installToken?: string | null }
export interface ShareServerUpdate { url?: string | null; secret?: string | null; defaults?: Partial<ShareDefaults> }

export const SHARE_SERVER_FILE = 'share-server.json';
export const DEFAULT_SHARE_MINUTES = 120;
/** The longest finite share: 365 days. */
export const MAX_SHARE_MINUTES = 365 * 24 * 60;

/** The characters an owner secret may have: base64url and a few more, so it is safe on a `security -i` line. */
export const SECRET_RE = /^[A-Za-z0-9._~+/=-]{32,512}$/;

/** Where the owner secret lives when not in the file. */
export interface SecretVault {
  get(): string | null;
  /** False when the vault could not store it (the caller keeps it in the file). */
  set(secret: string): boolean;
  clear(): void;
}

export const KEYCHAIN_SERVICE = 'dispatch-share-server';
const KEYCHAIN_ACCOUNT = 'owner-secret';
/** The free relay's install token: its own Keychain item next to the owner secret. */
export const KEYCHAIN_INSTALL_ACCOUNT = 'install-token';

/** The free hosted relay (spec 2026-12-01-hosted-relay-design.md): the default share server. */
export const HOSTED_SHARE_URL = 'https://lookwith.me';

/**
 * The free relay is the built-in default (v4.20.1, 2026-12-04): every install shares through lookwith.me with no
 * setup, as a tenant with its own install token. DISPATCH_SHARE_HOSTED=0 turns it off for one daemon;
 * DISPATCH_SHARE_HOSTED_URL points it at a staging relay.
 */
export const HOSTED_DEFAULT_ON = true;

/**
 * The free relay's URL, or null (off). DISPATCH_SHARE_HOSTED=0 always turns it off. A test run has it off unless
 * it names a URL. A bad DISPATCH_SHARE_HOSTED_URL is off, not lookwith.me.
 */
export function hostedShareUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.DISPATCH_SHARE_HOSTED === '0') return null;
  if (env.DISPATCH_SHARE_HOSTED_URL) { try { return normalizeServerUrl(env.DISPATCH_SHARE_HOSTED_URL); } catch { return null; } }
  if (env.VITEST || env.NODE_ENV === 'test') return null;
  return HOSTED_DEFAULT_ON || env.DISPATCH_SHARE_HOSTED === '1' ? HOSTED_SHARE_URL : null;
}

type Exec = (cmd: string, args: string[], input?: string) => { status: number | null; stdout: string };
const realExec: Exec = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 10_000 });
  return { status: r.status, stdout: r.stdout ?? '' };
};

/** The macOS login Keychain. The secret is written through `security -i` (stdin), never argv. */
export function keychainVault(exec: Exec = realExec, ttlMs = 30_000, now: () => number = Date.now, account = KEYCHAIN_ACCOUNT): SecretVault {
  let cache: { v: string | null; at: number } | null = null;
  return {
    get() {
      if (cache && now() - cache.at < ttlMs) return cache.v;
      const r = exec('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w']);
      const v = r.status === 0 ? r.stdout.trim() : '';
      cache = { v: v && SECRET_RE.test(v) ? v : null, at: now() };
      return cache.v;
    },
    set(secret) {
      if (!SECRET_RE.test(secret)) return false;
      const r = exec('security', ['-i'], `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${secret}\n`);
      cache = null;
      return r.status === 0 && this.get() === secret;
    },
    clear() {
      exec('security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account]);
      cache = null;
    },
  };
}

/** The vault of this platform: the Keychain on macOS, none elsewhere (the 0600 file). */
export function defaultVault(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, account = KEYCHAIN_ACCOUNT): SecretVault | null {
  // A test run never touches the real login Keychain.
  if (env.VITEST || env.NODE_ENV === 'test') return null;
  return platform === 'darwin' && env.DISPATCH_SHARE_KEYCHAIN !== '0' ? keychainVault(realExec, 30_000, Date.now, account) : null;
}

export class ShareInputError extends Error {
  readonly status = 400;
  constructor(message: string) { super(message); this.name = 'ShareInputError'; }
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The server URL as saved: https (or http on this computer only), no path, no trailing slash. */
export function normalizeServerUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new ShareInputError('The server URL is not a valid URL.'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) {
    throw new ShareInputError('The server URL must start with https:// (plain http only for this computer).');
  }
  if (u.username || u.password || u.search || u.hash) throw new ShareInputError('The server URL must have no user, query or fragment.');
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

export function validMinutes(v: unknown): v is number | null {
  return v === null || (typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= MAX_SHARE_MINUTES);
}

export function validApproval(v: unknown): v is ApprovalMode {
  return typeof v === 'string' && (APPROVAL_MODES as readonly string[]).includes(v);
}

export function validTools(v: unknown): v is string[] {
  return Array.isArray(v) && v.length <= LIMITS.toolsMax && v.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 200);
}

/** Why a share's settings are not allowed together (review items 4 and 9), or null. */
export function comboProblem(c: { mode: ShareMode; minutes?: number | null; expiresAt?: number | null; tools: string[]; approval: ApprovalMode }): string | null {
  const forever = c.minutes === null || (c.minutes === undefined && c.expiresAt === null);
  if (c.mode === 'interact' && forever) return 'A share that lets viewers type must end: pick a time (no end is for view only).';
  return toolsProblem(c.tools, c.approval);
}

function cleanDefaults(d: Partial<ShareDefaults> | undefined): ShareDefaults {
  const out: ShareDefaults = {
    mode: d?.mode === 'interact' ? 'interact' : 'view',
    minutes: d && validMinutes(d.minutes) ? d.minutes : DEFAULT_SHARE_MINUTES,
    tools: d && validTools(d.tools) ? [...d.tools] : [...DEFAULT_SHARE_TOOLS],
    approval: d && validApproval(d.approval) ? d.approval : DEFAULT_APPROVAL,
    maskSecrets: d?.maskSecrets !== false,
  };
  // A saved file from an older daemon may hold a combination that is no longer allowed: fall back.
  if (toolsProblem(out.tools, out.approval)) out.tools = [...DEFAULT_SHARE_TOOLS];
  if (out.mode === 'interact' && out.minutes === null) out.minutes = DEFAULT_SHARE_MINUTES;
  return out;
}

/** The free relay: its URL (null: off) and where its install token lives (null: the 0600 file). */
export interface HostedOptions { hostedUrl?: string | null; tokenVault?: SecretVault | null }

export class ShareServerConfigStore {
  readonly file: string;
  readonly hostedUrl: string | null;
  private readonly tokenVault: SecretVault | null;
  /** `vault`: where the secret lives (defaultVault() in the daemon and the CLI); null = the 0600 file. */
  constructor(dataDir: string, private readonly vault: SecretVault | null = null, hosted: HostedOptions = {}) {
    this.file = path.join(dataDir, SHARE_SERVER_FILE);
    this.hostedUrl = hosted.hostedUrl ?? null;
    this.tokenVault = hosted.tokenVault ?? null;
  }

  // ---- the free relay ----

  /**
   * The owner's own server, or null. A saved URL on the free relay's own origin is not an own server: before
   * v4.20.1 lookwith.me ran in owner-secret mode for its operator, and that install moves to an install token
   * (the old owner secret never goes to the hosted relay).
   */
  private ownUrl(url: string | null): string | null {
    if (!url || !this.hostedUrl) return url;
    try { return new URL(url).origin === new URL(this.hostedUrl).origin ? null : url; } catch { return url; }
  }

  /** Where share requests go now: the owner's own server, or the free relay with this install's token (or none yet). */
  effective(): { url: string | null; secret: string | null; hosted: boolean } {
    const c = this.read();
    const own = this.ownUrl(c.url);
    if (own || !this.hostedUrl) return { url: c.url, secret: c.secret, hosted: false };
    return { url: this.hostedUrl, secret: this.installToken(), hosted: true };
  }

  /** This install's token for the free relay, or null (none yet, or one of another relay). */
  installToken(): string | null {
    if (!this.hostedUrl) return null;
    const raw = this.readFile();
    if (!raw?.installUrl || raw.installUrl !== this.hostedUrl) return null;
    const t = this.tokenVault?.get() ?? (typeof raw.installToken === 'string' ? raw.installToken : null);
    return t && SECRET_RE.test(t) ? t : null;
  }

  saveInstallToken(token: string): void {
    if (!this.hostedUrl || !SECRET_RE.test(token)) throw new ShareInputError('The free relay sent a token of an unknown shape.');
    const inVault = this.tokenVault ? this.tokenVault.set(token) : false;
    this.patchInstall({ installUrl: this.hostedUrl, installToken: inVault ? null : token });
  }

  clearInstallToken(): void {
    this.tokenVault?.clear();
    this.patchInstall({ installUrl: null, installToken: null });
  }

  private patchInstall(p: { installUrl: string | null; installToken: string | null }): void {
    const raw = this.readFile();
    this.writeRaw({ url: typeof raw?.url === 'string' && raw.url ? raw.url : null, secret: typeof raw?.secret === 'string' && raw.secret ? raw.secret : null, defaults: cleanDefaults(raw?.defaults), ...p });
  }

  /**
   * Only a missing file is "no settings" (Fable M6). A file that cannot be read or parsed throws: on the free
   * relay "no server of my own" would send the next share there.
   */
  private readFile(): ShareServerFile | null {
    let text: string;
    try { text = fs.readFileSync(this.file, 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new Error(`Cannot read ${SHARE_SERVER_FILE}: ${(err as Error).message}`);
    }
    try {
      const v = JSON.parse(text) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as ShareServerFile;
    } catch { /* below */ }
    throw new Error(`Cannot read ${SHARE_SERVER_FILE}: it is not valid JSON. Fix or remove it, then set up sharing again.`);
  }

  read(): { url: string | null; secret: string | null; defaults: ShareDefaults } {
    const raw = this.readFile();
    const fileSecret = typeof raw?.secret === 'string' && raw.secret ? raw.secret : null;
    let secret = fileSecret;
    if (this.vault) {
      // A secret still in the file (an older daemon, or a Keychain that failed once) moves to the vault.
      if (fileSecret && this.vault.set(fileSecret)) {
        this.writeFile({ url: typeof raw?.url === 'string' && raw.url ? raw.url : null, secret: null, defaults: cleanDefaults(raw?.defaults) });
      }
      secret = this.vault.get() ?? fileSecret;
    }
    return {
      url: typeof raw?.url === 'string' && raw.url ? raw.url : null,
      secret,
      defaults: cleanDefaults(raw?.defaults),
    };
  }

  /** Where the secret is kept now: 'keychain' or 'file'. */
  secretStore(): 'keychain' | 'file' { return this.vault && this.vault.get() ? 'keychain' : 'file'; }

  settings(): ShareServerSettings {
    const c = this.read();
    if (!this.hostedUrl) return { configured: !!(c.url && c.secret), url: c.url, defaults: c.defaults };
    const own = this.ownUrl(c.url);
    const hosted = !own;
    return { configured: hosted || !!(own && c.secret), url: own, defaults: c.defaults, hosted, hostedUrl: this.hostedUrl };
  }

  update(body: ShareServerUpdate): ShareServerSettings {
    const cur = this.read();
    const next = { ...cur };
    if (body.url !== undefined) next.url = body.url === null || body.url === '' ? null : normalizeServerUrl(String(body.url));
    if (next.url && body.url !== undefined && !this.ownUrl(next.url)) {
      throw new ShareInputError('That is the free relay built into Dispatch. It needs no address or secret: choose "Use the free relay".');
    }
    // Security review 2 (L2): the saved secret never goes to a new host. A URL with another origin needs the
    // secret of that server in the same request.
    if (next.url && cur.url && new URL(next.url).origin !== new URL(cur.url).origin && (typeof body.secret !== 'string' || !body.secret)) {
      throw new ShareInputError('A server URL on another host needs its owner secret in the same request.');
    }
    if (body.secret !== undefined) {
      if (body.secret === null || body.secret === '') next.secret = null;
      else if (typeof body.secret !== 'string' || !SECRET_RE.test(body.secret)) {
        throw new ShareInputError('The owner secret must be 32 to 512 characters of letters, digits and . _ ~ + / = -.');
      } else next.secret = body.secret;
    }
    if (body.defaults !== undefined) {
      const d = body.defaults ?? {};
      if (typeof d !== 'object' || Array.isArray(d)) throw new ShareInputError('defaults must be an object.');
      if (d.mode !== undefined && d.mode !== 'view' && d.mode !== 'interact') throw new ShareInputError('defaults.mode must be "view" or "interact".');
      if (d.minutes !== undefined && !validMinutes(d.minutes)) throw new ShareInputError('defaults.minutes must be a positive whole number or null.');
      if (d.tools !== undefined && !validTools(d.tools)) throw new ShareInputError('defaults.tools must be a list of tool names.');
      if (d.approval !== undefined && !validApproval(d.approval)) throw new ShareInputError('defaults.approval must be "ask", "filter" or "allow".');
      if (d.maskSecrets !== undefined && typeof d.maskSecrets !== 'boolean') throw new ShareInputError('defaults.maskSecrets must be true or false.');
      next.defaults = { ...cur.defaults, ...d } as ShareDefaults;
      const combo = comboProblem(next.defaults);
      if (combo) throw new ShareInputError(`defaults: ${combo}`);
    }
    this.write(next);
    return this.settings();
  }

  write(c: { url: string | null; secret: string | null; defaults: ShareDefaults }): void {
    if (this.vault) {
      if (c.secret === null) { this.vault.clear(); this.writeFile({ ...c, secret: null }); return; }
      if (this.vault.set(c.secret)) { this.writeFile({ ...c, secret: null }); return; }
      console.warn('[share] the Keychain did not take the owner secret; it stays in the 0600 file.');
    }
    this.writeFile(c);
  }

  private writeFile(c: { url: string | null; secret: string | null; defaults: ShareDefaults }): void {
    // The free relay's install fields survive every other write.
    const raw = this.readFile();
    this.writeRaw({
      ...c,
      ...(raw?.installUrl ? { installUrl: raw.installUrl } : {}),
      ...(raw?.installToken ? { installToken: raw.installToken } : {}),
    });
  }

  private writeRaw(c: ShareServerFile): void {
    if (!c.installUrl) { delete c.installUrl; delete c.installToken; }
    else if (!c.installToken) delete c.installToken;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { fs.chmodSync(this.file, 0o600); } catch { /* a file system without modes */ }
  }
}

/** `relay`: the free relay's day state from /api/health (normal, degraded, full, unknown). */
export interface ShareServerTest { ok: boolean; version?: string; error?: string; relay?: string }

/** Settings → Sharing on the free relay: /api/health only (no token needed), with today's state. */
export async function testHostedRelay(url: string, fetchImpl: typeof fetch = fetch): Promise<ShareServerTest> {
  try {
    const h = await fetchImpl(`${url}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!h.ok) return { ok: false, error: `The free relay answered ${h.status} to /api/health.` };
    const body = (await h.json().catch(() => null)) as { ok?: unknown; version?: unknown; hosted?: unknown; relay?: unknown } | null;
    if (!body || body.ok !== true) return { ok: false, error: 'The server is not a Dispatch share server.' };
    if (body.hosted !== true) return { ok: false, error: RELAY_WORDS.relay_closed };
    return { ok: true, ...(typeof body.version === 'string' ? { version: body.version } : {}), relay: typeof body.relay === 'string' ? body.relay : 'unknown' };
  } catch (err) {
    return { ok: false, error: `Cannot reach the free relay: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Settings → Sharing → Test connection: GET /api/health, then GET /api/owner with the secret. */
export async function testShareServer(c: { url: string | null; secret: string | null }, fetchImpl: typeof fetch = fetch): Promise<ShareServerTest> {
  if (!c.url || !c.secret) return { ok: false, error: 'Set the server URL and the owner secret first.' };
  let version: string | undefined;
  try {
    const h = await fetchImpl(`${c.url}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (!h.ok) return { ok: false, error: `The server answered ${h.status} to /api/health.` };
    const body = (await h.json().catch(() => null)) as { ok?: unknown; version?: unknown; protocol?: unknown } | null;
    if (!body || body.ok !== true) return { ok: false, error: 'The server is not a Dispatch share server.' };
    if (typeof body.version === 'string') version = body.version;
    // Protocol 2 (end-to-end encryption): an older server cannot carry this daemon's links.
    if (typeof body.protocol !== 'number' || body.protocol < PROTOCOL_VERSION) return { ok: false, ...(version ? { version } : {}), error: RELAY_WORDS.relay_outdated };
  } catch (err) {
    return { ok: false, error: `Cannot reach the server: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    // A redirect never takes the secret to another host (security review 2, L2).
    const o = await fetchImpl(`${c.url}/api/owner`, { headers: { Authorization: `Bearer ${c.secret}` }, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    if (o.status === 401) return { ok: false, ...(version ? { version } : {}), error: 'The server refused the owner secret.' };
    if (!o.ok) return { ok: false, ...(version ? { version } : {}), error: `The server answered ${o.status} to /api/owner.` };
  } catch (err) {
    return { ok: false, ...(version ? { version } : {}), error: `Cannot reach the server: ${err instanceof Error ? err.message : String(err)}` };
  }
  return { ok: true, ...(version ? { version } : {}) };
}
