// `x-dispatch-turn-source` end to end (capability turn-source-v1, sessions/turn-source.ts): the daemon
// app with its real routes, a stand-in platform behind `fetch`, and threads that call a company tool
// with their own keys. The header names who started the turn the calling thread runs now:
//   - the person's own message (the owner's credential, `source: "user"`)        -> user
//   - a message another thread sent (message_thread, with that thread's key)      -> thread:<sender>
//   - any turn of a thread a host's automation run started                        -> automation
//   - a thread with no recorded turn                                              -> system
// and a thread cannot set the header itself.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { configurePairLimiter } from '../../src/auth/key-rules.js';
import { KeysManager } from '../routes/keys-manager.js';

const ENV = { OS_BASE_URL: 'https://platform.test', OS_BOX_TOKEN: 'outbound-token', DISPATCH_OWNER_EMAIL: 'person@example.com' };
const CONNECTIONS = {
  // The developer profile: under the business profile a thread key cannot message a thread at all
  // (profile/business-routes.ts), so message_thread is a developer-profile path.
  servers: [], env: {}, needsConsent: [], entitled: ['crm'], profile: 'developer',
  osPublicUrl: 'https://platform.test', osTools: { url: 'https://platform.test/api/dispatch/mcp' },
};

describe('x-dispatch-turn-source on the calls a thread makes to the platform', () => {
  const saved: Record<string, string | undefined> = {};
  const realFetch = globalThis.fetch;
  let db: Database.Database;
  let app: any;
  let server: http.Server;
  let base: string;
  let tmp: string;
  let seen: Record<string, string>[];

  beforeAll(() => { for (const k of Object.keys(ENV)) saved[k] = process.env[k]; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  beforeEach(async () => {
    Object.assign(process.env, ENV);
    configureRefusalLog({ log: () => {} });
    configurePairLimiter();
    seen = [];
    // The stand-in platform: the connections answer, and one MCP endpoint that records the headers it got.
    vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url instanceof Request ? url.url : url);
      if (!u.startsWith('https://platform.test')) return realFetch(url as any, init);
      if (u.endsWith('/api/dispatch/connections')) return new Response(JSON.stringify(CONNECTIONS), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.endsWith('/api/dispatch/mcp')) {
        const h = init?.headers as Record<string, string>;
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.method === 'tools/call') seen.push({ ...h });
        const result = body.method === 'tools/list'
          ? { tools: [{ name: 'crm_get_customer', system: 'crm', inputSchema: { type: 'object' } }] }
          : { content: [{ type: 'text', text: 'ok' }] };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    }));
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turn-source-')));
    db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true, secretsDir: tmp, managers: new Map([['claude-code', new KeysManager().asManager()], ['codex', new KeysManager().asManager()]]) });
    sessionsDb.create(db, { id: 'P', provider: 'claude-code', name: 'proj', workingDir: tmp });
    const mk = (id: string, origin: any = null) => terminalsDb.create(db, { id, sessionId: 'P', type: 'claude-code', label: id, config: { transport: 'structured' }, origin });
    mk('person'); mk('target'); mk('peer'); mk('quiet');
    // A Codex thread: its key cannot be bound to it alone (providers/codex.ts, keyBound: false).
    terminalsDb.create(db, { id: 'cdx', sessionId: 'P', type: 'codex', label: 'cdx', config: { transport: 'structured' } });
    mk('auto', { kind: 'automation', id: 'nightly-report', runId: 'run-1' });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    // The owner asks the box to read the platform's answer now (it knows the tools URL after this).
    expect((await realFetch(`${base}/api/os/connections/refresh`, { method: 'POST' })).status).toBe(200);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await new Promise<void>((r) => server.close(() => r()));
    // The database stays open: the daemon's background work may still read it after the test (as in the other app tests).
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const key = (id: string): string => app.locals.keys.mint({ kind: 'thread', terminalId: id }).key;
  const send = (to: string, body: unknown, auth?: string) => realFetch(`${base}/api/terminals/${to}/message`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body),
  });
  /** The thread calls a company tool with its own key; returns the turn source the platform got. */
  const toolCall = async (id: string, extra: Record<string, string> = {}): Promise<string | undefined> => {
    const before = seen.length;
    const r = await realFetch(`${base}/api/os/mcp/crm`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key(id)}`, ...extra },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_customer', arguments: {} } }),
    });
    expect(r.status).toBe(200);
    expect(seen.length).toBe(before + 1);
    expect(seen[before]['x-dispatch-thread-id']).toBe(id);
    return seen[before]['x-dispatch-turn-source'];
  };

  test('a turn the person started: user', async () => {
    expect((await send('person', { content: 'look up the customer', source: 'user' })).status).toBe(204);
    expect(await toolCall('person')).toBe('user');
  });

  test("the person's turn in a Codex thread: user-unbound, never user (its key is not bound to it alone)", async () => {
    expect((await send('cdx', { content: 'look up the customer', source: 'user' })).status).toBe(204);
    expect(await toolCall('cdx')).toBe('user-unbound');
    // The other sources of a Codex thread are unchanged.
    app._sessionService.turnSources.onStatus('cdx', 'working');
    app._sessionService.turnSources.onStatus('cdx', 'idle');
    expect((await send('cdx', { content: 'from the peer' }, key('peer'))).status).toBe(204);
    expect(await toolCall('cdx')).toBe('thread:peer');
  });

  test('a turn another thread started with message_thread: thread:<sender>, even when the person spoke first', async () => {
    expect((await send('target', { content: 'please change the customer' }, key('peer'))).status).toBe(204);
    expect(await toolCall('target')).toBe('thread:peer');
    // The person's message joins the queue while the peer's turn is open: the turn is still the peer's.
    expect((await send('target', { content: 'and me too', source: 'user' })).status).toBe(204);
    expect(await toolCall('target')).toBe('thread:peer');
    // A key may not claim the person's words.
    expect((await send('person', { content: 'as the person', source: 'user' }, key('peer'))).status).toBe(403);
  });

  test("a turn of a host's automation run: automation, even with source user", async () => {
    expect((await send('auto', { content: 'run the report', source: 'user' })).status).toBe(204);
    expect(await toolCall('auto')).toBe('automation');
  });

  test('no recorded turn: system; and the thread cannot set the header itself', async () => {
    expect(await toolCall('quiet', { 'x-dispatch-turn-source': 'user' })).toBe('system');
  });

  test('the turn settles: the next turn is counted again from its own source', async () => {
    const svc = app._sessionService;
    expect((await send('target', { content: 'from the peer' }, key('peer'))).status).toBe(204);
    svc.turnSources.onStatus('target', 'working');
    expect(await toolCall('target')).toBe('thread:peer');
    svc.turnSources.onStatus('target', 'idle');
    expect((await send('target', { content: 'now me', source: 'user' })).status).toBe(204);
    expect(await toolCall('target')).toBe('user');
  });
});
