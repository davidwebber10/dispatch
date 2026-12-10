import os from 'node:os';
import { isTailscaleAddress } from './tailscale-access.js';
import type { ServeOrigin } from './tailscale-serve.js';

/**
 * Addresses another device (a phone) could use to reach this computer, for Settings > Devices & access.
 * A browser on this computer cannot learn them: it only knows `localhost`. Owner only.
 */
export interface Reachable {
  tailscale: string[];
  lan: string[];
  /**
   * https origins of `tailscale serve` that lead to this daemon and stay in the tailnet (auth/tailscale-serve.ts),
   * port 443 first. A phone's browser has a secure context there (the microphone works). Added in 4.24.0: an older
   * page ignores it.
   */
  tailscaleHttps: string[];
  /** The same for origins that Funnel opens to the public internet. Listed, never filled in for the owner. */
  tailscaleFunnel: string[];
  /**
   * Tailnet ports that `tailscale serve --tcp` forwards raw to this daemon (auth/tailscale-serve.ts `tcpForwardsTo`).
   * A caller there looks local to the daemon. Settings warns about each.
   */
  tailscaleTcpForward: number[];
  /**
   * Serve https ports that a browser can reach as the daemon's own port too (security review 4, A-1). Their origins are
   * not in `tailscaleHttps`: the serve rule never counts them. Settings shows one warning for each.
   */
  tailscaleServeClash: number[];
}

type Ifaces = ReturnType<typeof os.networkInterfaces>;

const isV4 = (family: string | number) => family === 'IPv4' || family === 4;
const isLinkLocal = (a: string) => a.startsWith('169.254.');

/** Lower is better: home and office Wi-Fi first, Docker's 172.16/12 bridges last. */
function lanRank(a: string): number {
  if (a.startsWith('192.168.')) return 0;
  if (a.startsWith('10.')) return 1;
  const m = /^172\.(\d+)\./.exec(a);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return 3;
  return 2;
}

/**
 * Pure choice step. `tsIps` are this machine's Tailscale addresses from `tailscale status`. They are
 * offered only when an interface here holds one (Tailscale is up in this same machine). On WSL a
 * Tailscale client on the Windows host does not count: nothing forwards the daemon's port to it, so
 * the address would not work (spec 6.1). A `tailscaled` inside WSL does count. The WSL VM's own
 * address is no use to a phone, so no LAN address is offered there.
 */
export function pickReachable(opts: { tsIps: string[]; ifaces: Ifaces; wsl: boolean; serve?: ServeOrigin[]; tcpForward?: number[] }): Reachable {
  const all: { name: string; address: string }[] = [];
  for (const [name, list] of Object.entries(opts.ifaces)) {
    for (const i of list ?? []) {
      if (isV4(i.family) && !i.internal && !isLinkLocal(i.address)) all.push({ name, address: i.address });
    }
  }
  const local = new Set(all.map((x) => x.address));
  const tailscale = opts.tsIps.filter((ip) => /^\d+\.\d+\.\d+\.\d+$/.test(ip) && isTailscaleAddress(ip) && local.has(ip));
  const lan = opts.wsl ? [] : all.map((x) => x.address).filter((a) => !isTailscaleAddress(a))
    .sort((a, b) => lanRank(a) - lanRank(b));
  // A serve origin works only while Tailscale runs here: the same test as the plain tailnet address.
  const serve = tailscale.length ? (opts.serve ?? []) : [];
  return {
    tailscale, lan: [...new Set(lan)],
    tailscaleHttps: serve.filter((o) => !o.funnel && !o.clash).map((o) => o.origin),
    tailscaleFunnel: serve.filter((o) => o.funnel).map((o) => o.origin),
    tailscaleTcpForward: tailscale.length ? (opts.tcpForward ?? []) : [],
    tailscaleServeClash: [...new Set(serve.filter((o) => o.clash && !o.funnel).map((o) => o.port ?? 443))],
  };
}

export function reachableAddresses(tsIps: string[], wsl: boolean, serve: ServeOrigin[] = [], tcpForward: number[] = []): Reachable {
  return pickReachable({ tsIps, ifaces: os.networkInterfaces(), wsl, serve, tcpForward });
}
