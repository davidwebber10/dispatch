import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { IntegrationsService } from '../../src/integrations/service.js';
import { SharedIntegrations, noBrowserDir } from '../../src/integrations/shared-proxy.js';
import { serverUrlHash } from '../../src/integrations/remote-auth.js';
import type { RemoteAuth } from '../../src/integrations/remote-auth.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-mcp-remote.mjs', import.meta.url));
const URL1 = 'https://mcp.example.com/mcp';

describe('SharedIntegrations (one daemon copy per remote row)', () => {
  let root: string;
  let configDir: string;
  let record: string;
  let svc: IntegrationsService;
  let proxy: SharedIntegrations;
  let spawnSpy: ReturnType<typeof vi.fn>;
  let mode = 'normal';
  let values: Record<string, string> = {};

  const make = () => {
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record, FAKE_SECRET_NAME: 'CLIENT_SECRET' } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(),
      signInOf: (i) => svc.signInOf(i),
      resolve: async (names) => Object.fromEntries(names.filter((n) => n in values).map((n) => [n, values[n]])),
      dataDir: root,
      env: { PATH: process.env.PATH },
      spawn: spawnSpy as never,
      command: { command: process.execPath, args: [FAKE] },
      startTimeoutMs: 5_000, signInTimeoutMs: 5_000, callTimeoutMs: 5_000, retryAfterMs: 0,
    });
  };
  const add = (name: string, auth?: RemoteAuth) => svc.add({ type: 'remote', name, url: URL1, ...(auth ? { auth } : {}) });
  const starts = () => (fs.existsSync(record) ? fs.readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const signIn = () => fs.writeFileSync(path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`), JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' }));
  const until = async (f: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await new Promise((r) => setTimeout(r, 20)); };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-proxy-'));
    configDir = path.join(root, 'mcp-auth');
    fs.mkdirSync(configDir);
    record = path.join(root, 'record.jsonl');
    mode = 'normal';
    values = {};
    const d = new Database(':memory:'); initSchema(d);
    svc = new IntegrationsService(d, null, () => true, { mcpRemoteConfigDir: () => configDir });
    make();
  });
  afterEach(() => { proxy.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });

  it('many requests share ONE child; ids go back as the thread sent them; hidden tools are left out and refused', async () => {
    const row = add('docs', { hiddenTools: ['delete*'] });
    const init = await proxy.handle(row, { jsonrpc: '2.0', id: 'a', method: 'initialize', params: { protocolVersion: '2025-03-26' } });
    expect(init).toMatchObject({ id: 'a', result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake' }, instructions: 'fake instructions' } });
    const [l1, l2] = await Promise.all([
      proxy.handle(row, { jsonrpc: '2.0', id: 7, method: 'tools/list' }),
      proxy.handle(row, { jsonrpc: '2.0', id: 8, method: 'tools/list' }),
    ]);
    expect(l1).toEqual({ jsonrpc: '2.0', id: 7, result: { tools: [expect.objectContaining({ name: 'readThing' })] } });
    expect(l2?.id).toBe(8);
    const call = await proxy.handle(row, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'readThing', arguments: { k: 1 } } });
    expect(call).toEqual({ jsonrpc: '2.0', id: 9, result: { content: [{ type: 'text', text: 'called readThing {"k":1}' }] } });
    const hidden = await proxy.handle(row, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'deleteThing' } });
    expect(hidden?.result).toMatchObject({ isError: true });
    expect(JSON.stringify(hidden)).toMatch(/turned off/);
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    // --ignore-tool too, and the normal copy cannot open a browser: the no-browser folder comes first on PATH.
    const [s0] = starts();
    expect(s0.argv).toEqual([URL1, '--ignore-tool', 'delete*']);
    expect(s0.path.split(path.delimiter)[0]).toBe(noBrowserDir(root));
    expect(proxy.status(row)).toMatchObject({ state: 'connected', tools: 1, lastStart: { ok: true } });
    expect(await proxy.handle(row, { jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  });

  it('the no-browser folder has an open that fails', () => {
    const dir = noBrowserDir(root);
    const out = spawnSync(path.join(dir, 'open'), ['https://x.example']);
    expect(out.status).toBe(1);
  });

  it('an OAuth row with no sign-in never starts: a notice in initialize, no tools, and the card says so', async () => {
    const row = add('docs', { oauth: true });
    expect(proxy.status(row)).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/Sign in/) });
    const init = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(init?.result.instructions).toMatch(/needs a sign-in/);
    expect(await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).toEqual({ jsonrpc: '2.0', id: 2, result: { tools: [] } });
    const call = await proxy.handle(row, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'readThing' } });
    expect(JSON.stringify(call)).toMatch(/needs a sign-in/);
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('when the server asks for a sign-in mid-run, the copy stops, the card says "needs sign-in", and it does not start again on its own', async () => {
    mode = 'auth';
    const row = add('docs');
    const changed: string[] = [];
    proxy.onListChanged((n) => changed.push(n));
    const list = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(list).toEqual({ jsonrpc: '2.0', id: 1, result: { tools: [] } });
    await until(() => proxy.status(row)?.state === 'needs_sign_in');
    expect(proxy.status(row)).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/asked for a new sign-in/) });
    expect(changed).toContain('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it('after a refused sign-in, a newer saved sign-in lets the copy start again', async () => {
    mode = 'auth';
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => proxy.status(row)?.state === 'needs_sign_in');
    await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    mode = 'normal';
    await new Promise((r) => setTimeout(r, 20));
    signIn(); // a newer token file, written by a sign-in somewhere else
    const r = await proxy.handle(row, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    expect(r?.result.tools).toHaveLength(2);
  });

  it('with the shared copy switched off, Sign in signs in and starts no copy after it', async () => {
    mode = 'signin-flow';
    proxy.stopAll();
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), resolve: async () => ({}), dataDir: root,
      env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, signInTimeoutMs: 5_000, retryAfterMs: 0,
      serving: () => false,
    });
    const row = add('docs', { oauth: true });
    signIn();
    proxy.signIn(row);
    await until(() => proxy.status(svc.list()[0])?.state === 'idle' && spawnSpy.mock.calls.length === 1);
    await new Promise((r) => setTimeout(r, 300));
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    const child = spawnSpy.mock.results[0].value;
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('Sign in: a run with a browser allowed and a long wait, then the normal copy starts', async () => {
    mode = 'signin-flow';
    const row = add('docs', { oauth: true });
    signIn();
    expect(proxy.signIn(row)).toMatchObject({ state: 'signing_in' });
    await until(() => proxy.status(row)?.state === 'connected' && starts().length === 2);
    const [run, normal] = starts();
    expect(run.argv).toContain('--auth-timeout');
    expect(run.path.split(path.delimiter)).not.toContain(noBrowserDir(root));
    expect(normal.argv).not.toContain('--auth-timeout');
    expect(normal.path.split(path.delimiter)[0]).toBe(noBrowserDir(root));
    expect(proxy.status(row)).toMatchObject({ state: 'connected', signedInAt: expect.any(String) });
  });

  it('a client secret reference: the value reaches only the child env; a missing one is an error on the card', async () => {
    const row = add('docs', { clientId: 'cid', clientSecret: '${CLIENT_SECRET}' });
    let r = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(r?.result.tools).toEqual([]);
    expect(proxy.status(row)).toMatchObject({ state: 'error', message: expect.stringMatching(/\$\{CLIENT_SECRET\}/) });
    values = { CLIENT_SECRET: 'fake-secret-value' };
    r = await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(r?.result.tools).toHaveLength(2);
    const [s0] = starts();
    expect(s0.secret).toBe('fake-secret-value');
    expect(JSON.stringify(s0.argv)).not.toContain('fake-secret-value');
    expect(s0.argv).toContain('{"client_id":"cid","client_secret":"${CLIENT_SECRET}"}');
  });

  it('a child that exits shows an error with the time, and the next use starts it again', async () => {
    mode = 'exit';
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => proxy.status(row)?.state === 'error');
    expect(proxy.status(row)).toMatchObject({ state: 'error', message: expect.stringMatching(/stopped|did not answer/), lastStart: { ok: false } });
    mode = 'normal';
    const r = await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(r?.result.tools).toHaveLength(2);
    expect(spawnSpy).toHaveBeenCalledTimes(2);
  });

  it('sync stops the copy of a row that was turned off or changed', async () => {
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const child = spawnSpy.mock.results[0].value;
    svc.setEnabled(row.id, false);
    proxy.sync();
    await until(() => child.exitCode !== null || child.signalCode !== null);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(proxy.status(svc.list()[0])?.state).toBe('idle');
  });

  it('a list_changed from the server reaches the listeners', async () => {
    mode = 'listchange';
    const row = add('docs');
    const changed: string[] = [];
    proxy.onListChanged((n) => changed.push(n));
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => changed.filter((n) => n === 'docs').length >= 2);
    expect(changed.filter((n) => n === 'docs').length).toBeGreaterThanOrEqual(2);
  });

  it('the child gets the daemon environment without its credentials', async () => {
    proxy.stopAll();
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), resolve: async () => ({}), dataDir: root,
      env: { PATH: process.env.PATH, DISPATCH_AUTH: 'dtk_daemon', CLAUDE_CODE_OAUTH_TOKEN: 'sk-daemon', OS_BOX_TOKEN: 'box' },
      spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, retryAfterMs: 0,
    });
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(starts()[0].leaked).toEqual([]);
  });

  it('a start whose row was turned off while it waited for its secrets never spawns', async () => {
    let release!: (v: Record<string, string>) => void;
    proxy.stopAll();
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), resolve: () => new Promise((r) => { release = r; }), dataDir: root,
      env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, retryAfterMs: 0,
    });
    const row = add('docs', { clientId: 'cid', clientSecret: '${CLIENT_SECRET}' });
    const pending = proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => typeof release === 'function');
    svc.setEnabled(row.id, false);
    proxy.sync();
    release({ CLIENT_SECRET: 'v' });
    await pending;
    await new Promise((r) => setTimeout(r, 100));
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('requests during the switch from the sign-in run to the normal copy start no extra copy', async () => {
    mode = 'signin-flow';
    const row = add('docs', { oauth: true });
    signIn();
    proxy.signIn(row);
    let n = 0;
    while (!(proxy.status(row)?.state === 'connected' && starts().length >= 2) && n++ < 400) {
      void proxy.handle(row, { jsonrpc: '2.0', id: n, method: 'tools/list' });
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(spawnSpy).toHaveBeenCalledTimes(2);
    const children = spawnSpy.mock.results.map((r) => r.value);
    proxy.stopAll();
    await until(() => children.every((ch: any) => ch.exitCode !== null || ch.signalCode !== null));
    expect(children.every((ch: any) => ch.exitCode !== null || ch.signalCode !== null)).toBe(true);
  });

  it('a row turned off during a sign-in leaves no copy running', async () => {
    mode = 'signin-flow';
    const row = add('docs', { oauth: true });
    signIn();
    proxy.signIn(row);
    await until(() => spawnSpy.mock.calls.length >= 1);
    await until(() => proxy.status(svc.list()[0])?.state === 'starting' || spawnSpy.mock.calls.length >= 2, 3000);
    svc.setEnabled(row.id, false);
    proxy.sync();
    await new Promise((r) => setTimeout(r, 1500));
    const children = spawnSpy.mock.results.map((r) => r.value);
    expect(children.every((ch: any) => ch.exitCode !== null || ch.signalCode !== null)).toBe(true);
  });

  it('a sign-in whose row was turned off before it began starts nothing', async () => {
    const row = add('docs', { oauth: true });
    proxy.signIn(row);
    svc.setEnabled(row.id, false);
    proxy.sync();
    await new Promise((r) => setTimeout(r, 300));
    expect(spawnSpy).not.toHaveBeenCalled();
  });

  it('a stop ends the whole process group, also a child that ignores TERM after its parent left', async () => {
    mode = 'wrapper';
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => starts().some((x: any) => x.grandchild));
    const gc = starts().find((x: any) => x.grandchild).grandchild as number;
    svc.setEnabled(row.id, false);
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    expect(alive(gc)).toBe(true);
    proxy.sync();
    await until(() => !alive(gc), 8000);
    expect(alive(gc)).toBe(false);
  }, 15000);

  it('Sign in on an OAuth row that the server lets in without a sign-in says the sign-in is not complete', async () => {
    const row = add('docs', { oauth: true });
    proxy.signIn(row);
    await until(() => proxy.status(svc.list()[0])?.state === 'error');
    expect(proxy.status(svc.list()[0])?.message).toMatch(/not complete/);
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnSpy).toHaveBeenCalledTimes(1); // no normal copy after it
  });

  it('when the wrapper exits by itself, its process group is ended too', async () => {
    mode = 'wrapper-exit';
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => starts().some((x: any) => x.grandchild));
    const gc = starts().find((x: any) => x.grandchild).grandchild as number;
    const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    await until(() => proxy.status(row)?.state === 'error');
    await until(() => !alive(gc), 8000);
    expect(alive(gc)).toBe(false);
  }, 15000);

  it('the 256-request bound counts requests that wait for the row to start, and frees them after', async () => {
    let release!: (v: Record<string, string>) => void;
    proxy.stopAll();
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), resolve: () => new Promise((r) => { release = r; }), dataDir: root,
      env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, retryAfterMs: 0, ensureWaitMs: 3_000,
    });
    const row = add('docs', { clientId: 'cid', clientSecret: '${CLIENT_SECRET}' });
    const waiting = Array.from({ length: 256 }, (_, n) => proxy.handle(row, { jsonrpc: '2.0', id: n, method: 'tools/list' }));
    const over = await proxy.handle(row, { jsonrpc: '2.0', id: 999, method: 'tools/list' });
    expect(JSON.stringify(over)).toMatch(/Too many requests/);
    release({ CLIENT_SECRET: 'v' });
    await Promise.all(waiting);
    const after = await proxy.handle(row, { jsonrpc: '2.0', id: 1000, method: 'tools/list' });
    expect(after?.result?.tools).toHaveLength(2);
  }, 20000);

  it('the shared copy keeps the row\'s own PATH, behind the no-browser folder', async () => {
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1, env: { PATH: '/custom/bin' } });
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const parts = starts()[0].path.split(path.delimiter);
    expect(parts[0]).toBe(noBrowserDir(root));
    expect(parts).toContain('/custom/bin');
  });

  it('two Sign in clicks start one sign-in run', async () => {
    mode = 'signin-flow';
    const row = add('docs', { oauth: true });
    signIn();
    proxy.signIn(row);
    proxy.signIn(row);
    await until(() => proxy.status(row)?.state === 'connected' && starts().length === 2);
    await new Promise((r) => setTimeout(r, 100));
    expect(starts().filter((x: any) => x.argv.includes('--auth-timeout'))).toHaveLength(1);
  });

  it('a child that exits during the first tool list is not shown as connected and waits for the retry', async () => {
    mode = 'exit-on-list';
    proxy.stopAll();
    make();
    const row = add('docs');
    (proxy as any).retryAfterMs = 60_000;
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => proxy.status(row)?.state === 'error');
    expect(proxy.status(row)?.state).toBe('error');
    await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it('an upstream start error goes to the log, not to the card or a thread', async () => {
    mode = 'init-error';
    const row = add('docs');
    const call = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'readThing' } });
    await until(() => proxy.status(row)?.state === 'error');
    expect(JSON.stringify(proxy.status(row))).not.toContain('upstream-echo-secret');
    expect(JSON.stringify(call)).not.toContain('upstream-echo-secret');
    expect(proxy.status(row)?.message).toMatch(/did not answer the start request/);
  });

  it('initialize answers the version the shared session agreed, and only capabilities the proxy passes on', async () => {
    const row = add('docs');
    const init = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
    expect(init?.result.protocolVersion).toBe('2025-06-18');
    expect(init?.result.capabilities).toEqual({ tools: { listChanged: true } });
  });

  it('the thread entry: loopback HTTP with the key, or the stdio bridge', () => {
    const row = add('docs');
    expect(proxy.specFor(row, 'http://127.0.0.1:3999', '/dist/bridge.js')).toEqual({
      name: 'docs', command: process.execPath, args: ['/dist/bridge.js'],
      env: { DISPATCH_API: 'http://127.0.0.1:3999', DISPATCH_MCP_PATH: '/api/integrations/mcp/docs', DISPATCH_MCP_NAME: 'docs' },
      authEnv: true, http: { url: 'http://127.0.0.1:3999/api/integrations/mcp/docs' },
    });
  });
});
