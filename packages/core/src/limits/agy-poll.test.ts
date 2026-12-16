import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { LimitSnapshots } from './snapshot.js';
import { parseAgyUsage, createAgyPoll } from './agy-poll.js';

// The real `agy usage --json` answer, 2026-12-08.
const ONE = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', description: 'x', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9734207987785339, reset_time: '2026-12-16T01:02:20Z' }] }] } } });
const group = (name: string, remaining: unknown, reset = '2026-12-16T01:02:20Z') => ({ name, buckets: [{ id: 'w', window: 'weekly', remaining_fraction: remaining, reset_time: reset }] });
const many = (...groups: unknown[]) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
/** A clock before the reset times above: `record` drops a window that is more than an hour past its reset. */
const BEFORE_RESET = Date.parse('2026-12-09T00:00:00Z');
const SIGNED_OUT = 'Please sign in to view account usage.';

describe('parseAgyUsage', () => {
  it('a weekly bucket is the seven_day window', () => {
    const r = parseAgyUsage(ONE)!;
    expect(r.windows.seven_day.usedPercent).toBeCloseTo(2.65792, 4);
    expect(r.windows.seven_day.resetsAt).toBe(Date.parse('2026-12-16T01:02:20Z'));
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]).toMatchObject({ name: 'Gemini Models', window: 'weekly', resetsAt: Date.parse('2026-12-16T01:02:20Z') });
    expect(r.groups[0].usedPercent).toBeCloseTo(2.65792, 4);
  });

  it('with more than one group, seven_day is the group with the most used', () => {
    const r = parseAgyUsage(many(group('Gemini Models', 0.9), group('Other Models', 0.4, '2026-12-17T00:00:00Z')))!;
    expect(r.windows.seven_day.usedPercent).toBeCloseTo(60, 6);
    expect(r.windows.seven_day.resetsAt).toBe(Date.parse('2026-12-17T00:00:00Z'));
    expect(r.groups.map((g) => [g.name, Math.round(g.usedPercent)])).toEqual([['Gemini Models', 10], ['Other Models', 60]]);
  });

  it('a bucket of another window keeps the name of its window', () => {
    const text = many({ name: 'G', buckets: [{ id: 'd', window: 'daily', remaining_fraction: 0.5, reset_time: '2026-12-10T00:00:00Z' }] });
    expect(Object.keys(parseAgyUsage(text)!.windows)).toEqual(['daily']);
  });

  // Review Focus 3: any other print records nothing.
  it.each([
    ['the signed-out sentence', SIGNED_OUT],
    ['a status that is not SUCCESS', JSON.stringify({ status: 'ERROR', command: { name: 'usage', data: { groups: [group('G', 0.5)] } } })],
    ['no groups', many()],
    ['a bucket with no remaining_fraction', many({ name: 'G', buckets: [{ id: 'w', window: 'weekly', reset_time: '2026-12-16T01:02:20Z' }] })],
    ['a fraction that is not a number', many(group('G', 'half'))],
    ['an empty print', ''],
    ['JSON that is not an object', 'null'],
  ])('%s gives null', (_name, text) => {
    expect(parseAgyUsage(text)).toBeNull();
  });

  it('a fraction outside 0 to 1 is held; a reset that is not a date is null', () => {
    expect(parseAgyUsage(many(group('G', 1.2)))!.windows.seven_day.usedPercent).toBe(0);
    expect(parseAgyUsage(many(group('G', -0.1)))!.windows.seven_day.usedPercent).toBe(100);
    const soon = parseAgyUsage(many(group('G', 0.5, 'soon')))!;
    expect(soon.windows.seven_day.resetsAt).toBeNull();
    expect(soon.groups[0].resetsAt).toBeNull();
    // Never NaN anywhere.
    expect(JSON.stringify(soon)).not.toContain('NaN');
    expect(Number.isFinite(soon.windows.seven_day.usedPercent)).toBe(true);
  });
});

describe('createAgyPoll', () => {
  const setup = () => {
    const db = new Database(':memory:'); initSchema(db);
    const snaps = new LimitSnapshots(db);
    return { db, snaps };
  };

  it('the poll records the snapshot of the account; a read with no figure keeps the earlier one', async () => {
    const { snaps } = setup();
    let out: string | null = ONE;
    let clock = BEFORE_RESET;
    const runs: string[] = [];
    const poll = createAgyPoll({ snapshots: snaps, accountFor: (_p, id) => `acct:${id}`, env: () => ({}), now: () => clock, run: async (id) => { runs.push(id); return out; } });
    expect(await poll('a2')).toBe(true);
    const s = snaps.get('antigravity', 'acct:a2', 'a2')!;
    expect(s.groups).toHaveLength(1);
    expect(s.windows.seven_day.usedPercent).toBeCloseTo(2.65792, 4);
    out = SIGNED_OUT;
    clock += 60_000;
    expect(await poll('a2')).toBe(false);
    expect(snaps.get('antigravity', 'acct:a2', 'a2')!.windows.seven_day.usedPercent).toBeCloseTo(2.65792, 4);
    out = null; // agy could not be run
    expect(await poll('a2')).toBe(false);
    expect(snaps.get('antigravity', 'acct:a2', 'a2')!.groups).toHaveLength(1);
    expect(runs).toEqual(['a2', 'a2', 'a2']);
  });

  it('with no account the poll reads the CLI login', async () => {
    const { snaps } = setup();
    const poll = createAgyPoll({ snapshots: snaps, accountFor: () => '', env: () => ({}), now: () => BEFORE_RESET, run: async () => ONE });
    expect(await poll()).toBe(true);
    expect(snaps.get('antigravity', '')?.windows.seven_day).toBeDefined();
  });

  it('the default runner starts agy usage --json with the env of the account, and reads its print also on a failed exit', async () => {
    // A stand-in `agy` in a temp folder: it prints the HOME it got and the arguments, and exits 3.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-'));
    const bin = path.join(dir, 'agy');
    fs.writeFileSync(bin, `#!/bin/sh\nprintf '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"%s","buckets":[{"window":"weekly","remaining_fraction":0.75,"reset_time":"2026-12-16T01:02:20Z"}]}]}}}' "$HOME $*"\nexit 3\n`, { mode: 0o755 });
    try {
      const { snaps } = setup();
      const envs: string[] = [];
      const poll = createAgyPoll({ snapshots: snaps, accountFor: (_p, id) => `acct:${id}`, now: () => BEFORE_RESET, command: () => bin,
        env: (id) => { envs.push(id); return { PATH: '/usr/bin:/bin', HOME: `/acct/${id}` }; } });
      expect(await poll('a2')).toBe(true);
      expect(envs).toEqual(['a2']);
      const s = snaps.get('antigravity', 'acct:a2', 'a2')!;
      expect(s.groups?.[0].name).toBe('/acct/a2 usage --json');
      expect(s.windows.seven_day.usedPercent).toBe(25);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('the default runner gives no figure when agy is not there', async () => {
    const { snaps } = setup();
    const poll = createAgyPoll({ snapshots: snaps, accountFor: () => 'x', env: () => ({ PATH: '/nowhere' }), command: () => '/nowhere/agy' });
    expect(await poll('a2')).toBe(false);
    expect(snaps.get('antigravity', 'x', 'a2')).toBeNull();
  });

  // Review A6 (4.22.0): a hung `agy` is ended, and the read gives no figure, so the account is read again
  // next time. The stand-ins write their pids, and each test ends what is still alive.
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const endAll = (pids: number[]) => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } };
  const pidsIn = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\s+/).filter(Boolean).map(Number) : []);

  it('an agy that ignores SIGTERM is killed at the timeout, and the read gives no figure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-hang-'));
    const bin = path.join(dir, 'agy');
    const pidFile = path.join(dir, 'pids');
    fs.writeFileSync(bin, `#!/bin/sh\necho $$ >> '${pidFile}'\ntrap '' TERM\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
    try {
      const { snaps } = setup();
      const poll = createAgyPoll({ snapshots: snaps, accountFor: () => 'x', env: () => ({ PATH: '/usr/bin:/bin' }), command: () => bin, timeoutMs: 300 });
      const t0 = Date.now();
      const r = await Promise.race([poll('a2'), new Promise<string>((res) => setTimeout(() => res('pending'), 8_000))]);
      expect(r).toBe(false);
      expect(Date.now() - t0).toBeLessThan(5_000);
      const [pid] = pidsIn(pidFile);
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(false);
    } finally { endAll(pidsIn(pidFile)); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('an agy whose child keeps the output open: the own timer ends the read with no figure', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-poll-open-'));
    const bin = path.join(dir, 'agy');
    const pidFile = path.join(dir, 'pids');
    // The child `sleep` holds stdout open after the stand-in itself is killed.
    fs.writeFileSync(bin, `#!/bin/sh\necho $$ >> '${pidFile}'\nsleep 30 &\necho $! >> '${pidFile}'\ntrap '' TERM\nwait\n`, { mode: 0o755 });
    try {
      const { snaps } = setup();
      const poll = createAgyPoll({ snapshots: snaps, accountFor: () => 'x', env: () => ({ PATH: '/usr/bin:/bin' }), command: () => bin, timeoutMs: 300 });
      const t0 = Date.now();
      const r = await Promise.race([poll('a2'), new Promise<string>((res) => setTimeout(() => res('pending'), 8_000))]);
      expect(r).toBe(false);
      expect(Date.now() - t0).toBeLessThan(5_000);
      expect(alive(pidsIn(pidFile)[0])).toBe(false);
    } finally { endAll(pidsIn(pidFile)); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
