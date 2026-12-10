import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { proxiesToPort, serveClashesWithDaemon, serveOriginsFor, tcpForwardsTo } from '../../src/auth/tailscale-serve.js';
import { createTailscaleAccess } from '../../src/auth/tailscale-access.js';

// `tailscale serve status --json` captured on a Mac (4.22.3 era), machine and tailnet names replaced.
const here = path.dirname(fileURLToPath(import.meta.url));
const REAL = JSON.parse(fs.readFileSync(path.join(here, '../fixtures/tailscale-serve-status.json'), 'utf-8'));

describe('serveOriginsFor', () => {
  test('the captured config: the two https origins that proxy to the daemon port, 443 first', () => {
    expect(serveOriginsFor(REAL, 3456)).toEqual([
      { origin: 'https://mini.tail1a2b.ts.net', funnel: false },
      { origin: 'https://mini.tail1a2b.ts.net:8443', funnel: false },
    ]);
  });
  test('another daemon port matches only its own handler; the plain-http port 80 handler never counts', () => {
    expect(serveOriginsFor(REAL, 4180)).toEqual([{ origin: 'https://mini.tail1a2b.ts.net:8445', funnel: false }]);
    expect(serveOriginsFor(REAL, 5173)).toEqual([]); // port 80, HTTP not HTTPS
    expect(serveOriginsFor(REAL, 3987)).toEqual([]);
  });
  test('Funnel marks the origin', () => {
    const cfg = { ...REAL, AllowFunnel: { 'mini.tail1a2b.ts.net:8443': true } };
    expect(serveOriginsFor(cfg, 3456)).toEqual([
      { origin: 'https://mini.tail1a2b.ts.net', funnel: false },
      { origin: 'https://mini.tail1a2b.ts.net:8443', funnel: true },
    ]);
  });
  test('only the "/" mount counts; a handler on a sub-path, a file or a text does not', () => {
    const cfg = {
      TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 9443: { HTTPS: true } },
      Web: {
        'mini.tail1a2b.ts.net:443': { Handlers: { '/dispatch': { Proxy: 'http://127.0.0.1:3456' } } },
        'mini.tail1a2b.ts.net:8443': { Handlers: { '/': { Path: '/Users/x/site' } } },
        'mini.tail1a2b.ts.net:9443': { Handlers: { '/': { Text: 'hello' } } },
      },
    };
    expect(serveOriginsFor(cfg, 3456)).toEqual([]);
  });
  test('a web entry without HTTPS on its TCP port is not offered', () => {
    expect(serveOriginsFor({ TCP: {}, Web: { 'mini.tail1a2b.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } } } }, 3456)).toEqual([]);
  });
  test('a foreground serve session counts as well', () => {
    const cfg = { Foreground: { abc: { TCP: { 8443: { HTTPS: true } }, Web: { 'mini.tail1a2b.ts.net:8443': { Handlers: { '/': { Proxy: 'localhost:3456' } } } } } } };
    expect(serveOriginsFor(cfg, 3456)).toEqual([{ origin: 'https://mini.tail1a2b.ts.net:8443', funnel: false }]);
  });
  test('junk gives no origin and never throws', () => {
    for (const v of [null, undefined, 'x', 3, [], {}, { Web: 'x' }, { Web: { 'no-port': {} } }, { TCP: { 443: { HTTPS: true } }, Web: { 'a b:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } } } }]) {
      expect(serveOriginsFor(v, 3456)).toEqual([]);
    }
    expect(serveOriginsFor(REAL, 0)).toEqual([]);
  });
});

describe('proxiesToPort', () => {
  test.each([
    ['http://127.0.0.1:3456', true], ['http://localhost:3456', true], ['http://[::1]:3456', true], ['3456', true], ['127.0.0.1:3456', true],
    ['http://127.0.0.1:3456/', true], ['http://127.0.0.1:3456/sub', false], ['https+insecure://127.0.0.1:3456', false],
    ['https://127.0.0.1:3456', false], ['http://192.168.1.5:3456', false], ['http://127.0.0.1:34560', false], ['', false],
  ])('%s -> %s', (proxy, want) => expect(proxiesToPort(proxy, 3456)).toBe(want));
});

describe('TailscaleAccess.serveStatus', () => {
  test('runs `serve status --json`, parses it, and caches it for a minute', async () => {
    let t = 0;
    const calls: string[][] = [];
    const ts = createTailscaleAccess({ now: () => t, exec: async (_bin, args) => { calls.push(args); return JSON.stringify(REAL); } });
    expect(serveOriginsFor(await ts.serveStatus!(), 3456)).toHaveLength(2);
    await ts.serveStatus!();
    expect(calls).toEqual([['serve', 'status', '--json']]);
    t += 61_000;
    await ts.serveStatus!();
    expect(calls).toHaveLength(2);
  });
  test('null when the CLI fails or prints no JSON', async () => {
    expect(await createTailscaleAccess({ exec: async () => { throw new Error('ENOENT'); } }).serveStatus!()).toBeNull();
    expect(await createTailscaleAccess({ exec: async () => 'No serve config' }).serveStatus!()).toBeNull();
  });
});

describe('security review 1 notes', () => {
  const NAMES = ['mini.tail1a2b.ts.net', 'mini'];
  test("a Web key for a host that is not one of this machine's names is left out", () => {
    const cfg = { TCP: { 443: { HTTPS: true } }, Web: { 'other.tail1a2b.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } } } };
    expect(serveOriginsFor(cfg, 3456, NAMES)).toEqual([]);
    expect(serveOriginsFor(REAL, 3456, NAMES)).toHaveLength(2);
  });
  test('a host that does not survive the URL round trip is left out', () => {
    for (const host of ['mini.tail1a2b.ts.net/x', 'user@mini.tail1a2b.ts.net', 'MINI..ts.net#a', 'mini.tail1a2b.ts.net?q']) {
      const cfg = { TCP: { 443: { HTTPS: true } }, Web: { [`${host}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } } } };
      expect(serveOriginsFor(cfg, 3456), host).toEqual([]);
    }
  });
  test('AllowFunnel counts across blocks: a Funnel set in a foreground block marks the background origin', () => {
    const cfg = { ...REAL, Foreground: { s1: { AllowFunnel: { 'mini.tail1a2b.ts.net:443': true } } } };
    expect(serveOriginsFor(cfg, 3456)[0]).toEqual({ origin: 'https://mini.tail1a2b.ts.net', funnel: true });
  });
  test('a raw TCP forward to the daemon port is reported; others are not', () => {
    const cfg = { TCP: { 5000: { TCPForward: '127.0.0.1:3456' }, 5001: { TCPForward: '127.0.0.1:8080' }, 443: { HTTPS: true } }, Foreground: { s: { TCP: { 5002: { TCPForward: 'localhost:3456' } } } } };
    expect(tcpForwardsTo(cfg, 3456)).toEqual([5000, 5002]);
    expect(tcpForwardsTo(REAL, 3456)).toEqual([]);
    expect(tcpForwardsTo(null, 3456)).toEqual([]);
  });
});

describe('security review 4, A-1: serveClashesWithDaemon', () => {
  test('the same port, or 443 with a daemon on 80 or 443', () => {
    expect(serveClashesWithDaemon(3456, 3456)).toBe(true);
    expect(serveClashesWithDaemon(443, 80)).toBe(true);
    expect(serveClashesWithDaemon(443, 443)).toBe(true);
    expect(serveClashesWithDaemon(443, 3456)).toBe(false);
    expect(serveClashesWithDaemon(8443, 3456)).toBe(false);
  });
  test('serveOriginsFor marks the clash and keeps the normal layout unmarked', () => {
    const st = { TCP: { 443: { HTTPS: true }, 3456: { HTTPS: true } }, Web: {
      'mac.t.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } },
      'mac.t.ts.net:3456': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } },
    } };
    expect(serveOriginsFor(st, 3456)).toEqual([
      { origin: 'https://mac.t.ts.net', funnel: false },
      { origin: 'https://mac.t.ts.net:3456', funnel: false, clash: true, port: 3456 },
    ]);
  });
});
