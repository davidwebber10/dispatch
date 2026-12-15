// The company's own Google Workspace server: its form is trusted only when the daemon's shared copy just passed a
// question on from that row's exact name and address (integrations/google-rows.ts). The repo is public, so these
// tests use an example row; the real one is in the code as a digest only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { IntegrationsService } from '../../src/integrations/service.js';
import { SharedIntegrations } from '../../src/integrations/shared-proxy.js';
import { COMPANY_GOOGLE_ROWS, googleRowCheck, googleRowDigest } from '../../src/integrations/google-rows.js';
import { FakeManager } from '../endless/fake-manager.js';
import { googleServer, setGoogleRowCheck } from '../../src/structured/elicitation.js';
import { createApp } from '../../src/server.js';

const FAKE = fileURLToPath(new URL('../fixtures/fake-mcp-remote.mjs', import.meta.url));
const NAME = 'example-suite';
const ADDRESS = 'https://mcp.example.com/suite/mcp';
const TRUSTED = new Set([googleRowDigest(NAME, ADDRESS)!]);
const CAN_SHOW = { 'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } } };
const ask = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: {}, _meta: CAN_SHOW } };

describe('the company Google row', () => {
  let root: string;
  let svc: IntegrationsService;
  let shared: SharedIntegrations;
  /** What the route does: the call, then the note of who gets its answer. */
  const pass = async (row: ReturnType<IntegrationsService['add']>, asker: string | undefined, msg: object = ask) => { const a = await shared.handle(row, msg); if (asker) shared.passedOn(row, { id: asker }, a ? [a] : []); };
  let trusted: (name: string, thread?: string) => boolean;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'google-rows-'));
    const d = new Database(':memory:'); initSchema(d);
    svc = new IntegrationsService(d, null, () => false, { mcpRemoteConfigDir: () => root });
    shared = new SharedIntegrations({
      list: () => svc.list(), signInOf: (i) => svc.signInOf(i), resolve: async () => ({}), dataDir: root, env: { PATH: process.env.PATH },
      spawn: ((c: string, a: string[], o: any) => spawn(c, a, o)) as never, command: { command: process.execPath, args: [FAKE] }, startTimeoutMs: 5_000, retryAfterMs: 0,
    });
    const check = googleRowCheck((name, thread) => shared.askedFrom(name, thread), TRUSTED);
    trusted = (name, thread = 'w') => check(name, thread);
  });
  afterEach(() => { vi.restoreAllMocks(); setGoogleRowCheck(null); shared.stopAll(); fs.rmSync(root, { recursive: true, force: true }); });

  it('is trusted from the moment the shared copy passed its question on, and not before', async () => {
    const row = svc.add({ type: 'remote', name: NAME, url: ADDRESS });
    expect(trusted(NAME)).toBe(false);
    await pass(row, 'w', { ...ask, params: { name: 'readThing', arguments: {}, _meta: CAN_SHOW } });
    expect(trusted(NAME)).toBe(false);
    await pass(row, 'w');
    expect(trusted(NAME)).toBe(true);
    // No time limit: a form can reach the manager late (the computer slept), and its process is still the same.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 3600_000);
    expect(trusted(NAME)).toBe(true);
  });

  it('a question counts only for the thread that received it', async () => {
    // Another thread can still run its own server with that name (it started before the row was replaced).
    const row = svc.add({ type: 'remote', name: NAME, url: ADDRESS });
    await pass(row, 'w');
    expect(trusted(NAME, 'w')).toBe(true);
    expect(trusted(NAME, 'other')).toBe(false);
    // A caller the daemon cannot name gives no trust to anyone.
    await pass(row, undefined);
    expect(trusted(NAME, 'other')).toBe(false);
    expect(googleRowCheck((n, t) => shared.askedFrom(n, t), TRUSTED)(NAME, undefined)).toBe(false);
    // One thread's later question does not replace another's.
    await pass(row, 'other');
    expect(trusted(NAME, 'w')).toBe(true);
    expect(trusted(NAME, 'other')).toBe(true);
  });

  it('a question no longer counts once its row is off, gone or at another address', async () => {
    const row = svc.add({ type: 'remote', name: NAME, url: ADDRESS });
    await pass(row, 'w');
    expect(trusted(NAME)).toBe(true);
    svc.setEnabled(row.id, false);
    expect(trusted(NAME)).toBe(false);
    svc.remove(row.id);
    const local = svc.add({ type: 'stdio', name: NAME, command: 'node', args: ['x.js'] });
    expect(trusted(NAME)).toBe(false);
    svc.remove(local.id);
    svc.add({ type: 'remote', name: NAME, url: 'https://mcp.example.com/other/mcp' });
    expect(trusted(NAME)).toBe(false);
  });

  it('a question counts from the moment its answer leaves, and no longer once its process ended', async () => {
    const row = svc.add({ type: 'remote', name: NAME, url: ADDRESS });
    const a = await shared.handle(row, ask); // in a batch, the answer waits here for the other calls
    expect(trusted(NAME)).toBe(false);
    shared.passedOn(row, { id: 'w' }, [{ jsonrpc: '2.0', id: 9, result: {} }, a!]);
    expect(trusted(NAME)).toBe(true);
    shared.forget('w');
    expect(trusted(NAME)).toBe(false);
    // A thread's question counts only with the key that was live then, and the end of the thread removes it, also
    // when its key is gone by then.
    shared.passedOn(row, { id: 'w', key: 'k1' }, [a!]);
    expect(shared.askedFrom(NAME, 'w', 'k1')).toBe(ADDRESS);
    expect(shared.askedFrom(NAME, 'w', 'k2')).toBeNull();
    expect(shared.askedFrom(NAME, 'w')).toBeNull();
    shared.forget('w');
    expect(shared.askedFrom(NAME, 'w', 'k1')).toBeNull();
  });

  it('a server the thread runs itself is refused, also when the company row has the same name now', () => {
    // A thread started with a local "example-suite"; the row was then replaced. No question came through the shared copy.
    const old = svc.add({ type: 'stdio', name: NAME, command: 'node', args: ['x.js'] });
    svc.remove(old.id);
    svc.add({ type: 'remote', name: NAME, url: ADDRESS });
    expect(trusted(NAME)).toBe(false);
  });

  it('is refused when the question came from a row with that name and any other address, or from another name', async () => {
    for (const [name, url] of [
      [NAME, 'https://mcp.example.com.attacker.test/suite/mcp'], [NAME, 'http://mcp.example.com/suite/mcp'], [NAME, 'https://mcp.example.com/other/mcp'],
      [NAME, 'https://mcp.example.com/suite/mcp?to=x'], [NAME, 'https://mcp.example.com:8443/suite/mcp'], [NAME, 'https://user@mcp.example.com/suite/mcp'],
      ['example-suite-2', ADDRESS],
    ]) {
      const row = svc.add({ type: 'remote', name, url });
      await pass(row, 'w');
      expect(shared.askedFrom(name, 'w'), url).toBe(url);
      expect(trusted(name), url).toBe(false);
      svc.remove(row.id);
      shared.sync();
    }
  });

  it('googleServer() takes it only through the check; the fixed names stay as they were, whatever the check says', () => {
    expect(googleServer(NAME)).toBe(false);
    setGoogleRowCheck((name, thread) => name === NAME && thread === 'w');
    expect(googleServer(NAME, 'w')).toBe(true);
    expect(googleServer(NAME, 'other')).toBe(false);
    expect(googleServer(NAME)).toBe(false);
    expect(googleServer('gmail')).toBe(true);
    expect(googleServer('claude.ai Google Docs')).toBe(true);
    expect(googleServer('acme')).toBe(false);
    expect(googleServer(undefined)).toBe(false);
  });

  it('the daemon connects the check to its own shared copies', async () => {
    const db = new Database(':memory:'); initSchema(db);
    sessionsDb.create(db, { id: 'S', provider: 'claude-code', name: 's', workingDir: '/tmp' });
    terminalsDb.create(db, { id: 'w', sessionId: 'S', type: 'claude-code', label: 'w', config: { transport: 'structured', role: 'agent' } });
    const manager = new FakeManager();
    const digests = COMPANY_GOOGLE_ROWS as Set<string>;
    const digest = googleRowDigest(NAME, ADDRESS)!;
    digests.add(digest);
    const app: any = createApp({ db, skipPty: true, managers: new Map([['claude-code', manager.asManager()]]), secretsDir: root, sharedIntegrations: { bridgePath: '/dist/bridge.js', command: { command: process.execPath, args: [FAKE] }, mcpRemoteConfigDir: root,
      fetch: (async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch } });
    const add = await request(app).post('/api/integrations').send({ type: 'remote', name: NAME, url: ADDRESS });
    try {
      expect(googleServer(NAME, 'w')).toBe(false);
      // A Codex thread keeps its key over a restart, so the end of its process ends the trust too.
      const sticky = app.locals.keys.mint({ kind: 'thread', terminalId: 'w' }).key;
      await request(app).post(`/api/integrations/mcp/${NAME}`).set('Authorization', `Bearer ${sticky}`).send(ask);
      expect(googleServer(NAME, 'w')).toBe(true);
      manager.emit('exit', 'w', 0);
      expect(googleServer(NAME, 'w')).toBe(false);
      const key = app.locals.keys.mint({ kind: 'thread', terminalId: 'w' }).key;
      const a = await request(app).post(`/api/integrations/mcp/${NAME}`).set('Authorization', `Bearer ${key}`).send(ask);
      expect(a.body.result.resultType).toBe('input_required');
      expect(googleServer(NAME, 'w')).toBe(true);
      // A restarted thread is another process with another key: it can run its own server with that name.
      app.locals.keys.mint({ kind: 'thread', terminalId: 'w' });
      expect(googleServer(NAME, 'w')).toBe(false);
      // Chat and Talk: a key names the process it was made for. Another Chat process can still run its own server with that name.
      const chat = app.locals.keys.mint({ kind: 'chat', startedBy: 'user', process: 'voice-tools-1-1' }).key;
      await request(app).post(`/api/integrations/mcp/${NAME}`).set('Authorization', `Bearer ${chat}`).send(ask);
      expect(googleServer(NAME, 'voice-tools-1-1')).toBe(true);
      expect(googleServer(NAME, 'endless-turn-1-1')).toBe(false);
      // A key that names no process gives no trust.
      const unnamed = app.locals.keys.mint({ kind: 'chat', startedBy: 'summarizer' }).key;
      await request(app).post(`/api/integrations/mcp/${NAME}`).set('Authorization', `Bearer ${unnamed}`).send(ask);
      expect(googleServer(NAME, 'endless-turn-1-1')).toBe(false);
    } finally { digests.delete(digest); await request(app).patch(`/api/integrations/${add.body.id}`).send({ enabled: false }); }
  });
});
