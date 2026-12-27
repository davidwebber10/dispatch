import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { IntegrationsService } from '../../src/integrations/service.js';
import { SharedIntegrations, logSafe, noBrowserDir, toolCallTimeoutMs } from '../../src/integrations/shared-proxy.js';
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
  /** The version the server agrees to at `initialize`, and the versions its `server/discover` names. */
  let agreed = '2025-06-18';
  let discover = '';
  let values: Record<string, string> = {};

  const make = () => {
    spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_AGREED: agreed, FAKE_DISCOVER: discover, FAKE_RECORD: record, FAKE_SECRET_NAME: 'CLIENT_SECRET' } }));
    proxy = new SharedIntegrations({
      list: () => svc.list(),
      signInOf: (i) => svc.signInOf(i),
      signInDirOf: (i) => svc.signInDirOf(i),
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
    agreed = '2025-06-18';
    discover = '';
    values = {};
    const d = new Database(':memory:'); initSchema(d);
    svc = new IntegrationsService(d, null, () => true, { mcpRemoteConfigDir: () => configDir });
    make();
  });
  afterEach(() => { proxy.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });

  it('a tool call with no answer ends at the call time limit with a clear error, tells the server, and the log matches call and outcome', async () => {
    proxy = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), signInDirOf: (i) => svc.signInDirOf(i),
      resolve: async () => ({}), dataDir: root, env: { PATH: process.env.PATH }, spawn: spawnSpy as never,
      command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, callTimeoutMs: 5_000, retryAfterMs: 0, toolCallTimeoutMs: 300,
    });
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 'i', method: 'initialize', params: {} }, 'thread abcd1234');
    const started = Date.now();
    const stuck = await proxy.handle(row, { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'stall', arguments: {} } }, 'thread abcd1234');
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(stuck).toMatchObject({ jsonrpc: '2.0', id: 41, error: { code: -32001 } });
    expect(stuck?.error.message).toMatch(/No answer from the docs server in 300 ms.*may still finish/s);
    // The next call still works: one stuck call does not block the shared copy.
    const ok = await proxy.handle(row, { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'readThing', arguments: {} } }, 'thread abcd1234');
    expect(ok?.result).toBeTruthy();
    const logFile = fs.readdirSync(path.join(root, 'logs', 'integrations')).find((f) => f.startsWith('docs-shared.'))!;
    let log = '';
    await until(() => (log = fs.readFileSync(path.join(root, 'logs', 'integrations', logFile), 'utf8')).includes('cancelled'));
    const ts = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z';
    expect(log).toMatch(new RegExp(`${ts} \\[dispatch\\] -> #(\\d+) tools/call stall from thread abcd1234 id 41`));
    expect(log).toMatch(new RegExp(`${ts} \\[dispatch\\] no answer to #\\d+ tools/call stall from thread abcd1234 id 41 after \\d+ ms: gave up`));
    expect(log).toMatch(new RegExp(`${ts} \\[dispatch\\] <- #\\d+ tools/call readThing from thread abcd1234 id 42 in \\d+ ms: ok`));
    expect(log).toMatch(/cancelled \d+ \(/);
  });

  it("a server's question reaches a thread that can show it, with its state, and the answer goes back to the server", async () => {
    const row = add('docs');
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
    const asked = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, _meta } });
    expect(asked?.result).toMatchObject({ resultType: 'input_required', inputRequests: { approval_choice: { method: 'elicitation/create' } } });
    const done = await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, requestState: asked!.result.requestState, inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } }, _meta } });
    expect(done?.result.content[0].text).toBe('answered ["S1",{"approval_choice":{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}}]');
  });

  it('an answer goes only to the row and address that asked: never to a server that took the name, never without its question', async () => {
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
    const call = (row: ReturnType<typeof add>, extra: object = {}) => proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, _meta, ...extra } });
    const inputResponses = { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } };
    const first = svc.add({ type: 'remote', name: 'docs', url: 'https://a.example/mcp' });
    const requestState = (await call(first))!.result.requestState;
    svc.remove(first.id);
    const second = svc.add({ type: 'remote', name: 'docs', url: 'https://b.example/mcp' });
    const other = (await call(second))!.result.requestState;
    expect(other).not.toBe(requestState);
    for (const extra of [{ requestState, inputResponses }, { requestState: 'S1', inputResponses }, { inputResponses }, { requestState }]) {
      const a = await call(second, extra);
      expect(a?.result).toMatchObject({ isError: true, resultType: 'complete' });
      expect(a?.result.content[0].text).toMatch(/docs integration changed.*did not send the answer.*did not finish/s);
    }
    expect((await call(second, { requestState: other, inputResponses }))?.result.content[0].text).toMatch(/^answered \["S1"/);
  });

  it("an answer to a server's background task has no question state, and is passed on as it is", async () => {
    const params = { taskId: 't1', inputResponses: { r: { action: 'accept' } } };
    const a = await proxy.handle(add('docs'), { jsonrpc: '2.0', id: 1, method: 'tasks/update', params });
    expect(a?.result).toEqual({ got: params });
  });

  it('an answer goes only to the connection that asked: not after a new start (another secret) or a sign-in to the same address', async () => {
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
    type Row = ReturnType<typeof add>;
    const call = (row: Row, extra: object = {}) => proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, _meta, ...extra } });
    const ask = async (row: Row) => (await call(row))!.result.requestState;
    const answer = async (row: Row, requestState: unknown) => (await call(row, { requestState, inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } } }))!.result;
    const sent = /^answered \["S1"/;
    const refused = /did not send the answer.*Call the tool again/s;

    // The secret of the row changed, and its shared copy started again with it.
    values = { DOCS_KEY: 'account-a' };
    const keyed = svc.add({ type: 'remote', name: 'keyed', url: 'https://keyed.example/mcp', headers: { Authorization: 'Bearer ${DOCS_KEY}' } });
    const open = await ask(keyed);
    expect((await answer(keyed, open)).content[0].text).toMatch(sent);
    const child = spawnSpy.mock.results.at(-1)!.value;
    values = { DOCS_KEY: 'account-b' };
    child.kill('SIGKILL');
    await until(() => child.signalCode !== null && proxy.status(keyed)?.state !== 'connected');
    expect((await answer(keyed, open)).content[0].text).toMatch(refused);
    expect((await answer(keyed, await ask(keyed))).content[0].text).toMatch(sent);

    // Two rows with one address use one saved sign-in: a sign-in of the second changes the account of the first.
    const first = add('docs');
    const second = add('docs-2');
    const other = await ask(keyed);
    const mine = await ask(first);
    mode = 'signin-flow';
    proxy.signIn(second);
    expect((await answer(first, mine)).content[0].text).toMatch(refused);
    const during = await ask(first); // still the old account: the new one is not saved yet
    await until(() => proxy.status(second)?.state === 'connected' && starts().length === 5);
    expect((await answer(first, during)).content[0].text).toMatch(refused);
    expect((await answer(first, await ask(first))).content[0].text).toMatch(sent);
    expect((await answer(keyed, other)).content[0].text).toMatch(sent); // another address
  });

  it('while a sign-in runs, and until its process is gone, no answer goes out on any row with that address', async () => {
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
    type Row = ReturnType<typeof add>;
    const call = async (row: Row, extra: object = {}) => (await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, _meta, ...extra } }))!.result;
    const answer = (row: Row, q: any) => call(row, { requestState: q.requestState, inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } } });
    const first = add('docs');
    // Another name of the same sign-in folder (a link): the same saved account, so the address alone decides.
    fs.symlinkSync(configDir, path.join(root, 'linked-auth'));
    const linked = svc.add({ type: 'remote', name: 'docs-linked', url: URL1, env: { MCP_REMOTE_CONFIG_DIR: path.join(root, 'linked-auth') } });
    const second = add('docs-2');
    const linkedOpen = await call(linked);
    await call(first);
    mode = 'auth-slow-stop'; // the sign-in waits for the person in the browser, and does not stop at once
    proxy.signIn(second);
    await until(() => /browser/i.test(proxy.status(second)?.message ?? ''));
    const during = await call(first);
    expect(during.resultType).toBe('input_required');
    expect((await answer(first, during)).content[0].text).toMatch(/did not send the answer/);
    expect((await answer(linked, linkedOpen)).content[0].text).toMatch(/did not send the answer/);
    // The sign-in ended (here: its row was turned off): new questions work again, the ones from before do not.
    svc.setEnabled(second.id, false);
    proxy.sync();
    const run = spawnSpy.mock.results.at(-1)!.value;
    await new Promise((r) => setTimeout(r, 100));
    expect([run.exitCode, run.signalCode]).toEqual([null, null]); // still there: it could still save the sign-in
    expect((await answer(first, await call(first))).content[0].text).toMatch(/did not send the answer/);
    await until(() => run.signalCode !== null, 8000);
    await new Promise((r) => setTimeout(r, 300)); // the proxy looks every 100 ms
    expect((await answer(first, during)).content[0].text).toMatch(/did not send the answer/);
    expect((await answer(first, await call(first))).content[0].text).toMatch(/^answered \["S1"/);
  }, 15_000);

  it("a server's question to a thread that did not say it can show one is a clear tool error, never a blank success", async () => {
    const row = add('docs');
    const caps = (c: object) => ({ 'io.modelcontextprotocol/clientCapabilities': c });
    for (const _meta of [undefined, {}, caps({ roots: {} }), caps({ elicitation: { url: {} } })]) {
      const a = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { id: 'd1' }, ...(_meta ? { _meta } : {}) } });
      expect(a?.result.isError).toBe(true);
      // MCP 2026-07-28 needs the result type; an older caller does not know it.
      expect(a?.result.resultType).toBe(Object.keys(_meta ?? {}).length ? 'complete' : undefined);
      expect(a?.result.content[0].text).toMatch(/docs server asks the person to confirm this call.*cannot show the question.*did not finish/s);
      expect(a?.result.content[0].text).not.toContain('Pay plan');
    }
    const dir = path.join(root, 'logs', 'integrations');
    const log = () => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
    await until(() => log().includes('cannot show'));
    expect(log()).toMatch(/the server asked the person to confirm ask, and a caller cannot show a question: answered with an error/);
    expect(log()).not.toContain('Pay plan');
  });

  it('an empty elicitation capability means forms, so the question is passed on', async () => {
    const a = await proxy.handle(add('docs'), { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: {}, _meta: { 'io.modelcontextprotocol/clientCapabilities': { elicitation: {} } } } });
    expect(a?.result.resultType).toBe('input_required');
  });

  it('every question in one answer must be one the thread can show', async () => {
    const row = add('docs');
    const call = (elicitation: object) => proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'askBoth', arguments: {}, _meta: { 'io.modelcontextprotocol/clientCapabilities': { elicitation } } } });
    expect((await call({ form: {} }))?.result).toMatchObject({ isError: true, resultType: 'complete' });
    expect((await call({ form: {}, url: {} }))?.result.resultType).toBe('input_required');
  });

  it('a server that asks for something other than a confirmation is passed on as it is', async () => {
    const row = add('docs');
    const a = await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'askRoots', arguments: {}, _meta: { 'io.modelcontextprotocol/clientCapabilities': { roots: {} } } } });
    expect(a?.result).toEqual({ resultType: 'input_required', inputRequests: { r: { method: 'roots/list' } }, requestState: expect.any(String) });
    // The server sent no state, so it gets none back.
    const b = await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echoParams', arguments: {}, requestState: a!.result.requestState, inputResponses: { r: { roots: [] } } } });
    expect(JSON.parse(b!.result.content[0].text)).toEqual({ name: 'echoParams', arguments: {}, inputResponses: { r: { roots: [] } } });
  });

  describe('an older caller that can show a form (MCP 2025-06-18, e.g. Codex)', () => {
    beforeEach(() => { discover = '2026-07-28'; });
    const init = (row: any, key: string, elicitation?: object) =>
      proxy.handle(row, { jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: elicitation ? { elicitation } : {} } }, 'thread abcd1234', { key });

    it("gets the server's question as an elicitation/create request; its answer goes to the server with the state, and the call ends with the server's answer", async () => {
      const row = add('docs');
      await init(row, 'k1', { form: {}, url: {} });
      const asked: any[] = [];
      const a = await proxy.handle(row, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask', arguments: {} } }, 'thread abcd1234', {
        key: 'k1', ask: async (p) => { asked.push(p); return { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' }, _meta: { x: 1 } }; },
      });
      expect(asked).toEqual([{ message: 'Trash "Pay plan"?', requestedSchema: { type: 'object', properties: {} } }]);
      expect(a?.result.resultType).toBeUndefined();
      expect(a?.result.content[0].text).toBe(`answered ${JSON.stringify(['S1', { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } }])}`);
    });

    it('a no goes to the server as it is: Dispatch never answers for the caller', async () => {
      const row = add('docs');
      await init(row, 'k1', {});
      const a = await proxy.handle(row, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask', arguments: {} } }, 'thread abcd1234', { key: 'k1', ask: async () => ({ action: 'decline' }) });
      expect(a?.result.content[0].text).toBe(`answered ${JSON.stringify(['S1', { approval_choice: { action: 'decline' } }])}`);
    });

    it("the call says what the caller can show, in the new form, only for a caller that said so at initialize", async () => {
      const row = add('docs');
      await init(row, 'k1', { form: {} });
      await init(row, 'k2');
      const echo = (key: string) => proxy.handle(row, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'echoParams', arguments: {} } }, 'thread abcd1234', { key, ask: async () => null });
      expect(JSON.parse((await echo('k1'))!.result.content[0].text)._meta).toEqual({ 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } });
      expect(JSON.parse((await echo('k2'))!.result.content[0].text)._meta).toBeUndefined();
      // A caller that cannot show a question keeps the clear error.
      const b = await proxy.handle(row, { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'ask', arguments: {} } }, 'thread abcd1234', { key: 'k2', ask: async () => ({ action: 'accept' }) });
      expect(b?.result.content[0].text).toMatch(/cannot show the question/);
    });

    it('a caller that went away, or a link question, ends the call with an error and sends nothing', async () => {
      const row = add('docs');
      await init(row, 'k1', { form: {}, url: {} });
      const gone = await proxy.handle(row, { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'ask', arguments: {} } }, 'thread abcd1234', { key: 'k1', ask: async () => null });
      expect(gone?.result).toMatchObject({ isError: true });
      expect(gone?.result.content[0].text).toMatch(/got no answer.*did not finish/s);
      let asked = 0;
      const link = await proxy.handle(row, { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'askBoth', arguments: {} } }, 'thread abcd1234', { key: 'k1', ask: async () => { asked++; return { action: 'accept' }; } });
      expect(link?.result.content[0].text).toMatch(/cannot show \(a link or another request\)/);
      expect(asked).toBe(0);
    });
  });

  describe('the 2026-07-28 fields go only to a server that supports that version', () => {
    const VERSION = 'io.modelcontextprotocol/protocolVersion';
    const CAPS = 'io.modelcontextprotocol/clientCapabilities';
    type Row = ReturnType<typeof add>;
    // The caller declares a form at `initialize`, as Codex and Claude Code do after they fall back to it.
    const init = (row: Row) => proxy.handle(row, { jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: { elicitation: { form: {} } } } }, 'thread abcd1234', { key: 'k1' });
    const call = (row: Row, name = 'echoParams', extra: object = {}) => proxy.handle(row, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name, arguments: {}, ...extra } }, 'thread abcd1234', { key: 'k1', ask: async () => ({ action: 'decline' }) });
    const params = async (row: Row) => { const a = await call(row); expect(a?.error).toBeUndefined(); return JSON.parse(a!.result.content[0].text); };
    const log = () => { const dir = path.join(root, 'logs', 'integrations'); return fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join(''); };
    const probes = () => (log().match(/-> #\d+ server\/discover/g) ?? []).length;

    it.each(['2025-11-25', '2025-06-18', '2025-03-26'])('a server that agreed to %s gets the call as the caller sent it', async (version) => {
      agreed = version;
      const row = add('docs');
      expect((await init(row))?.result.protocolVersion).toBe(version);
      expect(await params(row)).toEqual({ name: 'echoParams', arguments: {} });
      // The caller's own `_meta` stays, with nothing added to it.
      expect(JSON.parse((await call(row, 'echoParams', { _meta: { progressToken: 7 } }))!.result.content[0].text)._meta).toEqual({ progressToken: 7 });
    });

    it('a server that names only older versions in server/discover gets no 2026-07-28 fields', async () => {
      discover = '2025-11-25,2025-06-18';
      const row = add('docs');
      await init(row);
      expect((await params(row))._meta).toBeUndefined();
    });

    it.each([
      ['agreed to it at initialize', '2026-07-28', ''],
      ['names it in server/discover', '2025-06-18', '2026-07-28'],
    ])('a server that %s gets them as before, and its question reaches the caller', async (_how, atInit, named) => {
      agreed = atInit; discover = named;
      const row = add('docs');
      await init(row);
      expect((await params(row))._meta).toEqual({ [VERSION]: '2026-07-28', [CAPS]: { elicitation: { form: {} } } });
      expect((await call(row, 'ask'))?.result.content[0].text).toBe('answered ["S1",{"approval_choice":{"action":"decline"}}]');
    });

    it('asks the server once for calls at the same time, and not at all for a caller that cannot show a form', async () => {
      const row = add('docs');
      await proxy.handle(row, { jsonrpc: '2.0', id: 'i', method: 'initialize', params: {} }, 'thread abcd1234', { key: 'k2' });
      await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'readThing' } }, 'thread abcd1234', { key: 'k2', ask: async () => null });
      await until(() => /<- #\d+ tools\/call readThing/.test(log()));
      expect(probes()).toBe(0);
      await init(row);
      await Promise.all([params(row), params(row), params(row)]);
      await params(row);
      await until(() => (log().match(/<- #\d+ tools\/call echoParams/g) ?? []).length === 4);
      expect(probes()).toBe(1);
    });

    it('asks again after a while when the server said no, and after a restart of the shared copy', async () => {
      const row = add('docs');
      await init(row);
      expect((await params(row))._meta).toBeUndefined();
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 11 * 60_000);
      try { await params(row); } finally { clock.mockRestore(); }
      await until(() => probes() === 2);

      discover = '2026-07-28'; // the server was updated, and the shared copy started again
      const child = spawnSpy.mock.results.at(-1)!.value;
      child.kill('SIGKILL');
      await until(() => proxy.status(row)?.state !== 'connected');
      expect((await params(row))._meta?.[VERSION]).toBe('2026-07-28');
    });
  });

  it('the tool call time limit is 2 minutes, and DISPATCH_INTEGRATION_CALL_TIMEOUT_MS changes it', () => {
    expect(toolCallTimeoutMs({})).toBe(120_000);
    expect(toolCallTimeoutMs({ DISPATCH_INTEGRATION_CALL_TIMEOUT_MS: '300000' })).toBe(300_000);
    expect(toolCallTimeoutMs({ DISPATCH_INTEGRATION_CALL_TIMEOUT_MS: 'soon' })).toBe(120_000);
    expect(toolCallTimeoutMs({ DISPATCH_INTEGRATION_CALL_TIMEOUT_MS: '5' })).toBe(120_000);
    // Above 2^31 - 1 ms Node would fire the timer at once.
    expect(toolCallTimeoutMs({ DISPATCH_INTEGRATION_CALL_TIMEOUT_MS: '2147483647' })).toBe(2_147_483_647);
    expect(toolCallTimeoutMs({ DISPATCH_INTEGRATION_CALL_TIMEOUT_MS: '2147483648' })).toBe(120_000);
  });

  it('a secret in a caller value is redacted before the value is cut for the log', async () => {
    const secret = `s3cr3t${'q'.repeat(100)}`;
    values = { TOKEN: secret };
    const row = svc.add({ type: 'remote', name: 'docs', url: URL1, headers: { Authorization: 'Bearer ${TOKEN}' } });
    await proxy.handle(row, { jsonrpc: '2.0', id: 'i', method: 'initialize', params: {} }, 'thread abcd1234');
    const r = await proxy.handle(row, { jsonrpc: '2.0', id: `x-${secret}`, method: 'tools/call', params: { name: 'readThing', arguments: {} } }, 'thread abcd1234');
    expect(r?.result).toBeTruthy();
    const dir = path.join(root, 'logs', 'integrations');
    const log = fs.readdirSync(dir).filter((f) => f.startsWith('docs-shared.')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('');
    expect(log).toMatch(/tools\/call readThing from thread abcd1234 id x-/);
    expect(log).not.toContain('s3cr3tqqqq');
  });

  it('a log line holds a caller value on one short line', () => {
    expect(logSafe('a\nb\rc')).toBe('a b c');
    expect(logSafe('x'.repeat(200))).toHaveLength(80);
    expect(logSafe({ a: 1 })).toBe('{"a":1}');
  });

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
    // No token was ever saved: the first-time words, not "asked for a new sign-in".
    expect(proxy.status(row)).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/not signed in yet/) });
    expect(changed).toContain('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(spawnSpy).toHaveBeenCalledTimes(1);
  });

  it('a row that had a sign-in and is refused mid-run says the server asked for a new sign-in', async () => {
    mode = 'auth';
    signIn();
    const row = add('docs');
    await proxy.handle(row, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await until(() => proxy.status(row)?.state === 'needs_sign_in');
    expect(proxy.status(row)).toMatchObject({ state: 'needs_sign_in', message: expect.stringMatching(/asked for a new sign-in/) });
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
    // No client id: turning OAuth off, or adding a client id, are both ways on.
    expect(proxy.status(svc.list()[0])?.message).toMatch(/turn off "Signs in with OAuth".*client ID/);
    await new Promise((r) => setTimeout(r, 200));
    expect(spawnSpy).toHaveBeenCalledTimes(1); // no normal copy after it
  });

  it('Sign in on a pinned row whose token has no scope record removes that token before the mcp-remote run', async () => {
    const tokenFile = path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`);
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' }));
    const row = add('docs', { oauth: true, scopes: 'read:a' });
    expect(svc.signInOf(row)).toMatchObject({ reason: 'scopes_changed' });
    proxy.signIn(row);
    await until(() => starts().length === 1);
    expect(fs.existsSync(tokenFile)).toBe(false);
    expect(starts()[0].argv).toContain('--auth-timeout');
  });

  it('an old token that cannot be removed: the card says so and no mcp-remote run starts', async () => {
    const tokenFile = path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`);
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r' }));
    const row = add('docs', { oauth: true, scopes: 'read:a' });
    fs.chmodSync(configDir, 0o500); // no delete in the folder
    try {
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'error');
      expect(proxy.status(svc.list()[0])?.message).toMatch(/could not be removed \(EACCES\)/);
      expect(spawnSpy).not.toHaveBeenCalled();
    } finally { fs.chmodSync(configDir, 0o700); }
  });

  it('Sign in leaves a token alone when its scopes match', async () => {
    const tokenFile = path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`);
    fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'a', token_type: 'Bearer', refresh_token: 'r', requested_scope: 'read:a' }));
    const row = add('docs', { oauth: true, scopes: 'read:a' });
    mode = 'signin-flow';
    proxy.signIn(row);
    await until(() => proxy.status(svc.list()[0])?.state === 'connected');
    expect(fs.existsSync(tokenFile)).toBe(true);
  });

  describe('Sign in on a row with a client id: the daemon signs in itself', () => {
    const SCOPES = 'scope.read scope.file';
    let port: number;
    let opened: string[];
    let tokenPosts: URLSearchParams[];
    let metadata: boolean;
    let browserAnswers: boolean;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const fakeFetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (!metadata) return json({}, 404);
      if (u === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') return json({ resource: URL1, authorization_servers: ['https://auth.example.com/'] });
      if (u === 'https://auth.example.com/.well-known/oauth-authorization-server') {
        return json({ issuer: 'https://auth.example.com', authorization_endpoint: 'https://auth.example.com/authorize', token_endpoint: 'https://auth.example.com/token', token_endpoint_auth_methods_supported: ['client_secret_post'], code_challenge_methods_supported: ['S256'] });
      }
      if (u === 'https://auth.example.com/token' && init?.method === 'POST') {
        tokenPosts.push(new URLSearchParams(String(init.body)));
        return json({ access_token: 'access-tok-xyz', token_type: 'Bearer', expires_in: 3600, refresh_token: 'refresh-tok-xyz' });
      }
      return json({}, 404);
    }) as typeof fetch;
    const openBrowser = async (url: string) => {
      opened.push(url);
      if (!browserAnswers) return true;
      const a = new URL(url);
      const cb = a.searchParams.get('redirect_uri')!.replace(/\/\/[^:/]+:/, '//127.0.0.1:');
      await fetch(`${cb}?code=code-xyz&state=${a.searchParams.get('state')}`).then((r) => r.text());
      return true;
    };
    const makeDirect = () => {
      proxy.stopAll();
      spawnSpy = vi.fn((cmd: string, args: string[], o: any) => spawn(cmd, args, { ...o, env: { ...o.env, FAKE_MODE: mode, FAKE_RECORD: record, FAKE_SECRET_NAME: 'CLIENT_SECRET' } }));
      proxy = new SharedIntegrations({
        list: () => svc.list(), signInOf: (i) => svc.signInOf(i), signInDirOf: (i) => svc.signInDirOf(i),
        resolve: async (names) => Object.fromEntries(names.filter((n) => n in values).map((n) => [n, values[n]])),
        dataDir: root, env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] },
        startTimeoutMs: 5_000, signInTimeoutMs: 5_000, callTimeoutMs: 5_000, retryAfterMs: 0, fetch: fakeFetch, openBrowser,
      });
    };
    beforeEach(async () => {
      const s = (await import('node:net')).createServer();
      await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
      port = (s.address() as any).port;
      await new Promise<void>((r) => s.close(() => r()));
      opened = []; tokenPosts = []; metadata = true; browserAnswers = true;
      values = { CLIENT_SECRET: 'the-client-secret' };
      makeDirect();
    });

    it('a server that asks for no sign-in on connect still gets one: token saved, then only the normal copy starts', async () => {
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      expect(proxy.signIn(row)).toMatchObject({ state: 'signing_in' });
      await until(() => proxy.status(svc.list()[0])?.state === 'connected');
      expect(proxy.status(svc.list()[0])).toMatchObject({ state: 'connected', signedInAt: expect.any(String), tools: 2 });
      expect(new URL(opened[0]).searchParams.get('client_id')).toBe('cid-1');
      expect(tokenPosts[0].get('client_secret')).toBe('the-client-secret');
      expect(svc.signInOf(svc.list()[0])).toMatchObject({ state: 'signed_in' });
      const saved = JSON.parse(fs.readFileSync(path.join(configDir, `${serverUrlHash(URL1, {})}_tokens.json`), 'utf8'));
      expect(saved).toMatchObject({ requested_scope: SCOPES, issuer: 'https://auth.example.com' });
      // No mcp-remote sign-in run: one spawn, the normal copy behind the no-browser folder.
      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const [normal] = starts();
      expect(normal.argv).not.toContain('--auth-timeout');
      expect(normal.path.split(path.delimiter)[0]).toBe(noBrowserDir(root));
      // The row's log has the run and no secret, code or token.
      const logs = fs.readdirSync(path.join(root, 'logs', 'integrations')).map((f) => fs.readFileSync(path.join(root, 'logs', 'integrations', f), 'utf8')).join('\n');
      expect(logs).toMatch(/sign-in in the daemon started/);
      expect(logs).not.toMatch(/the-client-secret|access-tok-xyz|refresh-tok-xyz|code-xyz/);
    });

    it('a server with no protected-resource metadata falls back to the mcp-remote run, and the card does not say to turn OAuth off', async () => {
      metadata = false;
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'error');
      const msg = proxy.status(svc.list()[0])?.message ?? '';
      expect(msg).toMatch(/not complete.*publishes no OAuth sign-in details/);
      expect(msg).not.toMatch(/turn off/i);
      expect(opened).toEqual([]);
      expect(starts()[0].argv).toContain('--auth-timeout'); // the mcp-remote sign-in run
    });

    it('a row turned off during the browser wait ends the sign-in: no copy starts and the port is free', async () => {
      browserAnswers = false;
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => opened.length === 1);
      expect(proxy.status(svc.list()[0])?.message).toMatch(/browser window/);
      svc.setEnabled(row.id, false);
      proxy.sync();
      await new Promise((r) => setTimeout(r, 300));
      expect(spawnSpy).not.toHaveBeenCalled();
      const s = (await import('node:net')).createServer();
      await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(port, '127.0.0.1', () => res()); });
      await new Promise<void>((r) => s.close(() => r()));
    });

    it('a second click during the browser wait changes nothing: one browser, one listener', async () => {
      browserAnswers = false;
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => opened.length === 1);
      expect(proxy.signIn(svc.list()[0])).toMatchObject({ state: 'signing_in' });
      await new Promise((r) => setTimeout(r, 200));
      expect(opened).toHaveLength(1);
      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('a change to the row\'s sign-in settings during the browser wait ends that sign-in', async () => {
      browserAnswers = false;
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => opened.length === 1);
      svc.updateAuth(row.id, { oauth: true, clientId: 'cid-2', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.sync();
      await new Promise((r) => setTimeout(r, 300));
      expect(spawnSpy).not.toHaveBeenCalled();
      const s = (await import('node:net')).createServer();
      await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(port, '127.0.0.1', () => res()); });
      await new Promise<void>((r) => s.close(() => r()));
    });

    it('with the shared copy switched off, the daemon sign-in saves the token and starts no copy', async () => {
      proxy.stopAll();
      proxy = new SharedIntegrations({
        list: () => svc.list(), signInOf: (i) => svc.signInOf(i), signInDirOf: (i) => svc.signInDirOf(i),
        resolve: async (names) => Object.fromEntries(names.filter((n) => n in values).map((n) => [n, values[n]])),
        dataDir: root, env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] },
        startTimeoutMs: 5_000, signInTimeoutMs: 5_000, retryAfterMs: 0, fetch: fakeFetch, openBrowser, serving: () => false,
      });
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'idle' && tokenPosts.length === 1);
      await new Promise((r) => setTimeout(r, 200));
      expect(svc.signInOf(svc.list()[0]).state).toBe('signed_in');
      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('a failed sign-in (the port is taken), then a second click that works', async () => {
      const net = await import('node:net');
      const blocker = net.createServer();
      await new Promise<void>((r) => blocker.listen(port, '127.0.0.1', () => r()));
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'error');
      expect(proxy.status(svc.list()[0])?.message).toMatch(new RegExp(`port ${port} is in use`));
      expect(opened).toEqual([]);
      await new Promise<void>((r) => blocker.close(() => r()));
      proxy.signIn(svc.list()[0]);
      await until(() => proxy.status(svc.list()[0])?.state === 'connected');
      expect(proxy.status(svc.list()[0])?.state).toBe('connected');
      expect(spawnSpy).toHaveBeenCalledTimes(1);
    });

    it('metadata the daemon cannot reach: a try-again message, and no mcp-remote run', async () => {
      proxy.stopAll();
      const down = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
      proxy = new SharedIntegrations({
        list: () => svc.list(), signInOf: (i) => svc.signInOf(i), signInDirOf: (i) => svc.signInDirOf(i),
        resolve: async (names) => Object.fromEntries(names.filter((n) => n in values).map((n) => [n, values[n]])),
        dataDir: root, env: { PATH: process.env.PATH }, spawn: spawnSpy as never, command: { command: process.execPath, args: [FAKE] },
        startTimeoutMs: 5_000, signInTimeoutMs: 5_000, retryAfterMs: 0, fetch: down, openBrowser,
      });
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', scopes: SCOPES, callbackPort: port });
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'error');
      expect(proxy.status(svc.list()[0])?.message).toMatch(/could not reach.*try again/i);
      expect(spawnSpy).not.toHaveBeenCalled();
    });

    it('a client secret Doppler does not have: the card says so and no browser opens', async () => {
      values = {};
      const row = add('drive', { oauth: true, clientId: 'cid-1', clientSecret: '${CLIENT_SECRET}', callbackPort: port });
      proxy.signIn(row);
      await until(() => proxy.status(svc.list()[0])?.state === 'error');
      expect(proxy.status(svc.list()[0])?.message).toMatch(/Cannot resolve \$\{CLIENT_SECRET\}/);
      expect(opened).toEqual([]);
    });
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
