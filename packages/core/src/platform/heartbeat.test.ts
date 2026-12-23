import { describe, expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { collectHeartbeat, HeartbeatService } from './heartbeat.js';

function db() {
  const d = new Database(':memory:');
  initSchema(d);
  d.prepare(`INSERT INTO sessions (id, provider, name, status, working_dir, created_at, updated_at, last_activity_at)
             VALUES ('s1','claude-code','p','waiting','/w','t','t','t')`).run();
  return d;
}
function addThread(d: any, id: string, status: string, activity: string | null, archived: string | null = null) {
  d.prepare(`INSERT INTO terminals (id, session_id, type, label, status, created_at, last_activity_at, archived_at)
             VALUES (?,?,?,?,?,?,?,?)`).run(id, 's1', 'claude-code', id, status, 't', activity, archived);
}

describe('collectHeartbeat', () => {
  test('counts threads by status and reports the newest activity', () => {
    const d = db();
    addThread(d, 't1', 'working', '2026-07-25T10:00:00Z');
    addThread(d, 't2', 'needs_input', '2026-07-25T12:00:00Z');
    addThread(d, 't3', 'waiting', '2026-07-25T09:00:00Z');
    addThread(d, 't4', 'error', null);
    const h = collectHeartbeat(d, { authenticated: true, toolsReachable: true, ownerEmail: 'a@b.c' });
    expect(h.threads).toEqual({ total: 4, working: 1, needsInput: 1, error: 1, automationRuns: 0 });
    expect(h.lastActivityAt).toBe('2026-07-25T12:00:00Z');
    expect(h.ownerEmail).toBe('a@b.c');
    expect(h.authenticated).toBe(true);
  });

  test('excludes archived threads — the bell should not badge retired work', () => {
    const d = db();
    addThread(d, 't1', 'needs_input', '2026-07-25T10:00:00Z');
    addThread(d, 't2', 'needs_input', '2026-07-25T11:00:00Z', '2026-07-25T11:30:00Z');
    expect(collectHeartbeat(d, { authenticated: true, toolsReachable: true }).threads.needsInput).toBe(1);
  });

  test('a working automation-origin thread is activity NOW and counts as an automation run, never as a box automation', () => {
    const d = db();
    addThread(d, 't1', 'waiting', '2026-07-25T10:00:00Z');
    const origin = JSON.stringify({ kind: 'automation', id: 'daily-report', runId: 'run_1' });
    d.prepare(`INSERT INTO terminals (id, session_id, type, label, status, created_at, last_activity_at, origin)
               VALUES ('auto','s1','claude-code','auto','working','t','2026-07-25T11:00:00Z',?)`).run(origin);
    const before = Date.now();
    const h = collectHeartbeat(d, { authenticated: true, toolsReachable: true });
    expect(h.threads).toEqual({ total: 2, working: 1, needsInput: 0, error: 0, automationRuns: 1 });
    // A long turn changes no status, so the newest stamp is old; the run in flight still reads as busy.
    expect(Date.parse(h.lastActivityAt!)).toBeGreaterThanOrEqual(before);
    expect(h.automations).toEqual({ enabled: 0, nextRunAt: null, kinds: { schedules: 0, pluginJobs: 0, parkedThreads: 0 } });
    // When the run ends (any status but working), the stamp is the thread's own again.
    d.prepare(`UPDATE terminals SET status = 'waiting' WHERE id = 'auto'`).run();
    const after = collectHeartbeat(d, { authenticated: true, toolsReachable: true });
    expect(after.threads.automationRuns).toBe(0);
    expect(after.lastActivityAt).toBe('2026-07-25T11:00:00Z');
    // An archived run, or a normal working thread, is not an automation run.
    d.prepare(`UPDATE terminals SET status = 'working', archived_at = 'x' WHERE id = 'auto'`).run();
    d.prepare(`UPDATE terminals SET status = 'working' WHERE id = 't1'`).run();
    const other = collectHeartbeat(d, { authenticated: true, toolsReachable: true });
    expect(other.threads.automationRuns).toBe(0);
    expect(other.lastActivityAt).toBe('2026-07-25T11:00:00Z');
  });

  test('a broken query yields an empty reading rather than throwing', () => {
    // A projection must never be able to take the daemon down.
    const broken: any = { prepare() { throw new Error('db closed'); } };
    const h = collectHeartbeat(broken, { authenticated: false, toolsReachable: false });
    expect(h.threads.total).toBe(0);
  });
});

describe('HeartbeatService', () => {
  const opts = { baseUrl: 'https://os.example', boxToken: 'tok', ownerEmail: 'a@b.c', boxId: 'box1' };

  test('disabled without OS config', () => {
    const svc = new HeartbeatService(db(), () => ({ authenticated: true, toolsReachable: true }),
      { baseUrl: undefined, boxToken: undefined, fetchImpl: vi.fn() as any });
    expect(svc.enabled).toBe(false);
  });

  test('POSTs the projection with the box token', async () => {
    const d = db();
    addThread(d, 't1', 'needs_input', '2026-07-25T10:00:00Z');
    const f = vi.fn().mockResolvedValue({ ok: true });
    const svc = new HeartbeatService(d, () => ({ authenticated: true, toolsReachable: false }),
      { ...opts, fetchImpl: f as any });
    expect(await svc.send()).toBe(true);
    const [url, init] = f.mock.calls[0];
    expect(url).toBe('https://os.example/api/dispatch/heartbeat');
    expect(init.headers['x-dispatch-box-token']).toBe('tok');
    const body = JSON.parse(init.body);
    expect(body.threads.needsInput).toBe(1);
    expect(body.toolsReachable).toBe(false);
    expect(body.boxId).toBe('box1');
  });

  test('memory: the guard\'s object is in the body, and only an accepted beat is reported back', async () => {
    const memory = { limitMb: 4096, usedMb: 700, peakMb: 3600, kills: 1, lastKillAt: '2026-01-01T00:00:00.000Z' };
    const accepted: unknown[] = [];
    const f = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    const svc = new HeartbeatService(db(), () => ({ authenticated: true, toolsReachable: true, memory }),
      { ...opts, fetchImpl: f as any, onAccepted: (beat) => { accepted.push(beat.memory); throw new Error('a listener that fails'); } });
    expect(await svc.send()).toBe(false);
    expect(accepted).toEqual([]); // the platform refused it: the peak is not started again
    expect(await svc.send()).toBe(true);
    expect(accepted).toEqual([memory]);
    expect(JSON.parse(f.mock.calls[1][1].body).memory).toEqual(memory);
    // No guard (every local install, an older image): no key.
    expect('memory' in new HeartbeatService(db(), () => ({ authenticated: true, toolsReachable: true }), opts).current()).toBe(false);
  });

  test('a failed beat resolves false instead of throwing', async () => {
    const svc = new HeartbeatService(db(), () => ({ authenticated: true, toolsReachable: true }),
      { ...opts, fetchImpl: vi.fn().mockRejectedValue(new Error('down')) as any });
    expect(await svc.send()).toBe(false);
  });
});

describe('heartbeat contract (2026-11-11)', () => {
  test('sends x-dispatch-owner and advertises the capabilities and the profile', async () => {
    const { HeartbeatService: HS } = await import('./heartbeat.js');
    const { boxCapabilities } = await import('./capabilities.js');
    const f = vi.fn().mockResolvedValue({ ok: true });
    const Db = (await import('better-sqlite3')).default;
    const { initSchema } = await import('../db/schema.js');
    const d = new Db(':memory:'); initSchema(d);
    const svc = new HS(d, () => ({ authenticated: true, toolsReachable: true }), { baseUrl: 'http://os', boxToken: 't', ownerEmail: 'p@example.com', fetchImpl: f as any });
    expect(await svc.send()).toBe(true);
    const [, init] = f.mock.calls[0];
    expect(init.headers['x-dispatch-owner']).toBe('p@example.com');
    const body = JSON.parse(init.body);
    // The build's list plus the facts of the moment (company-claude-v1 follows the managed Claude policy).
    expect(body.capabilities).toEqual(boxCapabilities());
    expect(['business', 'developer']).toContain(body.profile);
  });
});
