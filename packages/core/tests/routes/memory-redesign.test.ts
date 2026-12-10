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
import { EndlessStore } from '../../src/endless/store.js';
import type { AskRunInput, AskRunOutput } from '../../src/memory/ask.js';

/** The Memory tab redesign (contract 2026-12-10): recent threads, projectName on hits, retrievals, Ask, Ask settings. */
describe('memory redesign routes', () => {
  let app: any;
  let db: Database.Database;
  let tmp: string;
  let log: EventLog;
  let asked: AskRunInput[];
  let answer: (i: AskRunInput) => Promise<AskRunOutput>;
  const key = (terminalId: string) => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'thread', terminalId }).key}` });
  const chatKey = (startedBy: 'user' | 'report' | 'summarizer' | 'ask' = 'user') => ({ Authorization: `Bearer ${app.locals.keys.mint({ kind: 'chat', startedBy }).key}` });

  beforeEach(() => {
    configureRefusalLog({ log: () => {} });
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-redesign-'));
    db = new Database(':memory:');
    initSchema(db);
    asked = [];
    answer = async () => ({ text: 'nothing', model: 'claude-sonnet-x' });
    app = createApp({ db, skipPty: true, memoryLogDir: path.join(tmp, 'log'), memoryAsk: (i) => { asked.push(i); return answer(i); } });
    log = new EventLog(path.join(tmp, 'log'));
    for (const id of ['A', 'B']) {
      fs.mkdirSync(path.join(tmp, id));
      sessionsDb.create(db, { id, provider: 'claude-code', name: `proj-${id}`, workingDir: path.join(tmp, id) });
    }
    terminalsDb.create(db, { id: 'cA', sessionId: 'A', type: 'claude-code', label: 'claude in A', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'xA', sessionId: 'A', type: 'codex', label: 'codex in A', config: { transport: 'structured' } });
    terminalsDb.create(db, { id: 'cB', sessionId: 'B', type: 'claude-code', label: 'claude in B', config: { transport: 'structured' } });
    updateMemorySettings(db, { enabled: true });
  });
  afterEach(() => { log.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const seed = () => {
    log.append('A', { id: 'cA', label: 'claude in A', harness: 'claude-code', createdAt: '2026-12-01T09:00:00Z' }, [
      { kind: 'user', text: 'the rollout plan for A', at: '2026-12-01T09:00:00Z' },
      { kind: 'tool_call', toolName: 'Bash', callId: 'c1', text: '{"command":"git log --oneline"}', at: '2026-12-01T09:00:01Z' },
      { kind: 'tool_result', callId: 'c1', text: 'abc123 rollout: canary first', at: '2026-12-01T09:00:02Z' },
    ]);
    log.append('A', { id: 'xA', label: 'codex in A', harness: 'codex', createdAt: '2026-12-03T09:00:00Z' }, [
      { kind: 'user', text: 'fix the build', at: '2026-12-03T09:00:00Z' },
    ]);
    log.append('A', { id: 'cA~sub1', label: 'a subagent', harness: 'claude-code', createdAt: '2026-12-04T09:00:00Z', parent: { thread: 'cA', call: 'c9' } }, [
      { kind: 'assistant', text: 'subagent words', at: '2026-12-04T09:00:00Z' },
    ]);
    log.append('B', { id: 'cB', label: 'claude in B', harness: 'claude-code', createdAt: '2026-12-02T09:00:00Z' }, [
      { kind: 'assistant', text: 'the rollout plan for B', at: '2026-12-02T09:00:00Z' },
    ]);
  };

  describe('GET /log/recent', () => {
    it('every project log plus Chat, newest first, each thread with its project; subagents only when asked', async () => {
      seed();
      new EndlessStore(db).append({ kind: 'user', text: 'hello Chat', createdAt: Date.parse('2026-12-02T12:00:00Z') });
      const r = await request(app).get('/api/memory/log/recent');
      expect(r.status).toBe(200);
      expect(r.body.more).toBe(false);
      expect(r.body.threads.map((t: any) => [t.id, t.project.id, t.project.name])).toEqual([
        ['xA', 'A', 'proj-A'], ['chat', 'chat', 'Chat'], ['cB', 'B', 'proj-B'], ['cA', 'A', 'proj-A'],
      ]);
      expect(r.body.threads[1].project.chat).toBe(true);
      expect(r.body.threads[0]).toMatchObject({ name: 'codex in A', harness: 'codex', events: 1 });
      const subs = await request(app).get('/api/memory/log/recent').query({ subagents: '1' });
      expect(subs.body.threads[0]).toMatchObject({ id: 'cA~sub1', parent: { thread: 'cA' } });
    });

    it('pages with limit and before (strictly older)', async () => {
      seed();
      const first = await request(app).get('/api/memory/log/recent').query({ limit: 2 });
      expect(first.body.threads.map((t: any) => t.id)).toEqual(['xA', 'cB']);
      expect(first.body.more).toBe(true);
      const last = first.body.threads[1];
      const next = await request(app).get('/api/memory/log/recent').query({ limit: 2, before: last.lastAt });
      expect(next.body.threads.map((t: any) => t.id)).toEqual(['cA']);
      expect(next.body.more).toBe(false);
      expect((await request(app).get('/api/memory/log/recent').query({ before: 'not a date' })).status).toBe(400);
      expect((await request(app).get('/api/memory/log/recent').query({ limit: 5000 })).status).toBe(200);
    });

    it('a compound cursor (before + beforeProject + beforeThread) pages tie-safe: equal times and threads with no time are each listed once', async () => {
      const T = '2026-12-05T09:00:00Z';
      const th = (id: string, createdAt: string | null) => ({ id, label: id, harness: 'claude-code', createdAt });
      for (const id of ['t1', 't2', 't3']) log.append('A', th(id, T), [{ kind: 'user', text: id }]);
      for (const id of ['t1', 't2']) log.append('B', th(id, T), [{ kind: 'user', text: id }]);
      log.append('A', th('old', '2026-12-01T09:00:00Z'), [{ kind: 'user', text: 'old' }]);
      log.append('A', th('n1', null), [{ kind: 'user', text: 'no time' }]);
      log.append('B', th('n2', null), [{ kind: 'user', text: 'no time' }]);
      const seen: string[] = [];
      let q: Record<string, string> = { limit: '2' };
      for (let i = 0; i < 10; i++) {
        const r = await request(app).get('/api/memory/log/recent').query(q);
        expect(r.status).toBe(200);
        seen.push(...r.body.threads.map((t: any) => `${t.project.id}/${t.id}`));
        if (!r.body.more) break;
        const last = r.body.threads[r.body.threads.length - 1];
        const at = last.lastAt ?? last.createdAt;
        q = { limit: '2', beforeProject: last.project.id, beforeThread: last.id, ...(at ? { before: at } : {}) };
      }
      expect(seen).toEqual(['A/t1', 'A/t2', 'A/t3', 'B/t1', 'B/t2', 'A/old', 'A/n1', 'B/n2']);
    });

    it('is the person\'s only', async () => {
      seed();
      expect((await request(app).get('/api/memory/log/recent').set(key('cA'))).status).toBe(403);
      expect((await request(app).get('/api/memory/log/recent').set(chatKey())).status).toBe(403);
    });
  });

  it('search in=log: every hit carries projectName, for the person too', async () => {
    seed();
    const all = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' });
    expect(all.body.results.length).toBeGreaterThan(0);
    for (const h of all.body.results) expect(h.projectName).toBe(h.project === 'A' ? 'proj-A' : 'proj-B');
    const mine = await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(key('xA'));
    expect(mine.body.results.every((h: any) => h.projectName === 'proj-A')).toBe(true);
  });

  describe('retrievals', () => {
    it('records each memory tool call of a thread: search, read_log, describe, sql, read; the person\'s own calls are not recorded', async () => {
      seed();
      await request(app).post('/api/memory/pages').send({ scope: 'project:A', slug: 'deploy', body: 'how' });
      // The person's own search (the Memory tab) is not a thread's retrieval.
      await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' });
      // memory_search sends two calls (pages, then the log) with one query: one retrieval.
      await request(app).get('/api/memory/search').query({ q: 'rollout' }).set(key('xA'));
      await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(key('xA'));
      await request(app).get('/api/memory/log/read').query({ thread: 'cA', from: 2, to: 3 }).set(key('xA'));
      await request(app).get('/api/memory/log/describe').set(key('xA'));
      await request(app).post('/api/memory/log/sql').set(key('xA')).send({ query: 'SELECT 1' });
      await request(app).get('/api/memory/read').query({ slug: 'deploy' }).set(key('cA'));
      await request(app).get('/api/memory/search').query({ q: 'zebra', in: 'log' }).set(key('cB'));
      const r = await request(app).get('/api/memory/retrievals');
      expect(r.status).toBe(200);
      expect(r.body.items.map((i: any) => i.tool)).toEqual(['memory_search', 'memory_read', 'memory_sql', 'memory_describe', 'memory_read_log', 'memory_search']);
      const search = r.body.items[5];
      expect(search).toMatchObject({ query: 'rollout', resultCount: 2, thread: { terminalId: 'xA', name: 'codex in A', projectId: 'A', projectName: 'proj-A' } });
      expect(search.refs).toEqual(expect.arrayContaining([{ project: 'A', projectName: 'proj-A', thread: 'cA', threadName: 'claude in A', from: 1, to: 1 }]));
      expect(typeof search.id).toBe('number');
      expect(Date.parse(search.at)).not.toBeNaN();
      expect(r.body.items[4]).toMatchObject({ tool: 'memory_read_log', resultCount: 2, refs: [{ project: 'A', projectName: 'proj-A', thread: 'cA', threadName: 'claude in A', from: 2, to: 3 }] });
      expect(r.body.items[2]).toMatchObject({ tool: 'memory_sql', query: 'SELECT 1', resultCount: 1 });
      expect(r.body.items[1]).toMatchObject({ tool: 'memory_read', query: 'deploy', resultCount: 1, thread: { terminalId: 'cA' } });
      expect(r.body.items[0]).toMatchObject({ tool: 'memory_search', query: 'zebra', resultCount: 0, refs: [], thread: { projectName: 'proj-B' } });
      expect(r.body.week).toEqual({ lookups: 6, threads: 3, empty: 1 });
      expect((await request(app).get('/api/memory/retrievals').query({ limit: 2 })).body.items).toHaveLength(2);
    });

    it('a refused call is not recorded, nothing is recorded while paused, and only the person reads the list', async () => {
      seed();
      await request(app).get('/api/memory/log/describe').query({ project: 'B' }).set(key('xA')); // 403
      await request(app).put('/api/memory/settings').send({ paused: true });
      await request(app).get('/api/memory/log/describe').set(key('xA'));
      expect((await request(app).get('/api/memory/retrievals')).body.items).toEqual([]);
      expect((await request(app).get('/api/memory/retrievals').set(key('xA'))).status).toBe(403);
      expect((await request(app).get('/api/memory/retrievals').set(chatKey())).status).toBe(403);
    });

    it('forgetting a project\'s log deletes its retrieval rows (its threads\' calls and refs into it); deleting a project too; forgetting all clears them', async () => {
      seed();
      const { recordRetrievalRow } = await import('../../src/db/memory-retrievals.js');
      const ref = (project: string) => ({ project, thread: 't', threadName: 'T', from: 1, to: 1 });
      const add = (projectId: string, refs: ReturnType<typeof ref>[], query: string) =>
        recordRetrievalRow(db, { at: new Date().toISOString(), tool: 'memory_search', query, resultCount: refs.length, terminalId: 'x', threadName: 'x', projectId, refs });
      add('A', [], 'a-own');
      add('B', [ref('A')], 'b-into-a');
      add('B', [ref('B')], 'b-own');
      add('C', [ref('C')], 'c-own');
      const queries = async () => (await request(app).get('/api/memory/retrievals')).body.items.map((i: any) => i.query);
      expect((await request(app).delete('/api/memory/log').query({ project: 'A' })).status).toBe(200);
      expect(await queries()).toEqual(['c-own', 'b-own']);
      // A project with no log file: its rows still go when it is deleted.
      expect((await request(app).delete('/api/sessions/B')).status).toBeLessThan(300);
      expect(await queries()).toEqual(['c-own']);
      expect((await request(app).delete('/api/memory/log').query({ all: '1' })).status).toBe(200);
      expect(await queries()).toEqual([]);
    });

    it('keeps the newest 5,000 rows', async () => {
      const { recordRetrievalRow, RETRIEVALS_KEPT } = await import('../../src/db/memory-retrievals.js');
      expect(RETRIEVALS_KEPT).toBe(5000);
      for (let i = 0; i < RETRIEVALS_KEPT + 3; i++) {
        recordRetrievalRow(db, { at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), tool: 'memory_describe', query: null, resultCount: 0, terminalId: 'cA', threadName: 'x', projectId: 'A', refs: [] });
      }
      expect((db.prepare('SELECT COUNT(*) AS n FROM memory_retrievals').get() as { n: number }).n).toBe(RETRIEVALS_KEPT);
    });
  });

  describe('settings: askAccountId and askModel', () => {
    it('default null; a Claude account and a Claude model are kept; null clears; a bad value is a 400', async () => {
      expect((await request(app).get('/api/memory/settings')).body).toMatchObject({ askAccountId: null, askModel: null });
      const ok = await request(app).put('/api/memory/settings').send({ askAccountId: 'cli', askModel: 'opus' });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ askAccountId: 'cli', askModel: 'opus' });
      expect((await request(app).put('/api/memory/settings').send({ askAccountId: 'no-such-account' })).status).toBe(400);
      expect((await request(app).put('/api/memory/settings').send({ askModel: 'gpt-5; rm -rf' })).status).toBe(400);
      expect((await request(app).put('/api/memory/settings').send({ askModel: 'claude-sonnet-4-5' })).body.askModel).toBe('claude-sonnet-4-5');
      expect((await request(app).get('/api/memory/settings')).body).toMatchObject({ askAccountId: 'cli' });
      const cleared = await request(app).put('/api/memory/settings').send({ askAccountId: null, askModel: null });
      expect(cleared.body).toMatchObject({ askAccountId: null, askModel: null });
    });
  });

  describe('POST /ask', () => {
    it('answers with numbered sources, read from a fenced block that it strips; names come from the log', async () => {
      seed();
      answer = async () => ({
        model: 'claude-sonnet-4-5',
        text: 'Canary first [1], then B [2].\n\n```sources\n[{"n":1,"project":"A","thread":"cA","from":2,"to":3,"quote":"rollout: canary first"},{"n":2,"project":"B","thread":"cB","from":1,"to":1,"quote":"the rollout plan for B"},{"n":3,"project":"A","thread":"nope","from":1,"to":1,"quote":"x"}]\n```\n',
      });
      await request(app).put('/api/memory/settings').send({ askAccountId: 'cli', askModel: 'opus' });
      const r = await request(app).post('/api/memory/ask').send({ q: 'What is the rollout plan?' });
      expect(r.status).toBe(200);
      expect(r.body.answer).toBe('Canary first [1], then B [2].');
      expect(r.body.sources).toEqual([
        { n: 1, project: 'A', projectName: 'proj-A', thread: 'cA', threadName: 'claude in A', from: 2, to: 3, quote: 'rollout: canary first' },
        { n: 2, project: 'B', projectName: 'proj-B', thread: 'cB', threadName: 'claude in B', from: 1, to: 1, quote: 'the rollout plan for B' },
      ]);
      expect(r.body).toMatchObject({ model: 'claude-sonnet-4-5', accountId: 'cli' });
      expect(typeof r.body.ms).toBe('number');
      expect(asked[0]).toMatchObject({ accountId: 'cli', model: 'opus' });
      expect(asked[0].prompt).toContain('What is the rollout plan?');
    });

    it('the default model is sonnet; a thread or a project narrows the question; an answer with no block has no sources', async () => {
      seed();
      answer = async () => ({ text: 'I found nothing.', model: null });
      const r = await request(app).post('/api/memory/ask').send({ q: 'anything?', thread: { project: 'A', thread: 'cA' } });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ answer: 'I found nothing.', sources: [], model: 'sonnet' });
      expect(asked[0].model).toBe('sonnet');
      expect(asked[0].prompt).toMatch(/project "A".*thread "cA"/s);
      await request(app).post('/api/memory/ask').send({ q: 'anything?', project: 'B' });
      expect(asked[1].prompt).toContain('project "B"');
    });

    it('a source range is checked against the thread\'s real events: entirely outside is dropped, partly outside is clamped, from <= to', async () => {
      seed();
      new EndlessStore(db).append({ kind: 'user', text: 'hello Chat', createdAt: Date.parse('2026-12-02T12:00:00Z') });
      answer = async () => ({
        model: 'm',
        text: 'A [1], B [2], C [3], D [4].\n\n```sources\n[' + [
          '{"n":1,"project":"A","thread":"cA","from":2,"to":9,"quote":"q1"}',
          '{"n":2,"project":"B","thread":"cB","from":5,"to":7,"quote":"q2"}',
          '{"n":3,"project":"A","thread":"cA","from":3,"to":1,"quote":"q3"}',
          '{"n":4,"project":"chat","thread":"chat","from":1,"to":40,"quote":"q4"}',
          '{"n":5,"project":"chat","thread":"chat","from":7,"to":9,"quote":"q5"}',
        ].join(',') + ']\n```\n',
      });
      const r = await request(app).post('/api/memory/ask').send({ q: 'x?' });
      expect(r.status).toBe(200);
      expect(r.body.sources.map((s: any) => [s.n, s.thread, s.from, s.to])).toEqual([
        [1, 'cA', 2, 3], [3, 'cA', 1, 3], [4, 'chat', 1, 1],
      ]);
    });

    it('a broken block gives the answer with no sources', async () => {
      seed();
      answer = async () => ({ text: 'Yes [1].\n```sources\n[{"n":1,"project":\n```', model: 'm' });
      const r = await request(app).post('/api/memory/ask').send({ q: 'x?' });
      expect(r.body).toMatchObject({ answer: 'Yes [1].', sources: [] });
    });

    it('400 on an empty question, 409 when memory is off, 504 on a timeout, owner only', async () => {
      expect((await request(app).post('/api/memory/ask').send({ q: '  ' })).status).toBe(400);
      expect((await request(app).post('/api/memory/ask').send({ q: 'x', thread: { project: '../x', thread: 'y' } })).status).toBe(400);
      const { AskError } = await import('../../src/memory/ask.js');
      answer = async () => { throw new AskError('Ask took too long.', 504); };
      const slow = await request(app).post('/api/memory/ask').send({ q: 'x' });
      expect(slow.status).toBe(504);
      expect(slow.body.error).toMatch(/too long/);
      expect((await request(app).post('/api/memory/ask').set(key('cA')).send({ q: 'x' })).status).toBe(403);
      expect((await request(app).post('/api/memory/ask').set(chatKey()).send({ q: 'x' })).status).toBe(403);
      updateMemorySettings(db, { enabled: false });
      const off = await request(app).post('/api/memory/ask').send({ q: 'x' });
      expect(off.status).toBe(409);
      expect(off.body.error).toBeTruthy();
    });
  });

  it('an Ask key (Chat key, startedBy ask) reads memory as the reader and nothing else', async () => {
    seed();
    const k = chatKey('ask');
    expect((await request(app).get('/api/memory/log/projects').set(k)).status).toBe(200);
    expect((await request(app).get('/api/memory/search').query({ q: 'rollout', in: 'log' }).set(k)).body.results.length).toBeGreaterThan(0);
    expect((await request(app).get('/api/memory/log/read').query({ project: 'B', thread: 'cB' }).set(k)).status).toBe(200);
    expect((await request(app).get('/api/memory/log/describe').query({ project: 'A' }).set(k)).status).toBe(200);
    // No write and no other Chat route.
    expect((await request(app).post('/api/memory/notes').set(k).send({ scope: 'you', text: 'x' })).status).toBe(403);
    expect((await request(app).get('/api/memory/log/threads').query({ project: 'A' }).set(k)).status).toBe(403);
    expect((await request(app).get('/api/memory/settings').set(k)).status).toBe(403);
    expect((await request(app).post('/api/memory/ask').set(k).send({ q: 'x' })).status).toBe(403);
    expect((await request(app).get('/api/sessions').set(k)).status).toBe(403);
    // An Ask key's reads are not a thread's retrievals.
    expect((await request(app).get('/api/memory/retrievals')).body.items).toEqual([]);
  });
});
