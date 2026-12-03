// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { recordMeasurement } from '../db/telemetry.js';
import { summary, series, top, records } from './queries.js';
import { controlPlaneAnalytics } from './control-plane.js';
import { closeInterruptedTurns } from './recorder.js';
import { UsageRecorder } from '../usage/recorder.js';
import { buildReport } from '../telemetry/payload.js';

/*
 * The ledger also holds turns that are not thread turns (Chat, voice, plugin assist). Each
 * reader of `usage_turns` must keep its meaning: a reader that had no surface in its request
 * was about threads, and it must not see the other rows. The other surfaces are asked for
 * (`surface: 'all'`, or one surface). See surface-default.test.ts.
 */
interface Seed {
  id: string; terminalId: string; projectId: string; provider: string; model: string; role?: string;
  surface: usageDb.Surface; startedAt: string; seconds: number; input: number; output: number; costUsd?: number;
}
function seed(d: Database.Database, s: Seed): void {
  const endedAt = new Date(Date.parse(s.startedAt) + s.seconds * 1000).toISOString();
  usageDb.openTurn(d, { id: s.id, terminalId: s.terminalId, projectId: s.projectId, provider: s.provider, model: s.model,
    role: s.role ?? '', startedAt: s.startedAt, transport: 'structured', surface: s.surface });
  const context = { terminalId: s.terminalId, provider: s.provider, sessionId: '', now: endedAt };
  recordMeasurement(d, s.id, context, { input: s.input, output: s.output, cacheRead: 0, cacheCreate: 0, model: s.model, source: 'structured', eventId: `${s.id}:usage`, coverage: 'reported' });
  if (s.costUsd !== undefined) recordMeasurement(d, s.id, context, { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: s.model, source: 'structured', kind: 'cost', eventId: `${s.id}:cost`, reportedCostUsd: s.costUsd });
  usageDb.closeTurn(d, s.id, endedAt, 'idle');
}

const DAY = '2026-11-20';
const THREADS: Seed[] = [
  { id: 'thread-1', terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: 'agent', surface: 'thread', startedAt: `${DAY}T10:00:00.000Z`, seconds: 30, input: 100, output: 50 },
  { id: 'sched-1', terminalId: 't2', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: '', surface: 'scheduled', startedAt: `${DAY}T11:00:00.000Z`, seconds: 10, input: 10, output: 5 },
];
const OTHERS: Seed[] = [
  { id: 'chat-1', terminalId: 'chat', projectId: '', provider: 'claude-code', model: 'claude-opus-5', surface: 'chat', startedAt: `${DAY}T12:00:00.000Z`, seconds: 5, input: 1000, output: 500 },
  { id: 'chat-2', terminalId: 'chat', projectId: '', provider: 'claude-code', model: 'claude-opus-5', role: 'summary', surface: 'chat', startedAt: `${DAY}T12:10:00.000Z`, seconds: 5, input: 200, output: 100 },
  { id: 'voice-1', terminalId: 'voice', projectId: '', provider: 'openai', model: 'gpt-realtime-2.1', surface: 'voice', startedAt: `${DAY}T13:00:00.000Z`, seconds: 1200, input: 300, output: 200, costUsd: 0.42 },
  { id: 'assist-1', terminalId: 'assist:coach', projectId: '', provider: 'claude-code', model: 'claude-opus-5', surface: 'assist', startedAt: `${DAY}T14:00:00.000Z`, seconds: 2, input: 40, output: 20 },
];

describe('readers of the ledger with turns that are not thread turns', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
    terminalsDb.create(d, { id: 't1', sessionId: 'proj1', type: 'claude-code', label: 'Thread one' });
    terminalsDb.create(d, { id: 't2', sessionId: 'proj1', type: 'claude-code', label: 'Nightly run' });
    for (const s of THREADS) seed(d, s);
  });
  const addOthers = () => { for (const s of OTHERS) seed(d, s); };

  it('summary: with no surface the totals are of threads; with every surface they count each one, and threads counts threads only', () => {
    const before = summary(d, {});
    expect(before).toMatchObject({ turns: 2, threads: 2, totalTokens: 165, reportedCostUsd: null });
    addOthers();
    // The same answer as before the other rows (bySurface and everySurface apart: they are the view across the surfaces).
    const after = summary(d, {});
    expect({ ...after, bySurface: before.bySurface, everySurface: before.everySurface }).toEqual(before);
    // Before the other rows the cost of every surface is the cost of the threads. After, it also holds their dollars.
    expect(before.everySurface.costUsd).toBeCloseTo(before.costUsd, 9);
    expect(after.everySurface.costUsd).toBeGreaterThan(after.costUsd + 0.42 - 1e-9);
    expect(after.everySurface.costUsd).toBeCloseTo(Object.values(after.bySurface).reduce((n, surface) => n + surface.costUsd, 0), 9);
    const s = summary(d, { surface: 'all' });
    expect(s.turns).toBe(6);
    expect(s.totalTokens).toBe(165 + 1500 + 300 + 500 + 60);
    expect(s.reportedCostUsd).toBeCloseTo(0.42, 6);
    expect(s.threads).toBe(2); // not 5: `chat`, `voice` and `assist:coach` are not threads
    // The statistics of one thread are the same as before.
    expect(summary(d, { terminalId: 't1' })).toMatchObject({ turns: 1, threads: 1, totalTokens: 150 });
  });

  it('top by thread and top by project leave out the rows that are not threads', () => {
    addOthers();
    expect(top(d, { dimension: 'thread' })).toEqual([
      { key: 't1', label: 'Thread one', value: 150 }, { key: 't2', label: 'Nightly run', value: 15 },
    ]);
    expect(top(d, { dimension: 'project' })).toEqual([{ key: 'proj1', label: 'Project One', value: 165 }]);
    // By model follows the surface: thread turns with no surface, every surface when asked.
    expect(top(d, { dimension: 'model' })).toEqual([{ key: 'claude-opus-5', label: 'claude-opus-5', value: 165 }]);
    expect(top(d, { dimension: 'model', surface: 'all' }).find((r) => r.key === 'claude-opus-5')!.value).toBe(165 + 1500 + 300 + 60);
    // A row that is not a thread is never a thread or a project, also with every surface.
    expect(top(d, { dimension: 'thread', surface: 'all' }).map((r) => r.key)).toEqual(['t1', 't2']);
    expect(top(d, { dimension: 'project', surface: 'all' })).toEqual([{ key: 'proj1', label: 'Project One', value: 165 }]);
  });

  it('records: each figure is about threads, the same as before the other rows', () => {
    const before = records(d);
    expect(before).toMatchObject({ totalTurns: 2, totalTokens: 165, topModel: 'claude-opus-5', longestTurnSeconds: 30 });
    addOthers();
    // Not 6 turns, not the 1,200 seconds of the voice session, not 2,525 tokens.
    expect(records(d)).toEqual(before);
  });

  it('the turn duration chart keeps showing the median of thread turns', () => {
    const before = series(d, { metric: 'duration', groupBy: 'none' });
    expect(before).toEqual([{ day: DAY, key: '', value: 20 }]);
    addOthers();
    expect(series(d, { metric: 'duration', groupBy: 'none' })).toEqual(before);
  });

  it('the Control Plane view is the same with the new rows', () => {
    // `settlingSince` is read from the clock at each call: it is not a figure of the ledger.
    const view = () => ({ ...controlPlaneAnalytics(d, {}), settlingSince: '' });
    const before = view();
    expect(before.summary.agentTokens).toBe(150);
    addOthers();
    expect(view()).toEqual(before);
  });

  it('the box heartbeat totals (UsageRecorder) keep counting thread turns only', () => {
    const fleet = new UsageRecorder(d, () => new Date(`${DAY}T23:00:00.000Z`));
    const before = { total: fleet.total(), byModel: fleet.byModel() };
    expect(before.total).toEqual({ inputTokens: 110, outputTokens: 55, turns: 2 });
    addOthers();
    expect({ total: fleet.total(), byModel: fleet.byModel() }).toEqual(before);
  });

  it('the anonymous telemetry report keeps counting thread turns and threads only', () => {
    const report = () => buildReport(d, { now: new Date(`${DAY}T23:00:00.000Z`), version: '0.0.0', platform: 'darwin', includeYesterday: false }).days[0];
    const before = report();
    expect(before).toMatchObject({ threads: 2, providers: { claude: { turns: 2, input: 110, output: 55 } } });
    addOthers();
    expect(report()).toEqual(before);
  });

  it('a surface row is never an open turn: no open turn is found, and the start-up close changes nothing', () => {
    addOthers();
    for (const id of ['chat', 'voice', 'assist:coach']) expect(usageDb.findOpenTurn(d, id)).toBeNull();
    expect(closeInterruptedTurns(d)).toBe(0);
    expect((d.prepare("SELECT COUNT(*) AS n FROM usage_turns WHERE outcome='interrupted'").get() as { n: number }).n).toBe(0);
  });
});
