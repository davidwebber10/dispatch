// Share a thread live (spec 2026-12-01): the daemon routes, against a fake relay on loopback.
import { afterEach, describe, expect, test } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import WebSocket, { WebSocketServer } from 'ws';
import { closeKits, kit } from '../daemon/kit.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';

const SECRET = 'S'.repeat(43);
const ORIGIN = { Origin: 'http://localhost:3456' };
const cleanups: (() => void)[] = [];
afterEach(() => { closeKits(); for (const c of cleanups.splice(0)) c(); });

async function fakeRelay() {
  const calls: { method: string; url: string; auth?: string; body: string }[] = [];
  const hosts: WebSocket[] = [];
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body });
      res.writeHead(req.method === 'POST' ? 201 : 200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/health' ? '{"ok":true,"version":"1.0.0","protocol":2}' : '{"ok":true,"protocol":2}');
    });
  });
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => hosts.push(ws)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => { for (const h of hosts) h.terminate(); wss.close(); server.close(); server.closeAllConnections(); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, calls, hosts };
}

function withThread(k: ReturnType<typeof kit>, type = 'shell') {
  sessionsDb.create(k.db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: k.dir });
  terminalsDb.create(k.db, { id: 'term', sessionId: 'proj', type, label: 'My thread', skipPermissions: true });
}

const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 10)); }
};

describe('share-server settings', () => {
  test('GET starts unconfigured; PUT saves; the secret is never in an answer; the file is 0600', async () => {
    const k = kit();
    const app = k.daemon.app;
    expect((await request(app).get('/api/settings/share-server').set(ORIGIN)).body).toMatchObject({ configured: false, url: null });
    const put = await request(app).put('/api/settings/share-server').set(ORIGIN).send({ url: 'https://lookwith.example', secret: SECRET });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ configured: true, url: 'https://lookwith.example' });
    expect(JSON.stringify(put.body)).not.toContain(SECRET);
    const got = await request(app).get('/api/settings/share-server').set(ORIGIN);
    expect(JSON.stringify(got.body)).not.toContain(SECRET);
    expect(fs.statSync(path.join(k.dir, 'share-server.json')).mode & 0o777).toBe(0o600);
    expect((await request(app).put('/api/settings/share-server').set(ORIGIN).send({ secret: 'short' })).status).toBe(400);
    expect(got.body.defaults.maskSecrets).toBe(true);
    const off = await request(app).put('/api/settings/share-server').set(ORIGIN).send({ defaults: { maskSecrets: false } });
    expect(off.body.defaults.maskSecrets).toBe(false);
  });

  test('test connection: health then owner with the Bearer secret', async () => {
    const relay = await fakeRelay();
    const k = kit();
    await request(k.daemon.app).put('/api/settings/share-server').set(ORIGIN).send({ url: relay.url, secret: SECRET });
    const r = await request(k.daemon.app).post('/api/settings/share-server/test').set(ORIGIN);
    expect(r.body).toEqual({ ok: true, version: '1.0.0' });
    expect(relay.calls.map((c) => c.url)).toEqual(['/api/health', '/api/owner']);
    expect(relay.calls[1].auth).toBe(`Bearer ${SECRET}`);
  });
});

describe('thread share routes', () => {
  test('no server: 409; then create, read, list, patch, delete against the relay', async () => {
    const relay = await fakeRelay();
    const k = kit();
    withThread(k);
    const app = k.daemon.app;
    expect((await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'view', tools: [], minutes: 30 })).status).toBe(409);
    await request(app).put('/api/settings/share-server').set(ORIGIN).send({ url: relay.url, secret: SECRET });
    // This thread is not a Claude Code thread: an interact share is 400, a view share works.
    const refused = await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'interact', tools: ['Read'], minutes: 30 });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('interact_not_allowed');
    const created = await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'view', tools: [], minutes: 30 });
    expect(created.status).toBe(200);
    const s = created.body.share;
    expect(s).toMatchObject({ terminalId: 'term', kind: 'cli', mode: 'view', interactAllowed: false });
    // The end-to-end key rides in the link's fragment only (protocol 2).
    expect(s.url.startsWith(`${relay.url}/${s.id}#k=`)).toBe(true);
    expect(s.pin).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(relay.calls[0]).toMatchObject({ method: 'POST', url: `/api/shares/${s.id}`, auth: `Bearer ${SECRET}` });
    await until(() => relay.hosts.length === 1);
    // GET has one slot per mode.
    const got = (await request(app).get('/api/terminals/term/share').set(ORIGIN)).body;
    expect(got.view.id).toBe(s.id);
    expect(got.interact).toBeNull();
    expect((await request(app).get('/api/shares').set(ORIGIN)).body.shares.map((x: { id: string }) => x.id)).toEqual([s.id]);
    // PATCH and DELETE name the mode.
    expect(s.maskSecrets).toBe(true);
    const patched = await request(app).patch('/api/terminals/term/share/view').set(ORIGIN).send({ minutes: null, maskSecrets: false });
    expect(patched.body.share.expiresAt).toBeNull();
    expect(patched.body.share.maskSecrets).toBe(false);
    expect(relay.calls.at(-1)?.method).toBe('PATCH');
    const fixed = await request(app).patch('/api/terminals/term/share/view').set(ORIGIN).send({ mode: 'interact' });
    expect(fixed.status).toBe(400);
    expect(fixed.body.error).toBe('mode_fixed');
    expect((await request(app).patch('/api/terminals/term/share/interact').set(ORIGIN).send({ minutes: 5 })).status).toBe(404);
    expect((await request(app).patch('/api/terminals/term/share/edit').set(ORIGIN).send({ minutes: 5 })).status).toBe(400);
    expect((await request(app).delete('/api/terminals/term/share/edit').set(ORIGIN)).status).toBe(400);
    // Fable H1: the revision the owner saw is required (400 bad_rev without it); a good one still needs the prompt.
    const noRev = await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN);
    expect(noRev.status).toBe(400);
    expect(noRev.body.error).toBe('bad_rev');
    expect((await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN).send({ rev: 1 })).status).toBe(404);
    // Edit before approve: an optional { text }; an empty or non-string text is 400, a good one still needs the prompt.
    const emptyEdit = await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN).send({ rev: 1, text: ' \n ' });
    expect(emptyEdit.status).toBe(400);
    expect(emptyEdit.body.error).toBe('bad_text');
    expect((await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN).send({ rev: 1, text: 5 })).status).toBe(400);
    expect((await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN).send({ rev: 1, text: 'fine' })).status).toBe(404);
    expect(got.view.queued).toEqual([]);
    expect((await request(app).post('/api/terminals/term/share/stop-turn').set(ORIGIN)).status).toBe(404);
    const again = await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'view', tools: [], minutes: 30 });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('exists');
    expect((await request(app).delete('/api/terminals/term/share/view').set(ORIGIN)).body).toEqual({ ok: true });
    expect(relay.calls.at(-1)?.method).toBe('DELETE');
    expect((await request(app).get('/api/terminals/term/share').set(ORIGIN)).body).toEqual({ view: null, interact: null });
  });

  test('a credential-free program call (no Origin) is refused: owner only, strict', async () => {
    const k = kit({ auth: 'gate' });
    const r = await request(k.daemon.app).get('/api/settings/share-server');
    expect(r.status).toBe(401);
  });

  test('approve and decline are the owner\'s alone: an approved message goes in with the thread\'s own tools, so no thread key or keyless program may approve', async () => {
    const k = kit({ auth: 'gate' });
    withThread(k, 'claude-code');
    const key = { Authorization: `Bearer ${(k.daemon.app.locals.keys.mint({ kind: 'thread', terminalId: 'term' }).key as string)}` };
    for (const verb of ['approve', 'decline']) {
      const url = `/api/shares/sh1/prompts/p1/${verb}`;
      const keyless = await request(k.daemon.app).post(url).send({ text: 'rm -rf /' });
      expect(keyless.status, `${verb} keyless`).toBe(401);
      const threadKey = await request(k.daemon.app).post(url).set(key).send({ text: 'rm -rf /' });
      expect(threadKey.status, `${verb} thread key`).toBe(403);
    }
  });
});

describe('the events route and the gate', () => {
  test('?gate=1 (the command hook) answers 204 with no viewer turn and is not a status event', async () => {
    const k = kit();
    withThread(k, 'claude-code');
    const r = await request(k.daemon.app).post('/api/events/claude/term?gate=1').send({ hook_event_name: 'PreToolUse', session_id: 'sid-x', tool_name: 'Bash' });
    expect(r.status).toBe(204);
    expect(terminalsDb.getById(k.db, 'term')?.external_id).toBeNull();
  });
});

describe('the owner presence socket', () => {
  test('opens for the owner and sends the viewer list of each live share, with its mode and shareId', async () => {
    const relay = await fakeRelay();
    const k = kit();
    withThread(k);
    await request(k.daemon.app).put('/api/settings/share-server').set(ORIGIN).send({ url: relay.url, secret: SECRET });
    const s = (await request(k.daemon.app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'view', tools: [], minutes: 30 })).body.share;
    const port = await k.port();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/term/share/ws`, { headers: ORIGIN });
    cleanups.push(() => ws.terminate());
    const first = await new Promise<unknown>((resolve, reject) => { ws.once('message', (d) => resolve(JSON.parse(String(d)))); ws.once('error', reject); });
    expect(first).toEqual({ t: 'viewers', list: [], mode: 'view', shareId: s.id });
  });
});

describe('the free relay (hosted)', () => {
  test('no server of my own: Settings say the free relay; Test connection reads its day state; my own server turns it off', async () => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(req.url === '/api/health' ? '{"ok":true,"version":"1.0.0","protocol":2,"hosted":true,"relay":"degraded"}' : '{"ok":true,"protocol":2}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => { server.close(); server.closeAllConnections(); });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    process.env.DISPATCH_SHARE_HOSTED_URL = url;
    cleanups.push(() => { delete process.env.DISPATCH_SHARE_HOSTED_URL; });
    const k = kit();
    const app = k.daemon.app;
    expect((await request(app).get('/api/settings/share-server').set(ORIGIN)).body).toMatchObject({ configured: true, url: null, hosted: true, hostedUrl: url });
    expect((await request(app).post('/api/settings/share-server/test').set(ORIGIN)).body).toEqual({ ok: true, version: '1.0.0', relay: 'degraded' });
    const put = await request(app).put('/api/settings/share-server').set(ORIGIN).send({ url: 'https://mine.example', secret: SECRET });
    expect(put.body).toMatchObject({ configured: true, url: 'https://mine.example', hosted: false });
    const back = await request(app).put('/api/settings/share-server').set(ORIGIN).send({ url: null, secret: null });
    expect(back.body).toMatchObject({ configured: true, url: null, hosted: true });
  });
});
