// 4.22.0 plan, task 7: a Chat send takes a clientId; the same id inside 10 minutes starts no second turn
// (design 5.5 and 6.3). The iPhone app sends it, and its Retry sends the same id again.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessService, UserError, CLIENT_ID_RE, CLIENT_ID_WINDOW_MS } from '../../src/endless/service.js';
import { FakeSummarizer, settle } from './fake-summarizer.js';
import { FakeManager } from './fake-manager.js';

let root: string;
let db: Database.Database;
let events: any[];
let now: number;
const live: { svc: EndlessService; fake: FakeManager }[] = [];

function make() {
  const fake = new FakeManager();
  const svc = new EndlessService({
    db, broadcaster: { broadcast: (e: any) => { events.push(e); } }, manager: fake.asManager(),
    chatDir: path.join(root, 'chat'), home: path.join(root, 'home'), summarizer: new FakeSummarizer(),
    timeZone: 'UTC', turn: { waitMs: 50, graceMs: 10 }, now: () => now,
  });
  svc.start(3999);
  live.push({ svc, fake });
  return { svc, fake };
}
const endTurn = async (x: { svc: EndlessService; fake: FakeManager }) => {
  await vi.waitFor(() => expect(x.fake.spawned.length).toBeGreaterThan(0));
  x.fake.emitEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  x.fake.emitEvent({ type: 'result', subtype: 'success', is_error: false });
  await x.svc.turns.whenIdle();
};
const userRows = () => db.prepare("SELECT text, client_id FROM endless_messages WHERE kind = 'user' ORDER BY i").all() as { text: string; client_id: string | null }[];
const logged = (n: number) => vi.waitFor(() => expect(userRows()).toHaveLength(n));
const msg = (clientId: string, text = 'hello') => ({ text, project: null, images: [], clientId });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'endless-client-id-'));
  db = new Database(':memory:');
  initSchema(db);
  events = [];
  now = Date.now();
});
afterEach(() => {
  for (const x of live.splice(0)) { x.svc.stop(); x.fake.killAll(); }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the clientId of a Chat send', () => {
  it('the rule and the window', () => {
    expect(CLIENT_ID_WINDOW_MS).toBe(600_000);
    expect(CLIENT_ID_RE.test('c-1_A')).toBe(true);
    expect(CLIENT_ID_RE.test('a'.repeat(64))).toBe(true);
    expect(CLIENT_ID_RE.test('a'.repeat(65))).toBe(false);
    expect(CLIENT_ID_RE.test('')).toBe(false);
  });

  it('the first user row of the message carries the clientId, in the table and in the event', async () => {
    const { svc } = make(); svc.send(msg('c-1')); await logged(1);
    expect(userRows()).toEqual([{ text: 'hello', client_id: 'c-1' }]);
    const ev = events.find((e) => e.type === 'endless:message' && e.message.kind === 'user');
    expect(ev.message.clientId).toBe('c-1');
    // And in GET /api/endless/messages (the service's page).
    const page = svc.page({ limit: 10, project: null });
    expect(page.messages.find((m) => m.kind === 'user')!.clientId).toBe('c-1');
  });

  it('a long message keeps the clientId on its first row only', async () => {
    const { svc } = make(); svc.send(msg('c-long', 'x'.repeat(70_000))); await vi.waitFor(() => expect(userRows().length).toBeGreaterThan(1));
    const ids = userRows().map((r) => r.client_id);
    expect(ids[0]).toBe('c-long');
    expect(ids.slice(1).every((id) => id === null)).toBe(true);
  });

  it('a second send with the same clientId starts no turn, also before the first row is logged', async () => {
    const { svc, fake } = make();
    expect(svc.send(msg('c-1'))).not.toBe('duplicate');
    expect(svc.send(msg('c-1'))).toBe('duplicate');                 // no settle between the two
    await logged(1); await settle();
    expect(userRows()).toHaveLength(1); expect(fake.spawned).toHaveLength(1);
  });

  it('a new service on the same database still knows the clientId (a daemon restart)', async () => {
    const a = make(); a.svc.send(msg('c-1')); await logged(1); await endTurn(a); a.svc.stop();
    expect(make().svc.send(msg('c-1'))).toBe('duplicate');
  });

  it('after 10 minutes the same clientId is a new message', async () => {
    const a = make();
    a.svc.send(msg('c-1')); await logged(1); await endTurn(a);
    now += 600_001;
    expect(a.svc.send(msg('c-1'))).not.toBe('duplicate');
    await logged(2);
  });

  it('a send that the service refuses does not use up the clientId', () => {
    const { svc } = make();
    expect(() => svc.send(msg('c-2', '  '))).toThrow(UserError);
    expect(svc.send(msg('c-2'))).not.toBe('duplicate');
  });

  it('a send with no clientId is never a duplicate', () => {
    const { svc } = make();
    expect(svc.send({ text: 'same', project: null, images: [] })).not.toBe('duplicate');
    expect(svc.send({ text: 'same', project: null, images: [] })).not.toBe('duplicate');
  });
});
