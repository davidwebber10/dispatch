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

function originsOf(cfg: Record<string, unknown>, port: number, out: Map<string, ServeOrigin & { port: number }>): void {
  const tcp = isObj(cfg.TCP) ? cfg.TCP : {};
  const web = isObj(cfg.Web) ? cfg.Web : {};
  const funnel = isObj(cfg.AllowFunnel) ? cfg.AllowFunnel : {};
  for (const [hostPort, entry] of Object.entries(web)) {
    const m = /^(.+):(\d{1,5})$/.exec(hostPort);
    if (!m || !isObj(entry) || !isObj(entry.Handlers)) continue;
    const host = m[1].replace(/\.$/, '').toLowerCase();
    const p = Number(m[2]);
    if (!host || /[\s/@?#]/.test(host) || p < 1 || p > 65535) continue;
    const tcpEntry = tcp[String(p)];
    if (!isObj(tcpEntry) || tcpEntry.HTTPS !== true) continue;
    const root = entry.Handlers['/'];
    if (!isObj(root) || !proxiesToPort(root.Proxy, port)) continue;
    const origin = p === 443 ? `https://${host}` : `https://${host}:${p}`;
    const isFunnel = funnel[hostPort] === true || funnel[`${host}:${p}`] === true;
    const had = out.get(origin);
    out.set(origin, { origin, funnel: isFunnel || !!had?.funnel, port: p });
  }
}

/**
 * The serve origins that lead to the daemon on `port`, port 443 first, then by port. `status` is the parsed
 * output of `tailscale serve status --json` (or anything else: then none).
 */
export function serveOriginsFor(status: unknown, port: number): ServeOrigin[] {
  if (!isObj(status) || !Number.isInteger(port) || port < 1) return [];
  const out = new Map<string, ServeOrigin & { port: number }>();
  originsOf(status, port, out);
  if (isObj(status.Foreground)) {
    for (const cfg of Object.values(status.Foreground)) if (isObj(cfg)) originsOf(cfg, port, out);
  }
  return [...out.values()]
    .sort((a, b) => (a.port === 443 ? -1 : b.port === 443 ? 1 : a.port - b.port) || a.origin.localeCompare(b.origin))
    .map(({ origin, funnel }) => ({ origin, funnel }));
}
