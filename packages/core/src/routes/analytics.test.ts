import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import { createAnalyticsRouter } from './analytics.js';
import { recordSurfaceTurn } from '../analytics/surfaces.js';

function app(d: Database.Database) {
  const a = express();
  a.use(express.json());
  a.use('/api/analytics', createAnalyticsRouter(d));
  return a;
}

/*
 * One server for each test database, bound to the loopback address. `request(app)` makes a
 * server on a random port of EVERY address for each request; when another program of this
 * machine listens on that port of 127.0.0.1, the request gets that program's answer (a 404, a
 * 501 or an HTML page). That made this file fail in about 2 of 3 runs on a busy machine.
 */
const servers = new Map<Database.Database, Promise<Server>>();
async function api(d: Database.Database) {
  let server = servers.get(d);
  if (!server) {
    server = new Promise<Server>((resolve) => { const s = app(d).listen(0, '127.0.0.1', () => resolve(s)); });
    servers.set(d, server);
  }
  const { port } = (await server).address() as AddressInfo;
  return request(`http://127.0.0.1:${port}`);
}
afterEach(async () => {
  for (const server of servers.values()) (await server).close();
  servers.clear();
});

describe('analytics routes', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    usageDb.insertClosed(d, {
      id: 'a', terminalId: 'term1', projectId: 'proj1', provider: 'claude-code',
      model: 'claude-opus-5', role: 'agent',
      startedAt: '2026-08-10T10:00:00.000Z', endedAt: '2026-08-10T10:00:30.000Z', outcome: 'idle',
      input: 100, output: 50, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    });
  });

  it('GET /summary returns totals', async () => {
    const res = await (await api(d)).get('/api/analytics/summary');
    expect(res.status).toBe(200);
    expect(res.body.turns).toBe(1);
    expect(res.body.totalTokens).toBe(150);
  });

  it('GET /series validates metric and groupBy', async () => {
    const ok = await (await api(d)).get('/api/analytics/series?metric=tokens&groupBy=model');
    expect(ok.status).toBe(200);
    expect(ok.body[0].key).toBe('claude-opus-5');

    const bad = await (await api(d)).get('/api/analytics/series?metric=DROP&groupBy=model');
    expect(bad.status).toBe(400);
  });

  it('GET /summary?provider filters to that provider only', async () => {
    usageDb.insertClosed(d, {
      id: 'b', terminalId: 'term2', projectId: 'proj1', provider: 'codex',
      model: 'gpt-5-codex', role: 'agent',
      startedAt: '2026-08-10T11:00:00.000Z', endedAt: '2026-08-10T11:00:20.000Z', outcome: 'idle',
      input: 20, output: 10, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    });
    const all = await (await api(d)).get('/api/analytics/summary');
    expect(all.body.turns).toBe(2);

    const res = await (await api(d)).get('/api/analytics/summary?provider=codex');
    expect(res.status).toBe(200);
    expect(res.body.turns).toBe(1);
    expect(res.body.totalTokens).toBe(30);
  });

  it('GET /series?provider narrows the series to that provider', async () => {
    usageDb.insertClosed(d, {
      id: 'b', terminalId: 'term2', projectId: 'proj1', provider: 'codex',
      model: 'gpt-5-codex', role: 'agent',
      startedAt: '2026-08-10T11:00:00.000Z', endedAt: '2026-08-10T11:00:20.000Z', outcome: 'idle',
      input: 20, output: 10, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    });
    const res = await (await api(d)).get('/api/analytics/series?metric=tokens&groupBy=none&provider=codex');
    expect(res.status).toBe(200);
    expect(res.body.length).toBe(1);
    expect(res.body[0].value).toBe(30);
  });

  // Analytics tracking (2026-11-28): the surface filter, the new metrics, group and dimensions.
  it('the surface filter narrows summary, series and top; a surface with no turn is empty, and bySurface still shows every surface', async () => {
    d.prepare("UPDATE usage_turns SET surface = 'scheduled' WHERE id = 'a'").run();
    expect((await (await api(d)).get('/api/analytics/summary?surface=scheduled')).body).toMatchObject({ turns: 1, compactions: 0, fastTurns: 0, bySurface: { scheduled: { turns: 1, tokens: 150 } } });
    const chat = (await (await api(d)).get('/api/analytics/summary?surface=chat')).body;
    expect(chat).toMatchObject({ turns: 0, totalTokens: 0 });
    expect(chat.bySurface).toEqual({ scheduled: { turns: 1, tokens: 150, costUsd: expect.any(Number) } });
    // A value that is not a surface is refused: it is never a part of a statement, and never an empty answer.
    expect((await (await api(d)).get("/api/analytics/summary?surface=x'%20OR%20'1'='1")).status).toBe(400);
    expect((await (await api(d)).get('/api/analytics/series?metric=turns&groupBy=surface')).body).toEqual([{ day: '2026-08-10', key: 'scheduled', value: 1 }]);
    expect((await (await api(d)).get('/api/analytics/top?dimension=surface&surface=scheduled')).body).toEqual([{ key: 'scheduled', label: 'scheduled', value: 150 }]);
  });

  // The existing API keeps its meaning: no surface = the turns of threads. The other surfaces are asked for.
  /*
   * `from` and `to` are checked one time, for each route that takes a range. An empty value is no
   * value. Each other value must be an ISO instant (a date, a time and a zone) between the years
   * 2000 and 2100: the daemon compares it with the instants of the ledger as text, and the
   * Overview and the Threads payloads make dates from it (`from=-200000-01-01T00:00:00.000Z` threw).
   */
  describe('the bounds of a range', () => {
    const ROUTES = ['summary', 'series', 'top', 'control-plane', 'overview', 'usage', 'threads', 'threads/term1'];
    const BAD = ['-200000-01-01T00:00:00.000Z', '-271821-04-20T00:00:00.000Z', '%2B275760-09-13T00:00:00.000Z', 'not-a-date', '2026-08-01', '2026-08-01T00:00:00',
      '1999-12-31T23:59:59.999Z', '2100-01-01T00:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-08-01T00:00:00.000Z%20OR%201=1'];

    it.each(ROUTES)('GET /%s refuses a bound that is not an instant between 2000 and 2100, with a JSON error', async (route) => {
      const client = await api(d);
      for (const name of ['from', 'to']) {
        for (const value of BAD) {
          const res = await client.get(`/api/analytics/${route}?${name}=${value}`);
          expect(res.status, `${name}=${value}`).toBe(400);
          expect(res.body.error, `${name}=${value}`).toMatch(new RegExp(`^invalid ${name}`));
        }
        // A bound that is given two times is not one instant.
        expect((await client.get(`/api/analytics/${route}?${name}=2026-08-01T00:00:00.000Z&${name}=2026-08-02T00:00:00.000Z`)).status).toBe(400);
      }
    });

    it.each(ROUTES)('GET /%s reads an empty bound as no bound', async (route) => {
      const client = await api(d);
      const plain = await client.get(`/api/analytics/${route}`);
      expect(plain.status).toBe(200);
      for (const query of ['from=', 'to=', 'from=&to=']) {
        const res = await client.get(`/api/analytics/${route}?${query}`);
        expect(res.status, query).toBe(200);
        // The control plane payload and the Overview carry the clock of the request: leave it out.
        const strip = (body: any) => JSON.stringify(body, (key, value) => (key === 'settlingSince' || key === 'to' || key === 'longestSeconds' ? undefined : value));
        expect(strip(res.body), query).toBe(strip(plain.body));
      }
    });

    it('takes an instant with a zone, and reads it as the ledger writes an instant', async () => {
      const client = await api(d);
      // 02:00 at +02:00 is midnight UTC. As text, "…T02:00:00+02:00" is after the turn of 2026-08-10: as an instant it is before it.
      const offset = (await client.get('/api/analytics/overview?from=2026-08-10T12:00:00%2B02:00&to=2026-08-11T00:00:00Z')).body;
      expect(offset.range).toMatchObject({ from: '2026-08-10T10:00:00.000Z', to: '2026-08-11T00:00:00.000Z' });
      expect(offset.headline.turns).toBe(1);
      expect((await client.get('/api/analytics/summary?from=2026-08-10T12:00:00%2B02:00')).body.turns).toBe(1);
      expect((await client.get('/api/analytics/summary?from=2026-08-10T12:00:01%2B02:00')).body.turns).toBe(0);
      expect((await client.get('/api/analytics/threads?from=2026-08-10T10:00:00.000Z&to=2026-08-10T10:00:00.001Z')).body.total).toBe(1);
    });
  });

  describe('the surface of a request', () => {
    const get = async (path: string) => (await api(d)).get(`/api/analytics/${path}`);
    beforeEach(() => {
      // A voice session with more tokens than the thread turn, and a failed plugin assist call.
      recordSurfaceTurn(d, { surface: 'voice', key: 'v1', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: '2026-08-10T12:20:00.000Z', durationMs: 1_200_000,
        tokens: { input: 3000, output: 2000, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
      recordSurfaceTurn(d, { surface: 'assist', terminalId: 'assist:coach', provider: 'claude-code', model: '', endedAt: '2026-08-10T13:00:00.000Z', durationMs: 400, outcome: 'error',
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 } });
    });

    it('no surface: summary, series, top and records are about threads only', async () => {
      expect((await get('summary')).body).toMatchObject({ turns: 1, threads: 1, totalTokens: 150, reportedCostUsd: null });
      expect((await get('series?metric=turns&groupBy=outcome')).body).toEqual([{ day: '2026-08-10', key: 'idle', value: 1 }]);
      expect((await get('series?metric=tokens&groupBy=model')).body).toEqual([{ day: '2026-08-10', key: 'claude-opus-5', value: 150 }]);
      expect((await get('top?dimension=model')).body).toEqual([{ key: 'claude-opus-5', label: 'claude-opus-5', value: 150 }]);
      expect((await get('records')).body).toMatchObject({ totalTurns: 1, totalTokens: 150, topModel: 'claude-opus-5' });
      // An empty value is no surface.
      expect((await get('summary?surface=')).body).toMatchObject({ turns: 1, totalTokens: 150 });
    });

    it('surface=all gives every surface, and one surface name gives that surface', async () => {
      expect((await get('summary?surface=all')).body).toMatchObject({ turns: 3, threads: 1, totalTokens: 5150, reportedCostUsd: 0.42 });
      expect((await get('series?metric=turns&groupBy=outcome&surface=all')).body).toEqual([{ day: '2026-08-10', key: 'error', value: 1 }, { day: '2026-08-10', key: 'idle', value: 2 }]);
      expect((await get('top?dimension=model&surface=all')).body.map((row: { key: string }) => row.key)).toEqual(['gpt-realtime-2.1', 'claude-opus-5', '']);
      expect((await get('summary?surface=voice')).body).toMatchObject({ turns: 1, threads: 0, totalTokens: 5000, reportedCostUsd: 0.42 });
      expect((await get('series?metric=tokens&groupBy=none&surface=voice')).body).toEqual([{ day: '2026-08-10', key: '', value: 5000 }]);
      for (const surface of ['thread', 'scheduled', 'chat', 'voice', 'assist', 'all']) {
        for (const path of ['summary?', 'series?metric=turns&groupBy=none&', 'top?dimension=model&']) expect((await get(`${path}surface=${surface}`)).status, `${path}${surface}`).toBe(200);
      }
    });

    it('bySurface of the summary is the same for each surface value', async () => {
      const plain = (await get('summary')).body.bySurface;
      expect(plain).toEqual({ thread: { turns: 1, tokens: 150, costUsd: expect.any(Number) }, voice: { turns: 1, tokens: 5000, costUsd: 0.42 }, assist: { turns: 1, tokens: 0, costUsd: 0 } });
      for (const surface of ['all', 'voice', 'chat']) expect((await get(`summary?surface=${surface}`)).body.bySurface, surface).toEqual(plain);
    });

    it('a surface that is not known is refused with 400', async () => {
      for (const path of ['summary?', 'series?metric=turns&groupBy=none&', 'top?dimension=model&']) {
        for (const surface of ['bogus', 'ALL', 'Thread', "x'%20OR%20'1'='1", 'thread,voice']) {
          const res = await get(`${path}surface=${surface}`);
          expect(res.status, `${path}${surface}`).toBe(400);
          expect(res.body.error, `${path}${surface}`).toMatch(/^unknown surface/);
        }
        // A value that is given two times is not one surface.
        expect((await get(`${path}surface=voice&surface=chat`)).status, path).toBe(400);
      }
    });
  });

  it('GET /series takes the metrics cost, workSeconds and toolCalls; GET /top takes the dimensions tool and surface', async () => {
    for (const metric of ['cost', 'workSeconds', 'toolCalls']) {
      const res = await (await api(d)).get(`/api/analytics/series?metric=${metric}&groupBy=none`);
      expect(res.status, metric).toBe(200);
      expect(res.body, metric).toHaveLength(1);
    }
    expect((await (await api(d)).get('/api/analytics/series?metric=workSeconds&groupBy=none')).body[0].value).toBe(30);
    expect((await (await api(d)).get('/api/analytics/top?dimension=tool')).status).toBe(200);
    expect((await (await api(d)).get('/api/analytics/top?dimension=tool')).body).toEqual([]);
    expect((await (await api(d)).get('/api/analytics/top?dimension=DROP')).status).toBe(400);
    expect((await (await api(d)).get('/api/analytics/series?metric=tokens&groupBy=DROP')).status).toBe(400);
  });

  it('the Control Plane view takes no surface filter', async () => {
    const plain = (await (await api(d)).get('/api/analytics/control-plane')).body;
    const filtered = (await (await api(d)).get('/api/analytics/control-plane?surface=chat')).body;
    expect({ ...filtered, settlingSince: '' }).toEqual({ ...plain, settlingSince: '' });
  });

  // The Overview view: one payload for each refresh, with the filters of the other routes.
  it('GET /overview returns the Overview payload and applies the filters as bound values', async () => {
    // One server for the test, bound to the loopback address: a server on a random port of each
    // address can get the answer of another program of this machine.
    const server = app(d).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as { port: number };
    const get = async (q = '') => (await request(`http://127.0.0.1:${port}`).get(`/api/analytics/overview${q ? `?${q}` : ''}`));
    try {
      const all = await get();
      expect(all.status).toBe(200);
      expect(Object.keys(all.body).sort()).toEqual(['calendar', 'compare', 'coverage', 'headline', 'heatmap', 'insights', 'range', 'records', 'tiles', 'versus']);
      // The coverage of the header chip is in the payload: the web makes no request for the summary on an Overview refresh.
      expect(all.body.coverage).toEqual((await request(`http://127.0.0.1:${port}`).get('/api/analytics/summary')).body.coverage);
      expect(Object.values(all.body.coverage as Record<string, number>).reduce((n, x) => n + x, 0)).toBe(1);
      expect(all.body.headline).toMatchObject({ turns: 1, threads: 1, projects: 1, workSeconds: 30 });
      expect(all.body.range.from).toBeNull();
      expect(all.body.compare).toBeNull();
      expect(all.body.heatmap).toHaveLength(7);
      expect(all.body.calendar.values).toHaveLength(182);
      expect(all.body.insights).toEqual([]);

      const turns = async (q: string) => (await get(q)).body.headline.turns;
      expect(await turns('from=2026-08-01T00:00:00.000Z')).toBe(1);
      expect(await turns('from=2026-08-11T00:00:00.000Z')).toBe(0);
      expect(await turns('to=2026-08-01T00:00:00.000Z')).toBe(0);
      expect(await turns('projectId=proj1')).toBe(1);
      expect(await turns('projectId=proj2')).toBe(0);
      expect(await turns('provider=claude-code')).toBe(1);
      expect(await turns('provider=codex')).toBe(0);
      expect(await turns("provider=x'%20OR%20'1'='1")).toBe(0);
      // The route takes no surface filter: the payload states the surface set of each figure.
      expect(await turns('surface=chat')).toBe(1);

      const ranged = (await get('from=2026-08-01T00:00:00.000Z&to=2026-08-31T00:00:00.000Z')).body;
      expect(ranged.range).toMatchObject({ from: '2026-08-01T00:00:00.000Z', to: '2026-08-31T00:00:00.000Z' });
      expect(ranged.compare).toEqual({ from: '2026-07-02T00:00:00.000Z', to: '2026-08-01T00:00:00.000Z' });
      // The records are of all time: no filter changes them.
      const filtered = (await get('projectId=proj2&provider=codex')).body;
      expect(filtered.records).toEqual(all.body.records);
      expect(filtered.records.busiestDay).toEqual({ day: '2026-08-10', turns: 1 });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // The Usage view: one payload for each refresh, with the filters and the surface rule of the other routes.
  describe('GET /usage', () => {
    const get = async (q = '') => (await api(d)).get(`/api/analytics/usage${q ? `?${q}` : ''}`);
    beforeEach(() => {
      // A second harness, on a terminal, with no usage; and a voice session with dollars.
      usageDb.openTurn(d, { id: 'b', terminalId: 'term2', projectId: 'proj2', provider: 'codex', model: 'gpt-6-codex', role: 'agent', startedAt: '2026-08-10T11:00:00.000Z', transport: 'pty' });
      usageDb.closeTurn(d, 'b', '2026-08-10T11:05:00.000Z', 'needs_help');
      recordSurfaceTurn(d, { surface: 'voice', key: 'v1', terminalId: 'voice', provider: 'openai', model: 'gpt-realtime-2.1', endedAt: '2026-08-10T12:20:00.000Z', durationMs: 1_200_000,
        tokens: { input: 3000, output: 2000, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 0.42 });
    });

    it('returns the Usage payload of the thread turns', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['costByModel', 'costByProject', 'coverage', 'fast', 'outcomes', 'toolCallsPerTurn', 'turnLength']);
      expect(res.body.coverage).toEqual([
        { provider: 'claude-code', transport: 'legacy', measured: 0, partial: 1, noUsage: 0 },
        { provider: 'codex', transport: 'pty', measured: 0, partial: 0, noUsage: 1 },
      ]);
      expect(res.body.outcomes).toEqual({ finished: 1, asked: 1, error: 0, interrupted: 0, other: 0 });
      expect(res.body.turnLength).toEqual({ turns: 2, medianSeconds: 165, buckets: [1, 1, 0, 0, 0] });
      // The cost lists hold every surface (a cost figure always does): the voice model is a row, and its cost belongs to no project.
      expect(res.body.costByModel.map((row: { key: string }) => row.key)).toEqual(['gpt-realtime-2.1', 'claude-opus-5']);
      expect(res.body.costByProject).toEqual([{ key: '', label: '', costUsd: 0.42, noPrice: false }, { key: 'proj1', label: 'proj1', costUsd: expect.any(Number), noPrice: false }]);
    });

    it('applies the filters as bound values', async () => {
      const turns = async (q: string) => Object.values((await get(q)).body.outcomes as Record<string, number>).reduce((n, x) => n + x, 0);
      expect(await turns('provider=codex')).toBe(1);
      expect(await turns('projectId=proj1')).toBe(1);
      expect(await turns('from=2026-08-10T10:30:00.000Z')).toBe(1);
      expect(await turns('to=2026-08-10T10:30:00.000Z')).toBe(1);
      expect(await turns('from=2026-08-11T00:00:00.000Z')).toBe(0);
      expect(await turns("provider=x'%20OR%20'1'='1")).toBe(0);
    });

    it('follows the surface rule: no surface is threads, `all` is every surface, and a value that is not known is refused', async () => {
      // The surface is about the counts of the view. The cost lists hold every surface with each value.
      expect((await get()).body.outcomes.finished).toBe(1);
      expect((await get()).body.costByModel.some((row: { key: string }) => row.key === 'gpt-realtime-2.1')).toBe(true);
      const all = (await get('surface=all')).body;
      expect(all.costByModel.find((row: { key: string }) => row.key === 'gpt-realtime-2.1')).toEqual({ key: 'gpt-realtime-2.1', label: 'gpt-realtime-2.1', costUsd: 0.42, noPrice: false });
      expect(all.outcomes.finished).toBe(2);
      expect((await get('surface=voice')).body.turnLength).toEqual({ turns: 1, medianSeconds: 1200, buckets: [0, 0, 1, 0, 0] });
      for (const surface of ['bogus', 'ALL', "x'%20OR%20'1'='1"]) {
        const res = await get(`surface=${surface}`);
        expect(res.status, surface).toBe(400);
        expect(res.body.error, surface).toMatch(/^unknown surface/);
      }
    });
  });

  it('GET /records returns all-time facts', async () => {
    const res = await (await api(d)).get('/api/analytics/records');
    expect(res.status).toBe(200);
    expect(res.body.totalTurns).toBe(1);
  });

  it('GET /tracking reports a stable tracking start', async () => {
    const res = await (await api(d)).get('/api/analytics/tracking');
    expect(res.status).toBe(200);
    expect(typeof res.body.trackingStartedAt).toBe('string');
    const again = await (await api(d)).get('/api/analytics/tracking');
    expect(again.body.trackingStartedAt).toBe(res.body.trackingStartedAt);
  });

  /*
   * The history import is gone by decision: analytics records live from the
   * moment tracking started, and nothing else, ever. The routes must be fully
   * removed — a surviving POST would quietly re-grow the feature.
   */
  it('the removed /backfill routes return 404', async () => {
    for (const call of [
      (await api(d)).get('/api/analytics/backfill'),
      (await api(d)).post('/api/analytics/backfill'),
      (await api(d)).delete('/api/analytics/backfill'),
    ]) {
      expect((await call).status).toBe(404);
    }
  });

  it('GET /control-plane returns the Control Plane payload and applies the filters', async () => {
    const t = '2026-08-10T10:00:00.000Z';
    d.prepare(`INSERT INTO sessions (id, provider, name, working_dir, created_at, updated_at, last_activity_at)
               VALUES ('proj1', 'claude-code', 'One', '/tmp', ?, ?, ?), ('proj2', 'claude-code', 'Two', '/tmp', ?, ?, ?)`)
      .run(t, t, t, t, t, t);
    d.prepare(`INSERT INTO terminals (id, session_id, type, label, status, created_at, config)
               VALUES ('c1', 'proj1', 'claude-code', 'Overseer', 'waiting', ?, ?), ('c2', 'proj2', 'codex', 'Overseer', 'waiting', ?, ?)`)
      .run(t, JSON.stringify({ role: 'coordinator' }), t, JSON.stringify({ role: 'coordinator' }));

    const all = await (await api(d)).get('/api/analytics/control-plane');
    expect(all.status).toBe(200);
    expect(Object.keys(all.body).sort()).toEqual([
      'agentsByDay', 'byProject', 'byType', 'days', 'messagesByDay', 'missions',
      'missionsCompletedByWeek', 'settlingSince', 'summary', 'tokensByDay', 'weeks',
    ]);
    expect(all.body.summary.sessions).toBe(2);

    const get = async (q: string) => (await (await api(d)).get(`/api/analytics/control-plane?${q}`)).body.summary.sessions;
    expect(await get('projectId=proj2')).toBe(1);
    expect(await get('provider=codex')).toBe(1);
    expect(await get('to=2026-08-01T00:00:00.000Z')).toBe(0);
  });
});

/*
 * The Threads view (analytics/threads.ts): the list of the threads of a range, and one thread.
 * analytics/threads.test.ts holds the rule of each figure; these tests hold the routes.
 */
describe('analytics routes: the Threads view', () => {
  let d: Database.Database;
  const closed = (id: string, terminalId: string, startedAt: string, extra: Partial<Parameters<typeof usageDb.insertClosed>[1]> = {}) =>
    usageDb.insertClosed(d, {
      id, terminalId, projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: 'agent',
      startedAt, endedAt: new Date(Date.parse(startedAt) + 30_000).toISOString(), outcome: 'idle',
      // No tokens: the cost of a thread is then its reported dollars, with no list estimate.
      input: 0, output: 0, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 2, backfilled: false, ...extra,
    });
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    closed('a1', 'term1', '2026-08-10T10:00:00.000Z', { costUsd: 3 });
    closed('b1', 'term2', '2026-08-11T10:00:00.000Z', { projectId: 'proj2', provider: 'codex', costUsd: 1 });
    closed('b2', 'term2', '2026-08-11T11:00:00.000Z', { projectId: 'proj2', provider: 'codex', outcome: 'needs_help' });
    closed('c1', 'term3', '2026-08-12T10:00:00.000Z');
  });
  const ids = (body: { rows: { terminalId: string }[] }) => body.rows.map((row) => row.terminalId);

  it('GET /threads returns the payload, in the order of the cost by default', async () => {
    const res = await (await api(d)).get('/api/analytics/threads');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['providers', 'rows', 'tiles', 'topShare', 'total']);
    expect(Object.keys(res.body.tiles).sort()).toEqual(['active', 'continued', 'median', 'started', 'waitingNow']);
    expect(res.body.total).toBe(3);
    expect(ids(res.body)).toEqual(['term1', 'term2', 'term3']);
    expect(res.body.rows[1]).toMatchObject({ terminalId: 'term2', turns: 2, toolCalls: 4, asked: 1, askedShare: 0.5, provider: 'codex', projectId: 'proj2', costUsd: 1, archived: true });
    expect(res.body.providers).toEqual(['claude-code', 'codex']);
    // With no `from` there is no compare period.
    expect(res.body.tiles.active).toEqual({ value: 3, previous: null });
  });

  it('GET /threads takes each sort, and refuses an unknown sort with 400', async () => {
    expect(ids((await (await api(d)).get('/api/analytics/threads?sort=turns')).body)).toEqual(['term2', 'term3', 'term1']);
    expect(ids((await (await api(d)).get('/api/analytics/threads?sort=lastAt')).body)).toEqual(['term3', 'term2', 'term1']);
    for (const sort of ['cost', 'turns', 'workSeconds', 'asked', 'waited', 'lastAt']) {
      expect((await (await api(d)).get(`/api/analytics/threads?sort=${sort}`)).status).toBe(200);
    }
    const bad = await (await api(d)).get('/api/analytics/threads?sort=DROP%20TABLE');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'unknown sort: DROP TABLE' });
    // An empty value is no value: the default order.
    expect(ids((await (await api(d)).get('/api/analytics/threads?sort=')).body)).toEqual(['term1', 'term2', 'term3']);
  });

  it('GET /threads takes limit and offset; a value that is not a number is the default', async () => {
    const page = await (await api(d)).get('/api/analytics/threads?sort=lastAt&limit=1&offset=1');
    expect(ids(page.body)).toEqual(['term2']);
    expect(page.body.total).toBe(3);
    expect(ids((await (await api(d)).get('/api/analytics/threads?sort=lastAt&limit=abc&offset=x')).body)).toEqual(['term3', 'term2', 'term1']);
    expect(ids((await (await api(d)).get('/api/analytics/threads?sort=lastAt&limit=0')).body)).toEqual(['term3']);
  });

  it('GET /threads applies the range, project and provider filters, as bound values', async () => {
    const get = async (q: string) => ids((await (await api(d)).get(`/api/analytics/threads?sort=lastAt&${q}`)).body);
    expect(await get('provider=codex')).toEqual(['term2']);
    expect(await get('projectId=proj1')).toEqual(['term3', 'term1']);
    expect(await get('from=2026-08-11T10:30:00.000Z')).toEqual(['term3', 'term2']);
    expect(await get('from=2026-08-10T00:00:00.000Z&to=2026-08-11T00:00:00.000Z')).toEqual(['term1']);
    expect(await get(`provider=${encodeURIComponent("x' OR '1'='1")}`)).toEqual([]);
    // The view is about threads: a `surface` value does not change it.
    expect(await get('surface=chat')).toEqual(['term3', 'term2', 'term1']);
  });

  it('GET /threads never lists a turn of another surface', async () => {
    recordSurfaceTurn(d, { surface: 'chat', terminalId: 'chat', provider: 'claude-code', model: 'claude-opus-5', endedAt: '2026-08-12T12:00:00.000Z', durationMs: 5000, tokens: { input: 10, output: 5, cacheRead: 0, cacheCreate: 0 }, reportedCostUsd: 50 });
    const res = await (await api(d)).get('/api/analytics/threads');
    expect(ids(res.body)).toEqual(['term1', 'term2', 'term3']);
    // The top threads are against the cost of every surface: the dollars of Chat are in the total only.
    expect(res.body.topShare.threads).toBe(3);
    expect(res.body.topShare.share).toBeGreaterThan(0);
    expect(res.body.topShare.share).toBeLessThan(1);
  });

  it('GET /threads/:terminalId returns one thread, with the filters', async () => {
    const res = await (await api(d)).get('/api/analytics/threads/term2');
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['coverage', 'marks', 'marksTruncated', 'models', 'rangeShare', 'thread']);
    expect(res.body.thread).toMatchObject({ terminalId: 'term2', turns: 2, costUsd: 1 });
    expect(res.body.rangeShare).toBe(0.25);
    expect(res.body.models).toEqual(['claude-opus-5']);
    expect(res.body.marks.map((mark: { outcome: string }) => mark.outcome)).toEqual(['finished', 'asked']);
    expect(res.body.marksTruncated).toBe(false);
    const later = await (await api(d)).get('/api/analytics/threads/term2?from=2026-08-11T10:30:00.000Z');
    expect(later.body.thread).toMatchObject({ turns: 1, costUsd: 0 });
    expect(later.body.marks).toHaveLength(1);
  });

  it('GET /threads/:terminalId is 404 with a JSON error for a thread that has no turn', async () => {
    const res = await (await api(d)).get('/api/analytics/threads/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'no turns for this thread' });
    // An id is a bound value.
    expect((await (await api(d)).get(`/api/analytics/threads/${encodeURIComponent("x' OR '1'='1")}`)).status).toBe(404);
  });
});
