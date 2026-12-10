#!/usr/bin/env node
import { createRequire } from 'module';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import type { DaemonController, DaemonInstallOptions } from 'dispatch-server/platform';
import { formatDoctor, type DoctorAnswer } from './doctor.js';
import { cmdShareServer, type ShareExec } from './share-server.js';
import type { GitExec } from 'dispatch-server/update-target';

const require = createRequire(import.meta.url);

export interface Ctx {
  daemon: DaemonController;
  port: number;
  nodePath?: string;
  entry?: string;
  repoRoot?: string;
  logDir?: string;
  dataDir?: string;
  env?: Record<string, string>;
  /** The platform identifier — used to conditionally pass { shell: true } on win32. */
  platformId?: NodeJS.Platform;
  /** Optional injectable HTTP probe for testability. Defaults to a spawnSync-based check. */
  probe?: (port: number) => boolean;
  /**
   * Optional injectable runner for the bundled-tools CLI (test seam). Receives the
   * passthrough argv after `tools`. Defaults to spawning `node <coreDist>/tools/cli.js`.
   */
  toolsRunner?: (args: string[]) => void;
  /**
   * Optional injectable HTTP client for `dispatch roles ...` (test seam). Defaults to
   * the global `fetch` against http://localhost:<port>/api/roles, where <port> is the
   * same PORT-derived value main() already bakes into ctx.port.
   */
  rolesFetch?: typeof fetch;
  /** Optional injectable access-token module (test seam). Defaults to `dispatch-server/access`. */
  accessLib?: AccessLib;
  /** Test seam: the process environment that decides thread mode and the key. Defaults to `process.env`. */
  processEnv?: NodeJS.ProcessEnv;
  /** Test seam: the GitHub release list `dispatch update` asks for the release to install. Defaults to `fetch`. */
  releasesFetch?: typeof fetch;
  /** Test seam: read the owner token without creating it. Defaults to the access module on `dataDir`. */
  readOwnerToken?: () => string | null;
  /** Test seam: HTTP client for `dispatch api` and the `status` counts. Defaults to the global `fetch`. */
  apiFetch?: typeof fetch;
  /** Test seam: read all of stdin for `dispatch api --body -`. */
  readStdin?: () => string;
  /** Test seam: the Node version the build runs on. Defaults to asking the build node itself. */
  nodeVersion?: string;
  /** Test seam: runs the commands of `dispatch share-server deploy`. */
  shareExec?: ShareExec;
  /** Test seam: the health check of `dispatch share-server`. */
  shareFetch?: typeof fetch;
  /** Test seam: where `dispatch share-server` keeps the owner secret (absent = the Keychain on macOS). */
  shareVault?: import('dispatch-server/share-config').SecretVault | null;
}

type AccessLib = typeof import('dispatch-server/access');

function buildInstallOpts(ctx: Ctx): DaemonInstallOptions {
  return {
    port: ctx.port,
    nodePath: ctx.nodePath ?? process.execPath,
    entry: ctx.entry ?? '',
    repoRoot: ctx.repoRoot ?? process.cwd(),
    logDir: ctx.logDir ?? '',
    env: ctx.env ?? {},
  };
}

/**
 * DISPATCH_BIND for the daemon environment (W1-B). `dispatch install` bakes it in as it does PORT, so
 * `DISPATCH_BIND=127.0.0.1 dispatch install` makes the daemon listen on that address only. Unset or empty
 * adds nothing. The rule is the daemon's own (core platform/bind.ts): an IP literal or "localhost". An
 * invalid value throws here, so install never writes a service that cannot start.
 */
export function bindEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env.DISPATCH_BIND;
  const value = (raw ?? '').trim();
  if (value === '') return {};
  const bare = /^\[.*\]$/.test(value) ? value.slice(1, -1) : value;
  const net = require('net') as typeof import('net');
  if (net.isIP(bare) !== 0) return { DISPATCH_BIND: bare };
  if (bare.toLowerCase() === 'localhost') return { DISPATCH_BIND: 'localhost' };
  throw new Error(`DISPATCH_BIND=${JSON.stringify(raw)} is not valid. Use an IP address of this computer (for example 127.0.0.1) or "localhost", or remove the variable to listen on all interfaces.`);
}

/**
 * The "Listens on" lines of `dispatch status`. The running daemon writes `<dataDir>/listen.json` (pid, port,
 * bind) when its port is bound. A file for another port, or from a process that is gone, is not believed.
 * (The pid is not compared with the service manager's: `dispatch run` starts a daemon the manager does not know.)
 * No file means a daemon from before DISPATCH_BIND: all interfaces.
 */
export function listenLines(ctx: Pick<Ctx, 'dataDir' | 'port'>, alive: (pid: number) => boolean = pidAlive): string[] {
  let bind: string | null = null;
  try {
    if (ctx.dataDir) {
      const info = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'listen.json'), 'utf8')) as { pid?: unknown; port?: unknown; bind?: unknown };
      const ours = info.port === ctx.port && typeof info.pid === 'number' && alive(info.pid);
      if (ours && typeof info.bind === 'string' && info.bind) bind = info.bind;
    }
  } catch { /* no file, or not JSON: all interfaces */ }
  if (bind) return [`Listens on: ${bind} (and the loopback addresses)`];
  return [
    'Listens on: all interfaces',
    '  A forwarder on this computer that adds no forwarding header (a plain proxy_pass, socat, ssh -R) looks like a local caller: give it its own sign-in.',
    '  If only this computer uses Dispatch, run "DISPATCH_BIND=127.0.0.1 dispatch install". See docs/network-access.md.',
  ];
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

export function runCommand(argv: string[], ctx: Ctx): void | Promise<void> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'install':
      ctx.daemon.install(buildInstallOpts(ctx));
      return;
    case 'uninstall':
      ctx.daemon.uninstall();
      return;
    case 'start':
      ctx.daemon.start();
      return;
    case 'stop':
      ctx.daemon.stop();
      return;
    case 'restart':
      ctx.daemon.restart();
      return;
    case 'status': {
      const s = ctx.daemon.status();
      console.log(s.loaded ? `loaded yes${s.pid ? ` (pid ${s.pid})` : ''}` : 'loaded no');
      console.log(probeHttp(ctx.port, ctx.probe));
      console.log('Network: other devices need the access token or a sign-in code (run "dispatch access").');
      // Stage 1 counts need a request. A test that injects a probe and no HTTP client makes none.
      const reachable = probeHttp(ctx.port, ctx.probe).startsWith('HTTP: reachable');
      const ask = reachable && (ctx.apiFetch !== undefined || ctx.probe === undefined);
      const rest = () => {
        for (const line of cloudflareAccessStatusLines(ctx.dataDir)) console.log(line);
        if (reachable) for (const l of listenLines(ctx)) console.log(l);
      };
      if (!ask) {
        for (const l of tailscaleSwitchLines(readSavedTailscaleMode(ctx.dataDir), reachable ? 'saved' : 'stopped')) console.log(l);
        rest();
        return;
      }
      // The running daemon says what it does; the file can differ from an older daemon that still runs.
      return (async () => {
        for (const l of await liveTailscaleSwitchLines(ctx)) console.log(l);
        rest();
        await printNoCredentialCounts(ctx);
      })();
    }
    case 'build':
      cmdBuild(ctx);
      return;
    case 'update':
      return cmdUpdate(ctx, rest);
    case 'run':
      cmdRun(ctx);
      return;
    case 'daemon-run':
      cmdDaemonRun(ctx);
      return;
    case 'logs':
      cmdLogs(ctx, rest);
      return;
    case 'tools':
      cmdTools(ctx, rest);
      return;
    case 'roles':
      return cmdRoles(ctx, rest);
    case 'release':
      cmdRelease(ctx, rest);
      return;
    case 'access':
      return cmdAccess(ctx, rest);
    case 'api':
      return cmdApi(ctx, rest);
    case 'doctor':
      return cmdDoctor(ctx, rest);
    case 'plugin':
      return cmdPlugin(ctx, rest);
    case 'skill':
      return cmdSkill(ctx, rest);
    case 'share-server':
      return cmdShareServer(ctx, rest);
    default:
      throw new Error(
        `usage: dispatch <build|install|uninstall|start|stop|restart|status|update|run|logs|tools|roles|access|api|doctor|release|plugin|skill|share-server>`,
      );
  }
}

/**
 * Probe whether the Dispatch HTTP server is reachable on the given port.
 * If `probe` is provided (e.g. in tests), it is called directly.
 * Otherwise a child `node` process issues the HTTP request so this stays sync.
 */
export function probeHttp(port: number, probe?: (port: number) => boolean): string {
  const url = `http://localhost:${port}`;
  let reachable: boolean;
  if (probe !== undefined) {
    reachable = probe(port);
  } else {
    const script =
      `require('http').get('${url}/api/sessions',r=>{process.exit(0)}).on('error',()=>process.exit(1))`;
    const result = spawnSync(process.execPath, ['-e', script], { timeout: 1500 });
    reachable = result.status === 0;
  }
  return reachable
    ? `HTTP: reachable at ${url}`
    : `HTTP: not responding on ${url}`;
}

/**
 * `dispatch access`: the sign-in token for devices that are not this computer (network
 * exposure spec, 7.5). The token goes to stdout only: never into argv, a log or a URL that a
 * server sees (the --link form puts it in the fragment, which browsers never send).
 */
/** Base URL for `access --link`: a full URL as given; a host gets the daemon port unless it already has one. */
export function linkBase(rawArg: string, port: number): string {
  const arg = rawArg.trim();
  if (/^https?:\/\//i.test(arg)) {
    let u: URL;
    try { u = new URL(arg); } catch { throw new Error(`not a valid URL: ${arg}`); }
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`; // any old #fragment, query and trailing slash are dropped
  }
  if (/^\[[^\]]+\](:\d+)?$/.test(arg)) return /\]:\d+$/.test(arg) ? `http://${arg}` : `http://${arg}:${port}`; // [::1] or [::1]:3490
  if ((arg.match(/:/g) ?? []).length > 1) return `http://[${arg}]:${port}`;                                       // bare IPv6
  const host = arg.replace(/\/+$/, ''); // `mac.ts.net/` must not become `mac.ts.net/:3456`
  return /:\d+$/.test(host) ? `http://${host}` : `http://${host}:${port}`;                                          // host or host:port
}

// --- credential for calls to the daemon (spec 6.7) ---------------------------------------------

type CredentialLib = typeof import('dispatch-server/credential');

/** The owner token, read without creating it. Null when there is none. */
function makeOwnerTokenReader(ctx: Ctx, access: AccessLib | null): () => string | null {
  return () => {
    if (ctx.readOwnerToken) return ctx.readOwnerToken();
    if (!access || !ctx.dataDir) return null;
    try { return access.readAccessToken(ctx.dataDir); } catch { return null; }
  };
}

async function loadCredential(ctx: Ctx): Promise<{ lib: CredentialLib; env: NodeJS.ProcessEnv; readOwnerToken: () => string | null }> {
  const lib = await import('dispatch-server/credential');
  const access = ctx.readOwnerToken ? null : (ctx.accessLib ?? (await import('dispatch-server/access')));
  return { lib, env: ctx.processEnv ?? process.env, readOwnerToken: makeOwnerTokenReader(ctx, access) };
}

/** True inside a Dispatch thread: a thread key, a key file, or a thread marker with no usable key. A shell key is the owner. */
async function inThreadMode(ctx: Ctx): Promise<boolean> {
  const { lib, env } = await loadCredential(ctx);
  const cred = lib.resolveCredential({ env, purpose: 'cli', readOwnerToken: () => 'owner' });
  return cred.mode === 'thread' || cred.mode === 'refuse';
}

/**
 * The Authorization header for a call to `url`, or none. Owner token outside a thread; the thread key
 * inside one, and only to DISPATCH_API; a thread with no usable key is refused and never falls back
 * to the owner token. The value goes in a header, never in argv.
 */
async function credentialHeaders(ctx: Ctx, url: string): Promise<Record<string, string>> {
  const { lib, env, readOwnerToken } = await loadCredential(ctx);
  const cred = lib.resolveCredential({ env, purpose: 'cli', readOwnerToken });
  switch (cred.mode) {
    case 'refuse': throw new Error(cred.reason);
    case 'owner': return { Authorization: cred.header };
    case 'thread':
      if (!lib.keyAllowedFor(url, env)) throw new Error('This thread key is only for the daemon at DISPATCH_API. Refusing to send it to another address.');
      return { Authorization: cred.header };
    default: return {};
  }
}

/**
 * The full URL for a daemon path. In a thread it is built from DISPATCH_API (host, port and base
 * path), the only place the key may go; a missing or invalid DISPATCH_API is refused with no request.
 * Outside a thread it is this computer's daemon on ctx.port.
 */
async function daemonUrl(ctx: Ctx, apiPath: string): Promise<string> {
  const { lib, env, readOwnerToken } = await loadCredential(ctx);
  const cred = lib.resolveCredential({ env, purpose: 'cli', readOwnerToken });
  if (cred.mode !== 'thread') return `http://localhost:${ctx.port}${apiPath}`;
  const api = env.DISPATCH_API;
  let base: URL;
  try {
    if (!api) throw new Error('unset');
    base = new URL(api);
  } catch {
    throw new Error('DISPATCH_API is missing or not a valid URL, so a thread cannot reach the daemon with its key.');
  }
  const apiPort = Number(base.port || (base.protocol === 'https:' ? 443 : 80));
  if (env.PORT && Number(env.PORT) !== apiPort) {
    throw new Error('PORT names another daemon; this thread key goes only to DISPATCH_API.');
  }
  return `${base.origin}${base.pathname.replace(/\/+$/, '')}${apiPath}`;
}

/** Fetch from the daemon, with the credential; a refused connection becomes the one message an operator needs. */
async function daemonFetch(ctx: Ctx, fetchFn: typeof fetch, url: string, init: RequestInit = {}): Promise<Response> {
  const headers = await credentialHeaders(ctx, url);
  const merged: RequestInit | undefined = Object.keys(headers).length > 0
    ? { ...init, headers: { ...(init.headers as Record<string, string> | undefined), ...headers } }
    : (Object.keys(init).length > 0 ? init : undefined);
  try {
    return (await fetchFn(url, merged)) as Response;
  } catch (err: unknown) {
    const code = (err as { code?: string; cause?: { code?: string } } | undefined)?.code
      ?? (err as { cause?: { code?: string } } | undefined)?.cause?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(msg)) throw new Error('daemon not running (dispatch start)');
    throw err;
  }
}

/**
 * The status requests to the local daemon (security review 3, F1): a 3 s time limit, no redirect, and the base path
 * (DISPATCH_BASE_PATH) when the CLI knows it: the daemon's env first (ctx.env, the plist values), then this process's.
 */
function statusRequest(ctx: Ctx, apiPath: string): Promise<Response> {
  const raw = (ctx.env?.DISPATCH_BASE_PATH ?? (ctx.processEnv ?? process.env).DISPATCH_BASE_PATH ?? '').trim();
  const base = !raw || raw === '/' ? '' : '/' + raw.replace(/^\/+/, '').replace(/\/+$/, '');
  return daemonFetch(ctx, ctx.apiFetch ?? fetch, `http://localhost:${ctx.port}${base}${apiPath}`,
    { signal: AbortSignal.timeout(3000), redirect: 'error' });
}

/** Stage 1: how many requests reached the daemon with no credential. Owner only; any failure is silent. */
async function printNoCredentialCounts(ctx: Ctx): Promise<void> {
  try {
    if (await inThreadMode(ctx)) return;
    const res = await statusRequest(ctx, '/api/access/no-credential-stats');
    if (!res.ok) return;
    const s = (await res.json()) as { browser?: { total: number; top: { pattern: string; count: number }[] }; program?: { total: number; top: { pattern: string; count: number }[] } };
    if (!s?.browser || !s?.program) return;
    console.log(`No-credential requests since the daemon started: browser ${s.browser.total}, program ${s.program.total}.`);
    for (const row of s.program.top.slice(0, 3)) console.log(`  program: ${row.pattern} (${row.count})`);
  } catch { /* status never fails on a counts problem */ }
}

const CF_USAGE = 'usage: dispatch access cloudflare [--team-domain <name>.cloudflareaccess.com --aud <tag> | --off]';

type SwitchMode = 'off' | 'serve' | 'direct';

/** The saved value of the Tailscale switch in `<dataDir>/access.json`. A missing or unknown value, or no data folder, is off. */
export function readSavedTailscaleMode(dataDir: string | undefined): SwitchMode {
  if (!dataDir) return 'off';
  let mode: unknown;
  try { mode = (JSON.parse(fs.readFileSync(path.join(dataDir, 'access.json'), 'utf8')) as { tailscaleMode?: unknown })?.tailscaleMode; } catch { /* off */ }
  return mode === 'serve' || mode === 'direct' ? mode : 'off';
}

const SWITCH_TEXT: Record<SwitchMode, string> = {
  off: 'off (each device signs in once)',
  serve: 'on, https through tailscale serve only',
  direct: 'on, all Tailscale addresses (plain http too)',
};

/**
 * The `status` lines for the Tailscale switch (Settings > Devices & access > Tailscale).
 * - `live`: the running daemon's answer. `userspace`: tailscaled uses userspace networking (`TUN: false`).
 * - `older`: the daemon runs but does not know the switch (it lets every untagged Tailscale device of the account in).
 * - `saved` / `stopped`: the value in access.json, when the daemon did not answer or does not run.
 * - `not-here`: the daemon answers `not_available` (a hosted box has no switch).
 */
export function tailscaleSwitchLines(mode: SwitchMode, from: 'live' | 'saved' | 'stopped' | 'older' | 'not-here', userspace = false): string[] {
  const out: string[] = [];
  if (from === 'not-here') {
    out.push('Tailscale devices without sign-in: not available here.');
    return out;
  }
  if (from === 'older') {
    out.push('Tailscale devices without sign-in: yes. The running daemon is older than this switch.');
    out.push(`  Run "dispatch restart" to apply the saved value: ${SWITCH_TEXT[mode]}.`);
  } else {
    out.push(`Tailscale devices without sign-in: ${SWITCH_TEXT[mode]}${from === 'stopped' ? ' (saved; the daemon does not run)' : from === 'saved' ? ' (saved value)' : ''}`);
  }
  if (userspace) {
    out.push('  Warning: Tailscale uses userspace networking on this computer. A Tailscale device then reaches Dispatch');
    out.push('  from this computer\'s own address and can count as this computer, whatever the switch says. See docs/network-access.md.');
  }
  return out;
}

/** Ask the running daemon (GET /api/access/tailscale); fall back to the saved value. Never throws. */
async function liveTailscaleSwitchLines(ctx: Ctx): Promise<string[]> {
  const saved = readSavedTailscaleMode(ctx.dataDir);
  try {
    // A thread key may not read the switch (owner only): no request from a thread.
    if (await inThreadMode(ctx)) return tailscaleSwitchLines(saved, 'saved');
    const res = await statusRequest(ctx, '/api/access/tailscale');
    if (res.status === 404) {
      // The route exists but has no switch here (a hosted box): not an older daemon.
      const b = (await res.json().catch(() => null)) as { error?: unknown } | null;
      return tailscaleSwitchLines(saved, b?.error === 'not_available' ? 'not-here' : 'older');
    }
    if (!res.ok) return tailscaleSwitchLines(saved, 'saved');
    const b = (await res.json()) as { mode?: unknown; userspace?: unknown };
    const mode = b.mode === 'serve' || b.mode === 'direct' || b.mode === 'off' ? b.mode : saved;
    return tailscaleSwitchLines(mode, 'live', b.userspace === true);
  } catch { return tailscaleSwitchLines(saved, 'saved'); }
}

/**
 * The `status` lines for the Cloudflare Access check. `status` is synchronous and must work when
 * the daemon's code is stale, so it reads `<dataDir>/access.json` itself (the file that
 * `dispatch access cloudflare` writes through the access module). The aud tag is never printed.
 */
export function cloudflareAccessStatusLines(dataDir: string | undefined): string[] {
  if (!dataDir) return [];
  let file: { allowedHosts?: unknown; cloudflareAccess?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataDir, 'access.json'), 'utf8'));
    if (parsed && typeof parsed === 'object') file = parsed as typeof file;
  } catch { /* no file: nothing allow-listed, check off */ }
  const cf = file.cloudflareAccess as { teamDomain?: unknown; aud?: unknown } | null | undefined;
  if (cf !== undefined && cf !== null) {
    const valid = typeof cf === 'object' && typeof cf.teamDomain === 'string' && /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(cf.teamDomain)
      && typeof cf.aud === 'string' && cf.aud.length >= 16;
    return [valid
      ? `Cloudflare Access check: on (team ${cf.teamDomain})`
      : 'Cloudflare Access check: on (the saved value is not valid, so every allow-listed host needs a sign-in; run "dispatch access cloudflare" again)'];
  }
  const hosts = Array.isArray(file.allowedHosts) ? file.allowedHosts.filter((h) => typeof h === 'string' && h).length : 0;
  return [
    'Cloudflare Access check: off',
    ...(hosts > 0
      ? [`Advice: ${hosts} allow-listed host${hosts === 1 ? ' is' : 's are'} trusted by name alone. If Cloudflare Access protects ${hosts === 1 ? 'it' : 'them'}, run "dispatch access cloudflare --team-domain <name>.cloudflareaccess.com --aud <tag>".`]
      : []),
  ];
}

const API_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const API_USAGE = 'usage: dispatch api METHOD PATH [--body FILE | --body -]  (PATH starts with /, for example /api/sessions)';

/**
 * `dispatch api METHOD PATH`: one call to this computer's daemon with the right credential, so an
 * agent never needs curl. Prints the JSON answer; a non-2xx status prints the answer and fails.
 */
/** `dispatch plugin publish <folder> --to <marketplace> [--branch b] [--dry-run]`, `dispatch plugin list`. */
export async function cmdPlugin(ctx: Ctx, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'publish') {
    const to = rest.includes('--to') ? rest[rest.indexOf('--to') + 1] : undefined;
    const branch = rest.includes('--branch') ? rest[rest.indexOf('--branch') + 1] : undefined;
    // The folder is the one argument that is neither a flag nor a flag's value.
    const folder = rest.find((a, i) => !a.startsWith('--') && rest[i - 1] !== '--to' && rest[i - 1] !== '--branch');
    if (!folder || !rest.includes('--to') || !to) throw new Error('usage: dispatch plugin publish <folder> --to <marketplace url or slug> [--branch name] [--dry-run]');
    // Loaded here, not at the top: every other command must run even when core's plugin files are stale.
    const { publishPlugin } = await import('./plugin-publish.js');
    const r = await publishPlugin({ folder, marketplace: to, branch, dryRun: rest.includes('--dry-run'), dataDir: ctx.dataDir, log: (l) => console.log(l) });
    console.log(`${r.id} ${r.version} → ${r.branch}${r.prUrl ? ` (${r.prUrl})` : ''}`);
    return;
  }
  if (sub === 'list') {
    const res = await daemonFetch(ctx, ctx.apiFetch ?? fetch, await daemonUrl(ctx, '/api/plugins'));
    if (!res.ok) throw new Error(`GET /api/plugins -> ${res.status}`);
    const { plugins } = (await res.json()) as { plugins: { id: string; name: string; version: string; enabled: boolean; bundled?: boolean; install?: unknown }[] };
    for (const p of plugins) console.log(`${p.id}\t${p.version}\t${p.enabled ? 'enabled' : 'disabled'}\t${p.bundled ? 'bundled' : p.install ? 'installed' : 'local'}\t${p.name}`);
    return;
  }
  throw new Error('usage: dispatch plugin <publish|list>');
}

/** `dispatch skill list`. */
export async function cmdSkill(ctx: Ctx, args: string[]): Promise<void> {
  if (args[0] !== 'list') throw new Error('usage: dispatch skill list');
  const res = await daemonFetch(ctx, ctx.apiFetch ?? fetch, await daemonUrl(ctx, '/api/skills'));
  if (!res.ok) throw new Error(`GET /api/skills -> ${res.status}`);
  const { skills } = (await res.json()) as { skills: { id: string; name: string; version: string; enabled: boolean; install?: unknown }[] };
  for (const s of skills) console.log(`${s.id}\t${s.version}\t${s.enabled ? 'enabled' : 'disabled'}\t${s.install ? 'installed' : 'local'}\t${s.name}`);
}

async function cmdApi(ctx: Ctx, args: string[]): Promise<void> {
  const [methodRaw, apiPath, ...flags] = args;
  const method = (methodRaw ?? '').toUpperCase();
  if (!API_METHODS.has(method) || !apiPath || !apiPath.startsWith('/') || apiPath.startsWith('//')) throw new Error(API_USAGE);
  let bodySource: string | undefined;
  if (flags.length > 0) {
    if (flags[0] !== '--body' || flags.length !== 2) throw new Error(API_USAGE);
    bodySource = flags[1];
  }
  let body: string | undefined;
  if (bodySource !== undefined) {
    body = bodySource === '-' ? (ctx.readStdin ? ctx.readStdin() : fs.readFileSync(0, 'utf8')) : fs.readFileSync(bodySource, 'utf8');
  }
  const url = await daemonUrl(ctx, apiPath);
  const res = await daemonFetch(ctx, ctx.apiFetch ?? fetch, url, {
    method,
    ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
  });
  const text = await res.text();
  if (text) {
    try { console.log(JSON.stringify(JSON.parse(text), null, 2)); } catch { console.log(text); }
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

const DOCTOR_USAGE = 'usage: dispatch doctor <thread id> [--json]';

/**
 * `dispatch doctor <thread id>`: why the thread is in its state (W2-G). It reads
 * GET /api/terminals/:id/diagnostics as `dispatch api` does and prints the headline, the reasons and
 * the event table as plain text; `--json` prints the raw answer. It only reads.
 * The route is for the owner, so the command refuses inside a Dispatch thread, before any request.
 */
async function cmdDoctor(ctx: Ctx, args: string[]): Promise<void> {
  const flags = args.filter((a) => a.startsWith('--'));
  const ids = args.filter((a) => !a.startsWith('--'));
  if (ids.length !== 1 || flags.some((f) => f !== '--json')) throw new Error(DOCTOR_USAGE);
  if (await inThreadMode(ctx)) throw new Error('Run this in your own terminal, not in a Dispatch thread.');
  const id = ids[0];
  const apiPath = `/api/terminals/${encodeURIComponent(id)}/diagnostics`;
  const res = await daemonFetch(ctx, ctx.apiFetch ?? fetch, await daemonUrl(ctx, apiPath), { method: 'GET' });
  if (res.status === 404) throw new Error(`Thread not found: ${id}`);
  if (!res.ok) throw new Error(`GET ${apiPath} -> HTTP ${res.status}`);
  const answer = (await res.json()) as DoctorAnswer;
  console.log(flags.includes('--json') ? JSON.stringify(answer, null, 2) : formatDoctor(id, answer));
}

async function cmdAccess(ctx: Ctx, args: string[]): Promise<void> {
  if (await inThreadMode(ctx)) throw new Error('Run this in your own terminal, not in a Dispatch thread.');
  if (!ctx.dataDir) throw new Error('cannot find the Dispatch data directory');
  const lib = ctx.accessLib ?? (await import('dispatch-server/access'));
  const dataDir = ctx.dataDir;
  const [sub, arg] = args;
  switch (sub) {
    case undefined:
      console.log(`Access token: ${lib.ensureAccessToken(dataDir)}`);
      console.log('');
      console.log('To sign in another device:');
      console.log(`  1. Open Dispatch on that device (for example http://THIS-COMPUTER:${ctx.port}).`);
      console.log('  2. Paste the token into the sign-in page.');
      console.log('This computer needs no token. Your Tailscale devices need none only while Settings > Devices & access > Tailscale is on.');
      console.log('Keep the token private. "dispatch access rotate" makes a new one and signs out every device.');
      return;
    case '--link':
      if (!arg) throw new Error('usage: dispatch access --link <host>');
      // A full URL (for example https://MACHINE.ts.net for tailscale serve) is used as given.
      console.log(`${linkBase(arg, ctx.port)}/#access=${lib.ensureAccessToken(dataDir)}`);
      return;
    case 'rotate':
      lib.rotateAccessToken(dataDir);
      console.log('New access token written. Every signed-in device is signed out. Run "dispatch access" to see it.');
      return;
    case 'allow-host':
      if (!arg) throw new Error('usage: dispatch access allow-host <name>');
      lib.createAccessConfig(dataDir).addHost(arg);
      console.log(`${arg} now counts as this computer. Only add a name whose proxy has its own sign-in.`);
      return;
    case 'remove-host':
      if (!arg) throw new Error('usage: dispatch access remove-host <name>');
      lib.createAccessConfig(dataDir).removeHost(arg);
      console.log(`${arg} removed.`);
      return;
    case 'list-hosts': {
      const hosts = lib.createAccessConfig(dataDir).allowedHosts();
      console.log(hosts.length ? hosts.join('\n') : '(none)');
      return;
    }
    case 'cloudflare': {
      // Only the daemon's own check of the Cf-Access-Jwt-Assertion header. Neither value is a secret.
      const flags = args.slice(1);
      const config = lib.createAccessConfig(dataDir);
      const describe = () => {
        const cur = config.cloudflareAccess();
        return !cur ? 'Cloudflare Access check: off'
          : cur.teamDomain ? `Cloudflare Access check: on (team ${cur.teamDomain})`
            : 'Cloudflare Access check: on (the saved value is not valid, so every allow-listed host needs a sign-in)';
      };
      if (flags.length === 0) { console.log(describe()); return; }
      if (flags.length === 1 && flags[0] === '--off') {
        config.setCloudflareAccess(null);
        console.log('Cloudflare Access check: off. An allow-listed host is trusted by its name alone again.');
        return;
      }
      const given: Record<string, string> = {};
      for (let i = 0; i < flags.length; i += 2) {
        const value = flags[i + 1];
        if ((flags[i] !== '--team-domain' && flags[i] !== '--aud') || !value || value.startsWith('--') || flags[i] in given) throw new Error(CF_USAGE);
        given[flags[i]] = value;
      }
      if (!given['--team-domain'] || !given['--aud']) throw new Error(CF_USAGE);
      // Throws with the reason when a value is not a team domain or an aud tag; nothing is saved then.
      config.setCloudflareAccess({ teamDomain: given['--team-domain'], aud: given['--aud'] });
      console.log(describe());
      console.log('A request through an allow-listed host now needs a valid Cloudflare Access assertion. Without one it gets the sign-in page.');
      if (config.allowedHosts().length === 0) console.log('No host is allow-listed, so the check guards nothing yet. Run "dispatch access allow-host <name>".');
      console.log('The daemon reads the change with no restart.');
      return;
    }
    default:
      throw new Error('usage: dispatch access [--link <host> | rotate | allow-host <name> | remove-host <name> | list-hosts | cloudflare ...]');
  }
}

/**
 * Resolve the path to the bundled-tools CLI (packages/core/dist/tools/cli.js),
 * derived from the same repo root the CLI computes for `entry`/the server path.
 */
function toolsCliPath(ctx: Ctx): string {
  const repoRoot = ctx.repoRoot ?? process.cwd();
  return path.join(repoRoot, 'packages', 'core', 'dist', 'tools', 'cli.js');
}

// On win32 pnpm/git are .cmd shims that execFile cannot launch directly without
// shell: true. On macOS/Linux the binaries are real executables — no shell needed.
const shellOf = (ctx: Ctx) => (ctx.platformId === 'win32' ? { shell: true } : {});

/** The oldest Node that pnpm 11 runs on. Keep in step with `engines.node` and `.nvmrc`. */
export const MIN_NODE = '22.13.0';

/** True when `version` (e.g. "20.20.2") is at or above `min`. */
export function nodeAtLeast(version: string, min: string = MIN_NODE): boolean {
  const a = version.split('.').map(n => parseInt(n, 10) || 0);
  const b = min.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

/**
 * The node that builds the native modules (better-sqlite3 and node-pty compile for one Node ABI). It must be the
 * node the daemon starts with: `restart` reuses the one `install` recorded, not the shell's. A shell can differ
 * (fnm and nvm switch to .nvmrc inside the repo). `recorded` is false on a fresh install, where there is no
 * daemon yet and this CLI's own node is the one that will be recorded.
 */
export function buildNode(ctx: Ctx): { node: string; recorded: boolean } {
  const rec = ctx.daemon?.installedNode?.();
  if (rec) return { node: rec, recorded: true };
  return { node: ctx.nodePath || process.execPath, recorded: false };
}

function buildEnv(ctx: Ctx, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  const { node } = buildNode(ctx);
  // An absolute path only: a bare name (a test double) must not put '.' on PATH.
  if (path.isAbsolute(node)) env.PATH = `${path.dirname(node)}${path.delimiter}${env.PATH ?? ''}`;
  return env;
}

/** The version the build node reports. Throws when the binary is missing or will not run. */
function probeNodeVersion(node: string): string {
  const out = String(execFileSync(node, ['-p', 'process.versions.node'], { encoding: 'utf8', timeout: 10000 }) ?? '').trim();
  if (!/^\d+\.\d+\.\d+/.test(out)) throw new Error(`unexpected output "${out}"`);
  return out;
}

/** Fail before pnpm does, with a message that says what to change. Fails closed: a node that cannot run is an error. */
export function assertNodeVersion(ctx: Ctx): void {
  const { node, recorded } = buildNode(ctx);
  // This process is that node: no need to ask it.
  let have = ctx.nodeVersion ?? (node === process.execPath ? process.versions.node : undefined);
  if (!have) {
    try { have = probeNodeVersion(node); } catch (err) {
      const why = err instanceof Error ? err.message.split('\n')[0] : String(err);
      throw new Error(recorded
        ? `The daemon's node (${node}) is missing or cannot run (${why}). Restore a working Node ${MIN_NODE} or newer at that path, then retry.`
        : `Could not run node (${node}): ${why}. Dispatch needs Node ${MIN_NODE} or newer.`);
    }
  }
  if (nodeAtLeast(have)) return;
  throw new Error(recorded
    ? `Node ${MIN_NODE} or newer is required (pnpm 11 needs it). The daemon's node (${node}) is Node ${have}. ` +
      `Run \`dispatch install\` under Node ${MIN_NODE} or newer, then \`dispatch build\`, then \`dispatch restart\`.`
    : `Node ${MIN_NODE} or newer is required (pnpm 11 needs it). This shell runs Node ${have}. ` +
      `Switch to Node 22 or newer (in the repo, \`fnm use\` or \`nvm use\` reads .nvmrc), then retry.`);
}

/** Native dependencies, and the check that each loads. Run under the daemon's node, from the package that owns them. */
const NATIVE_DEPS: Array<{ pkg: string; probe: string }> = [
  { pkg: 'better-sqlite3', probe: "new (require('better-sqlite3'))(':memory:').close()" },
  { pkg: 'node-pty', probe: "require('node-pty')" },
];

function nativeLoads(ctx: Ctx, probe: string): boolean {
  try {
    execFileSync(buildNode(ctx).node, ['-e', probe], {
      stdio: 'ignore', env: buildEnv(ctx), cwd: path.join(ctx.repoRoot ?? process.cwd(), 'packages', 'core'),
    });
    return true;
  } catch { return false; }
}

/**
 * An unchanged lockfile skips `pnpm install`, so a native module built for another Node stays put. Check each
 * one loads under the daemon's node. If not, rebuild it with that node first on PATH, then check again.
 */
export function ensureNativeModules(ctx: Ctx): void {
  for (const { pkg, probe } of NATIVE_DEPS) {
    if (nativeLoads(ctx, probe)) continue;
    console.log(`${pkg} does not load under ${buildNode(ctx).node}; rebuilding it.`);
    execFileSync('pnpm', ['-r', 'rebuild', pkg], { stdio: 'inherit', env: buildEnv(ctx), ...shellOf(ctx) });
    if (!nativeLoads(ctx, probe)) {
      throw new Error(`${pkg} still does not load under ${buildNode(ctx).node} after a rebuild. Run \`pnpm -r rebuild ${pkg}\` with that node first on PATH and read the error.`);
    }
  }
}

function pnpmInstall(ctx: Ctx): void {
  // Mirrors the old bash script's `CI=true pnpm install`, so fresh clones
  // (scripts/install.sh) and self-updates that bump dependencies work.
  execFileSync('pnpm', ['install'], { stdio: 'inherit', env: buildEnv(ctx, { CI: 'true' }), ...shellOf(ctx) });
}

function pnpmBuild(ctx: Ctx): void {
  execFileSync('pnpm', ['-r', 'run', 'build'], { stdio: 'inherit', env: buildEnv(ctx), ...shellOf(ctx) });
}

/** Best-effort: install the bundled CLI tools. Never fails the build or the update. */
function toolsInstall(ctx: Ctx): void {
  try {
    execFileSync(buildNode(ctx).node, [toolsCliPath(ctx), 'install'], { stdio: 'inherit', env: buildEnv(ctx) });
  } catch {
    console.error('Some tools failed to install (continuing).');
  }
}

export function cmdBuild(ctx: Ctx): void {
  assertNodeVersion(ctx);
  pnpmInstall(ctx);
  pnpmBuild(ctx);
  ensureNativeModules(ctx);
  toolsInstall(ctx);
}

/**
 * The update's progress, written to `<dataDir>/update-status.json` at each step so the
 * daemon can show it (packages/core/src/update/progress.ts reads this exact shape; keep
 * the two in step). No dataDir (tests, odd installs): every write is a no-op.
 */
export const UPDATE_STEPS = ['pull', 'install', 'build', 'tools', 'restart'] as const;
type UpdateStep = (typeof UPDATE_STEPS)[number];
function progressWriter(dataDir: string | undefined) {
  const file = dataDir ? path.join(dataDir, 'update-status.json') : null;
  const now = () => new Date().toISOString();
  const s = { v: 1, state: 'running' as 'running' | 'restarting' | 'failed', pid: process.pid, startedAt: now(), step: 'pull' as UpdateStep,
    stepStartedAt: now(), steps: [...UPDATE_STEPS], skipped: [] as UpdateStep[], error: null as string | null };
  const write = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(s));
      fs.renameSync(`${file}.tmp`, file); // the daemon never reads a half-written file
    } catch { /* progress is best-effort; the update itself must not fail on it */ }
  };
  return {
    step(step: UpdateStep) { s.step = step; s.stepStartedAt = now(); if (step === 'restart') s.state = 'restarting'; write(); },
    skip(step: UpdateStep) { s.skipped.push(step); write(); },
    fail(err: unknown) { s.state = 'failed'; s.error = err instanceof Error ? err.message : String(err); write(); },
  };
}

/** The pnpm-lock.yaml blob at HEAD, or '' when git cannot say. */
function lockfileHash(ctx: Ctx): string {
  try {
    return String(execFileSync('git', ['rev-parse', 'HEAD:pnpm-lock.yaml'], { encoding: 'utf8', ...shellOf(ctx) }) ?? '').trim();
  } catch { return ''; }
}

/**
 * `dispatch tools <args>` — delegate to the bundled-tools CLI, inheriting stdio so
 * its output shows. On win32 use the same shell:true pattern as pnpm/git for safety.
 */
function cmdTools(ctx: Ctx, args: string[]): void {
  if (ctx.toolsRunner !== undefined) {
    ctx.toolsRunner(args);
    return;
  }
  const shellOpt = ctx.platformId === 'win32' ? { shell: true } : {};
  const node = ctx.nodePath ?? process.execPath;
  spawnSync(node, [toolsCliPath(ctx), ...args], { stdio: 'inherit', ...shellOpt });
}

/** Wire shape of `RoleStatusEntry` (packages/core/src/roles/service.ts) once the route
 *  strips `def.brief` — see packages/core/src/routes/roles.ts `serialize`. Declared
 *  locally rather than imported since dispatch-server exports only a few subpaths ("." , "./platform", "./access", "./credential"). */
interface RoleListEntry {
  def: {
    name: string;
    project: string | null;
    global: boolean;
    agentType: string;
    model?: string;
    schedule: unknown;
    tz?: string;
    authority: string;
    wallClockCapMin: number;
  };
  enabled: boolean;
  scheduleId?: string;
  nextRunAt?: string | null;
  consecutiveFailures?: number;
  /** Set when the role's role.md failed to parse (see errorStub in service.ts). */
  error?: string;
}

/**
 * `dispatch roles <list|enable|disable>` — talk to the local daemon's /api/roles surface
 * (packages/core/src/routes/roles.ts). Enabling/disabling is a deliberate per-machine act
 * (spec invariant), so this never does anything but relay the daemon's own decision.
 */
async function cmdRoles(ctx: Ctx, args: string[]): Promise<void> {
  const [sub, name] = args;
  switch (sub) {
    case 'list':
      return rolesList(ctx);
    case 'enable':
      if (!name) throw new Error('usage: dispatch roles enable <name>');
      return rolesSetEnabled(ctx, name, true);
    case 'disable':
      if (!name) throw new Error('usage: dispatch roles disable <name>');
      return rolesSetEnabled(ctx, name, false);
    default:
      throw new Error('usage: dispatch roles <list|enable|disable> [name]');
  }
}

/** POST/GET against the daemon's /api/roles surface, translating a refused connection
 *  into the one message an operator actually needs: start the daemon. */
async function rolesRequest(ctx: Ctx, path: string, init?: RequestInit): Promise<unknown> {
  const fetchFn = ctx.rolesFetch ?? fetch;
  const url = await daemonUrl(ctx, `/api/roles${path}`);
  const res = await daemonFetch(ctx, fetchFn, url, init);
  const body = (await res.json()) as { error?: string };
  if (!res.ok) {
    throw new Error(body?.error ?? `roles request failed (HTTP ${res.status})`);
  }
  return body;
}

async function rolesList(ctx: Ctx): Promise<void> {
  const body = (await rolesRequest(ctx, '')) as { roles: RoleListEntry[] };
  const roles = body.roles ?? [];
  const ok = roles.filter((r) => !r.error);
  const errored = roles.filter((r) => r.error);

  if (ok.length > 0) {
    console.log(formatRolesTable(ok));
  } else if (errored.length === 0) {
    console.log('no roles found');
  }
  if (errored.length > 0) {
    if (ok.length > 0) console.log('');
    console.log('Errors:');
    for (const r of errored) console.log(`  ${r.def.name}: ${r.error}`);
  }
}

function formatRolesTable(roles: RoleListEntry[]): string {
  const header = ['NAME', 'PROJECT', 'ENABLED', 'NEXT RUN', 'FAILURES'];
  const rows = roles.map((r) => [
    r.def.name,
    r.def.global ? 'global' : (r.def.project ?? '-'),
    r.enabled ? 'yes' : 'no',
    r.nextRunAt ?? '-',
    r.consecutiveFailures !== undefined ? String(r.consecutiveFailures) : '-',
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const fmtRow = (cols: string[]) => cols.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [fmtRow(header), ...rows.map(fmtRow)].join('\n');
}

async function rolesSetEnabled(ctx: Ctx, name: string, enabled: boolean): Promise<void> {
  const action = enabled ? 'enable' : 'disable';
  const entry = (await rolesRequest(ctx, `/${encodeURIComponent(name)}/${action}`, { method: 'POST' })) as RoleListEntry;
  const suffix = enabled ? `(next run ${entry.nextRunAt ?? '-'})` : '';
  console.log(`${entry.def.name}: ${action}d${suffix ? ' ' + suffix : ''}`);
}

/** git against this checkout, for the shared update rule (dispatch-server/update-target). */
function gitOf(ctx: Ctx): GitExec {
  return (args) => String(execFileSync('git', args, { encoding: 'utf8', ...(ctx.repoRoot ? { cwd: ctx.repoRoot } : {}), ...shellOf(ctx) }) ?? '');
}

/** The version this checkout runs: packages/core/package.json, which the daemon reports too. '0.0.0' if unreadable (never "ahead"). */
function checkoutVersion(ctx: Ctx): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ctx.repoRoot ?? process.cwd(), 'packages', 'core', 'package.json'), 'utf8')) as { version?: string };
    return String(pkg.version || '0.0.0');
  } catch { return '0.0.0'; }
}

/**
 * Move this checkout to the release the shared rule names: the newest PUBLISHED GitHub release whose tag
 * commit is on origin/main (core `update/target.ts`, the same rule the update check and the daemon's
 * preflight use). There is no "highest tag" fallback: if GitHub or origin cannot be read, or nothing
 * qualifies, the update stops with a plain message. A checkout behind the release fast-forwards; one that
 * already contains it (same version) stays; one that runs a HIGHER version than the release, or has
 * diverged from it (stuck on an unreleased branch), moves only with `--switch-back`, after a backup
 * branch keeps its old commit.
 */
async function updateToLatestRelease(ctx: Ctx, opts: { switchBack: boolean }): Promise<void> {
  // Loaded here, not at start-up: the other dispatch-server imports are lazy too, so a command that never updates never needs it.
  const { moveToTarget, resolveTarget } = await import('dispatch-server/update-target');
  const git = gitOf(ctx);
  const target = await resolveTarget(git, { fetchImpl: ctx.releasesFetch });
  console.log(`Updating to release ${target.tag}`);
  const out = moveToTarget(git, target, { version: checkoutVersion(ctx), allowBack: opts.switchBack });
  if (out.move === 'back') console.log(`Moved to release ${target.tag}. The commit you were on is kept on the branch ${out.backup}.`);
}

// Order is: move to the newest published release on main (fast-forward; or, only with --switch-back, back) → build (pnpm install, since fresh dependencies may be needed
// post-pull, then `pnpm -r run build`) → restart. Restart goes through the platform
// daemon controller unconditionally — darwin wraps launchctl kickstart, wsl kills and
// respawns the pidfile-tracked process, and linux throws "not implemented" (headless
// linux runs foreground; an update that can't restart must surface that error, not
// swallow it — so this deliberately does not wrap ctx.daemon.restart() in try/catch).
export async function cmdUpdate(ctx: Ctx, args: string[] = []): Promise<void> {
  const switchBack = args.includes('--switch-back');
  const progress = progressWriter(ctx.dataDir);
  try {
    assertNodeVersion(ctx);
    progress.step('pull');
    const lockBefore = lockfileHash(ctx);
    await updateToLatestRelease(ctx, { switchBack });
    const lockAfter = lockfileHash(ctx);
    progress.step('install');
    // Unchanged dependencies need no install: this saves 10-20 s on most updates.
    const repoRoot = ctx.repoRoot ?? process.cwd();
    if (lockBefore && lockBefore === lockAfter && fs.existsSync(path.join(repoRoot, 'node_modules'))) {
      console.log('Dependencies unchanged; skipping pnpm install.');
      progress.skip('install');
    } else {
      pnpmInstall(ctx);
    }
    progress.step('build');
    pnpmBuild(ctx);
    ensureNativeModules(ctx);
    progress.step('tools');
    toolsInstall(ctx);
    progress.step('restart');
  } catch (err) {
    progress.fail(err);
    throw err;
  }
  ctx.daemon.restart();
}

export function cmdRun(ctx: Ctx): void {
  const env = { ...process.env, PORT: String(ctx.port), ...(ctx.env ?? {}) };
  const result = spawnSync(ctx.nodePath ?? process.execPath, [ctx.entry ?? ''], { stdio: 'inherit', env });
  process.exit(result.status ?? 1);
}

/** The Windows logon task starts with a fresh environment: use the installed settings. */
export function cmdDaemonRun(ctx: Ctx): void {
  if (!ctx.dataDir) throw new Error('Missing daemon data directory');
  const opts = JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'daemon.json'), 'utf-8')) as DaemonInstallOptions;
  if (!opts.nodePath || !opts.entry || !opts.logDir || !Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw new Error('Invalid daemon.json; run dispatch install again.');
  }
  fs.mkdirSync(opts.logDir, { recursive: true });
  const out = fs.openSync(path.join(opts.logDir, 'dispatch.out.log'), 'a', 0o600);
  let err: number | undefined;
  let status = 1;
  try {
    err = fs.openSync(path.join(opts.logDir, 'dispatch.err.log'), 'a', 0o600);
    const result = spawnSync(opts.nodePath, [opts.entry], {
      cwd: opts.repoRoot,
      stdio: ['ignore', out, err],
      env: { ...process.env, ...opts.env, PORT: String(opts.port) },
    });
    if (result.error) fs.writeSync(err, `${result.error.message}\n`);
    status = result.status ?? 1;
  } finally {
    fs.closeSync(out);
    if (err !== undefined) fs.closeSync(err);
  }
  process.exit(status);
}

/**
 * `dispatch release [version]` — tag + push + cut a GitHub release.
 * Requires the working tree to be clean and HEAD to be on main and in sync with origin/main.
 * If no version is provided, bumps the patch number of the latest v* tag (or reads
 * from package.json if no tags exist). Delegates tagging/push/release to git and gh.
 */
/**
 * Tag a release and publish it on GitHub.
 *
 * The GitHub Release body is the hand-written `docs/releases/vX.Y.Z.md`, not an
 * auto-generated commit list, because the in-app update prompt shows that body to
 * whoever is about to install it. A release with no readable note is therefore refused,
 * and so is one whose `package.json` was never bumped — that mismatch leaves every
 * install nagging forever. See docs/RELEASING.md.
 */
export function cmdRelease(ctx: Ctx, args: string[]): void {
  const shellOpt = ctx.platformId === 'win32' ? { shell: true } : {};
  const repoRoot = ctx.repoRoot ?? process.cwd();

  // 1. Require gh CLI.
  const ghCheck = spawnSync('gh', ['--version'], { encoding: 'utf-8', ...shellOpt });
  if (ghCheck.status !== 0) {
    throw new Error('gh CLI not found — install: https://cli.github.com');
  }

  // 2. Working tree must be clean.
  const statusOut = execFileSync('git', ['status', '--porcelain'],
    { cwd: repoRoot, encoding: 'utf-8', ...shellOpt });
  if (statusOut.trim() !== '') {
    throw new Error('Working tree has uncommitted changes — commit or stash before releasing.');
  }

  // 3. Must be on main.
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'],
    { cwd: repoRoot, encoding: 'utf-8', ...shellOpt }).trim();
  if (branch !== 'main') {
    throw new Error(`Releases must be cut from main (currently on '${branch}').`);
  }

  // 4. Fetch origin main --tags.
  try {
    execFileSync('git', ['fetch', 'origin', 'main', '--tags'],
      { cwd: repoRoot, stdio: 'inherit', ...shellOpt });
  } catch {
    throw new Error('git fetch origin main --tags failed.');
  }

  // 5. Sync check: HEAD must equal origin/main.
  const localHead = execFileSync('git', ['rev-parse', 'HEAD'],
    { cwd: repoRoot, encoding: 'utf-8', ...shellOpt }).trim();
  const remoteHead = execFileSync('git', ['rev-parse', 'origin/main'],
    { cwd: repoRoot, encoding: 'utf-8', ...shellOpt }).trim();
  if (localHead !== remoteHead) {
    throw new Error(
      `Local main (${localHead}) differs from origin/main (${remoteHead}). Push or pull first, then retry.`,
    );
  }

  // 6. Determine version.
  let version = args[0] ?? '';
  if (!version) {
    const tagsOut = execFileSync('git', ['tag', '-l', 'v*', '--sort=-v:refname'],
      { cwd: repoRoot, encoding: 'utf-8', ...shellOpt });
    const lastTag = tagsOut.split('\n').map(l => l.trim()).filter(Boolean)[0] ?? '';
    if (!lastTag) {
      // No tags — read version from package.json.
      const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8')) as { version: string };
      version = 'v' + pkgJson.version;
    } else {
      // Bump patch of the last tag.
      const withoutV = lastTag.slice(1); // e.g. "1.2.3"
      const parts = withoutV.split('.');
      const patch = parseInt(parts[2] ?? '0', 10);
      version = `v${parts[0]}.${parts[1]}.${patch + 1}`;
    }
  }
  if (!version.startsWith('v')) {
    version = 'v' + version;
  }

  // 7. A human-readable release note is REQUIRED. It becomes the GitHub Release body,
  //    which every install shows in its update prompt before it installs anything.
  const notesPath = path.join(repoRoot, 'docs', 'releases', `${version}.md`);
  if (!fs.existsSync(notesPath)) {
    throw new Error(
      `Missing release note: docs/releases/${version}.md\n` +
      `Every release needs one — the update prompt shows it to whoever is about to install.\n` +
      `Copy a recent note for the shape, then retry.`,
    );
  }
  if (fs.readFileSync(notesPath, 'utf-8').trim() === '') {
    throw new Error(`Release note docs/releases/${version}.md is empty — write it, then retry.`);
  }

  // 8. Every package.json must already carry this version — all four, not just the
  //    root. The daemon reports its running version from packages/core/package.json
  //    (update/version.ts), so a release that bumps only the root still leaves every
  //    freshly-updated install announcing the update forever (v2.31.0 shipped that way:
  //    the update applied and restarted cleanly, then never cleared its own prompt).
  const pkgFiles = ['package.json', 'packages/cli/package.json', 'packages/core/package.json', 'packages/web/package.json'];
  const laggards = pkgFiles
    .map((rel) => ({
      rel,
      version: String((JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf-8')) as { version?: string }).version ?? ''),
    }))
    .filter((p) => `v${p.version}` !== version);
  if (laggards.length > 0) {
    throw new Error(
      laggards.map((p) => `${p.rel} is on ${p.version} but you are releasing ${version}.`).join('\n') + '\n' +
      `Bump all four package.json (root + cli + core + web) to ${version.slice(1)}, commit, push, then retry.`,
    );
  }

  // 9. Ensure tag does not already exist.
  const tagCheck = spawnSync('git', ['rev-parse', version],
    { cwd: repoRoot, encoding: 'utf-8', ...shellOpt });
  if (tagCheck.status === 0) {
    throw new Error(`Tag ${version} already exists.`);
  }

  // 10. Tag, push, release.
  execFileSync('git', ['tag', '-a', version, '-m', version],
    { stdio: 'inherit', cwd: repoRoot, ...shellOpt });
  execFileSync('git', ['push', 'origin', version],
    { stdio: 'inherit', cwd: repoRoot, ...shellOpt });
  // `--title` is explicit: --generate-notes used to name the release for us, --notes-file
  // does not, and a release with no title renders as a blank heading on GitHub.
  execFileSync('gh', ['release', 'create', version, '--repo', 'davidwebber10/dispatch', '--title', version, '--notes-file', notesPath],
    { stdio: 'inherit', cwd: repoRoot, ...shellOpt });
  console.log(`Released ${version}.`);
}

/** Returns the last `n` lines of `content`. Pure helper — no I/O, cross-platform. */
export function lastLines(content: string, n: number): string {
  if (n <= 0) return '';
  // Normalise a single trailing newline so it doesn't count as an extra empty line.
  const normalised = content.endsWith('\n') ? content.slice(0, -1) : content;
  if (normalised === '') return '';
  const lines = normalised.split('\n');
  return lines.slice(-n).join('\n');
}

function cmdLogs(ctx: Ctx, args: string[]): void {
  const logDir = ctx.logDir ?? '';
  const outFile = path.join(logDir, 'dispatch.out.log');
  // stderr is separate on macOS (plist StandardErrorPath); on win32 the task XML
  // redirects everything to out.log so err.log won't exist — handle gracefully.
  const errFile = path.join(logDir, 'dispatch.err.log');
  const follow = args.includes('-f');

  const outExists = fs.existsSync(outFile);
  const errExists = fs.existsSync(errFile);

  if (!outExists && !errExists) {
    console.log('no logs yet');
    return;
  }

  if (!follow) {
    if (outExists) {
      const content = fs.readFileSync(outFile, 'utf-8');
      const out = lastLines(content, 200);
      if (out) {
        process.stdout.write('==> dispatch.out.log <==\n');
        process.stdout.write(out + '\n');
      }
    }
    if (errExists) {
      const content = fs.readFileSync(errFile, 'utf-8');
      const out = lastLines(content, 200);
      if (out) {
        process.stdout.write('==> dispatch.err.log <==\n');
        process.stdout.write(out + '\n');
      }
    }
    return;
  }

  // Follow mode: print last 200 lines of each file then stream appended bytes.
  const watchedFiles: string[] = [];

  const watchFile = (filePath: string, label: string) => {
    if (!fs.existsSync(filePath)) return;
    const content = fs.readFileSync(filePath, 'utf-8');
    const out = lastLines(content, 200);
    if (out) {
      process.stdout.write(`==> ${label} <==\n`);
      process.stdout.write(out + '\n');
    }
    let offset = fs.statSync(filePath).size;
    watchedFiles.push(filePath);
    fs.watchFile(filePath, { interval: 250 }, (curr) => {
      if (curr.size <= offset) return; // truncation or no change
      // Loop until no more bytes to read — a single readSync may not capture all
      // appended bytes when the write is large (short-read guard).
      const fd = fs.openSync(filePath, 'r');
      let pos = offset;
      while (pos < curr.size) {
        const chunkSize = curr.size - pos;
        const buf = Buffer.alloc(chunkSize);
        const bytesRead = fs.readSync(fd, buf, 0, chunkSize, pos);
        if (bytesRead === 0) break;
        process.stdout.write(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      fs.closeSync(fd);
      offset = curr.size;
    });
  };

  watchFile(outFile, 'dispatch.out.log');
  watchFile(errFile, 'dispatch.err.log');

  // Clean up watchers on SIGINT (Ctrl-C) so the process exits promptly.
  process.once('SIGINT', () => {
    for (const f of watchedFiles) fs.unwatchFile(f);
    process.exit(0);
  });
}

// Real entry point — only runs when this file is executed directly
async function main(): Promise<void> {
  const { fileURLToPath } = await import('url');
  const { dirname, resolve } = await import('path');
  const { platform } = await import('dispatch-server/platform');

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  // dist/index.js is at packages/cli/dist/index.js → go up 3 levels to repo root
  const repoRoot = resolve(__dirname, '..', '..', '..');
  const entry = resolve(repoRoot, 'packages', 'core', 'dist', 'server.js');
  const logDir = platform.logDir();
  const port = Number(process.env.PORT ?? 3456);

  // #1: Bake PATH into the daemon env so spawned processes have a good PATH at
  // process-creation time (belt-and-suspenders with resolveLoginPath()). Platform-
  // specific PATH resolution (e.g. macOS GUI-launch login-shell PATH) lives in the
  // platform module — the CLI just consumes resolveLoginPath() and falls back to
  // the invoking shell's own PATH, which is a reasonable default since the CLI is
  // itself invoked from a user shell. resolveLoginPath() returns undefined on
  // platforms that don't need this (e.g. win32, where the logon task already
  // inherits the registry PATH).
  const nodeDir = path.dirname(process.execPath);
  const inheritedPath = platform.resolveLoginPath() ?? process.env.PATH ?? '';
  const pathEnv: Record<string, string> = {
    PATH: `${nodeDir}${path.delimiter}${inheritedPath}`,
  };

  // #2: Bake DISPATCH_WEB_DIST so the server always finds the built web assets
  // without relying on its own relative-path fallback.
  const webDist = resolve(repoRoot, 'packages', 'web', 'dist');

  const ctx: Ctx = {
    daemon: platform.daemon,
    port,
    nodePath: process.execPath,
    entry,
    repoRoot,
    logDir,
    dataDir: platform.dataDir(),
    platformId: platform.id,
    env: {
      PORT: String(port),
      DISPATCH_WEB_DIST: webDist,
      ...pathEnv,
      ...(process.env.DISPATCH_SERVERS ? { DISPATCH_SERVERS: process.env.DISPATCH_SERVERS } : {}),
    },
  };

  try {
    // DISPATCH_BIND goes to the daemon as PORT does. An invalid value stops a command that starts the daemon, with one
    // line; the other commands (status, stop, logs, access) ignore it, so a typing error cannot lock the CLI.
    try { Object.assign(ctx.env!, bindEnv(process.env)); } catch (err) {
      if (['install', 'start', 'restart', 'update', 'run', 'daemon-run'].includes(process.argv[2] ?? '')) throw err;
    }
    await runCommand(process.argv.slice(2), ctx);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exit(1);
  }
}

/**
 * Detect direct execution in ESM: was node started on the module at `moduleUrl`?
 * Compare REAL paths. Node resolves symlinks for import.meta.url but leaves argv[1] as
 * typed, so a checkout behind a symlink (macOS `/tmp` → `/private/tmp`, a symlinked
 * projects folder) failed a plain string compare, and every `dispatch <cmd>` silently
 * exited 0 without running.
 */
export function isMainModule(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  try {
    const { fileURLToPath } = require('url') as typeof import('url');
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
