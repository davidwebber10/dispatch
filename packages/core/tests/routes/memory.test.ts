import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as terminalsDb from '../../src/db/terminals.js';
import * as sessionsDb from '../../src/db/sessions.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { EventLog } from '../../src/memory/event-log.js';
import { updateMemorySettings } from '../../src/memory/settings.js';
import { runningLogSqlPids } from '../../src/memory/log-sql.js';
import { EndlessStore } from '../../src/endless/store.js';

/** /api/memory (spec 2026-11-17-memory-design.md, part 6): the person, thread keys, scopes. */
describe('memory routes', () => {
  let app: any;
  let db: Database.Database;
  let tmp: string;
  let log: EventLog;
  const key = (terminalId: string) => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'thread', terminalId }).key}` });
  const chatKey = (startedBy: 'user' | 'report' | 'summarizer' = 'user') => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'chat', startedBy }).key}` });
  const shellKey = (terminalId: string) => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'shell', terminalId }).key}` });

  beforeEach(() => {
    configureRefusalLog({ log: () => {} });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-routes-'));
    db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true, memoryLogDir: path.join(tmp, 'log') });
    log = new EventLog(path.join(tmp, 'log'));
    for (const id of ['A', 'B']) {
      fs.mkdirSync(path.join(tmp, id));
      sessionsDb.create(db, { id, provider: 'claude-code', name: `proj-${id}`, workingDir: path.join(tmp, id) });
    }
    terminalsDb.create(db, { id: 'cA', sessionId: 'A', type: 'claude-code', label: 'claude in A', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'xA', sessionId: 'A', type: 'codex', label: 'codex in A', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'cB', sessionId: 'B', type: 'claude-code', label: 'claude in B', config: { transport: 'structured' } });
    updateMemorySettings(db, { enabled: true }); // memory is off by default; these tests are about memory on
  });
  afterEach(() => { log.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('a note the person writes in a project is found by a thread of that project, not by another project', async () => {
    const saved = await request(app).post('/api/memory/notes').send({ scope: 'project:A', text: 'Integration tests need FOO=1.' });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ scope: 'project:A', origin: 'user' });
    const found = await request(app).get('/api/memory/search').query({ q: 'integration' }).set(key('xA'));
    expect(found.status).toBe(200);
    expect(found.body.results).toEqual([expect.objectContaining({ kind: 'note', scope: 'project:A' })]);
    const other = await request(app).get('/api/memory/search').query({ q: 'integration' }).set(key('cB'));
    expect(other.body.results).toEqual([]);
  });

  it('a thread key cannot read another project\'s scope', async () => {
    const page = (await request(app).post('/api/memory/pages').send({ scope: 'project:B', slug: 'secret-plan', body: 'B only' })).body;
    expect((await request(app).get('/api/memory/pages').query({ scope: 'project:B' }).set(key('cA'))).status).toBe(403);
    expect((await request(app).get(`/api/memory/pages/${page.id}`).set(key('cA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/read').query({ slug: 'secret-plan' }).set(key('cA'))).status).toBe(404);
    expect((await request(app).get('/api/memory/read').query({ slug: 'secret-plan' }).set(key('cB'))).status).toBe(200);
  });

  it('memory is read-only for a thread (owner, 2026-12-10): a thread key cannot write a note, in any state', async () => {
    for (const body of [{ text: 'x' }, { text: 'x', scope: 'you' }, { text: 'x', scope: 'project:B' }]) {
      const r = await request(app).post('/api/memory/notes').set(key('cA')).send(body);
      expect(r.status).toBe(403);
    }
    await request(app).put('/api/memory/threads/cA').send({ offRecord: true });
    expect((await request(app).post('/api/memory/notes').set(key('cA')).send({ text: 'x' })).status).toBe(403);
    expect((await request(app).get('/api/memory/notes').query({ scope: 'project:A' })).body.notes).toEqual([]);
    // The person still can, paused or not.
    await request(app).put('/api/memory/settings').send({ paused: true });
    expect((await request(app).post('/api/memory/notes').send({ scope: 'you', text: 'by hand' })).status).toBe(201);
    expect((await request(app).put('/api/memory/threads/nope').send({ offRecord: true })).status).toBe(404);
  });

  it('a thread key may not write pages, delete notes, read the block, or change settings', async () => {
    expect((await request(app).post('/api/memory/pages').set(key('cA')).send({ scope: 'project:A', slug: 'x' })).status).toBe(403);
    const note = (await request(app).post('/api/memory/notes').send({ scope: 'project:A', text: 'x' })).body;
    expect((await request(app).delete(`/api/memory/notes/${note.id}`).set(key('cA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/block').set(key('cA'))).status).toBe(403);
    expect((await request(app).put('/api/memory/settings').set(key('cA')).send({ paused: true })).status).toBe(403);
    expect((await request(app).put('/api/memory/threads/cA').set(key('cA')).send({ offRecord: false })).status).toBe(403);
    // A shell key is not a thread.
    expect((await request(app).post('/api/memory/notes').set(shellKey('cA')).send({ text: 'x' })).status).toBe(403);
  });

  it('memory off: a thread cannot search, and the block is empty', async () => {
    await request(app).put('/api/memory/settings').send({ enabled: false });
    expect((await request(app).get('/api/memory/search').query({ q: 'x' }).set(key('cA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/block').query({ project: 'A' })).body.text).toBe('');
  });

  it('memory_read: by slug, the project first; counts the read; shows newer notes about the page', async () => {
    await request(app).post('/api/memory/pages').send({ scope: 'you', slug: 'testing', body: 'you version' });
    const p = (await request(app).post('/api/memory/pages').send({ scope: 'project:A', slug: 'testing', description: 'Tests', body: 'project version' })).body;
    await request(app).post('/api/memory/notes').send({ scope: 'project:A', text: 'Also set BAR=2.', about: 'testing' });
    const r = await request(app).get('/api/memory/read').query({ slug: 'testing' }).set(key('cA'));
    expect(r.status).toBe(200);
    expect(r.body.page).toMatchObject({ id: p.id, body: 'project version', readCount: 1 });
    expect(r.body.notes.map((n: any) => n.text)).toEqual(['Also set BAR=2.']);
    expect((await request(app).get('/api/memory/read').query({ slug: 'testing', scope: 'you' }).set(key('cA'))).body.page.body).toBe('you version');
  });

  it('the person: create, edit with the sha, pin, history, restore, delete; scopes and the block', async () => {
    const created = await request(app).post('/api/memory/pages').send({ scope: 'project:A', slug: 'deploy', description: 'How to deploy', body: 'one' });
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await request(app).put(`/api/memory/pages/${id}`).send({ body: 'two', expectedSha: created.body.sha })).status).toBe(200);
    expect((await request(app).put(`/api/memory/pages/${id}`).send({ body: 'three', expectedSha: created.body.sha })).status).toBe(409);
    expect((await request(app).put(`/api/memory/pages/${id}`).send({ pinned: true })).body.pinned).toBe(true);
    const versions = (await request(app).get(`/api/memory/pages/${id}/versions`)).body.versions;
    expect(versions.map((v: any) => v.op)).toEqual(['pin', 'edit', 'create']);
    expect((await request(app).post(`/api/memory/pages/${id}/restore`).send({ versionId: versions[2].id })).body.body).toBe('one');
    const scopes = (await request(app).get('/api/memory/scopes')).body.scopes;
    // You first; the projects in the projects' own order (sort order, then activity).
    expect(scopes[0].label).toBe('You');
    expect(scopes.slice(1).map((s: any) => s.label).sort()).toEqual(['proj-A', 'proj-B']);
    expect(scopes.find((s: any) => s.scope === 'project:A')).toMatchObject({ pages: 1, remembered: true });
    const block = (await request(app).get('/api/memory/block').query({ project: 'A', harness: 'codex' })).body;
    expect(block.text).toContain('Pinned by the person:\n- deploy: How to deploy');
    expect(block.chars).toBeLessThanOrEqual(block.cap);
    expect((await request(app).delete(`/api/memory/pages/${id}`)).status).toBe(200);
    expect((await request(app).get(`/api/memory/pages/${id}`)).status).toBe(404);
    expect((await request(app).get('/api/memory/pages/abc')).status).toBe(404);
  });

  const seed = () => {
    log.append('A', { id: 'cA', label: 'claude in A', harness: 'claude-code', createdAt: '2026-12-01T09:00:00Z' }, [
      { kind: 'user', text: 'the rollout plan for A', at: '2026-12-01T09:00:00Z' },
      { kind: 'tool_call', toolName: 'Bash', callId: 'c1', text: '{"command":"git log --oneline"}', at: '2026-12-01T09:00:01Z' },
      { kind: 'tool_result', callId: 'c1', text: 'abc123 rollout: canary first', at: '2026-12-01T09:00:02Z' },
    ]);
    log.append('B', { id: 'cB', label: 'claude in B', harness: 'claude-code', createdAt: null }, [{ kind: 'assistant', text: 'the rollout plan for B' }]);
  };

  it('log search (in=log, or the older in=conversations): a thread sees its own project only; the person sees all or one', async () => {
    seed();
    const mine = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(key('xA'));
    expect(mine.body.results.map((h: any) => [h.thread, h.kind]).sort()).toEqual([['cA', 'tool_result'], ['cA', 'user']]);
    expect(mine.body.results[0]).toMatchObject({ project: 'A', threadName: 'claude in A' });
    const old = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'conversations' }).set(key('xA'));
    expect(old.body.results).toHaveLength(2);
    const all = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' });
    expect([...new Set(all.body.results.map((h: any) => h.thread))].sort()).toEqual(['cA', 'cB']);
    const one = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log', project: 'B' });
    expect(one.body.results.map((h: any) => h.thread)).toEqual(['cB']);
    // A thread cannot widen its search with the project parameter.
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log', project: 'B' }).set(key('xA'))).status).toBe(403);
  });

  it('memory_describe, memory_read_log and memory_sql read the caller\'s own project log only', async () => {
    seed();
    const d = await request(app).get('/api/memory/log/describe').set(key('xA'));
    expect(d.status).toBe(200);
    expect(d.body).toMatchObject({ project: { id: 'A', name: 'proj-A' }, counts: { events: 3, threads: 1 } });
    expect(d.body.schema).toMatch(/TABLE events/);
    expect(d.body.threads).toEqual([expect.objectContaining({ id: 'cA', name: 'claude in A', harness: 'claude-code', events: 3 })]);
    expect(d.body.samples.map((e: any) => e.kind)).toEqual(['user', 'tool_call', 'tool_result']);
    const r = await request(app).get('/api/memory/log/read').query({ thread: 'cA', from: 2, to: 3 }).set(key('xA'));
    expect(r.body.events.map((e: any) => [e.ord, e.kind, e.tool])).toEqual([[2, 'tool_call', 'Bash'], [3, 'tool_result', 'Bash']]);
    expect((await request(app).get('/api/memory/log/read').query({ thread: 'cB' }).set(key('xA'))).status).toBe(404);
    const q = await request(app).post('/api/memory/log/sql').set(key('xA')).send({ query: 'SELECT thread_id, COUNT(*) FROM events GROUP BY thread_id' });
    expect(q.body).toMatchObject({ columns: ['thread_id', 'COUNT(*)'], rows: [['cA', 3]], truncated: false });
    // Another project: refused, whatever the body or the query string says.
    expect((await request(app).post('/api/memory/log/sql').set(key('xA')).send({ query: 'SELECT 1', project: 'B' })).status).toBe(403);
    expect((await request(app).get('/api/memory/log/describe').query({ project: 'B' }).set(key('xA'))).status).toBe(403);
    expect((await request(app).post('/api/memory/log/sql').set(key('xA')).send({ query: "DELETE FROM events" })).status).toBe(400);
    expect((await request(app).post('/api/memory/log/sql').set(key('xA')).send({ query: `ATTACH '${log.pathOf('B')}' AS b` })).status).toBe(400);
    const b = await request(app).post('/api/memory/log/sql').set(key('cB')).send({ query: 'SELECT text FROM events' });
    expect(b.body.rows).toEqual([['the rollout plan for B']]);
    // The person names the project.
    expect((await request(app).get('/api/memory/log/describe')).status).toBe(400);
    expect((await request(app).get('/api/memory/log/describe').query({ project: 'B' })).body.counts.events).toBe(1);
    // A project that is not remembered has no log for its threads.
    updateMemorySettings(db, { projectsOff: ['A'] });
    expect((await request(app).get('/api/memory/log/describe').set(key('xA'))).status).toBe(403);
  });

  it('Chat\'s key reads every remembered project\'s log and memory (Ask your memory, spec 5.5); a thread key still reads its own project only', async () => {
    seed();
    await request(app).post('/api/memory/pages').send({ scope: 'project:B', slug: 'b-plan', body: 'B page' });
    const projects = await request(app).get('/api/memory/log/projects').set(chatKey());
    expect(projects.status).toBe(200);
    expect(projects.body.projects.map((p: any) => [p.id, p.name, p.threads, p.events]).sort()).toEqual([['A', 'proj-A', 1, 3], ['B', 'proj-B', 1, 1]]);
    // memory_describe with no project: the list; with a project (id or name): that log.
    expect((await request(app).get('/api/memory/log/describe').set(chatKey())).body.projects).toHaveLength(2);
    const dB = await request(app).get('/api/memory/log/describe').query({ project: 'proj-B' }).set(chatKey());
    expect(dB.body).toMatchObject({ project: { id: 'B', name: 'proj-B' }, counts: { events: 1 } });
    const r = await request(app).get('/api/memory/log/read').query({ project: 'B', thread: 'cB' }).set(chatKey());
    expect(r.body).toMatchObject({ project: { id: 'B', name: 'proj-B' }, thread: { id: 'cB' } });
    expect(r.body.events.map((e: any) => e.text)).toEqual(['the rollout plan for B']);
    const hits = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(chatKey());
    expect([...new Set(hits.body.results.map((h: any) => h.projectName))].sort()).toEqual(['proj-A', 'proj-B']);
    const narrowed = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log', project: 'A' }).set(chatKey());
    expect([...new Set(narrowed.body.results.map((h: any) => h.project))]).toEqual(['A']);
    expect((await request(app).get('/api/memory/read').query({ slug: 'b-plan' }).set(chatKey())).body).toMatchObject({ page: { body: 'B page' }, scopeName: 'proj-B' });
    const sql = await request(app).post('/api/memory/log/sql').set(chatKey()).send({ project: 'B', query: 'SELECT text FROM events' });
    expect(sql.body.rows).toEqual([['the rollout plan for B']]);
    expect((await request(app).post('/api/memory/log/sql').set(chatKey()).send({ query: 'SELECT 1' })).status).toBe(400);
    // A thread key still cannot read another project, by any route.
    expect((await request(app).get('/api/memory/log/read').query({ project: 'B', thread: 'cB' }).set(key('xA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/log/describe').query({ project: 'B' }).set(key('xA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/log/projects').set(key('xA'))).status).toBe(403);
    // A project that is not remembered is out of Chat's reach too.
    updateMemorySettings(db, { projectsOff: ['B'] });
    expect((await request(app).get('/api/memory/log/projects').set(chatKey())).body.projects.map((p: any) => p.id)).toEqual(['A']);
    expect((await request(app).get('/api/memory/log/read').query({ project: 'B', thread: 'cB' }).set(chatKey())).status).toBe(403);
    // Memory off: Chat reads nothing.
    updateMemorySettings(db, { enabled: false });
    expect((await request(app).get('/api/memory/log/projects').set(chatKey())).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(chatKey())).status).toBe(403);
  });

  it('Chat\'s key writes nothing and reads only the read routes; a summarizer key (compaction, voice lookup) reads nothing', async () => {
    seed();
    const chat = chatKey();
    expect((await request(app).post('/api/memory/notes').set(chat).send({ text: 'x' })).status).toBe(403);
    expect((await request(app).post('/api/memory/pages').set(chat).send({ scope: 'you', slug: 'x' })).status).toBe(403);
    expect((await request(app).delete('/api/memory/log').query({ project: 'A' }).set(chat)).status).toBe(403);
    expect((await request(app).put('/api/memory/settings').set(chat).send({ paused: true })).status).toBe(403);
    expect((await request(app).put('/api/memory/threads/cA').set(chat).send({ offRecord: true })).status).toBe(403);
    expect((await request(app).get('/api/memory/log/threads').query({ project: 'A' }).set(chat)).status).toBe(403);
    expect((await request(app).get('/api/memory/block').set(chat)).status).toBe(403);
    const sum = chatKey('summarizer');
    expect((await request(app).get('/api/memory/log/projects').set(sum)).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout' }).set(sum)).status).toBe(403);
    expect((await request(app).get('/api/memory/log/describe').set(sum)).status).toBe(403);
  });

  it('a thread that is off the record does not use memory (security review 2026-12-10)', async () => {
    seed();
    expect((await request(app).get('/api/memory/log/describe').set(key('cA'))).status).toBe(200);
    expect((await request(app).put('/api/memory/threads/cA').send({ offRecord: true })).status).toBe(200);
    expect((await request(app).get('/api/memory/log/describe').set(key('cA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(key('cA'))).status).toBe(403);
    expect((await request(app).post('/api/memory/log/sql').set(key('cA')).send({ query: 'SELECT 1' })).status).toBe(403);
    expect((await request(app).get('/api/memory/pages').set(key('cA'))).status).toBe(403);
    // The person still reads.
    expect((await request(app).get('/api/memory/log/projects')).status).toBe(200);
  });

  it('a turn that a thread report started reads no log (security review 2026-12-10: a hostile report must not collect other projects\' tool output)', async () => {
    seed();
    const rep = chatKey('report');
    expect((await request(app).get('/api/memory/log/projects').set(rep)).status).toBe(403);
    expect((await request(app).get('/api/memory/log/projects').query({ reader: '1' }).set(rep)).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(rep)).status).toBe(403);
    expect((await request(app).get('/api/memory/log/read').query({ project: 'B', thread: 'cB' }).set(rep)).status).toBe(403);
    expect((await request(app).get('/api/memory/log/describe').set(rep)).status).toBe(403);
    expect((await request(app).post('/api/memory/log/sql').set(rep).send({ project: 'B', query: 'SELECT text FROM events' })).status).toBe(403);
    expect((await request(app).get('/api/memory/read').query({ slug: 'b-plan' }).set(rep)).status).toBe(403);
    // A turn the person started still reads.
    expect((await request(app).get('/api/memory/log/projects').set(chatKey())).status).toBe(200);
  });

  it('reader mode (reader=1): Chat\'s memory server sends no key and gets the reader rules; a thread key cannot use it to widen', async () => {
    seed();
    updateMemorySettings(db, { projectsOff: ['B'] });
    expect((await request(app).get('/api/memory/log/projects').query({ reader: '1' })).body.projects.map((p: any) => p.id)).toEqual(['A']);
    expect((await request(app).get('/api/memory/log/read').query({ reader: '1', project: 'B', thread: 'cB' })).status).toBe(403);
    expect((await request(app).get('/api/memory/log/read').query({ reader: '1', project: 'proj-A', thread: 'cA' })).body.events).toHaveLength(3);
    expect((await request(app).post('/api/memory/log/sql').send({ reader: true, project: 'B', query: 'SELECT 1' })).status).toBe(403);
    expect((await request(app).get('/api/memory/log/describe').query({ project: 'B', reader: '1' }).set(key('xA'))).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log', reader: '1' }).set(key('xA'))).body.results.every((h: any) => h.project === 'A')).toBe(true);
    updateMemorySettings(db, { enabled: false });
    expect((await request(app).get('/api/memory/log/projects').query({ reader: '1' })).status).toBe(403);
    // The person without reader mode still sees every log.
    expect((await request(app).get('/api/memory/log/projects')).body.projects).toHaveLength(2);
  });

  it('the Memory browser: projects with a log (the person sees every log), and the threads of one log, owner only', async () => {
    seed();
    updateMemorySettings(db, { projectsOff: ['B'] });
    const p = await request(app).get('/api/memory/log/projects');
    expect(p.body.projects.map((x: any) => [x.id, x.remembered]).sort()).toEqual([['A', true], ['B', false]]);
    const t = await request(app).get('/api/memory/log/threads').query({ project: 'A' });
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ project: { id: 'A', name: 'proj-A' }, more: 0 });
    expect(t.body.threads).toEqual([expect.objectContaining({ id: 'cA', name: 'claude in A', harness: 'claude-code', events: 3 })]);
    expect((await request(app).get('/api/memory/log/threads')).status).toBe(400);
    expect((await request(app).get('/api/memory/log/threads').query({ project: '../x' })).status).toBe(400);
    expect((await request(app).get('/api/memory/log/threads').query({ project: 'A' }).set(key('cA'))).status).toBe(403);
  });

  it('the person forgets a project\'s log; a thread key cannot', async () => {
    seed();
    expect((await request(app).delete('/api/memory/log').query({ project: 'A' }).set(key('xA'))).status).toBe(403);
    const r = await request(app).delete('/api/memory/log').query({ project: 'A' });
    expect(r.body).toEqual({ erased: ['A'] });
    expect(log.exists('A')).toBe(false);
    expect(log.exists('B')).toBe(true);
  });

  it('forgetting the log needs project=<id> or all=1: a missing or empty project is a 400 and erases nothing', async () => {
    seed();
    expect(log.exists('A') && log.exists('B')).toBe(true);
    for (const q of [{}, { project: '' }, { all: 'true' }, { all: '0' }, { project: 'A', all: '1' }]) {
      const r = await request(app).delete('/api/memory/log').query(q);
      expect(r.status, JSON.stringify(q)).toBe(400);
    }
    expect(log.exists('A') && log.exists('B')).toBe(true);
    // A query running on A's log is killed before the file goes.
    const running = request(app).post('/api/memory/log/sql').send({ project: 'A', query: 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT COUNT(*) FROM c' }).then((r) => r);
    for (let i = 0; i < 100 && runningLogSqlPids().length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    const [pid] = runningLogSqlPids();
    expect(pid).toBeGreaterThan(0);
    expect((await request(app).delete('/api/memory/log').query({ project: 'A' })).body).toEqual({ erased: ['A'] });
    const answer = await running;
    expect(answer.status).toBe(400);
    expect(answer.body.error).toMatch(/stopped/);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(log.exists('B')).toBe(true);
    expect((await request(app).delete('/api/memory/log').query({ all: '1' })).body).toEqual({ erased: ['B'] });
    expect(log.exists('B')).toBe(false);
  });

  it('deleting a Dispatch project erases its log file; the other project keeps its own', async () => {
    seed();
    expect((await request(app).delete('/api/sessions/A')).status).toBe(204);
    expect(log.exists('A')).toBe(false);
    expect(fs.existsSync(`${log.pathOf('A')}-wal`)).toBe(false);
    expect(log.exists('B')).toBe(true);
  });

  it('mounting memory does not take the place of the Chat fallback: /api/endless still answers 503 without a Chat', async () => {
    expect((await request(app).get('/api/memory/settings')).status).toBe(200);
    const r = await request(app).get('/api/endless/state');
    expect(r.status).toBe(503);
    expect(r.body).toEqual({ error: 'Chat is unavailable' });
  });

  it('off by default: no block, a thread key gets nothing; the person can still turn it on', async () => {
    updateMemorySettings(db, { enabled: null });
    expect((await request(app).get('/api/memory/settings')).body).toMatchObject({ enabled: false, available: false });
    expect((await request(app).get('/api/memory/block').query({ project: 'A' })).body.text).toBe('');
    expect((await request(app).post('/api/memory/notes').set(key('cA')).send({ text: 'x' })).status).toBe(403);
    expect((await request(app).get('/api/memory/search').query({ q: 'x' }).set(key('cA'))).status).toBe(403);
    expect((await request(app).put('/api/memory/settings').send({ enabled: true })).body).toMatchObject({ enabled: true, available: true });
  });

  it('providers: a thread key reads entries and the index, never writes through or changes a switch', async () => {
    expect((await request(app).post('/api/memory/providers/claude/entries').set(key('cA')).send({ scope: 'project:A', text: 'x' })).status).toBe(403);
    expect((await request(app).put('/api/memory/entries/1').set(key('cA')).send({ text: 'x', expectedSha: 'y' })).status).toBe(403);
    expect((await request(app).delete('/api/memory/entries/1').set(key('cA'))).status).toBe(403);
    expect((await request(app).put('/api/memory/providers/claude').set(key('cA')).send({ reading: false })).status).toBe(403);
    expect((await request(app).get('/api/memory/entries').set(key('cA'))).body).toEqual({ entries: [] });
    await request(app).post('/api/memory/pages').send({ scope: 'project:A', slug: 'deploy', description: 'How to deploy' });
    const ix = (await request(app).get('/api/memory/search').set(key('xA'))).body.index;
    expect(ix.pages).toEqual([expect.objectContaining({ slug: 'deploy', source: 'dispatch' })]);
    const providers = (await request(app).get('/api/memory/providers').query({ project: 'A' })).body.providers.map((p: any) => p.id);
    expect(providers).toEqual(['dispatch', 'claude', 'codex', 'grok', 'opencode']);
  });

  it('settings: defaults, merge, the cap is clamped', async () => {
    expect((await request(app).get('/api/memory/settings')).body).toMatchObject({ enabled: true, paused: false, blockChars: 1000, available: true });
    expect((await request(app).put('/api/memory/settings').send({ blockChars: 50000 })).body.blockChars).toBe(2000);
  });
  describe('the Chat scope (Chat\'s own messages, read in place)', () => {
    const chatRows = () => {
      const st = new EndlessStore(db);
      st.append({ kind: 'user', text: 'Remember the walrus deploy window is Tuesday.', createdAt: Date.parse('2026-12-01T09:00:00Z') });
      st.append({ kind: 'unii', text: 'Noted: the walrus deploy window is Tuesday.', createdAt: Date.parse('2026-12-01T09:00:05Z') });
      st.append({ kind: 'tool', text: 'mcp__plugin-previews__inbox_secret {"id":"K7Q2M4","walrus":1}', ref: 'tu1', createdAt: Date.parse('2026-12-01T09:01:00Z') });
      st.append({ kind: 'echo', text: 'walrus secret value sk-live-123', ref: 'tu1', createdAt: Date.parse('2026-12-01T09:01:01Z') });
      // A result with no tool id: its tool is not known, so it is left out too.
      st.append({ kind: 'echo', text: 'walrus orphan value sk-live-456', createdAt: Date.parse('2026-12-01T09:01:02Z') });
    };

    it('Chat (reader mode) and the person find Chat\'s words; a thread key never reads the Chat scope', async () => {
      chatRows();
      const asChat = await request(app).get('/api/memory/search').query({ q: 'walrus window', in: 'log' }).set(chatKey());
      expect(asChat.status).toBe(200);
      expect(asChat.body.results.map((h: any) => [h.project, h.thread, h.ord, h.kind]).sort()).toEqual([['chat', 'chat', 1, 'user'], ['chat', 'chat', 2, 'assistant']]);
      expect(asChat.body.results[0]).toMatchObject({ projectName: 'Chat' });
      const owner = await request(app).get('/api/memory/log/read').query({ project: 'chat', thread: 'chat', from: 1, to: 10 });
      expect(owner.status).toBe(200);
      // A secret tool's call and its result are left out.
      expect(owner.body.events.map((e: any) => e.ord)).toEqual([1, 2]);
      expect(JSON.stringify(owner.body)).not.toContain('sk-live-123');
      expect(JSON.stringify(owner.body)).not.toContain('sk-live-456');
      expect((await request(app).get('/api/memory/search').query({ q: 'sk-live', in: 'log' }).set(chatKey())).body.results).toEqual([]);
      // A thread: its own project only. Not by search, not by read, not by describe, not by name.
      expect((await request(app).get('/api/memory/search').query({ q: 'walrus', in: 'log' }).set(key('cA'))).body.results).toEqual([]);
      for (const project of ['chat', 'Chat']) {
        expect((await request(app).get('/api/memory/log/read').query({ project, thread: 'chat' }).set(key('cA'))).status).toBe(403);
        expect((await request(app).get('/api/memory/log/describe').query({ project }).set(key('cA'))).status).toBe(403);
        expect((await request(app).get('/api/memory/search').query({ q: 'walrus', in: 'log', project }).set(key('cA'))).status).toBe(403);
      }
      // The Memory view lists Chat first, with its size; SQL and forget do not run on it.
      const projects = (await request(app).get('/api/memory/log/projects')).body.projects;
      expect(projects[0]).toMatchObject({ id: 'chat', name: 'Chat', chat: true, events: 5 }); // the size readout counts every message Chat stores
      expect((await request(app).post('/api/memory/log/sql').send({ project: 'chat', query: 'SELECT 1' })).status).toBe(400);
      expect((await request(app).delete('/api/memory/log').query({ project: 'chat' })).status).toBe(400);
    });

    it('memory off: Chat reads nothing of the Chat scope either', async () => {
      chatRows();
      await request(app).put('/api/memory/settings').send({ enabled: false });
      expect((await request(app).get('/api/memory/search').query({ q: 'walrus', in: 'log' }).set(chatKey())).status).toBe(403);
    });
  });
});
