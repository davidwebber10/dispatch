import { beforeEach, describe, expect, test } from 'vitest';
import { decide, type GateDeps, type GateRequest } from './access-gate.js';
import type { CfAccessResult, CloudflareAccessConfig } from './cf-access.js';
import { cookieValue, COOKIE_NAME } from './access-token.js';

const TOKEN = 'tok-tok-tok';
const GATEWAY = '172.20.0.1';

let allowedHosts: string[];
let allowedOrigins: string[];
let ownerPeers: Set<string>;
let cloudflareAccess: CloudflareAccessConfig | null;
/** What the fake verifier saw: the config and the assertion of each call. */
let cfCalls: { config: CloudflareAccessConfig; jwt: string }[];
let cfAnswer: (jwt: string) => CfAccessResult;

function deps(): GateDeps {
  return {
    getToken: () => TOKEN,
    isGatewayPeer: (a) => a === GATEWAY,
    config: {
      allowedHosts: () => allowedHosts, allowedOrigins: () => allowedOrigins,
      addHost() {}, removeHost() {},
      cloudflareAccess: () => cloudflareAccess, setCloudflareAccess() {},
      tailscaleMode: () => 'direct', setTailscaleMode() {},
    },
    cfAccess: (config) => ({ verify: async (jwt) => { cfCalls.push({ config, jwt }); return cfAnswer(jwt); } }),
    tailscale: {
      self: async () => ({ userId: 1, login: 'me@example.com', names: ['mac.tail1.ts.net', 'mac'], ips: ['100.64.0.9'] }),
      isOwnerPeer: async (a) => ownerPeers.has(a ?? ''),
      serveStatus: async () => serveStatusNow,
    },
  };
}
/** The shape of the owner's Mac (and of the stand-in CLI's `https` state): 443 and 8443 to the daemon, 9000 to another app. */
const SERVE_STATUS = {
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true }, 9000: { HTTPS: true } },
  Web: {
    'mac.tail1.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3456' } } },
    'mac.tail1.ts.net:8443': { Handlers: { '/': { Proxy: 'http://localhost:3456' } } },
    'mac.tail1.ts.net:9000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:5173' } } },
  },
};
let serveStatusNow: unknown = SERVE_STATUS;
const req = (o: Partial<GateRequest>): GateRequest => ({
  remoteAddress: '127.0.0.1', host: 'localhost:3456', origin: undefined, secFetchSite: undefined,
  authorization: undefined, cookie: undefined, tailscaleUserLogin: undefined, tailscaleFunnel: undefined, proxied: false, forwardedFor: undefined,
  localPort: 3456, isApi: true, isUpgrade: false, ...o,
});
const ok = (r: Partial<GateRequest>) => decide(req(r), deps()).then((d) => d.ok);
const status = (r: Partial<GateRequest>) => decide(req(r), deps()).then((d) => (d.ok ? 200 : `${d.status}:${d.error}`));

beforeEach(() => {
  allowedHosts = []; allowedOrigins = []; ownerPeers = new Set(['100.64.0.2']); serveStatusNow = SERVE_STATUS;
  cloudflareAccess = null; cfCalls = [];
  cfAnswer = (jwt) => (jwt === 'good.jwt.sig' ? { ok: true, email: 'me@example.com' } : { ok: false, reason: 'signature' });
});

describe('local peer with a known host', () => {
  test.each([
    ['127.0.0.1', 'localhost:3456'], ['127.0.0.1', '127.0.0.1:3456'], ['::1', '[::1]:3456'],
    ['::ffff:127.0.0.1', 'localhost'], ['127.0.0.5', '127.0.0.5:3456'],
  ])('%s with Host %s passes', async (remoteAddress, host) => {
    expect(await ok({ remoteAddress, host })).toBe(true);
  });
  test('DNS rebinding: loopback peer with a foreign Host is refused', async () => {
    expect(await status({ host: 'evil.example:3456' })).toBe('401:auth_required');
    expect(await status({ host: undefined })).toBe('401:auth_required');
  });
  test('the .local name and a LAN address are not known hosts', async () => {
    expect(await status({ host: 'mac.local:3456' })).toBe('401:auth_required');
    expect(await status({ host: '192.168.1.9:3456' })).toBe('401:auth_required');
  });
});

describe('remote peers', () => {
  test('LAN peer is refused whatever the Host', async () => {
    expect(await status({ remoteAddress: '192.168.1.9', host: 'localhost:3456' })).toBe('401:auth_required');
    expect(await status({ remoteAddress: '192.168.1.9', host: '192.168.1.5:3456' })).toBe('401:auth_required');
  });
  test('bearer token and good cookie pass from the LAN', async () => {
    const lan = { remoteAddress: '192.168.1.9', host: '192.168.1.5:3456' };
    expect(await ok({ ...lan, authorization: `Bearer ${TOKEN}` })).toBe(true);
    expect(await ok({ ...lan, cookie: `${COOKIE_NAME}=${cookieValue(TOKEN)}` })).toBe(true);
  });
  test('wrong bearer, wrong cookie, the raw token as a cookie and a non-bearer scheme are refused', async () => {
    const lan = { remoteAddress: '192.168.1.9', host: '192.168.1.5:3456' };
    expect(await ok({ ...lan, authorization: 'Bearer nope' })).toBe(false);
    expect(await ok({ ...lan, authorization: `Basic ${TOKEN}` })).toBe(false);
    expect(await ok({ ...lan, cookie: `${COOKIE_NAME}=wrong` })).toBe(false);
    expect(await ok({ ...lan, cookie: `${COOKIE_NAME}=${TOKEN}` })).toBe(false);
  });
});

describe('WSL gateway peer', () => {
  test('passes with a loopback Host, refused with a foreign Host', async () => {
    expect(await ok({ remoteAddress: GATEWAY, host: 'localhost:3456' })).toBe(true);
    expect(await ok({ remoteAddress: GATEWAY, host: 'evil.example' })).toBe(false);
  });
  test('a private non-gateway peer with Host localhost is refused', async () => {
    expect(await ok({ remoteAddress: '172.20.0.7', host: 'localhost:3456' })).toBe(false);
  });
});

describe('tailscale serve (loopback peer, ts.net Host)', () => {
  const serve = { host: 'mac.tail1.ts.net', remoteAddress: '127.0.0.1' };
  test('the identity header alone does not pass any more (security review 3, B1)', async () => {
    expect(await ok({ ...serve, tailscaleUserLogin: 'me@example.com', origin: 'https://mac.tail1.ts.net' })).toBe(false);
  });
  test('no identity header: refused', async () => { expect(await ok(serve)).toBe(false); });
  test('identity header of someone else (shared tailnet): refused', async () => {
    expect(await ok({ ...serve, tailscaleUserLogin: 'stranger@other.com' })).toBe(false);
  });
  test('serve with X-Forwarded-For of an owner device passes; of any other address is refused (forged header behind Caddy)', async () => {
    const id = { ...serve, tailscaleUserLogin: 'me@example.com', proxied: true, forwardedProto: 'https' };
    expect(await ok({ ...id, forwardedFor: '100.64.0.2' })).toBe(true);
    expect(await ok({ ...id, forwardedFor: '203.0.113.9' })).toBe(false);
    expect(await ok({ ...id, forwardedFor: '100.64.0.3' })).toBe(false);
  });
  test('serve identity relayed with Forwarded, X-Real-IP or CF-Connecting-IP but no owner X-Forwarded-For is refused', async () => {
    const id = { ...serve, tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: undefined };
    expect(await ok(id)).toBe(false);
  });
  test('present-but-empty relay and funnel headers fail closed', async () => {
    // factsFrom turns a present empty header into proxied=true / forwardedFor=undefined / funnel=''
    const id = { ...serve, tailscaleUserLogin: 'me@example.com' };
    expect(await ok({ ...id, proxied: true, forwardedFor: undefined })).toBe(false);
    expect(await ok({ ...id, tailscaleFunnel: '' })).toBe(false);
  });
  test('Funnel request: refused even with an identity-looking header', async () => {
    expect(await ok({ ...serve, tailscaleUserLogin: 'me@example.com', tailscaleFunnel: '?1' })).toBe(false);
  });
});

describe('tailscale direct', () => {
  // The connection came in on this machine's tailnet address (security review 1, finding 2).
  const owner = { remoteAddress: '100.64.0.2', localAddress: '100.64.0.9' };
  test('owner device with a tailnet Host passes', async () => {
    for (const host of ['mac.tail1.ts.net:3456', 'mac:3456', '100.64.0.9:3456']) {
      expect(await ok({ ...owner, host })).toBe(true);
    }
  });
  test('another user, or any non-owner tailnet address, is refused', async () => {
    expect(await ok({ remoteAddress: '100.64.0.3', host: 'mac.tail1.ts.net:3456' })).toBe(false);
  });
  test('owner device with a foreign or LAN-style Host is refused', async () => {
    expect(await ok({ ...owner, host: 'evil.example:3456' })).toBe(false);
    expect(await ok({ ...owner, host: '192.168.1.5:3456' })).toBe(false);
  });
});

describe('allow-host', () => {
  test('passes from loopback; does not help a LAN peer; removal stops it', async () => {
    allowedHosts = ['proxy.example.com'];
    expect(await ok({ host: 'proxy.example.com' })).toBe(true);
    expect(await ok({ remoteAddress: '192.168.1.9', host: 'proxy.example.com' })).toBe(false);
    allowedHosts = [];
    expect(await ok({ host: 'proxy.example.com' })).toBe(false);
  });
});

describe('Origin check', () => {
  test('no Origin passes (curl, hooks, navigations)', async () => { expect(await ok({})).toBe(true); });
  test.each(['GET', 'POST', 'upgrade'])('foreign Origin is refused (%s)', async (kind) => {
    expect(await status({ origin: 'http://evil.example', isUpgrade: kind === 'upgrade', secFetchSite: 'cross-site' }))
      .toBe('403:origin_refused');
    expect(await status({ origin: 'http://evil.example', isUpgrade: kind === 'upgrade' })).toBe('403:origin_refused');
  });
  test('Origin: null is refused', async () => { expect(await status({ origin: 'null' })).toBe('403:origin_refused'); });
  test('same origin passes', async () => {
    expect(await ok({ origin: 'http://localhost:3456', secFetchSite: 'same-origin' })).toBe(true);
  });
  test('same name, different port is not the same origin', async () => {
    expect(await ok({ origin: 'http://localhost:3999', secFetchSite: 'same-site' })).toBe(false);
  });
  test('Vite dev server: loopback origin on another port passes only as same-origin or unmarked', async () => {
    const vite = { origin: 'http://localhost:5173' };
    expect(await ok({ ...vite, secFetchSite: 'same-origin' })).toBe(true);
    expect(await ok({ ...vite })).toBe(true);
    expect(await ok({ ...vite, secFetchSite: 'same-site' })).toBe(false);
    expect(await ok({ ...vite, secFetchSite: 'cross-site' })).toBe(false);
  });
  test('cross-site /api request with no Origin (img, no-cors GET) is refused; page navigation is not', async () => {
    expect(await status({ secFetchSite: 'cross-site', isApi: true })).toBe('403:origin_refused');
    expect(await ok({ secFetchSite: 'cross-site', isApi: false })).toBe(true);
    expect(await ok({ secFetchSite: 'none', isApi: true })).toBe(true);
  });
  test('a signed-in browser that visits an evil page is still refused (SEC-03)', async () => {
    const cookie = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ remoteAddress: '192.168.1.9', host: '192.168.1.5:3456', cookie, origin: 'http://evil.example' }))
      .toBe('403:origin_refused');
  });
  test('an origin listed in access.json passes', async () => {
    allowedOrigins = ['https://good.example'];
    expect(await ok({ origin: 'https://good.example', secFetchSite: 'cross-site' })).toBe(true);
  });
  test('a LAN origin matching the Host passes with a credential', async () => {
    expect(await ok({
      remoteAddress: '192.168.1.9', host: '192.168.1.5:3456', origin: 'http://192.168.1.5:3456',
      secFetchSite: 'same-origin', authorization: `Bearer ${TOKEN}`,
    })).toBe(true);
  });
});

describe('relayed requests', () => {
  test('a relayed request with Host rewritten to localhost is refused (ngrok, cloudflared, nginx)', async () => {
    for (const proxied of [true]) expect(await ok({ host: 'localhost:3456', proxied })).toBe(false);
  });
  test('a relayed request still passes for an allow-host name and for tailscale serve', async () => {
    allowedHosts = ['proxy.example.com'];
    expect(await ok({ host: 'proxy.example.com', proxied: true })).toBe(true);
    expect(await ok({ host: 'mac.tail1.ts.net', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https', tailscaleUserLogin: 'me@example.com' })).toBe(true);
  });
  test('a credential still passes when relayed', async () => {
    expect(await ok({ host: 'localhost:3456', proxied: true, authorization: `Bearer ${TOKEN}` })).toBe(true);
  });
});


// W1-B: the sign-in failure map. It is bounded by eviction; the old code cleared it, which freed every blocked caller.
describe('sign-in failure limiter', () => {
  let t: number;
  const make = async (cap?: number) => {
    const { createLoginLimiter } = await import('./access-gate.js');
    return createLoginLimiter(() => t, cap);
  };
  beforeEach(() => { t = 1_000_000; });

  test('ten failures in a minute block the caller; the block ends when the window does', async () => {
    const lim = await make();
    for (let i = 0; i < 9; i++) lim.fail('a');
    expect(lim.blocked('a')).toBe(false);
    lim.fail('a');
    expect(lim.blocked('a')).toBe(true);
    t += 59_999;
    expect(lim.blocked('a')).toBe(true);
    t += 1;
    expect(lim.blocked('a')).toBe(false);
    expect(lim.size()).toBe(0);
  });

  test('a good sign-in clears the caller', async () => {
    const lim = await make();
    lim.fail('a'); lim.fail('a');
    lim.clear('a');
    expect(lim.size()).toBe(0);
  });

  test('a blocked caller stays blocked after 1,001 other callers fail', async () => {
    const lim = await make();
    for (let i = 0; i < 10; i++) lim.fail('victim-of-nothing');
    expect(lim.blocked('victim-of-nothing')).toBe(true);
    for (let i = 0; i < 1001; i++) { t += 1; lim.fail(`flood-${i}`); }
    expect(lim.blocked('victim-of-nothing')).toBe(true);
  });

  test('the map never holds more than 1,000 entries', async () => {
    const lim = await make();
    let max = 0;
    for (let i = 0; i < 5000; i++) { t += 1; lim.fail(`flood-${i}`); max = Math.max(max, lim.size()); }
    expect(max).toBe(1000);
    expect(lim.size()).toBe(1000);
  });

  test('eviction order: expired entries first, then the oldest unblocked, then the oldest blocked', async () => {
    const lim = await make(4);
    for (let i = 0; i < 10; i++) lim.fail('blocked-old');
    t += 10; lim.fail('open-old');
    t += 10; for (let i = 0; i < 10; i++) lim.fail('blocked-new');
    t += 10; lim.fail('open-new');
    expect(lim.size()).toBe(4);
    // Full. A new caller evicts the oldest unblocked entry only.
    t += 10; lim.fail('x1');
    expect(lim.size()).toBe(4);
    expect(lim.blocked('blocked-old')).toBe(true);
    expect(lim.blocked('blocked-new')).toBe(true);
    expect(lim.has('open-old')).toBe(false);
    expect(lim.has('open-new')).toBe(true);
    // Make every entry blocked: the next new caller evicts the oldest blocked entry.
    for (let i = 0; i < 9; i++) { lim.fail('open-new'); lim.fail('x1'); }
    t += 10; lim.fail('x2');
    expect(lim.size()).toBe(4);
    expect(lim.has('blocked-old')).toBe(false);
    expect(lim.blocked('blocked-new')).toBe(true);
    expect(lim.blocked('open-new')).toBe(true);
    // An expired entry goes before a live unblocked one.
    t += 60_000;
    lim.fail('y1'); lim.fail('y2');
    expect(lim.has('blocked-new')).toBe(false);
    expect(lim.has('x2')).toBe(false);
    expect(lim.size()).toBe(2);
  });

  test('a caller that is already in the map never causes an eviction', async () => {
    const lim = await make(2);
    lim.fail('a'); lim.fail('b');
    lim.fail('a'); lim.fail('a');
    expect(lim.has('a') && lim.has('b')).toBe(true);
    expect(lim.size()).toBe(2);
  });
});

// W1-C: with `cloudflareAccess` in access.json, an allow-listed host is "this machine" only when
// the request carries an assertion that Cloudflare signed for the owner's team and application.
describe('Cloudflare Access check on an allow-listed host', () => {
  const CF = { teamDomain: 'acme.cloudflareaccess.com', aud: 'a'.repeat(64) };
  // What cloudflared sends: a loopback peer, the public Host, and relay headers.
  const tunnel = { host: 'dispatch.example.com', proxied: true, forwardedFor: '203.0.113.9' };
  beforeEach(() => { allowedHosts = ['dispatch.example.com']; });

  test('with no cloudflareAccess config an allow-listed host is trusted as before', async () => {
    expect(await status(tunnel)).toBe(200);
    expect(await status({ ...tunnel, cfAccessJwt: 'anything' })).toBe(200);
    expect(await status({ host: 'dispatch.example.com' })).toBe(200);
    // The verifier is never asked.
    expect(cfCalls).toEqual([]);
  });

  test('with the config set, an allow-listed host with no assertion gets the sign-in page', async () => {
    cloudflareAccess = CF;
    // 401 auth_required is what the middleware turns into the sign-in page. Never a hard 403.
    expect(await status(tunnel)).toBe('401:auth_required');
    expect(await status({ ...tunnel, cfAccessJwt: '' })).toBe('401:auth_required');
    expect(await status({ ...tunnel, isUpgrade: true })).toBe('401:auth_required');
    expect(cfCalls).toEqual([]);
  });

  test('with the config set, an invalid assertion gets the sign-in page, for every failure reason', async () => {
    cloudflareAccess = CF;
    for (const reason of ['malformed', 'alg', 'kid', 'signature', 'aud', 'iss', 'expired', 'not-yet-valid', 'jwks-unavailable'] as const) {
      cfAnswer = () => ({ ok: false, reason });
      expect(await status({ ...tunnel, cfAccessJwt: 'bad.jwt.sig' })).toBe('401:auth_required');
    }
  });

  test('with the config set and a valid assertion, the host is trusted', async () => {
    cloudflareAccess = CF;
    expect(await status({ ...tunnel, cfAccessJwt: 'good.jwt.sig' })).toBe(200);
    expect(cfCalls).toEqual([{ config: CF, jwt: 'good.jwt.sig' }]);
    // The WebSocket upgrade carries the same header and gets the same answer.
    expect(await status({ ...tunnel, cfAccessJwt: 'good.jwt.sig', isUpgrade: true })).toBe(200);
  });

  test('a loopback host is not affected by the config', async () => {
    cloudflareAccess = CF;
    expect(await status({ host: 'localhost:3456' })).toBe(200);
    expect(await status({ host: '127.0.0.1:3456' })).toBe(200);
    expect(cfCalls).toEqual([]);
  });

  test('with the config set, a cookie or the token still signs in on the allow-listed host', async () => {
    cloudflareAccess = CF;
    expect(await status({ ...tunnel, authorization: `Bearer ${TOKEN}` })).toBe(200);
    expect(await status({ ...tunnel, cookie: `${COOKIE_NAME}=${cookieValue(TOKEN)}` })).toBe(200);
    expect(cfCalls).toEqual([]);
  });

  test('a valid assertion does not vouch for a host that is not allow-listed, or for a remote peer', async () => {
    cloudflareAccess = CF;
    expect(await status({ ...tunnel, host: 'other.example.com', cfAccessJwt: 'good.jwt.sig' })).toBe('401:auth_required');
    expect(await status({ ...tunnel, remoteAddress: '192.168.1.9', cfAccessJwt: 'good.jwt.sig' })).toBe('401:auth_required');
  });

  test('a saved config that is not valid fails closed: the host is never vouched for', async () => {
    cloudflareAccess = { teamDomain: '', aud: '' };
    expect(await status({ ...tunnel, cfAccessJwt: 'good.jwt.sig' })).toBe('401:auth_required');
    expect(cfCalls).toEqual([]);
  });

  test('a Tailscale name that is also allow-listed still passes by its own identity', async () => {
    cloudflareAccess = CF;
    allowedHosts = ['mac.tail1.ts.net'];
    expect(await status({ host: 'mac.tail1.ts.net', tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https' })).toBe(200);
  });

  test('a verifier that throws counts as not vouched', async () => {
    cloudflareAccess = CF;
    cfAnswer = () => { throw new Error('boom'); };
    expect(await status({ ...tunnel, cfAccessJwt: 'good.jwt.sig' })).toBe('401:auth_required');
  });
});

describe('security review 1: the direct rule needs the tailnet local address (finding 2)', () => {
  const owner = { remoteAddress: '100.64.0.2', host: 'mac:3456' };
  test('an owner source address that came in on a LAN address is refused', async () => {
    expect(await status({ ...owner, localAddress: '192.168.1.5' })).toBe('401:auth_required');
    expect(await status({ ...owner, localAddress: undefined })).toBe('401:auth_required');
  });
  test('the v4-mapped form of the local address counts', async () => {
    expect(await ok({ ...owner, localAddress: '::ffff:100.64.0.9' })).toBe(true);
  });
  test('the direct rule reads its own reader: with that one closed, only the serve rule is left', async () => {
    const d = { ...deps(), tailscaleDirect: { self: async () => null, isOwnerPeer: async () => false } };
    expect((await decide(req({ ...owner, localAddress: '100.64.0.9' }), d)).ok).toBe(false);
    const serve = req({ host: 'mac.tail1.ts.net', tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https' });
    expect(await decide(serve, d)).toEqual({ ok: true, via: 'local', tailscalePath: 'serve' });
  });
  test('the decision names the Tailscale rule that admitted it', async () => {
    expect(await decide(req({ ...owner, localAddress: '100.64.0.9' }), deps())).toEqual({ ok: true, via: 'tailscale', tailscalePath: 'direct' });
    expect(await decide(req({}), deps())).toEqual({ ok: true, via: 'local' });
  });
});

describe('security review 1: the serve rule with no login (finding 6)', () => {
  test('me.login null (no User map): a serve request with any login is refused', async () => {
    const d = deps();
    d.tailscale = { ...d.tailscale, self: async () => ({ userId: 1, login: null, names: ['mac.tail1.ts.net', 'mac'], ips: ['100.64.0.9'] }) };
    expect((await decide(req({ host: 'mac.tail1.ts.net', tailscaleUserLogin: 'me@example.com' }), d)).ok).toBe(false);
  });
  test('a v4-mapped X-Forwarded-For is a tailnet address too', async () => {
    ownerPeers.add('::ffff:100.64.0.2');
    expect(await ok({ host: 'mac.tail1.ts.net', tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '::ffff:100.64.0.2', forwardedProto: 'https' })).toBe(true);
  });
});

describe('security review 1: the Origin scheme (finding 3)', () => {
  const serve = { host: 'mac.tail1.ts.net', tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https' };
  test('a page on the https serve origin passes', async () => {
    expect(await status({ ...serve, origin: 'https://mac.tail1.ts.net' })).toBe(200);
  });
  test('the same on :8443', async () => {
    expect(await status({ ...serve, host: 'mac.tail1.ts.net:8443', origin: 'https://mac.tail1.ts.net:8443' })).toBe(200);
  });
  test('ATTACK: an http page of the same name (port 80) is refused for the https site', async () => {
    expect(await status({ ...serve, origin: 'http://mac.tail1.ts.net' })).toBe('403:origin_refused');
    expect(await status({ ...serve, origin: 'http://mac.tail1.ts.net:443' })).toBe('403:origin_refused');
  });
  test('a direct plain-http page passes: tailnet name, LAN address, localhost', async () => {
    expect(await status({ remoteAddress: '100.64.0.2', localAddress: '100.64.0.9', host: 'mac.tail1.ts.net:3456', origin: 'http://mac.tail1.ts.net:3456' })).toBe(200);
    expect(await status({ remoteAddress: '192.168.1.9', host: '192.168.1.5:3456', origin: 'http://192.168.1.5:3456', cookie: `${COOKIE_NAME}=${cookieValue(TOKEN)}` })).toBe(200);
    expect(await status({ host: 'localhost:3456', origin: 'http://localhost:3456' })).toBe(200);
  });
  test('a direct plain-http connection refuses an https Origin of the same host and port', async () => {
    expect(await status({ remoteAddress: '100.64.0.2', localAddress: '100.64.0.9', host: 'mac.tail1.ts.net:3456', origin: 'https://mac.tail1.ts.net:3456' })).toBe('403:origin_refused');
  });
  test('a direct TLS connection takes an https Origin', async () => {
    expect(await status({ remoteAddress: '192.168.1.9', host: '192.168.1.5:3456', origin: 'https://192.168.1.5:3456', encrypted: true, cookie: `${COOKIE_NAME}=${cookieValue(TOKEN)}` })).toBe(200);
  });
  test('the Cloudflare tunnel passes (https Origin, Host with no port, X-Forwarded-Proto https from loopback)', async () => {
    allowedHosts = ['public.example.com'];
    expect(await status({ host: 'public.example.com', proxied: true, forwardedProto: 'https', origin: 'https://public.example.com' })).toBe(200);
    expect(await status({ host: 'public.example.com', proxied: true, forwardedProto: 'https', origin: 'http://public.example.com' })).toBe('403:origin_refused');
  });
  test('a local proxy that sends no X-Forwarded-Proto keeps the port rule (scheme unknown)', async () => {
    allowedHosts = ['proxy.example.com'];
    expect(await status({ host: 'proxy.example.com', proxied: true, origin: 'https://proxy.example.com' })).toBe(200);
  });
  test('a TLS proxy on another machine (X-Forwarded-Proto https from a remote peer) passes (review 2, finding 1)', async () => {
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ remoteAddress: '192.168.1.9', host: 'dispatch.example.com', origin: 'https://dispatch.example.com', proxied: true, forwardedProto: 'https', cookie: paired })).toBe(200);
    // ...and the http-Origin attack against that https request is still refused.
    expect(await status({ remoteAddress: '192.168.1.9', host: 'dispatch.example.com', origin: 'http://dispatch.example.com', proxied: true, forwardedProto: 'https', cookie: paired })).toBe('403:origin_refused');
  });
  test('the WSL2 gateway (tailscale.exe serve or cloudflared.exe on Windows) with X-Forwarded-Proto https passes (review 2, finding 1)', async () => {
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ remoteAddress: GATEWAY, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net', proxied: true, forwardedProto: 'https', cookie: paired })).toBe(200);
    expect(await status({ remoteAddress: GATEWAY, host: 'mac.tail1.ts.net', origin: 'http://mac.tail1.ts.net', proxied: true, forwardedProto: 'https', cookie: paired })).toBe('403:origin_refused');
  });
  test('a gateway or a relayed request with no X-Forwarded-Proto keeps the port rule (scheme unknown)', async () => {
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ remoteAddress: GATEWAY, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net', cookie: paired })).toBe(200);
    expect(await status({ remoteAddress: '192.168.1.9', host: 'dispatch.example.com', origin: 'https://dispatch.example.com', proxied: true, cookie: paired })).toBe(200);
  });
  test('a direct remote peer with no relay header and no X-Forwarded-Proto is plain http', async () => {
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ remoteAddress: '192.168.1.9', host: '192.168.1.5:3456', origin: 'https://192.168.1.5:3456', cookie: paired })).toBe('403:origin_refused');
  });
  test('the loopback serve case: X-Forwarded-Proto https, Origin https://name, Host name', async () => {
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    expect(await status({ host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https', cookie: paired })).toBe(200);
  });
  test('the Vite dev server origin still passes', async () => {
    expect(await status({ host: 'localhost:3456', origin: 'http://localhost:5173', secFetchSite: 'same-origin' })).toBe(200);
  });
});

describe('security review 3, B1: the serve rule admits only what tailscale serve sends', () => {
  const real = { tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https' };
  const directMode = (): GateDeps => deps(); // the test config's mode reads `direct`; the gate gets both readers
  test('a real serve request on 443 and on 8443 is admitted, as HTTP and as a WebSocket upgrade', async () => {
    expect(await status({ ...real, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe(200);
    expect(await status({ ...real, host: 'mac.tail1.ts.net:8443', origin: 'https://mac.tail1.ts.net:8443' })).toBe(200);
    expect(await status({ ...real, host: 'mac.tail1.ts.net:443', origin: 'https://mac.tail1.ts.net' })).toBe(200);
    expect(await status({ ...real, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net', isUpgrade: true })).toBe(200);
    expect(await status({ ...real, host: 'mac.tail1.ts.net:8443', origin: 'https://mac.tail1.ts.net:8443', isUpgrade: true })).toBe(200);
  });
  test('scenario 1 (DNS rebinding of the own name): Host with the daemon port, no X-Forwarded-For, http Origin: refused in serve and in direct', async () => {
    const probe = { tailscaleUserLogin: 'me@example.com', host: 'mac.tail1.ts.net:3456', origin: 'http://mac.tail1.ts.net:3456' };
    expect(await status(probe)).toBe('401:auth_required');
    expect(await status({ ...probe, host: 'mac:3456', origin: 'http://mac:3456' })).toBe('401:auth_required');
    // `direct` (the test deps carry the mode `direct`): a loopback peer is not a tailnet peer, so no other branch admits it.
    expect((await decide(req({ ...probe, localAddress: '127.0.0.1' }), directMode())).ok).toBe(false);
    // ...also with the headers that a same-origin page can set itself, except a real serve Host.
    expect(await status({ ...probe, forwardedProto: 'https', proxied: true, forwardedFor: '100.64.0.2' })).toBe('401:auth_required');
  });
  test('scenario 2 (a plain-http serve listener): no X-Forwarded-Proto https is refused', async () => {
    expect(await status({ ...real, forwardedProto: undefined, host: 'mac.tail1.ts.net', origin: 'http://mac.tail1.ts.net' })).toBe('401:auth_required');
    expect(await status({ ...real, forwardedProto: 'http', host: 'mac.tail1.ts.net', origin: 'http://mac.tail1.ts.net' })).toBe('401:auth_required');
  });
  test('the short host name is refused', async () => {
    expect(await status({ ...real, host: 'mac', origin: 'https://mac' })).toBe('401:auth_required');
  });
  test('the Host of a serve origin that proxies to ANOTHER local port is refused', async () => {
    expect(await status({ ...real, host: 'mac.tail1.ts.net:9000', origin: 'https://mac.tail1.ts.net:9000' })).toBe('401:auth_required');
  });
  test('no X-Forwarded-For (the old !proxied branch) is refused', async () => {
    expect(await status({ ...real, proxied: false, forwardedFor: undefined, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
  });
  test('fails closed with no serve config, and with no daemon port', async () => {
    serveStatusNow = null;
    expect(await status({ ...real, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
    serveStatusNow = SERVE_STATUS;
    expect(await status({ ...real, localPort: undefined, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
  });
});

describe('security review 3, A2: the residual of a proxy with no X-Forwarded-Proto', () => {
  test('RESIDUAL: a relayed request with no X-Forwarded-Proto keeps the port rule, so an http Origin of the same host passes', async () => {
    // Documented in docs/network-access.md ("Make your proxy send X-Forwarded-Proto."). With the header, the attack is refused.
    const paired = `${COOKIE_NAME}=${cookieValue(TOKEN)}`;
    const relayed = { remoteAddress: '192.168.1.9', host: 'dispatch.example.com', proxied: true, cookie: paired };
    expect(await status({ ...relayed, origin: 'http://dispatch.example.com' })).toBe(200);
    expect(await status({ ...relayed, origin: 'http://dispatch.example.com', forwardedProto: 'https' })).toBe('403:origin_refused');
  });
});

describe('security review 4, A-1: a serve origin that a browser can reach on the daemon port never counts', () => {
  const real = { tailscaleUserLogin: 'me@example.com', proxied: true, forwardedFor: '100.64.0.2', forwardedProto: 'https' };
  const layout = (servePort: number, daemonPort: number) => ({
    TCP: { [servePort]: { HTTPS: true } },
    Web: { [`mac.tail1.ts.net:${servePort}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${daemonPort}` } } } },
  });
  test('(a) serve https on the daemon port (3456 to 3456): refused', async () => {
    serveStatusNow = layout(3456, 3456);
    expect(await status({ ...real, localPort: 3456, host: 'mac.tail1.ts.net:3456', origin: 'https://mac.tail1.ts.net:3456' })).toBe('401:auth_required');
  });
  test('(b) daemon on port 80, serve on 443: refused', async () => {
    serveStatusNow = layout(443, 80);
    expect(await status({ ...real, localPort: 80, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
  });
  test('(c) daemon on port 443 in plain http, serve on 443: refused (also with :443 in Host)', async () => {
    serveStatusNow = layout(443, 443);
    expect(await status({ ...real, localPort: 443, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
    expect(await status({ ...real, localPort: 443, host: 'mac.tail1.ts.net:443', origin: 'https://mac.tail1.ts.net' })).toBe('401:auth_required');
  });
  test('the normal layout (daemon 3456, serve 443 and 8443) is still admitted', async () => {
    expect(await status({ ...real, host: 'mac.tail1.ts.net', origin: 'https://mac.tail1.ts.net' })).toBe(200);
    expect(await status({ ...real, host: 'mac.tail1.ts.net:8443', origin: 'https://mac.tail1.ts.net:8443' })).toBe(200);
  });
});
