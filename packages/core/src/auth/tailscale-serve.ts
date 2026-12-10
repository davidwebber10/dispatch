/**
 * The https origins of `tailscale serve` that lead to THIS daemon (Settings > Devices & access).
 *
 * `tailscale serve status --json` prints the serve config: `TCP` (`"<port>": { HTTPS: true }` for a port where
 * Tailscale ends TLS), `Web` (`"<host>:<port>": { Handlers: { "<mount>": { Proxy: "http://127.0.0.1:3456" } } }`),
 * `AllowFunnel` (`"<host>:<port>": true` for a port that Funnel opens to the public internet) and, for a
 * `tailscale serve` that runs in a terminal, `Foreground` (`"<session>": <the same shape>`).
 *
 * An origin counts when Tailscale ends TLS on its port and its `/` handler proxies to plain http on loopback
 * at the daemon's own port. Every other handler (another port, another mount path, a file, a text) is not
 * Dispatch and is left out. The parse never throws: a shape it does not know gives no origin.
 */

export interface ServeOrigin {
  /** `https://<host>` for port 443, else `https://<host>:<port>`. No trailing slash. */
  origin: string;
  /** Funnel opens this port to the public internet: it is not a tailnet-only address. */
  funnel: boolean;
  /**
   * Set (true) when a browser can make this origin's Host on the daemon's own port (security review 4, A-1): the serve
   * port is the daemon's port, or serve is on 443 and the daemon listens on 80 or 443. The serve rule cannot tell such
   * a serve request from a direct one, so it never counts, and Settings does not offer it.
   */
  clash?: boolean;
  /** The serve port of this origin (443 when the origin has none). */
  port?: number;
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** True when a serve `Proxy` value is plain http to loopback at `port`, with no path. */
export function proxiesToPort(proxy: unknown, port: number): boolean {
  if (typeof proxy !== 'string' || !proxy) return false;
  const raw = proxy.trim();
  // `tailscale serve 3456` saves `http://127.0.0.1:3456`; a bare port or host:port is read the same way.
  const withScheme = /^\d+$/.test(raw) ? `http://127.0.0.1:${raw}` : raw.includes('://') ? raw : `http://${raw}`;
  let u: URL;
  try { u = new URL(withScheme); } catch { return false; }
  if (u.protocol !== 'http:') return false;
  if (!LOOPBACK.has(u.hostname.toLowerCase())) return false;
  if (Number(u.port || '80') !== port) return false;
  return u.pathname === '' || u.pathname === '/';
}

/** `AllowFunnel` of every configuration block, as one set: a port that Funnel opens in any block is public. */
function funnelKeys(blocks: Record<string, unknown>[]): Set<string> {
  const out = new Set<string>();
  for (const cfg of blocks) {
    if (!isObj(cfg.AllowFunnel)) continue;
    for (const [k, v] of Object.entries(cfg.AllowFunnel)) if (v === true) out.add(k.replace(/\.(?=:\d+$)/, '').toLowerCase());
  }
  return out;
}

function blocksOf(status: Record<string, unknown>): Record<string, unknown>[] {
  const blocks = [status];
  if (isObj(status.Foreground)) for (const cfg of Object.values(status.Foreground)) if (isObj(cfg)) blocks.push(cfg);
  return blocks;
}

/**
 * The serve origins that lead to the daemon on `port`, port 443 first, then by port. `status` is the parsed
 * output of `tailscale serve status --json` (or anything else: then none). `names`: this machine's tailnet names
 * (`TailscaleAccess.self().names`); a Web key for another host is left out.
 */
export function serveOriginsFor(status: unknown, port: number, names?: string[]): ServeOrigin[] {
  if (!isObj(status) || !Number.isInteger(port) || port < 1) return [];
  const blocks = blocksOf(status);
  const funnel = funnelKeys(blocks);
  const known = names ? new Set(names.map((n) => n.replace(/\.$/, '').toLowerCase())) : null;
  const out = new Map<string, ServeOrigin & { port: number }>();
  for (const cfg of blocks) {
    const tcp = isObj(cfg.TCP) ? cfg.TCP : {};
    const web = isObj(cfg.Web) ? cfg.Web : {};
    for (const [hostPort, entry] of Object.entries(web)) {
      const m = /^(.+):(\d{1,5})$/.exec(hostPort);
      if (!m || !isObj(entry) || !isObj(entry.Handlers)) continue;
      const host = m[1].replace(/\.$/, '').toLowerCase();
      const p = Number(m[2]);
      if (!host || p < 1 || p > 65535) continue;
      if (known && !known.has(host)) continue;
      const tcpEntry = tcp[String(p)];
      if (!isObj(tcpEntry) || tcpEntry.HTTPS !== true) continue;
      const root = entry.Handlers['/'];
      if (!isObj(root) || !proxiesToPort(root.Proxy, port)) continue;
      const origin = p === 443 ? `https://${host}` : `https://${host}:${p}`;
      // A host that is not a plain name (a path, a user part, a space) does not survive this round trip.
      try { if (new URL(origin).origin !== origin) continue; } catch { continue; }
      out.set(origin, { origin, funnel: funnel.has(`${host}:${p}`) || !!out.get(origin)?.funnel, port: p });
    }
  }
  return [...out.values()]
    .sort((a, b) => (a.port === 443 ? -1 : b.port === 443 ? 1 : a.port - b.port) || a.origin.localeCompare(b.origin))
    .map(({ origin, funnel: f, port: p }) => (serveClashesWithDaemon(p, port) ? { origin, funnel: f, clash: true, port: p } : { origin, funnel: f }));
}

/**
 * True when a browser can send a serve origin's Host straight to the daemon (security review 4, A-1): the serve https
 * port is the daemon's own port, or serve is on 443 (no port in Host) and the daemon listens on 80 or 443.
 */
export function serveClashesWithDaemon(servePort: number, daemonPort: number): boolean {
  return servePort === daemonPort || (servePort === 443 && (daemonPort === 80 || daemonPort === 443));
}

/**
 * Tailnet ports that `tailscale serve --tcp` forwards RAW to the daemon port on loopback. Such a forward carries no
 * identity header, and the daemon sees a loopback peer: a caller that sends `Host: localhost` counts as this
 * machine (access-gate.ts, the loopback rule). Settings shows a warning for each.
 */
export function tcpForwardsTo(status: unknown, port: number): number[] {
  if (!isObj(status) || !Number.isInteger(port) || port < 1) return [];
  const out = new Set<number>();
  for (const cfg of blocksOf(status)) {
    if (!isObj(cfg.TCP)) continue;
    for (const [k, v] of Object.entries(cfg.TCP)) {
      const p = Number(k);
      if (!Number.isInteger(p) || !isObj(v) || typeof v.TCPForward !== 'string') continue;
      if (proxiesToPort(v.TCPForward, port)) out.add(p);
    }
  }
  return [...out].sort((a, b) => a - b);
}
