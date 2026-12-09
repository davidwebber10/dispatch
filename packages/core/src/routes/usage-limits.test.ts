import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createDatabase } from '../db/connection.js';
import { createUsageLimitsRouter } from './usage-limits.js';
import { LimitSnapshots } from '../limits/snapshot.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import { createCodexRefresh } from '../limits/codex-refresh.js';

let db: ReturnType<typeof createDatabase>;
let snaps: LimitSnapshots;
const NOW = 1_792_800_000_000;
const term = (id: string, type: string) => {
  if (!sessionsDb.getById(db, 'p')) sessionsDb.create(db, { id: 'p', provider: 'claude-code', name: 'p', workingDir: '/tmp' });
  terminalsDb.create(db, { id, sessionId: 'p', type, label: 'T' });
};
let account = 'acct-A';
let loginChangedAt = 0;
let sessionsRoot = '';
const app = () => { const a = express(); a.use('/api', createUsageLimitsRouter(db, snaps, { now: () => NOW, accountFor: () => account, codexLoginChangedAt: () => loginChangedAt, codexRoots: { sessions: sessionsRoot, archived: path.join(sessionsRoot, 'none') } })); return a; };

beforeEach(() => {
  db = createDatabase(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ul-route-')), 't.db'));
  snaps = new LimitSnapshots(db);
  account = 'acct-A'; loginChangedAt = 0;
  sessionsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ul-codex-'));
});

describe('GET /api/usage-limits', () => {
  it('404 for an unknown thread', async () => {
    expect((await request(app()).get('/api/usage-limits?terminalId=nope')).status).toBe(404);
  });
  it('a Claude thread gets the shared snapshot; grok and opencode are unsupported', async () => {
    term('c1', 'claude-code'); term('g1', 'grok'); term('o1', 'opencode');
    snaps.record('claude-code', 'acct-A', { five_hour: { usedPercent: 62, resetsAt: NOW + 1000 } }, NOW);
    const c = (await request(app()).get('/api/usage-limits?terminalId=c1')).body;
    expect(c.supported).toBe(true);
    expect(c.snapshot.windows.five_hour.usedPercent).toBe(62);
    for (const id of ['g1', 'o1']) {
      const b = (await request(app()).get(`/api/usage-limits?terminalId=${id}`)).body;
      expect(b).toMatchObject({ supported: false, snapshot: null });
    }
  });
  it('an Antigravity thread gets the snapshot of its account (the usage poll, 2026-12-08)', async () => {
    term('a1', 'antigravity');
    db.prepare('UPDATE terminals SET config = ? WHERE id = ?').run(JSON.stringify({ accountId: 'a2' }), 'a1');
    snaps.record('antigravity', 'acct-A', { seven_day: { usedPercent: 12, resetsAt: NOW + 1000 } }, NOW, undefined, true, { groups: [{ name: 'G', window: 'weekly', usedPercent: 12, resetsAt: NOW + 1000 }] }, 'a2');
    const b = (await request(app()).get('/api/usage-limits?terminalId=a1')).body;
    expect(b).toMatchObject({ provider: 'antigravity', accountId: 'a2', supported: true });
    expect(b.snapshot.windows.seven_day.usedPercent).toBe(12);
  });
  it('shows the pause #106 put on the thread, but not a woken one', async () => {
    term('c1', 'claude-code');
    parksDb.upsert(db, { terminal_id: 'c1', provider: 'claude-code', kind: 'session', resets_at: NOW + 5000, wake_at: NOW + 6000, message: 'm', parsed: 1, attempts: 0, state: 'parked', parked_at: NOW }, NOW);
    expect((await request(app()).get('/api/usage-limits?terminalId=c1')).body.paused).toEqual({ kind: 'session', resetsAt: NOW + 5000, capped: false });
    parksDb.setState(db, 'c1', 'woken', 1, NOW, NOW);
    expect((await request(app()).get('/api/usage-limits?terminalId=c1')).body.paused).toBeNull();
  });
});

const EXT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const codexFile = (ts: string, rl: unknown) => {
  fs.writeFileSync(path.join(sessionsRoot, `rollout-2026-10-24T08-00-00-${EXT}.jsonl`), JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: rl } }) + '\n');
};
const codexTerm = () => { term('x1', 'codex'); db.prepare('UPDATE terminals SET external_id = ? WHERE id = ?').run(EXT, 'x1'); };
const RL = { primary: { used_percent: 41, window_minutes: 300, resets_at: 1792861200 }, secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1793062800 }, plan_type: 'plus' };

describe('account switches and the Codex file', () => {
  it('a snapshot from another account is not shown as current', async () => {
    term('c1', 'claude-code');
    snaps.record('claude-code', 'acct-A', { five_hour: { usedPercent: 99, resetsAt: NOW + 1000 } }, NOW);
    expect((await request(app()).get('/api/usage-limits?terminalId=c1')).body.snapshot.windows.five_hour.usedPercent).toBe(99);
    account = 'acct-B';
    expect((await request(app()).get('/api/usage-limits?terminalId=c1')).body.snapshot).toBeNull();
    account = '';
    expect((await request(app()).get('/api/usage-limits?terminalId=c1')).body.snapshot).toBeNull();
  });
  it('a Codex thread reads its session file, tags the figures with the current account, and is throttled to 30 s', async () => {
    codexTerm(); codexFile('2026-10-24T12:00:00.000Z', RL);
    const a = app();
    const b = (await request(a).get('/api/usage-limits?terminalId=x1')).body;
    expect(b.snapshot).toMatchObject({ account: 'acct-A', plan: 'plus', windows: { five_hour: { usedPercent: 41 }, seven_day: { usedPercent: 12 } } });
    codexFile('2026-10-24T13:00:00.000Z', { ...RL, primary: { ...RL.primary, used_percent: 90 } });
    expect((await request(a).get('/api/usage-limits?terminalId=x1')).body.snapshot.windows.five_hour.usedPercent).toBe(41); // within 30 s: not re-read
  });
  it('figures written before the login file changed are not claimed by the new account', async () => {
    codexTerm(); codexFile('2026-10-24T12:00:00.000Z', RL);
    loginChangedAt = Date.parse('2026-10-24T12:30:00.000Z');
    expect((await request(app()).get('/api/usage-limits?terminalId=x1')).body.snapshot).toBeNull();
  });
  it('an old thread file cannot undo newer shared figures', async () => {
    codexTerm(); codexFile('2026-10-23T08:00:00.000Z', { ...RL, primary: { ...RL.primary, used_percent: 5 } });
    snaps.record('codex', 'acct-A', { five_hour: { usedPercent: 80, resetsAt: 1792861200_000 } }, Date.parse('2026-10-24T12:00:00.000Z'), 'plus', true);
    expect((await request(app()).get('/api/usage-limits?terminalId=x1')).body.snapshot.windows.five_hour.usedPercent).toBe(80);
  });
  it('an unlimited-plan report (both windows null) clears earlier limited figures', async () => {
    codexTerm(); codexFile('2026-10-24T13:00:00.000Z', { primary: null, secondary: null, plan_type: 'business' });
    snaps.record('codex', 'acct-A', { five_hour: { usedPercent: 80, resetsAt: 1792861200_000 } }, Date.parse('2026-10-24T12:00:00.000Z'), 'plus', true);
    expect((await request(app()).get('/api/usage-limits?terminalId=x1')).body.snapshot.windows).toEqual({});
  });
});

describe('the shared Codex refresher (#127)', () => {
  it('the gauge tick and the route share one 30 s throttle after the move', async () => {
    codexTerm(); codexFile('2026-10-24T12:00:00.000Z', RL);
    let clock = NOW;
    const refresh = createCodexRefresh(snaps, { now: () => clock, accountFor: () => account, codexLoginChangedAt: () => loginChangedAt, codexRoots: { sessions: sessionsRoot, archived: path.join(sessionsRoot, 'none') } });
    const a = express();
    a.use('/api', createUsageLimitsRouter(db, snaps, { now: () => clock, accountFor: () => account, refreshCodex: refresh }));
    refresh('x1', EXT); // the gauge tick reads first
    expect(snaps.get('codex', 'acct-A')!.windows.five_hour?.usedPercent).toBe(41);
    codexFile('2026-10-24T13:00:00.000Z', { ...RL, primary: { ...RL.primary, used_percent: 90 } });
    clock += 10_000;
    expect((await request(a).get('/api/usage-limits?terminalId=x1')).body.snapshot.windows.five_hour.usedPercent).toBe(41);
    clock += 30_000;
    expect((await request(a).get('/api/usage-limits?terminalId=x1')).body.snapshot.windows.five_hour.usedPercent).toBe(90);
  });
});

describe('GET /api/usage-limits/summary (#127)', () => {
  it('returns the gauge summary, and 503 without a gauge', async () => {
    expect((await request(app()).get('/api/usage-limits/summary')).status).toBe(503);
    const body = { type: 'usage-limits', warnPercent: 80, providers: [], paused: [] };
    const a = express();
    a.use('/api', createUsageLimitsRouter(db, snaps, { summary: () => body as any }));
    const r = await request(a).get('/api/usage-limits/summary');
    expect(r.status).toBe(200);
    expect(r.body).toEqual(body);
  });
});

describe('POST /api/usage-limits/reset-credit', () => {
  const withReset = (useResetCredit: (p: string) => Promise<string | null>) => {
    const a = express(); a.use(express.json());
    a.use('/api', createUsageLimitsRouter(db, snaps, { accountFor: () => account, useResetCredit }));
    return a;
  };
  it('spends one banked Codex reset and answers the outcome', async () => {
    const spent: string[] = [];
    const res = await request(withReset(async (p) => { spent.push(p); return 'reset'; })).post('/api/usage-limits/reset-credit').send({ provider: 'codex' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ outcome: 'reset' });
    expect(spent).toEqual(['codex']);
  });
  it('400 for a provider without banked resets, 502 when Codex could not be asked', async () => {
    expect((await request(withReset(async () => 'reset')).post('/api/usage-limits/reset-credit').send({ provider: 'claude-code' })).status).toBe(400);
    expect((await request(withReset(async () => null)).post('/api/usage-limits/reset-credit').send({ provider: 'codex' })).status).toBe(502);
  });
});

// The Refresh button of the usage window (2026-11-09).
describe('POST /api/usage-limits/refresh', () => {
  const withRefresh = (refresh?: () => Promise<void>) => {
    const a = express(); a.use(express.json());
    a.use('/api', createUsageLimitsRouter(db, snaps, { accountFor: () => account, refresh, summary: () => ({ type: 'usage-limits', at: 1, warnPercent: 80, providers: [], paused: [] }) as never }));
    return a;
  };

  it('reads now, waits for the reads, and answers the new summary', async () => {
    let done = false;
    const res = await request(withRefresh(async () => { await new Promise((r) => setTimeout(r, 20)); done = true; })).post('/api/usage-limits/refresh').set('Sec-Fetch-Site', 'same-origin');
    expect(done).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body.warnPercent).toBe(80);
  });

  it('passes the harness of the body', async () => {
    const refresh = vi.fn(async (_h?: string) => {});
    const res = await request(withRefresh(refresh)).post('/api/usage-limits/refresh').set('Sec-Fetch-Site', 'same-origin').send({ harness: 'codex' });
    expect(res.status).toBe(200);
    expect(refresh).toHaveBeenCalledWith('codex');
  });

  it('refuses a harness it does not know', async () => {
    const refresh = vi.fn(async (_h?: string) => {});
    const res = await request(withRefresh(refresh)).post('/api/usage-limits/refresh').set('Sec-Fetch-Site', 'same-origin').send({ harness: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'unknown harness' });
    expect(refresh).not.toHaveBeenCalled();
  });

  it('answers 503 without a gauge', async () => {
    expect((await request(withRefresh()).post('/api/usage-limits/refresh').set('Sec-Fetch-Site', 'same-origin')).status).toBe(503);
  });

  it('a slow read does not hold the request past the time limit: it answers the summary it has', async () => {
    const res = await request(withRefresh(() => new Promise(() => {}))).post('/api/usage-limits/refresh?timeoutMs=50').set('Sec-Fetch-Site', 'same-origin');
    expect(res.status).toBe(200);
    expect(res.body.partial).toBe(true);
  });
});
