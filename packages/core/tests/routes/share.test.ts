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
      res.end(req.url === '/api/health' ? '{"ok":true,"version":"1.0.0","protocol":1}' : '{"ok":true}');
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
    const created = await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'interact', tools: ['Read'], minutes: 30 });
    expect(created.status).toBe(200);
    const s = created.body.share;
    expect(s).toMatchObject({ terminalId: 'term', kind: 'cli', mode: 'view', interactAllowed: false, url: `${relay.url}/${s.id}` });
    expect(s.pin).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
    expect(relay.calls[0]).toMatchObject({ method: 'POST', url: `/api/shares/${s.id}`, auth: `Bearer ${SECRET}` });
    await until(() => relay.hosts.length === 1);
    expect((await request(app).get('/api/terminals/term/share').set(ORIGIN)).body.share.id).toBe(s.id);
    expect((await request(app).get('/api/shares').set(ORIGIN)).body.shares.map((x: { id: string }) => x.id)).toEqual([s.id]);
    const patched = await request(app).patch('/api/terminals/term/share').set(ORIGIN).send({ minutes: null });
    expect(patched.body.share.expiresAt).toBeNull();
    expect(relay.calls.at(-1)?.method).toBe('PATCH');
    expect((await request(app).post(`/api/shares/${s.id}/prompts/nope/approve`).set(ORIGIN)).status).toBe(404);
    expect((await request(app).post('/api/terminals/term/share/stop-turn').set(ORIGIN)).status).toBe(404);
    expect((await request(app).post('/api/terminals/term/share').set(ORIGIN).send({ mode: 'interact', tools: ['Bash'], minutes: 30 })).status).toBe(200); // the live share comes back
    expect((await request(app).delete('/api/terminals/term/share').set(ORIGIN)).body).toEqual({ ok: true });
    expect(relay.calls.at(-1)?.method).toBe('DELETE');
    expect((await request(app).get('/api/terminals/term/share').set(ORIGIN)).body).toEqual({ share: null });
  });

  test('a credential-free program call (no Origin) is refused: owner only, strict', async () => {
    const k = kit({ auth: 'gate' });
    const r = await request(k.daemon.app).get('/api/settings/share-server');
    expect(r.status).toBe(401);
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
  test('opens for the owner and sends the viewer list', async () => {
    const k = kit();
    withThread(k);
    const port = await k.port();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/term/share/ws`, { headers: ORIGIN });
    cleanups.push(() => ws.terminate());
    const first = await new Promise<unknown>((resolve, reject) => { ws.once('message', (d) => resolve(JSON.parse(String(d)))); ws.once('error', reject); });
    expect(first).toEqual({ t: 'viewers', list: [] });
  });
});
