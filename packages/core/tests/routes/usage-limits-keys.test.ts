import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { createApp } from '../../src/server.js';
import { configureRefusalLog } from '../../src/auth/route-policy.js';
import { LimitSnapshots } from '../../src/limits/snapshot.js';
import * as parksDb from '../../src/db/usage-limits.js';
import { UsageGauge } from '../../src/limits/gauge.js';

describe('GET /api/usage-limits under keys', () => {
  let app: any;
  beforeEach(() => {
    configureRefusalLog({ log: () => {} });
    const db = new Database(':memory:');
    initSchema(db);
    app = createApp({ db, skipPty: true, usageLimits: { snapshots: new LimitSnapshots(db), accountFor: () => 'acct' } });
    sessionsDb.create(db, { id: 'A', provider: 'claude-code', name: 'A', workingDir: '/tmp' });
    terminalsDb.create(db, { id: 'w1', sessionId: 'A', type: 'claude-code', label: 'w1', config: { role: 'agent', spawnDepth: 1 } });
  });

  it('a thread key is refused: the route is owner only', async () => {
    const key = app.locals.keys.mint({ kind: 'thread', terminalId: 'w1' }).key as string;
    const res = await request(app).get('/api/usage-limits?terminalId=w1').set({ Authorization: `Bearer ${key}` });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('owner_only');
  });

  it('the owner (no key) reaches it', async () => {
    const res = await request(app).get('/api/usage-limits?terminalId=w1');
    expect(res.status).toBe(200);
  });
});

// Plan 2026-12-21, 5.2: the summary names the account of each paused group and the default account.
describe('GET /api/usage-limits/summary with two Claude accounts', () => {
  it("paused[] carries accountId and label; providers[] carries isDefault", async () => {
    configureRefusalLog({ log: () => {} });
    const db = new Database(':memory:');
    initSchema(db);
    const now = Date.UTC(2026, 11, 21, 18, 0);
    const snapshots = new LimitSnapshots(db);
    const accountFor = (_p: string, accountId = 'cli') => `login-${accountId}`;
    const gauge = new UsageGauge({
      db, snapshots, accountFor, now: () => now, broadcast: () => {},
      accounts: () => [
        { provider: 'claude-code', accountId: 'cli', label: 'Team' },
        { provider: 'claude-code', accountId: 'ultra', label: 'Personal Ultra', isDefault: true },
      ],
    });
    snapshots.record('claude-code', accountFor('claude-code', 'cli'), { five_hour: { usedPercent: 100, resetsAt: now + 3_600_000 } }, now, undefined, false, undefined, 'cli');
    snapshots.record('claude-code', accountFor('claude-code', 'ultra'), { seven_day: { usedPercent: 5, resetsAt: now + 86_400_000 } }, now, undefined, false, undefined, 'ultra');
    sessionsDb.create(db, { id: 'A', provider: 'claude-code', name: 'A', workingDir: '/tmp' });
    terminalsDb.create(db, { id: 'w1', sessionId: 'A', type: 'claude-code', label: 'w1' });
    parksDb.upsert(db, {
      terminal_id: 'w1', provider: 'claude-code', kind: 'session', resets_at: now + 3_600_000, wake_at: now + 3_690_000, message: 'm',
      parsed: 1, attempts: 0, state: 'parked', parked_at: now, account_id: 'cli',
    }, now);
    try {
      const app = createApp({ db, skipPty: true, usageLimits: { snapshots, accountFor, summary: () => gauge.summary() } });
      const res = await request(app).get('/api/usage-limits/summary');
      expect(res.status).toBe(200);
      expect(res.body.paused).toEqual([expect.objectContaining({ provider: 'claude-code', accountId: 'cli', label: 'Team' })]);
      expect(res.body.providers.map((p: any) => [p.accountId, p.label, p.isDefault ?? false]))
        .toEqual([['cli', 'Team', false], ['ultra', 'Personal Ultra', true]]);
    } finally { gauge.stop(); db.close(); }
  });
});
