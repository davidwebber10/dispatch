import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { defaultCallbackPort, discoverAuthServer, discoverProtectedResource, runDirectSignIn, type DirectSignInInput } from '../../src/integrations/oauth-sign-in.js';
import { readSignIn, serverUrlHash } from '../../src/integrations/remote-auth.js';

const SCOPES = 'https://example.test/auth/read https://example.test/auth/file';

/** A fake OAuth world on loopback: protected-resource metadata, authorization server metadata, a token endpoint. */
interface Fake {
  base: string;
  seen: string[];
  tokenRequests: { body: URLSearchParams; authorization?: string }[];
  prm: 'path' | 'root' | 'none';
  issuer?: string;
  authMethods?: string[];
  pkce?: string[];
  tokenStatus: number;
  tokenBody: Record<string, unknown>;
  /** A plain GET of the MCP URL answers 200 (else 405). */
  getOk?: boolean;
  issSupported?: boolean;
  resource?: string;
  /** The token endpoint sends its headers and never its body. */
  tokenStall?: boolean;
  /** The protected-resource metadata: a redirect, a 429, a body that never ends, or no resource. */
  prmMode?: 'redirect' | '429' | 'stall' | 'no-resource';
  close: () => Promise<void>;
}

async function fakeServer(): Promise<Fake> {
  const fake = { seen: [], tokenRequests: [], prm: 'path', tokenStatus: 200, tokenBody: { access_token: 'AT-1', token_type: 'Bearer', expires_in: 3599, refresh_token: 'RT-1', scope: SCOPES } } as unknown as Fake;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    fake.seen.push(url.pathname);
    const json = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (url.pathname === '/mcp/v1' && req.method === 'GET') return json(fake.getOk ? 200 : 405, {});
    const prm = { resource: fake.resource ?? `${fake.base}/mcp/v1`, authorization_servers: [`${fake.base}/`], scopes_supported: ['https://example.test/auth/all', 'https://example.test/auth/read'] };
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource') && fake.prmMode) {
      if (fake.prmMode === 'redirect') { res.writeHead(302, { location: '/login' }).end(); return; }
      if (fake.prmMode === '429') return json(429, {});
      if (fake.prmMode === 'stall') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"authorization_servers":'); return; }
      const { resource: _r, ...rest } = prm; void _r;
      return json(200, rest);
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') return fake.prm === 'path' ? json(200, prm) : json(404, {});
    if (url.pathname === '/.well-known/oauth-protected-resource') return fake.prm === 'root' ? json(200, prm) : json(404, {});
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: fake.issuer ?? fake.base,
        authorization_endpoint: `${fake.base}/authorize`,
        token_endpoint: `${fake.base}/token`,
        ...(fake.authMethods ? { token_endpoint_auth_methods_supported: fake.authMethods } : {}),
        code_challenge_methods_supported: fake.pkce ?? ['S256'],
        ...(fake.issSupported ? { authorization_response_iss_parameter_supported: true } : {}),
      });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        fake.tokenRequests.push({ body: new URLSearchParams(raw), ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) });
        if (fake.tokenStall) { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"access_token":'); return; }
        json(fake.tokenStatus, fake.tokenBody);
      });
      return;
    }
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  fake.base = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  fake.close = () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  return fake;
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A browser that signs in at once: it follows the redirect URI back with a code and the state. */
function browser(opened: string[], answer: (state: string) => string = (state) => `code=CODE-1&state=${state}`) {
  return async (url: string) => {
    opened.push(url);
    const u = new URL(url);
    const redirect = u.searchParams.get('redirect_uri')!.replace(/\/\/[^:/]+:/, '//127.0.0.1:');
    await fetch(`${redirect}?${answer(u.searchParams.get('state')!)}`).then((r) => r.text());
    return true;
  };
}

describe('the daemon\'s own OAuth sign-in (a row with a client id)', () => {
  let fake: Fake;
  let dir: string;
  let tokenFile: string;
  let port: number;
  let opened: string[];
  const input = (over: Partial<DirectSignInInput> = {}): DirectSignInInput => ({
    serverUrl: `${fake.base}/mcp/v1`, clientId: 'client-1', clientSecret: 'shh-secret', scopes: SCOPES,
    callbackPort: port, tokenFile, timeoutMs: 5_000, openBrowser: browser(opened), host: 'localhost', ...over,
  });

  beforeEach(async () => {
    fake = await fakeServer();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oauth-sign-in-'));
    tokenFile = path.join(dir, 'auth', 'abc_tokens.json');
    port = await freePort();
    opened = [];
  });
  afterEach(async () => { await fake.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('reads the path-form metadata first, signs in with PKCE, and saves a token mcp-remote and Dispatch accept', async () => {
    const r = await runDirectSignIn(input());
    expect(r).toEqual({ ok: true });
    expect(fake.seen).toContain('/.well-known/oauth-protected-resource/mcp/v1');
    expect(fake.seen).not.toContain('/.well-known/oauth-protected-resource');

    const auth = new URL(opened[0]);
    expect(auth.origin + auth.pathname).toBe(`${fake.base}/authorize`);
    expect(Object.fromEntries(auth.searchParams)).toMatchObject({
      response_type: 'code', client_id: 'client-1', code_challenge_method: 'S256', redirect_uri: `http://localhost:${port}/oauth/callback`,
      scope: SCOPES, resource: `${fake.base}/mcp/v1`,
    });
    expect(auth.searchParams.toString()).not.toContain('shh-secret');
    expect(auth.searchParams.get('access_type')).toBeNull(); // Google's extra is for Google only

    const [tr] = fake.tokenRequests;
    const verifier = tr.body.get('code_verifier')!;
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    expect(auth.searchParams.get('code_challenge')).toBe(challenge);
    expect(Object.fromEntries(tr.body)).toMatchObject({ grant_type: 'authorization_code', code: 'CODE-1', redirect_uri: `http://localhost:${port}/oauth/callback`, resource: `${fake.base}/mcp/v1` });
    // No list of methods: client_secret_basic (RFC 8414's default); the secret is not in the body.
    expect(tr.authorization).toBe(`Basic ${Buffer.from('client-1:shh-secret').toString('base64')}`);
    expect(tr.body.get('client_secret')).toBeNull();

    const saved = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
    expect(saved).toMatchObject({ access_token: 'AT-1', token_type: 'Bearer', refresh_token: 'RT-1', expires_in: 3599, requested_scope: SCOPES, issuer: fake.base });
    expect(saved.expires_at).toBeGreaterThan(Date.now() + 3_500_000);
    expect(fs.statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(tokenFile)).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(path.dirname(tokenFile))).toEqual(['abc_tokens.json']); // no temp file left
  });

  it('the saved file passes readSignIn for its own URL hash', async () => {
    const url = `${fake.base}/mcp/v1`;
    const file = path.join(dir, 'auth', `${serverUrlHash(url, {})}_tokens.json`);
    expect(await runDirectSignIn(input({ tokenFile: file }))).toEqual({ ok: true });
    expect(readSignIn(url, {}, { oauth: true, scopes: SCOPES }, path.dirname(file))).toMatchObject({ state: 'signed_in' });
  });

  it('falls back to the root metadata when the path form is missing', async () => {
    fake.prm = 'root';
    expect(await runDirectSignIn(input())).toEqual({ ok: true });
    expect(fake.seen.indexOf('/.well-known/oauth-protected-resource/mcp/v1')).toBeLessThan(fake.seen.indexOf('/.well-known/oauth-protected-resource'));
  });

  it('no metadata at all: no_metadata, and no browser opens', async () => {
    fake.prm = 'none';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'no_metadata' });
    expect(opened).toEqual([]);
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('client_secret_post when the server offers it', async () => {
    fake.authMethods = ['client_secret_post', 'client_secret_basic'];
    expect(await runDirectSignIn(input())).toEqual({ ok: true });
    const [tr] = fake.tokenRequests;
    expect(tr.authorization).toBeUndefined();
    expect(tr.body.get('client_id')).toBe('client-1');
    expect(tr.body.get('client_secret')).toBe('shh-secret');
  });

  it('a client with no secret sends its id in the body', async () => {
    expect(await runDirectSignIn(input({ clientSecret: undefined }))).toEqual({ ok: true });
    const [tr] = fake.tokenRequests;
    expect(tr.authorization).toBeUndefined();
    expect(tr.body.get('client_id')).toBe('client-1');
    expect(tr.body.get('client_secret')).toBeNull();
  });

  it('no pinned scopes: asks for the scopes the server lists, records no scope request (as mcp-remote), and a later pin asks for a new sign-in', async () => {
    expect(await runDirectSignIn(input({ scopes: undefined }))).toEqual({ ok: true });
    expect(new URL(opened[0]).searchParams.get('scope')).toBe('https://example.test/auth/all https://example.test/auth/read');
    expect(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).requested_scope).toBeUndefined();
    // readSignIn names the file by the URL hash; this test's file is "abc", so copy it to that name.
    const url = 'https://example.test/mcp';
    fs.copyFileSync(tokenFile, path.join(path.dirname(tokenFile), `${serverUrlHash(url, {})}_tokens.json`));
    expect(readSignIn(url, {}, { oauth: true }, path.dirname(tokenFile)).state).toBe('signed_in');
    expect(readSignIn(url, {}, { oauth: true, scopes: SCOPES }, path.dirname(tokenFile))).toMatchObject({ state: 'needs_sign_in', reason: 'scopes_changed' });
  });

  it('only the token fields mcp-remote reads are saved, and a field of the wrong type fails the sign-in', async () => {
    fake.tokenBody = { access_token: 'AT-1', token_type: 'Bearer', expires_in: 3599, refresh_token: 'RT-1', scope: SCOPES, extra: { nested: true } };
    expect(await runDirectSignIn(input())).toEqual({ ok: true });
    expect(Object.keys(JSON.parse(fs.readFileSync(tokenFile, 'utf8'))).sort()).toEqual(['access_token', 'expires_at', 'expires_in', 'issuer', 'refresh_token', 'requested_scope', 'scope', 'token_type']);
    fs.rmSync(tokenFile);
    fake.tokenBody = { access_token: 'AT-1', token_type: 'Bearer', scope: ['a', 'b'] };
    port = await freePort();
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'token_failed' });
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('metadata that cannot be reached (a server error) is not "no metadata": no fallback, a try-again message', async () => {
    const f = (async (url: string | URL, init?: RequestInit) => (String(url).includes('oauth-protected-resource') ? new Response('{}', { status: 503 }) : fetch(url, init))) as typeof fetch;
    const r = await runDirectSignIn(input({ fetch: f }));
    expect(r).toMatchObject({ ok: false, reason: 'unreachable' });
    expect((r as { message: string }).message).toMatch(/try again/);
    expect(opened).toEqual([]);
  });

  it('the refresh-host check sends the row\'s headers, as mcp-remote\'s probe does', async () => {
    const seen: (string | null)[] = [];
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/.well-known/oauth-protected-resource/mcp/v1')) return new Response(JSON.stringify({ resource: 'https://mcp.other.example/mcp/v1', authorization_servers: [`${fake.base}/`] }), { status: 200 });
      if (u === 'https://mcp.other.example/mcp/v1') {
        seen.push(new Headers(init?.headers).get('x-api-key'));
        return new Response('{}', { status: new Headers(init?.headers).get('x-api-key') === 'k1' ? 200 : 401 });
      }
      return fetch(url, init);
    }) as typeof fetch;
    const r = await runDirectSignIn(input({ serverUrl: 'https://mcp.other.example/mcp/v1', fetch: f, headers: { 'x-api-key': 'k1' } }));
    expect(seen).toEqual(['k1']);
    expect(r).toMatchObject({ ok: false, reason: 'unsafe_refresh' });
  });

  it('a malformed request to the callback port is refused and the wait goes on', async () => {
    const r = await runDirectSignIn(input({
      openBrowser: async (url) => {
        opened.push(url);
        const u = new URL(url);
        const status = await new Promise<number>((resolve) => {
          const req = http.request({ host: '127.0.0.1', port, path: '//', method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
          req.on('error', () => resolve(-1));
          req.end();
        });
        expect(status).toBe(400);
        await fetch(`http://127.0.0.1:${port}/oauth/callback?code=CODE-1&state=${u.searchParams.get('state')}`).then((x) => x.text());
        return true;
      },
    }));
    expect(r).toEqual({ ok: true });
  });

  it('a resource in the metadata that is not this server: refused before the browser opens', async () => {
    fake.resource = 'https://other.example/mcp/v1';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'bad_metadata' });
    expect(opened).toEqual([]);
  });

  it('a server that answers a plain GET with 200 and signs in on another host is refused (mcp-remote would refresh at the wrong host)', async () => {
    fake.getOk = true;
    fake.issuer = undefined;
    // The issuer is on the same origin in the fake, so it is allowed; then move the server to another origin.
    expect(await runDirectSignIn(input())).toEqual({ ok: true });
    const other = await fakeServer();
    try {
      other.getOk = true;
      const f = (async (url: string | URL, init?: RequestInit) => {
        const s2 = String(url);
        // The MCP server is "other"; its metadata names fake's issuer.
        if (s2.startsWith(other.base) && s2.includes('oauth-protected-resource')) {
          return new Response(JSON.stringify({ resource: `${other.base}/mcp/v1`, authorization_servers: [`${fake.base}/`] }), { status: 200 });
        }
        return fetch(url, init);
      }) as typeof fetch;
      opened.length = 0;
      expect(await runDirectSignIn(input({ serverUrl: `${other.base}/mcp/v1`, fetch: f }))).toMatchObject({ ok: false, reason: 'unsafe_refresh' });
      expect(opened).toEqual([]);
    } finally { await other.close(); }
  });

  it('a server that promises iss: a callback without it, or with another issuer, is refused', async () => {
    fake.issSupported = true;
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'denied' });
    expect(fake.tokenRequests).toEqual([]);
    port = await freePort();
    expect(await runDirectSignIn(input({ openBrowser: browser(opened, (st) => `code=CODE-1&state=${st}&iss=${encodeURIComponent('https://evil.example')}`) }))).toMatchObject({ ok: false, reason: 'denied' });
    port = await freePort();
    expect(await runDirectSignIn(input({ openBrowser: browser(opened, (st) => `code=CODE-1&state=${st}&iss=${encodeURIComponent(fake.base)}`) }))).toEqual({ ok: true });
  });

  it('metadata behind a redirect counts as missing (the mcp-remote run is the way left)', async () => {
    fake.prmMode = 'redirect';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'no_metadata' });
  });

  it('metadata answered with 429, or a body that never ends: try again, not "missing"', async () => {
    fake.prmMode = '429';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'unreachable' });
    fake.prmMode = 'stall';
    expect(await runDirectSignIn(input({ fetchTimeoutMs: 300 }))).toMatchObject({ ok: false, reason: 'unreachable' });
    expect(opened).toEqual([]);
  });

  it('metadata with no resource is refused (RFC 9728 requires it)', async () => {
    fake.prmMode = 'no-resource';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'bad_metadata' });
    expect(opened).toEqual([]);
  });

  it('a callback iss that differs only by a trailing slash is refused (exact, as the SDK)', async () => {
    fake.issSupported = true;
    const r = await runDirectSignIn(input({ openBrowser: browser(opened, (st) => `code=CODE-1&state=${st}&iss=${encodeURIComponent(`${fake.base}/`)}`) }));
    expect(r).toMatchObject({ ok: false, reason: 'denied' });
  });

  it('expires_in as numeric text is accepted and saved as a number, as mcp-remote reads it', async () => {
    fake.tokenBody = { access_token: 'AT-1', token_type: 'Bearer', expires_in: '3599', refresh_token: 'RT-1' };
    expect(await runDirectSignIn(input())).toEqual({ ok: true });
    expect(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).expires_in).toBe(3599);
  });

  it('the refresh-host probe: no answer is unsafe; a redirect to another origin is unsafe and never gets the row\'s headers', async () => {
    const prm = { resource: 'https://mcp.other.example/mcp/v1', authorization_servers: [`${fake.base}/`] };
    let sentAtOther: (string | null)[] = [];
    const make = (mode: 'down' | 'redirect') => (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/.well-known/oauth-protected-resource/mcp/v1')) return new Response(JSON.stringify(prm), { status: 200 });
      if (u === 'https://mcp.other.example/mcp/v1') {
        if (mode === 'down') throw new TypeError('fetch failed');
        return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/x' } });
      }
      if (u === 'https://elsewhere.example/x') { sentAtOther.push(new Headers(init?.headers).get('x-api-key')); return new Response('{}', { status: 200 }); }
      return fetch(url, init);
    }) as typeof fetch;
    expect(await runDirectSignIn(input({ serverUrl: 'https://mcp.other.example/mcp/v1', fetch: make('down'), headers: { 'x-api-key': 'k1' } }))).toMatchObject({ ok: false, reason: 'unreachable' });
    sentAtOther = [];
    expect(await runDirectSignIn(input({ serverUrl: 'https://mcp.other.example/mcp/v1', fetch: make('redirect'), headers: { 'x-api-key': 'k1' } }))).toMatchObject({ ok: false, reason: 'unsafe_refresh' });
    expect(sentAtOther).toEqual([]); // not followed at all
    expect(opened).toEqual([]);
  });

  it('the refresh-host probe: a long same-origin redirect chain is unsafe; a short one that ends in 405 is fine', async () => {
    const prm = { resource: 'https://mcp.other.example/mcp/v1', authorization_servers: [`${fake.base}/`] };
    const make = (hops: number) => (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/.well-known/oauth-protected-resource/mcp/v1')) return new Response(JSON.stringify(prm), { status: 200 });
      const m = /^https:\/\/mcp\.other\.example\/(?:mcp\/v1|hop(\d+))$/.exec(u);
      if (m) {
        const n = m[1] ? Number(m[1]) : 0;
        return n < hops ? new Response(null, { status: 307, headers: { location: `/hop${n + 1}` } }) : new Response('{}', { status: 405 });
      }
      return fetch(url, init);
    }) as typeof fetch;
    expect(await runDirectSignIn(input({ serverUrl: 'https://mcp.other.example/mcp/v1', fetch: make(10) }))).toMatchObject({ ok: false, reason: 'unsafe_refresh' });
    expect(opened).toEqual([]);
    expect(await runDirectSignIn(input({ serverUrl: 'https://mcp.other.example/mcp/v1', fetch: make(2), timeoutMs: 300, openBrowser: async (u) => { opened.push(u); return true; } }))).toMatchObject({ reason: 'timeout' });
    expect(opened).toHaveLength(1);
  });

  it('a server that takes neither secret method: refused before the browser opens, and the secret is never sent', async () => {
    fake.authMethods = ['private_key_jwt'];
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'bad_metadata' });
    expect(opened).toEqual([]);
    expect(fake.tokenRequests).toEqual([]);
  });

  it('a token answer that never finishes ends at the deadline', async () => {
    fake.tokenStall = true;
    const r = await runDirectSignIn(input({ fetchTimeoutMs: 400 }));
    expect(r).toMatchObject({ ok: false, reason: 'token_failed' });
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('a stop during the token request ends it as stopped', async () => {
    fake.tokenStall = true;
    const ac = new AbortController();
    const p = runDirectSignIn(input({ signal: ac.signal, openBrowser: async (url) => { await browser(opened)(url); return true; } }));
    await new Promise((r) => setTimeout(r, 300));
    ac.abort();
    expect(await p).toMatchObject({ ok: false, reason: 'aborted' });
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('Google: asks for offline access and a new consent, so a refresh token comes back', async () => {
    const f = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u === 'https://accounts.google.com/.well-known/oauth-authorization-server') {
        return new Response(JSON.stringify({ issuer: 'https://accounts.google.com', authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth', token_endpoint: `${fake.base}/token` }), { status: 200 });
      }
      if (u.endsWith('/.well-known/oauth-protected-resource/mcp/v1')) {
        return new Response(JSON.stringify({ resource: `${fake.base}/mcp/v1`, authorization_servers: ['https://accounts.google.com/'] }), { status: 200 });
      }
      return fetch(url, init);
    }) as typeof fetch;
    expect(await runDirectSignIn(input({ fetch: f }))).toEqual({ ok: true });
    const a = new URL(opened[0]);
    expect(a.searchParams.get('access_type')).toBe('offline');
    expect(a.searchParams.get('prompt')).toBe('consent');
  });

  it('only known OAuth error codes reach the card; any other error text does not', async () => {
    fake.tokenStatus = 400;
    fake.tokenBody = { error: 'shh-secret' };
    const r = await runDirectSignIn(input());
    expect((r as { message: string }).message).toMatch(/unknown_error/);
    expect((r as { message: string }).message).not.toContain('shh-secret');
  });

  it('a callback with another state is refused and the wait goes on; the right one then signs in', async () => {
    const r = await runDirectSignIn(input({
      openBrowser: async (url) => {
        opened.push(url);
        const u = new URL(url);
        const cb = u.searchParams.get('redirect_uri')!.replace(/\/\/[^:/]+:/, '//127.0.0.1:');
        const wrong = await fetch(`${cb}?code=EVIL&state=not-it`);
        expect(wrong.status).toBe(400);
        await fetch(`${cb}?code=CODE-1&state=${u.searchParams.get('state')}`).then((x) => x.text());
        return true;
      },
    }));
    expect(r).toEqual({ ok: true });
    expect(fake.tokenRequests.map((t) => t.body.get('code'))).toEqual(['CODE-1']);
  });

  it('the person declines in the browser: denied, with the error code only, and nothing is saved', async () => {
    const r = await runDirectSignIn(input({ openBrowser: browser(opened, (state) => `error=access_denied&error_description=${encodeURIComponent('<b>no</b>')}&state=${state}`) }));
    expect(r).toMatchObject({ ok: false, reason: 'denied' });
    expect((r as { message: string }).message).toContain('access_denied');
    expect((r as { message: string }).message).not.toContain('<b>');
    expect(fake.tokenRequests).toEqual([]);
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('the token endpoint refuses the code: token_failed with its error code, nothing saved', async () => {
    fake.tokenStatus = 400;
    fake.tokenBody = { error: 'invalid_grant', error_description: 'secret shh-secret echoed' };
    const r = await runDirectSignIn(input());
    expect(r).toMatchObject({ ok: false, reason: 'token_failed' });
    expect((r as { message: string }).message).toMatch(/HTTP 400, invalid_grant/);
    expect((r as { message: string }).message).not.toContain('shh-secret');
    expect(fs.existsSync(tokenFile)).toBe(false);
  });

  it('an authorization server whose metadata names another issuer is not used', async () => {
    fake.issuer = 'https://evil.example';
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'bad_metadata' });
    expect(opened).toEqual([]);
  });

  it('a server that lists PKCE methods without S256 is not used', async () => {
    fake.pkce = ['plain'];
    expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'bad_metadata' });
  });

  it('no answer in time: timeout, and the callback port is free again', async () => {
    const r = await runDirectSignIn(input({ timeoutMs: 300, openBrowser: async () => true }));
    expect(r).toMatchObject({ ok: false, reason: 'timeout' });
    const s = net.createServer();
    await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(port, '127.0.0.1', () => res()); });
    await new Promise<void>((res) => s.close(() => res()));
  });

  it('a stop ends the wait at once', async () => {
    const ac = new AbortController();
    const p = runDirectSignIn(input({ signal: ac.signal, openBrowser: async () => { setTimeout(() => ac.abort(), 50); return true; } }));
    expect(await p).toMatchObject({ ok: false, reason: 'aborted' });
  });

  it('the callback port is taken: port_busy, and no browser opens', async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(port, '127.0.0.1', () => r()));
    try {
      expect(await runDirectSignIn(input())).toMatchObject({ ok: false, reason: 'port_busy' });
      expect(opened).toEqual([]);
    } finally { await new Promise<void>((r) => s.close(() => r())); }
  });

  it('no browser: the link goes to the log and the card says where', async () => {
    const lines: string[] = [];
    const words: string[] = [];
    const r = await runDirectSignIn(input({ timeoutMs: 300, openBrowser: async () => false, log: (l) => lines.push(l), onStatus: (t) => words.push(t) }));
    expect(r).toMatchObject({ reason: 'timeout' });
    expect(lines.some((l) => l.includes('/authorize?'))).toBe(true);
    expect(lines.join('\n')).not.toContain('shh-secret');
    expect(words.join(' ')).toMatch(/No browser opened/);
  });
});

describe('metadata discovery', () => {
  const respond = (map: Record<string, unknown>) => (async (url: string | URL) => {
    const body = map[String(url)];
    return body === undefined ? new Response('{}', { status: 404 }) : new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;

  it('refuses non-https metadata and server URLs that are not loopback', async () => {
    expect(await discoverProtectedResource('http://mcp.example.com/mcp', respond({}))).toBeNull();
    const f = respond({ 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp': { authorization_servers: ['http://auth.example.com'] } });
    expect(await discoverProtectedResource('https://mcp.example.com/mcp', f)).toBeNull();
  });

  it('OpenID Connect discovery when RFC 8414 metadata is missing, and an issuer with or without a trailing slash', async () => {
    const f = respond({ 'https://accounts.example.com/.well-known/openid-configuration': { issuer: 'https://accounts.example.com', authorization_endpoint: 'https://accounts.example.com/o/auth', token_endpoint: 'https://oauth2.example.com/token' } });
    expect(await discoverAuthServer('https://accounts.example.com/', f)).toMatchObject({ issuer: 'https://accounts.example.com', tokenEndpoint: 'https://oauth2.example.com/token' });
  });

  it('an issuer with a path: the inserted forms first, then the appended OpenID form', async () => {
    const seen: string[] = [];
    const f = (async (url: string | URL) => {
      seen.push(String(url));
      if (String(url) === 'https://id.example.com/tenant/.well-known/openid-configuration') {
        return new Response(JSON.stringify({ issuer: 'https://id.example.com/tenant', authorization_endpoint: 'https://id.example.com/tenant/auth', token_endpoint: 'https://id.example.com/tenant/token' }));
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    expect(await discoverAuthServer('https://id.example.com/tenant', f)).toMatchObject({ issuer: 'https://id.example.com/tenant' });
    expect(seen).toEqual([
      'https://id.example.com/.well-known/oauth-authorization-server/tenant',
      'https://id.example.com/.well-known/openid-configuration/tenant',
      'https://id.example.com/tenant/.well-known/openid-configuration',
    ]);
  });

  it('the default callback port is mcp-remote\'s, from the URL hash', () => {
    // mcp-remote 0.14.3 chose port 27844 for this URL in a live run.
    expect(defaultCallbackPort(serverUrlHash('https://drivemcp.googleapis.com/mcp/v1', {}))).toBe(27844);
  });
});
