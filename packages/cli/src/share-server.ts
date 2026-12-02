// `dispatch share-server deploy --domain <d> [--print]`, `dispatch share-server rotate` and `dispatch share-server status`
// (docs/superpowers/specs/2026-12-01-share-thread-design.md "Deploy", docs/sharing.md).
//
// Deploys the owner's own share relay (services/lookwith) to Cloudflare with wrangler, and saves its URL in
// <dataDir>/share-server.json (mode 0600) and its owner secret in the macOS Keychain (the 0600 file on
// Linux/WSL), through the daemon's own ShareServerConfigStore. The secret goes to wrangler and to the
// Keychain on STDIN only: never in argv, never printed.
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { ShareServerConfigStore, defaultVault, type SecretVault } from 'dispatch-server/share-config';

/** Runs one command. Throws when it fails. `input` is written to its stdin. */
export type ShareExec = (cmd: string, args: string[], opts: { cwd: string; input?: string }) => void | Promise<void>;

export interface ShareServerCtx {
  repoRoot?: string;
  dataDir?: string;
  shareExec?: ShareExec;
  shareFetch?: typeof fetch;
  /** Where the owner secret lives; absent = the platform's (the Keychain on macOS). Test seam. */
  shareVault?: SecretVault | null;
}

export const SHARE_SERVER_USAGE = 'usage: dispatch share-server deploy --domain <domain> [--print] | dispatch share-server rotate | dispatch share-server status';
/** A bare host name (RFC 1123): labels of letters, digits and inner hyphens, a letter TLD; no scheme, port or path. */
export const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export interface DeployStep { title: string; command?: string }

export function deploySteps(o: { domain: string; repoRoot: string; webPackage: string }): DeployStep[] {
  return [
    { title: 'Install the relay dependencies (services/lookwith)', command: 'npm ci' },
    { title: 'Build the viewer page (packages/web/dist-share)', command: `pnpm --filter ${o.webPackage} build:share` },
    { title: `Write services/lookwith/wrangler.jsonc for ${o.domain}` },
    { title: 'Reuse the owner secret in share-server.json, or make a new one (32 random bytes)' },
    { title: 'Give the secret to Cloudflare (on stdin)', command: 'npx wrangler secret put OWNER_SECRET' },
    { title: 'Deploy the Worker', command: 'npx wrangler deploy' },
    { title: `Save https://${o.domain} in share-server.json and check /api/health` },
  ];
}

const defaultExec: ShareExec = (cmd, args, opts) => {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    stdio: [opts.input !== undefined ? 'pipe' : 'inherit', 'inherit', 'inherit'],
    shell: process.platform === 'win32',
  });
  if (r.error) throw new Error(`${cmd} ${args.join(' ')}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (exit ${r.status ?? r.signal}).`);
};

function store(ctx: ShareServerCtx, dataDir: string): ShareServerConfigStore {
  return new ShareServerConfigStore(dataDir, ctx.shareVault === undefined ? defaultVault() : ctx.shareVault);
}

function webPackageName(repoRoot: string): { name: string; hasBuildShare: boolean } {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'packages', 'web', 'package.json'), 'utf8')) as { name: string; scripts?: Record<string, string> };
  return { name: pkg.name, hasBuildShare: !!pkg.scripts?.['build:share'] };
}

/** wrangler.jsonc from wrangler.example.jsonc: the domain as the custom-domain route, VERSION from package.json. */
export function wranglerConfig(example: string, domain: string, version: string): string {
  const out = example
    .replace(/"pattern":\s*"[^"]*"/, `"pattern": "${domain}"`)
    .replace(/"VERSION":\s*"[^"]*"/, `"VERSION": "${version}"`);
  if (!out.includes(`"pattern": "${domain}"`)) throw new Error('wrangler.example.jsonc has no routes pattern to fill in.');
  return out;
}

async function deploy(ctx: ShareServerCtx, args: string[]): Promise<void> {
  const i = args.indexOf('--domain');
  const domain = i >= 0 ? args[i + 1] : undefined;
  const print = args.includes('--print');
  if (!domain || domain.startsWith('--')) throw new Error(`--domain is required. ${SHARE_SERVER_USAGE}`);
  if (!DOMAIN_RE.test(domain)) throw new Error(`"${domain}" is not a domain name. Give a bare host name, for example share.example.com.`);
  const repoRoot = ctx.repoRoot ?? process.cwd();
  const dataDir = ctx.dataDir;
  if (!dataDir) throw new Error('cannot find the Dispatch data directory');
  const lw = path.join(repoRoot, 'services', 'lookwith');
  const web = webPackageName(repoRoot);
  const steps = deploySteps({ domain, repoRoot, webPackage: web.name });

  if (print) {
    console.log(`Deploy a share server at https://${domain} (nothing runs with --print):`);
    steps.forEach((s, n) => console.log(`  ${n + 1}. ${s.title}${s.command ? `\n       $ ${s.command}` : ''}`));
    console.log('You need a Cloudflare account with the domain on it, and "npx wrangler login" done once.');
    return;
  }
  if (!web.hasBuildShare) {
    throw new Error(`The web package (${web.name}) has no "build:share" script, so the viewer page cannot be built. Update Dispatch (git pull) and try again.`);
  }
  const exec = ctx.shareExec ?? defaultExec;
  const say = (n: number) => console.log(`[${n}/${steps.length}] ${steps[n - 1].title}`);

  say(1); await exec('npm', ['ci'], { cwd: lw });
  say(2); await exec('pnpm', ['--filter', web.name, 'build:share'], { cwd: repoRoot });
  say(3);
  const version = (JSON.parse(fs.readFileSync(path.join(lw, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.0.0';
  fs.writeFileSync(path.join(lw, 'wrangler.jsonc'), wranglerConfig(fs.readFileSync(path.join(lw, 'wrangler.example.jsonc'), 'utf8'), domain, version));
  say(4);
  const st = store(ctx, dataDir);
  const saved = st.read();
  const reuse = typeof saved.secret === 'string' && saved.secret.length >= 32;
  const secret = reuse ? (saved.secret as string) : crypto.randomBytes(32).toString('base64url');
  // Saved before it goes to Cloudflare, so a failed deploy that runs again uses the same secret.
  if (!reuse) st.update({ secret });
  console.log(reuse ? '      Reusing the saved owner secret.' : '      Made a new owner secret.');
  say(5); await exec('npx', ['wrangler', 'secret', 'put', 'OWNER_SECRET'], { cwd: lw, input: secret });
  say(6); await exec('npx', ['wrangler', 'deploy'], { cwd: lw });
  say(7);
  const url = `https://${domain}`;
  st.update({ url, secret });
  const h = await checkHealth(ctx, url);
  console.log(h.ok ? `Share server is up at ${url} (version ${h.version ?? 'unknown'}).` : `Deployed, but ${url}/api/health did not answer yet (${h.error}). A new custom domain can take a few minutes.`);
  console.log('Restart Dispatch is not needed: Settings → Sharing reads the new server at once.');
}

async function checkHealth(ctx: ShareServerCtx, url: string): Promise<{ ok: boolean; version?: string; error?: string }> {
  try {
    const res = await (ctx.shareFetch ?? fetch)(`${url}/api/health`, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
    const b = (await res.json()) as { ok?: unknown; version?: unknown };
    return b.ok === true ? { ok: true, ...(typeof b.version === 'string' ? { version: b.version } : {}) } : { ok: false, error: 'not a share server' };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * A new owner secret: to Cloudflare first (stdin), then saved. A failed `wrangler secret put` leaves the
 * old secret in place on both sides. Live host sockets stay up; the daemon uses the new one at its next connect.
 */
async function rotate(ctx: ShareServerCtx): Promise<void> {
  const dataDir = ctx.dataDir;
  if (!dataDir) throw new Error('cannot find the Dispatch data directory');
  const st = store(ctx, dataDir);
  if (!st.read().url) throw new Error('No share server is set up. Run "./bin/dispatch share-server deploy --domain <your domain>" first.');
  const lw = path.join(ctx.repoRoot ?? process.cwd(), 'services', 'lookwith');
  if (!fs.existsSync(path.join(lw, 'wrangler.jsonc'))) throw new Error('services/lookwith/wrangler.jsonc is missing: run "./bin/dispatch share-server deploy --domain <your domain>" again.');
  const secret = crypto.randomBytes(32).toString('base64url');
  const exec = ctx.shareExec ?? defaultExec;
  console.log('[1/2] Give the new secret to Cloudflare (on stdin)');
  await exec('npx', ['wrangler', 'secret', 'put', 'OWNER_SECRET'], { cwd: lw, input: secret });
  console.log('[2/2] Save it for Dispatch');
  st.update({ secret });
  console.log(`New owner secret saved (${st.secretStore() === 'keychain' ? 'macOS Keychain' : 'share-server.json, mode 0600'}). The old one no longer works.`);
}

async function status(ctx: ShareServerCtx): Promise<void> {
  if (!ctx.dataDir) throw new Error('cannot find the Dispatch data directory');
  const st = store(ctx, ctx.dataDir);
  const s = st.read();
  if (!s.url) {
    console.log('Share server: not set up. Run "./bin/dispatch share-server deploy --domain <your domain>" (see docs/sharing.md).');
    return;
  }
  console.log(`Share server: ${s.url}`);
  console.log(`Owner secret: ${typeof s.secret === 'string' && s.secret ? `saved (${st.secretStore() === 'keychain' ? 'macOS Keychain' : 'share-server.json, mode 0600'})` : 'missing'}`);
  const h = await checkHealth(ctx, s.url);
  console.log(h.ok ? `Health: ok (version ${h.version ?? 'unknown'})` : `Health: not reachable (${h.error})`);
}

export async function cmdShareServer(ctx: ShareServerCtx, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  if (sub === 'deploy') return deploy(ctx, rest);
  if (sub === 'status') return status(ctx);
  if (sub === 'rotate') return rotate(ctx);
  throw new Error(SHARE_SERVER_USAGE);
}
