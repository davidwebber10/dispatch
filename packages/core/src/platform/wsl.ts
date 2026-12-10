import fs from 'fs';
import { linux } from './linux.js';
import type { Platform } from './types.js';
import { isLoopbackAddress, isLoopbackHost } from '../files/reveal.js';
import { createWslDaemon, defaultWslDaemonDeps } from './daemon-wsl.js';
import { tailscaleCliEnv } from './tailscale-env.js';

export interface WslDeps {
  execFile(cmd: string, args: string[], opts?: { env?: Record<string, string> }): Promise<{ stdout: string }>;
  readFileSync(p: string): string;
  env: NodeJS.ProcessEnv;
}

const defaultDeps: WslDeps = {
  execFile: async (cmd, args, opts) => {
    const { execFile } = await import('child_process');
    const { promisify } = await import('util');
    return promisify(execFile)(cmd, args, { timeout: 5000, ...(opts?.env ? { env: opts.env } : {}) }) as Promise<{ stdout: string }>;
  },
  readFileSync: (p) => fs.readFileSync(p, 'utf-8'),
  env: process.env,
};

/** WSL_DISTRO_NAME is absent in some daemon contexts; /proc/version is authoritative. */
export function detectWsl(
  env: NodeJS.ProcessEnv = process.env,
  readProcVersion: () => string = () => fs.readFileSync('/proc/version', 'utf-8'),
): boolean {
  if (env.WSL_DISTRO_NAME) return true;
  try { return /microsoft/i.test(readProcVersion()); } catch { return false; }
}

/** /proc/net/route stores IPv4 as little-endian hex: 0120A8C0 → C0.A8.20.01 → 192.168.32.1. */
export function parseDefaultGateway(routeText: string): string | null {
  for (const line of routeText.split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length >= 3 && cols[1] === '00000000' && cols[2] !== '00000000') {
      const hex = cols[2];
      const octets = [hex.slice(6, 8), hex.slice(4, 6), hex.slice(2, 4), hex.slice(0, 2)]
        .map((h) => parseInt(h, 16));
      if (octets.every((o) => Number.isInteger(o))) return octets.join('.');
    }
  }
  return null;
}

/**
 * binfmt_misc/WSLInterop is how WSL runs .exe files — its presence IS interop
 * availability, and reading it is a cheap sync stat/read with no exec. Falls back to
 * WSL_INTEROP being set (older WSL versions that predate/relocate the binfmt path).
 */
function probeInterop(deps: WslDeps): boolean {
  try {
    deps.readFileSync('/proc/sys/fs/binfmt_misc/WSLInterop');
    return true;
  } catch {
    return !!deps.env.WSL_INTEROP;
  }
}

export function createWslPlatform(deps: WslDeps = defaultDeps): Platform {
  let gateway: string | null | undefined; // cached; undefined = unread
  const readGateway = () => {
    if (gateway === undefined) {
      try { gateway = parseDefaultGateway(deps.readFileSync('/proc/net/route')); } catch { gateway = null; }
    }
    return gateway;
  };
  const isGatewayPeer = (addr: string | undefined) => {
    const gw = readGateway();
    return !!gw && addr?.replace(/^::ffff:/, '') === gw;
  };
  let interopChecked = false;
  let interopAvailable = false;
  return {
    ...linux,
    flavor: 'wsl',
    // Readonly on the Platform interface, but implemented as a getter so it's probed
    // lazily-once at first access rather than eagerly at construction — Object.keys
    // still enumerates a `get` accessor defined via object-literal syntax, so the
    // conformance suite's exhaustiveness check still sees this key.
    get fileManagerName(): string | null {
      if (!interopChecked) {
        interopChecked = true;
        interopAvailable = probeInterop(deps);
      }
      return interopAvailable ? 'File Explorer' : null;
    },
    daemon: createWslDaemon(defaultWslDaemonDeps),
    // explorer.exe /select, accepts ONE path (unlike `open -R`); reveal the first.
    // The macOS multi-select rationale (Finder Cmd-C into upload fields) has a native
    // Windows equivalent: dragging from Explorer into the browser works directly.
    revealInFileManager: async (absPaths) => {
      if (!absPaths.length) return;
      const { stdout } = await deps.execFile('wslpath', ['-w', absPaths[0]]);
      try {
        await deps.execFile('explorer.exe', ['/select,' + stdout.trim()]);
      } catch (err) {
        // explorer.exe exits 1 even on success; only surface spawn failures (ENOENT = no interop).
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw err;
      }
    },
    // Windows-host browser over WSL NAT arrives from the gateway IP, not loopback.
    // Host-header + proxy-header discipline still refuses portproxy'd LAN and tunnels.
    isHostGatewayPeer: isGatewayPeer,
    isLocalClient: (c) =>
      !c.proxied && isLoopbackHost(c.host) &&
      (isLoopbackAddress(c.remoteAddress) || isGatewayPeer(c.remoteAddress)),
    tailscaleStatus: async () => {
      for (const bin of ['tailscale', 'tailscale.exe']) {
        try {
          // Only Self is read: no peer list. The env is the one of every Tailscale run (platform/tailscale-env.ts).
          const { stdout } = await deps.execFile(bin, ['status', '--json', '--peers=false'], { env: tailscaleCliEnv(deps.env) });
          const s = JSON.parse(stdout);
          const self = s.Self ?? {};
          return { ip: self.TailscaleIPs?.[0] ?? null, hostname: self.HostName ?? null, online: !!self.Online };
        } catch { /* try next */ }
      }
      return { ip: null, hostname: null, online: false };
    },
  };
}

export const wsl: Platform = createWslPlatform();
