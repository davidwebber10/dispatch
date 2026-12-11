// The shared copy of a remote integration (integrations/shared-proxy.ts) through its routes:
// the thread route POST /api/integrations/mcp/:name, Sign in, the sign-in settings, and the status on the list.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-mcp-remote.mjs', import.meta.url));

describe('shared integration routes', () => {
  let root: string;
  let app: any;
  let key: string;
  let id: string;

  beforeEach(async () => {
    configureRefusalLog({ log: () => {} });
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'intg-shared-'));
    fs.mkdirSync(path.join(root, 'auth'));
    const db = new Database(':memory:'); initSchema(db);
    sessionsDb.create(db, { id: 'S', provider: 'claude-code', name: 's', workingDir: '/tmp' });
    terminalsDb.create(db, { id: 'w', sessionId: 'S', type: 'claude-code', label: 'w', config: { transport: 'structured', role: 'agent' } });
    terminalsDb.create(db, { id: 'rr', sessionId: 'S', type: 'claude-code', label: 'rr', config: { transport: 'structured', role: 'agent', roleRun: 'nightly' } });
    app = createApp({ db, skipPty: true, secretsDir: root, sharedIntegrations: { bridgePath: '/dist/bridge.js', command: { command: process.execPath, args: [FAKE] }, mcpRemoteConfigDir: path.join(root, 'auth'),
      // The check at add time asks the server once: here it answers without a sign-in, and never over the network.
      fetch: (async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch } });
    key = app.locals.keys.mint({ kind: 'thread', terminalId: 'w' }).key;
    const add = await request(app).post('/api/integrations').send({ type: 'remote', name: 'docs', url: 'https://mcp.example.com/mcp', auth: { hiddenTools: ['delete*'] } });
    expect(add.status).toBe(200);
    id = add.body.id;
  });
  afterEach(async () => {
    // Turning the row off stops its shared copy.
    await request(app).patch(`/api/integrations/${id}`).send({ enabled: false });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const rpc = (body: unknown, auth: string | null = key, name = 'docs') => {
    const r = request(app).post(`/api/integrations/mcp/${name}`).send(body as object);
    return auth ? r.set('Authorization', `Bearer ${auth}`) : r;
  };

  it('the shared copy log names the calling thread and its id, also when the thread hangs up before its answer', async () => {
    await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'readThing', arguments: {} } });
    // A call that gets no answer, from a thread that gives up first.
    await rpc({ jsonrpc: '2.0', id: 'gone-1', method: 'tools/call', params: { name: 'stall', arguments: {} } }).timeout(300).catch(() => null);
    const find = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? find(path.join(dir, d.name)) : d.name.startsWith('docs-shared.') ? [path.join(dir, d.name)] : []));
    let log = '';
    const end = Date.now() + 4000;
    while (Date.now() < end && !(log = find(root).map((f) => fs.readFileSync(f, 'utf8')).join('')).includes('closed its request')) await new Promise((r) => setTimeout(r, 25));
    expect(log).toMatch(/\[dispatch\] <- #\d+ tools\/call readThing from thread w id 2 in \d+ ms: ok/);
    expect(log).toMatch(/\[dispatch\] -> #\d+ tools\/call stall from thread w id gone-1/);
    expect(log).toMatch(/\[dispatch\] thread w closed its request \(id gone-1\) before the answer was sent/);
  });

  it('a thread with its key calls the shared copy; hidden tools are left out', async () => {
    const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    expect(init.status).toBe(200);
    expect(init.body.result.capabilities.tools.listChanged).toBe(true);
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(list.body).toEqual({ jsonrpc: '2.0', id: 2, result: { tools: [expect.objectContaining({ name: 'readThing' })] } });
    const batch = await rpc([{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'readThing', arguments: {} } }, { jsonrpc: '2.0', method: 'notifications/initialized' }]);
    expect(batch.body).toEqual([{ jsonrpc: '2.0', id: 3, result: { content: [{ type: 'text', text: 'called readThing {}' }] } }]);
    const note = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(note.status).toBe(202);
  });

  it('the owner, a caller with no key, an unknown or turned-off row: refused', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, null)).status).toBe(403);
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, key, 'nope')).status).toBe(404);
    await request(app).patch(`/api/integrations/${id}`).send({ enabled: false });
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(404);
  });

  it('Chat\'s key may call it too', async () => {
    const chat = app.locals.keys.mint({ kind: 'chat', startedBy: 'user' }).key;
    const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, chat);
    expect(list.status).toBe(200);
    expect(list.body.result.tools).toHaveLength(1);
  });

  it('a request relayed by a proxy on this machine is refused; any Chat key may call (its tools file decides)', async () => {
    const report = app.locals.keys.mint({ kind: 'chat', startedBy: 'report' }).key;
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, report)).status).toBe(200);
    for (const [h, v] of [['X-Forwarded-For', '203.0.113.9'], ['Forwarded', 'for=203.0.113.9'], ['Tailscale-User-Login', 'a@example.com']]) {
      const r = await request(app).post('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`).set(h, v).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(r.status).toBe(403);
    }
    const host = await request(app).post('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`).set('Host', 'dispatch.example.ts.net').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(host.status).toBe(403);
    const stream = await request(app).get('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`).set('Accept', 'text/event-stream').set('X-Forwarded-For', '203.0.113.9');
    expect(stream.status).toBe(403);
  });

  it('a role run may call it; a tool call body above 1 MiB is not refused by the body cap', async () => {
    const rr = app.locals.keys.mint({ kind: 'thread', terminalId: 'rr' }).key;
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, rr)).status).toBe(200);
    const big = 'x'.repeat(1_200_000);
    const r = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'readThing', arguments: { big } } });
    expect(r.status).toBe(200);
    expect(r.body.result.content[0].text).toContain('called readThing');
  });

  it('the event stream carries tools/list_changed from the server to a thread', async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const port = (server.address() as any).port;
    const ac = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/integrations/mcp/docs`, { headers: { authorization: `Bearer ${key}`, accept: 'text/event-stream' }, signal: ac.signal });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      // The first use connects the shared copy, which announces its tools.
      void fetch(`http://127.0.0.1:${port}/api/integrations/mcp/docs`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      let text = '';
      const end = Date.now() + 5000;
      while (!text.includes('notifications/tools/list_changed') && Date.now() < end) {
        const { value, done } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      expect(text).toContain('notifications/tools/list_changed');
    } finally { ac.abort(); server.close(); }
  });

  it('a batch above 32 messages is refused; X-Forwarded-Proto alone marks a relayed request', async () => {
    const many = Array.from({ length: 33 }, (_, n) => ({ jsonrpc: '2.0', id: n, method: 'ping' }));
    expect((await rpc(many)).status).toBe(400);
    const r = await request(app).post('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`).set('X-Forwarded-Proto', 'https').send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(r.status).toBe(403);
  });

  it('GET without the event-stream Accept header is 405; DELETE is 405', async () => {
    expect((await request(app).get('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`)).status).toBe(405);
    expect((await request(app).delete('/api/integrations/mcp/docs').set('Authorization', `Bearer ${key}`)).status).toBe(405);
  });

  it('the owner\'s list has each remote row\'s status; a thread key\'s list does not', async () => {
    await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const owner = await request(app).get('/api/integrations');
    expect(owner.body.integrations[0].status).toMatchObject({ state: 'connected', tools: 1, lastStart: { ok: true } });
    const thread = await request(app).get('/api/integrations').set('Authorization', `Bearer ${key}`);
    expect(thread.body.integrations[0].status).toBeUndefined();
  });

  it('PATCH sets the sign-in settings (owner only); a bad value is a 400; OAuth with no sign-in shows "needs sign-in"', async () => {
    const bad = await request(app).patch(`/api/integrations/${id}`).send({ auth: { clientSecret: 'typed-in' } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/\$\{NAME\}/);
    const ok = await request(app).patch(`/api/integrations/${id}`).send({ auth: { oauth: true, scopes: 'read:a' } });
    expect(ok.status).toBe(200);
    expect(ok.body.auth).toEqual({ oauth: true, scopes: 'read:a' });
    expect(ok.body.status).toMatchObject({ state: 'needs_sign_in' });
    const asThread = await request(app).patch(`/api/integrations/${id}`).set('Authorization', `Bearer ${key}`).send({ auth: null });
    expect(asThread.status).toBe(403);
    expect((await request(app).patch(`/api/integrations/${id}`).send({})).status).toBe(400);
  });

  it('POST sign-in starts a sign-in run (owner only); a local command row cannot sign in', async () => {
    const res = await request(app).post(`/api/integrations/${id}/sign-in`);
    expect(res.status).toBe(200);
    expect(res.body.status.state).toMatch(/signing_in|connected/);
    expect((await request(app).post(`/api/integrations/${id}/sign-in`).set('Authorization', `Bearer ${key}`)).status).toBe(403);
    const local = await request(app).post('/api/integrations').send({ type: 'stdio', name: 'loc', command: 'x' });
    expect((await request(app).post(`/api/integrations/${local.body.id}/sign-in`)).status).toBe(400);
    expect((await request(app).post('/api/integrations/missing/sign-in')).status).toBe(404);
  });
});
