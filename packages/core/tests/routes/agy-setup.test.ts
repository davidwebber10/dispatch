// The install and sign-in routes: who may call them, and what the screens read.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { createPrincipalMiddleware } from '../../src/auth/request-principal.js';
import { createKeyScope } from '../../src/auth/key-scope.js';
import { KeyRegistry } from '../../src/auth/principals.js';
import { GATE_VIA } from '../../src/auth/access-gate.js';
import { createSetupRouter, type SetupRouterDeps } from '../../src/routes/setup.js';
import { _resetInstallProgress } from '../../src/setup/install.js';
import { AgyLogin } from '../../src/auth/agy-login.js';

const ROUTES: [method: 'get' | 'post' | 'delete', url: string][] = [
  ['post', '/api/setup/install/agy'],
  ['get', '/api/setup/install/agy'],
  ['get', '/api/setup/signin/agy'],
  ['post', '/api/setup/signin/agy'],
  ['post', '/api/setup/signin/agy/code'],
  ['delete', '/api/setup/signin/agy'],
];

/**
 * The app on 127.0.0.1. `request(app)` listens on every address, and on a busy computer another
 * program that holds the same port number on 127.0.0.1 then answers (a 501 or a wrong 200).
 */
const servers: import('node:http').Server[] = [];
async function local(a: import('express').Express): Promise<import('node:http').Server> {
  const server = a.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((resolve) => server.once('listening', resolve));
  return server;
}
afterEach(() => { for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });

function freshDb() {
  const db = new Database(':memory:');
  initSchema(db);
  return db;
}

describe('agy install and sign-in routes are the owner’s only', () => {
  let app: any;
  let server: import('node:http').Server;
  beforeEach(async () => {
    configureRefusalLog({ log: () => {} });
    const db = freshDb();
    app = createApp({ db, skipPty: true });
    sessionsDb.create(db, { id: 'A', provider: 'claude-code', name: 'A', workingDir: '/tmp' });
    terminalsDb.create(db, { id: 'w1', sessionId: 'A', type: 'claude-code', label: 'w1', config: {} });
    server = await local(app);
  });

  it.each(ROUTES)('%s %s refuses a thread key and a Chat key', async (method, url) => {
    for (const who of [{ kind: 'thread', terminalId: 'w1' }, { kind: 'chat', startedBy: 'user' }]) {
      const key = app.locals.keys.mint(who).key as string;
      const res = await request(server)[method](url).set({ Authorization: `Bearer ${key}` });
      expect(res.status, who.kind).toBe(403);
      expect(res.body.error).toBe('owner_only');
    }
  });

  // A call with no credential, tagged as the daemon's access gate tags a local one. The install and
  // the sign-in are fakes that fail the test if anything reaches them.
  it.each(ROUTES)('%s %s refuses a local script with no credential', async (method, url) => {
    const never = vi.fn(() => { throw new Error('reached'); }) as never;
    const db = freshDb();
    const a = express();
    a.use((req, _res, next) => { (req as unknown as Record<symbol, string>)[GATE_VIA] = 'local'; next(); });
    a.use(createPrincipalMiddleware({ registry: new KeyRegistry(), scope: createKeyScope(db), getToken: () => 'owner-token-0123456789-0123456789', via: 'test' }));
    a.use('/api/setup', createSetupRouter(db, {} as never, never, { nativeInstall: never, agyLogin: { start: never, status: never, submit: never, cancel: never } }));
    const res = await request(await local(a))[method](url);
    expect(res.status).toBe(401);
    expect(never).not.toHaveBeenCalled();
  });
});

describe('agy install progress and sign-in routes', () => {
  beforeEach(() => { _resetInstallProgress(); });

  const app = async (deps: SetupRouterDeps) => {
    const a = express();
    a.use(express.json());
    a.use('/api/setup', createSetupRouter(freshDb(), { status: () => ({ connected: false }) } as never, undefined, deps));
    return local(a);
  };

  it('reports installing with the step, joins a second call, then failed with the reason', async () => {
    let finish: (r: { ok: boolean; output: string }) => void = () => {};
    const nativeInstall = vi.fn((onStep) => {
      onStep({ step: 'Downloading', percent: 40 });
      return new Promise<{ ok: boolean; output: string }>((resolve) => { finish = resolve; });
    });
    const a = await app({ nativeInstall });
    expect((await request(a).get('/api/setup/install/agy')).body.state).toBe('idle');
    const first = request(a).post('/api/setup/install/agy').then((r) => r);
    await vi.waitFor(() => expect(nativeInstall).toHaveBeenCalled());
    const second = request(a).post('/api/setup/install/agy').then((r) => r);
    expect((await request(a).get('/api/setup/install/agy')).body).toMatchObject({ state: 'installing', step: 'Downloading', percent: 40 });
    await new Promise((r) => setTimeout(r, 50));
    finish({ ok: false, output: 'The checksum does not match.' });
    const [one, two] = await Promise.all([first, second]);
    expect(nativeInstall).toHaveBeenCalledTimes(1);
    expect(one.body.ok).toBe(false);
    expect(two.body.ok).toBe(false);
    expect((await request(a).get('/api/setup/install/agy')).body).toMatchObject({ state: 'failed', error: 'The checksum does not match.' });
  });

  it('reports installed with the version that is on disk', async () => {
    const nativeInstall = async () => {
      // The suite's HOME is a throwaway folder (tests/harness/isolated-home.ts).
      const bin = path.join(os.homedir(), '.dispatch', 'tools', 'bin', 'agy');
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, '#!/bin/sh\necho 1.5.18\n', { mode: 0o755 });
      return { ok: true, output: 'ok' };
    };
    const a = await app({ nativeInstall });
    const res = await request(a).post('/api/setup/install/agy');
    expect(res.body).toMatchObject({ ok: true, status: { name: 'agy', installed: true, version: '1.5.18' } });
    expect((await request(a).get('/api/setup/install/agy')).body).toMatchObject({ state: 'installed', version: '1.5.18' });
    fs.rmSync(path.join(os.homedir(), '.dispatch'), { recursive: true, force: true });
  });

  it('drives the sign-in service, and has none for the other CLIs', async () => {
    const session = { id: 's1', status: 'awaiting_code', url: 'https://accounts.google.com/o/oauth2/x', error: null, createdAt: 'now' };
    const agyLogin = {
      start: vi.fn(async () => session), status: vi.fn(() => session), cancel: vi.fn(),
      submit: vi.fn(async (code: string) => { if (!code) throw new Error('Paste the code.'); return { ...session, status: 'complete' }; }),
    } as never;
    const a = await app({ agyLogin });
    expect((await request(a).post('/api/setup/signin/agy')).body.url).toContain('accounts.google.com');
    expect((await request(a).get('/api/setup/signin/agy')).body.session.id).toBe('s1');
    expect((await request(a).post('/api/setup/signin/agy/code').send({ code: 'abc', id: 's1' })).body.status).toBe('complete');
    expect((await request(a).post('/api/setup/signin/agy/code').send({})).status).toBe(400);
    expect((await request(a).delete('/api/setup/signin/agy')).status).toBe(204);
    expect((await request(a).post('/api/setup/signin/grok')).status).toBe(404);
  });

  // Plan 2026-12-08 Task 13: one AgyLogin serves the Setup screen (the CLI login) and the accounts.
  // The Setup routes see, answer and end the CLI login's attempt only.
  it('the setup routes show the CLI login only', async () => {
    const { spawn } = await import('node:child_process');
    const fake = "console.log('Open this link:\\n\\n  https://accounts.google.com/o/oauth2/auth?x=1\\n'); process.stdin.resume();";
    const agyLogin = new AgyLogin({ resolveBin: async () => '/x/agy', spawn: () => spawn(process.execPath, ['-e', fake], { stdio: ['pipe', 'pipe', 'pipe'] }), signedIn: async () => true });
    try {
      const s = await agyLogin.start({ accountId: 'g2', env: { HOME: '/acct/g2' } });
      expect(s.status).toBe('awaiting_code');
      const a = await app({ agyLogin });
      expect((await request(a).get('/api/setup/signin/agy')).body).toEqual({ session: null });
      expect((await request(a).delete('/api/setup/signin/agy')).status).toBe(204);
      expect(agyLogin.status('g2')?.id).toBe(s.id); // the account's attempt still waits
      expect((await request(a).post('/api/setup/signin/agy/code').send({ code: 'abc' })).status).toBe(400); // no CLI attempt to take it
    } finally { agyLogin.cancel('g2'); }
  });
});
