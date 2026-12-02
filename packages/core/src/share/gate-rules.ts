// The input rules of the viewer tool gate (security review 2026-12-01, items 3 and 4).
//
// A CLI Claude thread runs with --dangerously-skip-permissions, so the PreToolUse gate is the only
// barrier between a shared viewer and this computer. The tool NAME is not enough: Read can read
// ~/.ssh/id_ed25519 and WebFetch can call the daemon on localhost. These rules look at the tool's input.
//
//  - A file tool may touch only paths inside the thread's working directory, after symlinks are
//    followed (realpath), and never a file on the hard deny list, even inside it.
//  - WebFetch may fetch only a public http(s) host: no IP literal, no local or tailnet name, no name
//    that resolves to a private, loopback, link-local or CGNAT address, no port of this daemon.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import dns from 'node:dns/promises';

/** File names that are never readable by a viewer, even inside the working directory. */
const DENY_NAME_RES: RegExp[] = [
  /^\.env/i, /\.pem$/i, /\.key$/i, /^id_/i, /^\.npmrc$/i, /^\.netrc$/i, /^\.pgpass$/i, /\.p12$/i, /\.pfx$/i,
  /^\.git-credentials$/i, /^credentials(\.json)?$/i,
];

/** Folders under the home folder that are never readable by a viewer. */
export const DENY_HOME_DIRS = ['.dispatch', '.claude', '.ssh', '.aws', '.config/gcloud', '.docker', 'Library/Keychains', '.gnupg', '.kube'];

/** Glob text that names a denied file (Grep's `glob`, Glob's `pattern`). */
const DENY_GLOB_RE = /(\.env|\.pem|\.key|(^|[/*])id_|\.npmrc|\.netrc|\.git\/|\.git-credentials|\.ssh|\.aws|\.dispatch|\.claude)/i;

export interface PathContext { cwd: string | null; home?: string }

/** The realpath of `p`; for a path that does not exist yet, the realpath of its nearest existing parent plus the rest. */
export function realpathLoose(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try { return path.join(fs.realpathSync.native(cur), ...rest.reverse()); } catch { /* go up */ }
    const parent = path.dirname(cur);
    if (parent === cur) return path.join(cur, ...rest.reverse());
    rest.push(path.basename(cur));
    cur = parent;
  }
}

function inside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Why a viewer may not touch `raw` (a path from a tool's input), or null when it may. */
export function pathDenied(raw: unknown, ctx: PathContext): string | null {
  if (!ctx.cwd) return 'The thread has no working directory, so file tools are off for viewers.';
  if (typeof raw !== 'string' || !raw.trim()) return 'The tool gave no path.';
  const home = ctx.home ?? os.homedir();
  const expanded = raw === '~' || raw.startsWith('~/') ? path.join(home, raw.slice(1)) : raw;
  const abs = path.isAbsolute(expanded) ? expanded : path.resolve(ctx.cwd, expanded);
  const real = realpathLoose(abs);
  const root = realpathLoose(ctx.cwd);
  if (!inside(root, real)) return `Viewers may only use files inside the thread's working directory (${ctx.cwd}).`;
  for (const d of DENY_HOME_DIRS) {
    if (inside(realpathLoose(path.join(home, d)), real)) return 'That folder holds private settings or keys; viewers may not use it.';
  }
  const parts = path.relative(root, real).split(path.sep);
  const base = parts[parts.length - 1] ?? '';
  if (DENY_NAME_RES.some((re) => re.test(base))) return 'That file may hold secrets; viewers may not use it.';
  for (let i = 0; i < parts.length - 1; i++) if (parts[i] === '.git' && parts[i + 1] === 'config') return 'That file may hold secrets; viewers may not use it.';
  return null;
}

/** The fixed part of a glob before its first wildcard (`src/**\/*.ts` → `src`). */
export function globBase(pattern: string): string {
  const segs = pattern.split('/');
  const out: string[] = [];
  for (const s of segs) { if (/[*?[\]{}]/.test(s)) break; out.push(s); }
  return out.join('/') || '.';
}

/** The file tools and where each keeps its paths. */
export const READ_TOOLS = ['Read', 'Grep', 'Glob', 'LS', 'NotebookRead'] as const;
export const EDIT_TOOLS = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'] as const;

/** Why a file tool's input is outside the rules, or null. A tool this does not know is not a file tool (null). */
export function fileToolDenied(tool: string, input: unknown, ctx: PathContext): string | null {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  switch (tool) {
    case 'Read': case 'Edit': case 'MultiEdit': case 'Write':
      return pathDenied(i.file_path, ctx);
    case 'NotebookRead': case 'NotebookEdit':
      return pathDenied(i.notebook_path, ctx);
    case 'LS':
      return pathDenied(i.path, ctx);
    case 'Grep': {
      const base = typeof i.path === 'string' && i.path ? i.path : ctx.cwd ?? '';
      const p = pathDenied(base, ctx);
      if (p) return p;
      if (typeof i.glob === 'string') {
        if (DENY_GLOB_RE.test(i.glob)) return 'That pattern names files that may hold secrets; viewers may not search them.';
        if (i.glob.includes('..') || path.isAbsolute(i.glob)) return pathDenied(path.resolve(base, globBase(i.glob)), ctx) ?? (i.glob.includes('..') ? 'Viewers may not use .. in a pattern.' : null);
      }
      return null;
    }
    case 'Glob': {
      const base = typeof i.path === 'string' && i.path ? i.path : ctx.cwd ?? '';
      const p = pathDenied(base, ctx);
      if (p) return p;
      if (typeof i.pattern !== 'string') return 'The tool gave no pattern.';
      if (i.pattern.split('/').includes('..')) return 'Viewers may not use .. in a pattern.';
      if (DENY_GLOB_RE.test(i.pattern)) return 'That pattern names files that may hold secrets; viewers may not search them.';
      return pathDenied(path.resolve(base, globBase(i.pattern)), ctx);
    }
    default:
      return null;
  }
}

// ── WebFetch ──────────────────────────────────────────────────────────────────

function v4Private(a: string): boolean {
  const o = a.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [x, y] = o;
  return x === 0 || x === 10 || x === 127 || x >= 224
    || (x === 169 && y === 254) || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)
    || (x === 100 && y >= 64 && y <= 127) // CGNAT 100.64/10 (Tailscale)
    || (x === 192 && y === 0 && o[2] === 0) || (x === 198 && (y === 18 || y === 19));
}

/** True for any address a viewer's fetch may not reach: loopback, private, link-local, CGNAT, ULA, multicast, unspecified. */
export function addressPrivate(addr: string): boolean {
  const a = addr.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  if (net.isIPv4(a)) return v4Private(a);
  if (!net.isIPv6(a)) return true;
  const mapped = /^(?:0*:)*:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a) ?? /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (mapped) return v4Private(mapped[1]);
  if (/^::ffff:[0-9a-f]{1,4}:[0-9a-f]{1,4}$/.test(a) || /^64:ff9b::/.test(a)) return true; // hex-written mapped/translated v4: refuse
  if (a === '::' || a === '::1') return true;
  const first = parseInt(a.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

const LOCAL_SUFFIXES = ['.localhost', '.local', '.ts.net', '.internal', '.lan', '.home.arpa', '.intranet', '.corp'];

export interface FetchContext {
  /** This daemon's own host names (os.hostname(), the share server is not one). */
  ownHosts: string[];
  /** This daemon's own ports. */
  ownPorts: number[];
  lookup?: (host: string) => Promise<string[]>;
}

const defaultLookup = async (host: string): Promise<string[]> => (await dns.lookup(host, { all: true, verbatim: true })).map((r) => r.address);

/** The checks of a WebFetch URL that need no DNS: the reason it is denied, or the host to resolve. */
export function fetchDeniedStatic(raw: unknown, ctx: FetchContext): { deny: string } | { host: string } {
  if (typeof raw !== 'string') return { deny: 'The tool gave no URL.' };
  let u: URL;
  try { u = new URL(raw); } catch { return { deny: 'That is not a valid URL.' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { deny: 'Viewers may fetch only http and https pages.' };
  if (u.username || u.password) return { deny: 'Viewers may not fetch a URL with a user name or password in it.' };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return { deny: 'Viewers may not fetch an IP address; use a public host name.' };
  if (!host.includes('.') || host === 'localhost' || LOCAL_SUFFIXES.some((s) => host.endsWith(s))) return { deny: 'Viewers may not fetch a local or private host.' };
  const own = ctx.ownHosts.map((h) => h.toLowerCase().replace(/\.$/, '')).filter(Boolean);
  if (own.some((h) => host === h || host === `${h}.local` || host.startsWith(`${h}.`))) return { deny: 'Viewers may not fetch this computer.' };
  if (u.port && ctx.ownPorts.includes(Number(u.port))) return { deny: 'Viewers may not fetch this computer.' };
  return { host };
}

/** Why a viewer's WebFetch may not fetch `raw`, or null. The host must resolve to public addresses only. */
export async function fetchDenied(raw: unknown, ctx: FetchContext): Promise<string | null> {
  const st = fetchDeniedStatic(raw, ctx);
  if ('deny' in st) return st.deny;
  let addrs: string[];
  try { addrs = await (ctx.lookup ?? defaultLookup)(st.host); } catch { return 'The host name does not resolve.'; }
  if (!addrs.length) return 'The host name does not resolve.';
  if (addrs.some(addressPrivate)) return 'That host points at a private or local address; viewers may not fetch it.';
  return null;
}
