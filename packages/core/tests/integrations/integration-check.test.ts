// The check at add time (and on opening Settings > Integrations): Dispatch itself asks the server,
// with no thread involved, and the row says what it found. Before this, a row that needs a sign-in
// showed "Not started yet" and no Sign in button until a thread used it and failed.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { IntegrationsService } from '../../src/integrations/service.js';
import { SharedIntegrations } from '../../src/integrations/shared-proxy.js';
import { checkStdio, probeRemote } from '../../src/integrations/probe.js';
import { serverUrlHash } from '../../src/integrations/remote-auth.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-mcp-remote.mjs', import.meta.url));
const URL1 = 'https://mcp.example.com/mcp';
const META = 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp';

describe('checking an integration with no thread involved', () => {
  let root: string;
  let configDir: string;
  let svc: IntegrationsService;
  let proxy: SharedIntegrations;
  let spawnSpy: ReturnType<typeof vi.fn>;
  let mode = 'normal';
  let server: 'oauth' | 'open' | 'down' | 'bare401';
  let fetched: string[];

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    fetched.push(`${init?.method ?? 'GET'} ${u}`);
    if (server === 'down') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    if (u === URL1 && init?.method === 'POST') {
      if (server === 'oauth') return json({ error: 'invalid_token' }, 401, { 'www-authenticate': `Bearer resource_metadata="${META}"` });
      if (server === 'bare401') return json({ error: 'unauthorized' }, 401);
      return json({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'x', version: '1' } } });
    }
    if (u === META && server === 'oauth') return json({ resource: URL1, authorization_servers: ['https://auth.example.com/'] });
    return json({}, 404);
  }) as typeof fetch;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'integration-check-'));
    configDir = path.join(root, 'mcp-auth');
    fs.mkdirSync(configDir);
    mode = 'normal'; server = 'oauth'; fetched = [];
    const d = new Database(':memory:'); initSchema(d);
    svc = new IntegrationsService(d, null, () => true, { mcpRemoteConfigDir: () => configDir });
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), signInDirOf: (i) => svc.signInDirOf(i),
      markOAuth: (i) => svc.markOAuth(i.id),
      resolve: async (names) => Object.fromEntries(names.map((n) => [n, 'test-value'])), dataDir: root, env: { PATH: process.env.PATH }, spawn: spawnSpy as never,
      command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, signInTimeoutMs: 5_000, callTimeoutMs: 5_000, retryAfterMs: 0,
      fetch: fakeFetch,
    });
  });
  afterEach(() => { proxy.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });

  it('an OAuth server added WITHOUT the OAuth switch: the check says "needs sign-in" and offers Sign in, with no thread and no mcp-remote start', async () => {
    const row = svc.add({ type: 'remote', name: 'zendesk', url: URL1 });
    expect(proxy.status(row)?.state).toBe('idle'); // the old behaviour: nothing known until a thread used it
    const st = await proxy.check(row);
    expect(st).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/not signed in yet.*Sign in/) });
    // The row now records that it signs in with OAuth, so the card keeps the button and threads never start a copy that would fail.
    const now = svc.getById(row.id)!;
    expect(now.auth?.oauth).toBe(true);
    expect(proxy.status(now)).toMatchObject({ state: 'needs_sign_in' });
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('a server that answers with no sign-in: the check starts the shared copy and reports its tools', async () => {
    server = 'open';
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1 });
    const st = await proxy.check(row);
    expect(st).toMatchObject({ state: 'connected', tools: 2 });
    expect(svc.getById(row.id)!.auth).toBeNull();
  });

  it('a server that cannot be reached: "Can\'t connect" with the reason, and no mcp-remote start', async () => {
    server = 'down';
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1 });
    const st = await proxy.check(row);
    expect(st).toMatchObject({ state: 'error', message: expect.stringMatching(/could not reach mcp\.example\.com.*ECONNREFUSED/i) });
    expect(spawnSpy).not.toHaveBeenCalled();
    // Retry asks again at once (no 30 s wait), and finds it up.
    server = 'open';
    expect(await proxy.check(svc.getById(row.id)!, { retry: true })).toMatchObject({ state: 'connected' });
  });

  it('a probe with no answer does not hold back a thread: its own use still tries a start', async () => {
    server = 'down';
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1 });
    expect(await proxy.check(row)).toMatchObject({ state: 'error' });
    const list = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect((list as any).result.tools).toHaveLength(2);
  });

  it('a 401 with a key in the headers and no sign-in metadata is a refused key, not a sign-in', async () => {
    server = 'bare401';
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1, headers: { Authorization: 'Bearer ${DOCS_TOKEN}' } });
    const st = await proxy.check(row);
    expect(st).toMatchObject({ state: 'error', message: expect.stringMatching(/refused the key/) });
    expect(svc.getById(row.id)!.auth).toBeNull();
  });

  it('when only mcp-remote finds the sign-in need (the marker), the first-time words are used and the row is marked OAuth', async () => {
    server = 'open'; mode = 'auth';
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1 });
    const st = await proxy.check(row);
    expect(st).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/not signed in yet/) });
    expect(svc.getById(row.id)!.auth?.oauth).toBe(true);
  });

  it('a signed-in OAuth row is checked through its shared copy, never with a bare request', async () => {
    fs.writeFileSync(path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`), JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' }));
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1, auth: { oauth: true } });
    expect(await proxy.check(row)).toMatchObject({ state: 'connected', tools: 2 });
    expect(fetched).toEqual([]);
  });

  it('two checks at once share one probe', async () => {
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1 });
    await Promise.all([proxy.check(row), proxy.check(row)]);
    expect(fetched.filter((f) => f.startsWith('POST')).length).toBe(1);
  });
});

describe('probeRemote', () => {
  it('sends no header value it was not given, and reads resource_metadata from the challenge', async () => {
    const seen: RequestInit[] = [];
    const f = (async (_u: string | URL, init?: RequestInit) => { seen.push(init!); return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://x.example/m"' } }); }) as typeof fetch;
    const r = await probeRemote('https://x.example/mcp', {}, f);
    expect(r).toMatchObject({ kind: 'auth_required', metadataUrl: 'https://x.example/m' });
    expect(Object.keys(seen[0].headers as Record<string, string>).map((k) => k.toLowerCase())).not.toContain('authorization');
  });
});

describe('checkStdio (a local command row)', () => {
  it('a working server: connected with its tool count', async () => {
    const r = await checkStdio({ command: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '' } }, { timeoutMs: 5_000 });
    expect(r).toEqual({ ok: true, tools: 2 });
  });
  it('a command that exits: not connected, with the exit code', async () => {
    const r = await checkStdio({ command: process.execPath, args: [FAKE], env: { PATH: process.env.PATH ?? '', FAKE_MODE: 'exit' } }, { timeoutMs: 5_000 });
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/exit code 3/) });
  });
  it('a command that does not exist: not connected, and says so', async () => {
    const r = await checkStdio({ command: '/no/such/program-xyz', args: [], env: {} }, { timeoutMs: 5_000 });
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/not found|ENOENT/i) });
  });
});
