/**
 * Vitest setupFile for packages/core (wired in vitest.config.ts): a TCP server that a test starts
 * without a host listens on 127.0.0.1, not on every address.
 *
 * Why: supertest's `request(app)` calls `app.listen(0)`, and many tests call `listen(0)` themselves.
 * With no host the server binds the wildcard address. Other programs on this computer (Python, node,
 * Logi) listen on 127.0.0.1 ports in the same ephemeral range, and a socket bound to 127.0.0.1 wins
 * over a wildcard socket on the same port. So a request to 127.0.0.1:<port> sometimes reached another
 * program (a 404/501/401, an HTML page, a socket hang up). A probe on 2026-12-02: 37 of 3000 requests
 * went astray with the wildcard bind, 0 of 3000 with 127.0.0.1.
 *
 * Rules:
 * - Only the test process changes. Production code is not touched; a daemon that a test spawns as a
 *   child process does not load this file.
 * - An explicit host always wins (127.0.0.1, ::1, 0.0.0.0, ::, localhost ...).
 * - A pipe path, a file descriptor or a handle is left alone.
 * - A test about the wildcard bind itself marks its server with `listenOnAllAddresses(server)`.
 *
 * tests/harness/loopback-listen.test.ts fails if this file stops doing its job.
 */
import dns from 'node:dns';
import net from 'node:net';

const LOOPBACK = '127.0.0.1';
const ALL_ADDRESSES = Symbol.for('dispatch.test.listenOnAllAddresses');
const PATCHED = Symbol.for('dispatch.test.loopbackListenPatched');

/** Opt out: this server keeps Node's own no-host bind (every address). For tests about that bind. */
export function listenOnAllAddresses<T extends net.Server>(server: T): T {
  (server as unknown as Record<symbol, boolean>)[ALL_ADDRESSES] = true;
  return server;
}

const isPortArg = (v: unknown): boolean =>
  v === undefined || v === null || typeof v === 'function' || typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v));

/** The listen arguments with 127.0.0.1 as the host, or the same arguments when they name a host, a pipe or a handle. */
export function withLoopbackHost(args: unknown[]): unknown[] {
  const [first] = args;
  if (first !== null && typeof first === 'object') {
    const o = first as Record<string, unknown>;
    if (o.path !== undefined || o.fd !== undefined || o.handle !== undefined || o._handle !== undefined) return args;
    if (o.host !== undefined && o.host !== null) return args;
    return [{ ...o, host: LOOPBACK }, ...args.slice(1)];
  }
  if (!isPortArg(first)) return args; // a pipe path
  if (typeof first === 'function') return [0, LOOPBACK, ...args]; // listen(cb)
  if (args.length === 0) return [0, LOOPBACK];
  const second = args[1];
  if (typeof second === 'string') return args; // listen(port, host, ...)
  const rest = args.length > 1 && (second === undefined || second === null) ? args.slice(2) : args.slice(1); // listen(port, undefined, cb)
  return [first ?? 0, LOOPBACK, ...rest];
}

// With a host, Node resolves it with dns.lookup first, and dns.lookup answers on a later tick even for an IP
// literal. A no-host listen binds at once, and callers rely on that: supertest reads `server.address().port`
// on the line after `app.listen(0)`, and so do many tests. So, only inside a listen that this file gave the
// host, the lookup of 127.0.0.1 answers at once. Every other lookup goes to Node's own dns.lookup.
let injecting = false;
type Lookup = (host: string, ...rest: unknown[]) => unknown;
const dnsModule = dns as unknown as { lookup: Lookup } & Record<symbol, unknown>;
if (!dnsModule[PATCHED]) {
  dnsModule[PATCHED] = true;
  const originalLookup = dnsModule.lookup;
  dnsModule.lookup = function lookup(this: unknown, host: string, ...rest: unknown[]) {
    const cb = rest[rest.length - 1];
    if (injecting && host === LOOPBACK && typeof cb === 'function') {
      const options = rest.length > 1 && rest[0] !== null && typeof rest[0] === 'object' ? (rest[0] as { all?: boolean }) : {};
      if (options.all) cb(null, [{ address: LOOPBACK, family: 4 }]);
      else cb(null, LOOPBACK, 4);
      return {};
    }
    return originalLookup.call(this, host, ...rest);
  };
}

const proto = net.Server.prototype as unknown as Record<symbol, unknown> & { listen: (...a: unknown[]) => unknown };
if (!proto[PATCHED]) {
  proto[PATCHED] = true;
  const original = proto.listen;
  proto.listen = function listen(this: Record<symbol, unknown>, ...args: unknown[]) {
    const next = this[ALL_ADDRESSES] ? args : withLoopbackHost(args);
    if (next === args) return original.apply(this, args);
    injecting = true;
    try { return original.apply(this, next); } finally { injecting = false; }
  };
}
