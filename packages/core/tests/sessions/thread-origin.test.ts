// A thread's `origin` (sessions/thread-origin.ts): a host's automation run names itself on create, the
// daemon keeps it on the row and returns it, and answers the agent's question card itself because nobody
// watches the run. A normal thread still waits for a person.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import request from 'supertest';
import { closeKits, kit, type Kit } from '../daemon/kit.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { UNATTENDED_ANSWER, UNATTENDED_REFUSAL, parseThreadOrigin } from '../../src/sessions/thread-origin.js';

afterEach(() => closeKits());

const ORIGIN = { kind: 'automation', id: 'weekly-digest', runId: 'run_2026-12-03_01' };

async function project(k: Kit): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'origin-proj-'));
  return k.daemon.services.sessionService.create({ name: 'p', provider: 'claude-code', workingDir: dir }).id;
}

const create = async (k: Kit, sid: string, extra: Record<string, unknown>) =>
  request(await k.server()).post(`/api/sessions/${sid}/terminals`).send({ type: 'claude-code', label: 'run', config: { transport: 'structured', approvals: 'smart' }, ...extra });

const tick = () => new Promise((r) => setImmediate(r));

describe('origin on create', () => {
  test('a valid origin is saved on the row and returned by the thread, the list and the chats list', async () => {
    const k = kit();
    const sid = await project(k);
    const s = await k.server();
    const r = await create(k, sid, { origin: ORIGIN });
    expect(r.status).toBe(201);
    expect(r.body.origin).toEqual(ORIGIN);
    expect(JSON.parse(terminalsDb.getById(k.db, r.body.id)!.origin!)).toEqual(ORIGIN);
    // Not in config: config.origin is the Chat marker, and a config patch must not change it.
    expect(r.body.config.origin).toBeUndefined();
    expect((await request(s).get(`/api/terminals/${r.body.id}`)).body.origin).toEqual(ORIGIN);
    const list = (await request(s).get(`/api/sessions/${sid}/terminals`)).body as Array<{ id: string; origin: unknown }>;
    expect(list.find((t) => t.id === r.body.id)!.origin).toEqual(ORIGIN);
    const chats = (await request(s).get('/api/chats')).body.chats as Array<{ id: string; origin?: unknown }>;
    expect(chats.find((c) => c.id === r.body.id)!.origin).toEqual(ORIGIN);
  });

  test('no origin: a normal thread (origin null on the thread, absent on the chats list)', async () => {
    const k = kit();
    const sid = await project(k);
    const r = await create(k, sid, {});
    expect(r.status).toBe(201);
    expect(r.body.origin).toBeNull();
    expect(terminalsDb.getById(k.db, r.body.id)!.origin).toBeNull();
    const chats = (await request(await k.server()).get('/api/chats')).body.chats as Array<{ id: string; origin?: unknown }>;
    expect('origin' in chats.find((c) => c.id === r.body.id)!).toBe(false);
  });

  test.each([
    ['null', null],
    ['a string', 'automation'],
    ['an array', [ORIGIN]],
    ['another kind', { ...ORIGIN, kind: 'schedule' }],
    ['no runId', { kind: 'automation', id: 'a' }],
    ['an extra key', { ...ORIGIN, approvals: 'auto' }],
    ['an empty id', { ...ORIGIN, id: '' }],
    ['an id with a slash', { ...ORIGIN, id: 'a/b' }],
    ['an id with a space', { ...ORIGIN, id: 'a b' }],
    ['a runId of 129 characters', { ...ORIGIN, runId: 'x'.repeat(129) }],
    ['a number id', { ...ORIGIN, id: 7 }],
  ])('%s is refused with 400, and no thread is made', async (_name, origin) => {
    const k = kit();
    const sid = await project(k);
    const r = await create(k, sid, { origin });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/origin/);
    expect(k.manager.spawned).toHaveLength(0);
  });

  test('an origin on a tab or a queued thread is refused', async () => {
    const k = kit();
    const sid = await project(k);
    const s = await k.server();
    expect((await request(s).post(`/api/sessions/${sid}/terminals`).send({ type: 'notes', label: 'n', origin: ORIGIN })).status).toBe(400);
    expect((await create(k, sid, { origin: ORIGIN, queued: true, task: 'x' })).status).toBe(400);
  });

  test('the parser: 128 characters of the safe set pass; the parsed object has only the three keys', () => {
    const long = { kind: 'automation', id: 'A-z_0'.repeat(25) + 'abc', runId: 'r' };
    expect(parseThreadOrigin(long)).toEqual({ ok: true, origin: long });
    expect(parseThreadOrigin(undefined)).toEqual({ ok: true, origin: null });
  });
});

describe('a question in an automation run is answered by the daemon', () => {
  const QUESTION = { requestId: 'req-1', toolName: 'AskUserQuestion', input: {}, questions: [{ header: 'Scope', question: 'Which region?', options: [{ label: 'EU' }, { label: 'US' }] }] };

  /** The fake manager with a pending request per thread, as the real one keeps it. */
  function withPending(k: Kit): Map<string, unknown> {
    const pending = new Map<string, unknown>();
    const m = k.manager as unknown as Record<string, unknown>;
    m.repliesToQuestions = true;
    m.getPending = (id: string) => pending.get(id) ?? null;
    const answer = k.manager.answerPermission.bind(k.manager);
    m.answerPermission = (id: string, requestId: string, decision: never) => { pending.delete(id); return answer(id, requestId, decision); };
    return pending;
  }

  test('automation thread: answered at once with the fixed text on the deny path; the thread keeps working', async () => {
    const k = kit();
    const sid = await project(k);
    const pending = withPending(k);
    const id = (await create(k, sid, { origin: ORIGIN })).body.id as string;
    k.manager.emit('busy', id); // a turn is open: the run is working
    pending.set(id, QUESTION);
    k.manager.emit('permission', id, QUESTION);
    await tick(); await tick();
    expect(k.manager.answers).toEqual([{ id, requestId: 'req-1', decision: { behavior: 'deny', message: UNATTENDED_ANSWER } }]);
    expect(pending.has(id)).toBe(false);
    expect(terminalsDb.getById(k.db, id)!.status).not.toBe('needs_input');
  });

  test('normal thread: nobody answers; the question waits for a person', async () => {
    const k = kit();
    const sid = await project(k);
    const pending = withPending(k);
    const id = (await create(k, sid, {})).body.id as string;
    k.manager.emit('busy', id); // a turn is open: the run is working
    pending.set(id, QUESTION);
    k.manager.emit('permission', id, QUESTION);
    await tick(); await tick();
    expect(k.manager.answers).toEqual([]);
    expect(pending.has(id)).toBe(true);
  });

  test('a gated tool in an automation run is refused at once with the fixed text, and recorded; the run goes on', async () => {
    const k = kit();
    const sid = await project(k);
    const pending = withPending(k);
    const posted: Array<[string, Record<string, unknown>]> = [];
    (k.manager as unknown as Record<string, unknown>).postEvent = (tid: string, e: Record<string, unknown>) => { posted.push([tid, e]); };
    const id = (await create(k, sid, { origin: ORIGIN })).body.id as string;
    const tool = { requestId: 'req-2', toolName: 'Bash', input: { command: 'rm -rf build' } };
    k.manager.emit('busy', id);
    pending.set(id, tool);
    k.manager.emit('permission', id, tool);
    await tick(); await tick();
    expect(k.manager.answers).toEqual([{ id, requestId: 'req-2', decision: { behavior: 'deny', message: UNATTENDED_REFUSAL } }]);
    expect(pending.has(id)).toBe(false);
    expect(posted).toEqual([[id, { type: 'system', subtype: 'automation_refused', source: 'automation', requestId: 'req-2', toolName: 'Bash', message: UNATTENDED_REFUSAL }]]);
    expect(terminalsDb.getById(k.db, id)!.status).not.toBe('needs_input');
  });

  test('a gated tool in a normal thread still waits for a person', async () => {
    const k = kit();
    const sid = await project(k);
    const pending = withPending(k);
    const id = (await create(k, sid, {})).body.id as string;
    const tool = { requestId: 'req-3', toolName: 'Bash', input: { command: 'ls' } };
    k.manager.emit('busy', id);
    pending.set(id, tool);
    k.manager.emit('permission', id, tool);
    await tick(); await tick();
    expect(k.manager.answers).toEqual([]);
    expect(pending.has(id)).toBe(true);
  });
});
