import net from 'node:net';
import { execFile } from 'node:child_process';
import { TAILSCALE_MAC_APP_BIN, TAILSCALE_STATUS_MAX_BUFFER, tailscaleCliEnv } from '../platform/tailscale-env.js';

/**
 * Tailscale facts for the access gate (network exposure spec, 7.1 rule 3 and 7.2).
 *
 * "Owner's device" means: the peer address belongs to a live tailnet node that is owned by the
 * same Tailscale user as this machine, and is not a tagged node. Nodes shared in from another
 * tailnet have a different owner, so they do not count (decision NE-3, option A).
 */

export interface TsSelf {
  userId: number; login: string | null; names: string[]; ips: string[];
  /**
   * `TUN: false` in `tailscale status --json`: tailscaled runs with userspace networking (no kernel interface). Then
   * it hands each inbound tailnet connection to this machine over loopback, so a tailnet peer can look local.
   */
  userspace?: boolean;
}

export interface TailscaleAccess {
  self(): Promise<TsSelf | null>;
  isOwnerPeer(addr: string | undefined): Promise<boolean>;
  /** The parsed `tailscale serve status --json`, or null (no CLI, no Tailscale, not JSON). Absent in stand-ins. */
  serveStatus?(): Promise<unknown | null>;
}

export type TsExec = (bin: string, args: string[]) => Promise<string>;

const stripMapped = (a: string) => (a.startsWith('::ffff:') ? a.slice(7) : a);

/** 100.64.0.0/10 (carrier-grade NAT range Tailscale uses) or fd7a:115c:a1e0::/48. */
export function isTailscaleAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = stripMapped(addr).toLowerCase();
  // Only a real address (security review 4, A-4): net.isIP refuses leading zeros, octets above 255 and junk.
  const kind = net.isIP(a);
  if (kind === 4) { const o = Number(a.split('.')[1]); return a.startsWith('100.') && o >= 64 && o <= 127; }
  if (kind === 6) {
    // fd7a:115c:a1e0::/48: the first three groups, read as numbers (a shortened form like fd7a:115c:a1e0::1 counts).
    const groups = a.split('::')[0].split(':');
    if (groups.length < 3) return false;
    return parseInt(groups[0], 16) === 0xfd7a && parseInt(groups[1], 16) === 0x115c && parseInt(groups[2], 16) === 0xa1e0;
  }
  return false;
}

// `tailscale.exe` covers a WSL daemon whose Tailscale runs on the Windows host.
const BINS = ['tailscale', TAILSCALE_MAC_APP_BIN, 'tailscale.exe'];

type ExecFileLike = (
  bin: string, args: string[], opts: { timeout: number; maxBuffer: number; env: Record<string, string> },
  cb: (err: Error | null, stdout: string) => void,
) => unknown;

/**
 * The CLI runner of the gate. `status --json` keeps the peer list here: `self()` reads the owner's login
 * from its `User` map, which `--peers=false` empties. The env makes the macOS app binary a CLI under launchd.
 */
export function execWith(run: ExecFileLike): TsExec {
  return (bin, args) =>
    new Promise((resolve, reject) => {
      run(bin, args, { timeout: 4000, maxBuffer: TAILSCALE_STATUS_MAX_BUFFER, env: tailscaleCliEnv() }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
}

const defaultExec: TsExec = execWith((bin, args, opts, cb) =>
  execFile(bin, args, { ...opts, encoding: 'utf-8' }, (err, stdout) => cb(err, String(stdout ?? ''))));

const SELF_TTL_MS = 60_000;
const ALLOW_TTL_MS = 5 * 60_000;
const REFUSE_TTL_MS = 30_000;
const MAX_CACHE = 256;

export function createTailscaleAccess(opts: { exec?: TsExec; now?: () => number } = {}): TailscaleAccess {
  const exec = opts.exec ?? defaultExec;
  const now = opts.now ?? Date.now;
  let goodBin: string | null = null;

  async function run(args: string[]): Promise<string | null> {
    for (const bin of goodBin ? [goodBin] : BINS) {
      try { const out = await exec(bin, args); goodBin = bin; return out; } catch { /* try next */ }
    }
    return null;
  }

  let selfCache: { at: number; value: TsSelf | null } | null = null;
  let selfInflight: Promise<TsSelf | null> | null = null;
  function self(): Promise<TsSelf | null> {
    if (selfCache && now() - selfCache.at < SELF_TTL_MS) return Promise.resolve(selfCache.value);
    // Concurrent callers share one CLI run.
    return (selfInflight ??= loadSelf().finally(() => { selfInflight = null; }));
  }
  async function loadSelf(): Promise<TsSelf | null> {
    let value: TsSelf | null = null;
    const out = await run(['status', '--json']);
    if (out) {
      try {
        const status = JSON.parse(out);
        const s = status?.Self;
        // A CLI that answers while Tailscale is stopped or signed out still prints Self: its addresses route nowhere
        // then, so it is no tailnet (security review 1, finding 2).
        if (status?.BackendState === 'Running' && s && typeof s.UserID === 'number') {
          const names: string[] = [];
          const dns = typeof s.DNSName === 'string' ? s.DNSName.replace(/\.$/, '').toLowerCase() : '';
          if (dns) { names.push(dns); names.push(dns.split('.')[0]); } // MagicDNS label, not the OS host name
          if (typeof s.HostName === 'string' && s.HostName) names.push(s.HostName.toLowerCase());
          const ips = Array.isArray(s.TailscaleIPs) ? s.TailscaleIPs.filter((i: unknown): i is string => typeof i === 'string') : [];
          const login = status?.User?.[String(s.UserID)]?.LoginName;
          value = { userId: s.UserID, login: typeof login === 'string' ? login.toLowerCase() : null, names: [...new Set(names)], ips, ...(status?.TUN === false ? { userspace: true } : {}) };
        }
      } catch { /* leave null */ }
    }
    // Another account (or no tailnet) now: an allowed peer of the old account must not stay allowed for its 5 minutes.
    if (selfCache && selfCache.value?.userId !== value?.userId) peerCache.clear();
    selfCache = { at: now(), value };
    return value;
  }

  const peerCache = new Map<string, { at: number; ok: boolean }>();
  const peerInflight = new Map<string, Promise<boolean>>();
  function isOwnerPeer(addr: string | undefined): Promise<boolean> {
    if (!addr || !isTailscaleAddress(addr)) return Promise.resolve(false);
    const key = stripMapped(addr);
    const hit = peerCache.get(key);
    if (hit && now() - hit.at < (hit.ok ? ALLOW_TTL_MS : REFUSE_TTL_MS)) return Promise.resolve(hit.ok);
    let p = peerInflight.get(key);
    if (!p) { p = lookupPeer(key).finally(() => peerInflight.delete(key)); peerInflight.set(key, p); }
    return p;
  }
  async function lookupPeer(key: string): Promise<boolean> {

    let ok = false;
    const me = await self();
    if (me) {
      const out = await run(['whois', '--json', key]);
      if (out) {
        try {
          const node = JSON.parse(out)?.Node;
          const tagged = Array.isArray(node?.Tags) && node.Tags.length > 0;
          ok = !!node && !tagged && node.User === me.userId;
        } catch { /* refuse */ }
      }
    }
    if (peerCache.size >= MAX_CACHE) peerCache.clear();
    peerCache.set(key, { at: now(), ok });
    return ok;
  }

  let serveCache: { at: number; value: unknown | null } | null = null;
  let serveInflight: Promise<unknown | null> | null = null;
  function serveStatus(): Promise<unknown | null> {
    if (serveCache && now() - serveCache.at < SELF_TTL_MS) return Promise.resolve(serveCache.value);
    return (serveInflight ??= (async () => {
      let value: unknown | null = null;
      const out = await run(['serve', 'status', '--json']);
      if (out) { try { value = JSON.parse(out); } catch { /* null */ } }
      serveCache = { at: now(), value };
      return value;
    })().finally(() => { serveInflight = null; }));
  }

  return { self, isOwnerPeer, serveStatus };
}
