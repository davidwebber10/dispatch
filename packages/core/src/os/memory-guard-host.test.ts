import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createMemoryGuardHost, killMessage, killNotice, memoryGuardActive, memoryGuardSettings, parseGuardEvent, resetMemoryGuardForTest,
  HARNESS_STOPPED_NOTICE, LOOP_QUIET_NOTICE, LOOP_STOPPED_NOTICE, WORKLOAD_OOM_SCORE_ADJ, type GuardHelper, type MemoryGuardThread,
} from './memory-guard-host.js';
import { boxCapabilities, MEMORY_GUARD_CAPABILITY } from '../platform/capabilities.js';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

/** A host with a stand-in helper: the test plays the helper's messages and reads what the host did. */
function kit(threads: MemoryGuardThread[] = [{ id: T1, pid: 100, working: true }]) {
  let now = 1_000_000;
  const helpers: Array<{ sent: any[]; killed: boolean; message: (m: unknown) => void; exit: (code?: number | null) => void }> = [];
  const told: Array<[string, string]> = [];
  const notices: Array<[string, string]> = [];
  const interrupts: string[] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const writes: Array<[string, string]> = [];
  const state = { threads, tellFails: false, writeFails: false, canInterrupt: true };
  const host = createMemoryGuardHost({
    settings: { limitMb: 4096, actPercent: 85 },
    threads: () => state.threads,
    tell: (id, text) => { if (state.tellFails) throw new Error('no agent'); told.push([id, text]); },
    notice: (id, message) => { notices.push([id, message]); },
    interrupt: (id) => { interrupts.push(id); return state.canInterrupt; },
    log: (event, fields) => { logs.push([event, fields]); },
    writeFile: (file, text) => { if (state.writeFails) throw new Error('EACCES'); writes.push([file, text]); },
    now: () => now,
    startHelper: () => {
      const h = { sent: [] as any[], killed: false, message: (_m: unknown) => {}, exit: (_c?: number | null) => {} };
      helpers.push(h);
      const helper: GuardHelper = {
        send: (m) => { h.sent.push(m); },
        onMessage: (cb) => { h.message = cb; },
        onExit: (cb) => { h.exit = (code = 1) => cb(code); },
        kill: () => { h.killed = true; },
      };
      return helper;
    },
  })!;
  const kill = (o: Record<string, unknown> = {}) => helpers.at(-1)!.message({ type: 'kill', threadRoot: 100, harness: false, rssMb: 3400, usedMb: 3530, limitMb: 4096, processes: 1, signal: 'SIGTERM', lagMs: 3, ...o });
  const sample = (usedMb: number, peakMb = usedMb) => helpers.at(-1)!.message({ type: 'sample', usedMb, limitMb: 4096, peakMb });
  return { host, helpers, told, notices, interrupts, logs, writes, state, kill, sample, advance: (ms: number) => { now += ms; } };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); resetMemoryGuardForTest(); });

describe('the memory guard is off unless the host turns it on', () => {
  test('no variable, or 0: no settings, no host', () => {
    vi.stubEnv('DISPATCH_MEMORY_GUARD', '0');
    expect(memoryGuardSettings('linux')).toBeNull();
    vi.stubEnv('DISPATCH_MEMORY_GUARD', '');
    expect(memoryGuardSettings('linux')).toBeNull();
    expect(createMemoryGuardHost({ threads: () => [], tell: () => {}, notice: () => {}, interrupt: () => false, log: () => {} })).toBeNull();
    expect(boxCapabilities({})).not.toContain(MEMORY_GUARD_CAPABILITY);
  });

  test('DISPATCH_MEMORY_GUARD=1: on, on Linux only, with the limit and the percent of the environment', () => {
    vi.stubEnv('DISPATCH_MEMORY_GUARD', '1');
    vi.stubEnv('DISPATCH_MEMORY_LIMIT_MB', '4096');
    expect(memoryGuardSettings('linux')).toEqual({ limitMb: 4096, actPercent: 85 });
    expect(memoryGuardSettings('darwin')).toBeNull();
    vi.stubEnv('DISPATCH_MEMORY_GUARD_PERCENT', '88');
    expect(memoryGuardSettings('linux')).toEqual({ limitMb: 4096, actPercent: 88 });
    vi.stubEnv('DISPATCH_MEMORY_GUARD_PERCENT', '20'); // a value that would stop normal work is not taken
    expect(memoryGuardSettings('linux')?.actPercent).toBe(50);
    vi.stubEnv('DISPATCH_MEMORY_LIMIT_MB', '');
    expect(memoryGuardSettings('linux')?.limitMb).toBe(0);
  });
});

describe('MemoryGuardHost', () => {
  test('the helper gets the thread processes; each new one gets its oom_score_adj once', () => {
    vi.useFakeTimers();
    const k = kit([{ id: T1, pid: 100, working: true }, { id: T2, pid: 100, working: false }, { id: 'x', pid: 300, working: false }]);
    k.host.start();
    expect(k.helpers[0].sent).toEqual([{ type: 'roots', pids: [100, 300] }]);
    expect(k.writes).toEqual([['/proc/100/oom_score_adj', String(WORKLOAD_OOM_SCORE_ADJ)], ['/proc/300/oom_score_adj', '500']]);
    k.state.threads = [{ id: T1, pid: 100, working: true }, { id: 'y', pid: 400, working: true }];
    vi.advanceTimersByTime(1000);
    expect(k.helpers[0].sent.at(-1)).toEqual({ type: 'roots', pids: [100, 400] });
    expect(k.writes.map((w) => w[0])).toEqual(['/proc/100/oom_score_adj', '/proc/300/oom_score_adj', '/proc/400/oom_score_adj']);
    expect(k.logs.filter((l) => l[0] === 'memory.oom_score')).toEqual([['memory.oom_score', { permitted: true, value: 500 }]]);
    k.host.stop();
    expect(k.helpers[0].killed).toBe(true);
  });

  test('a refused oom_score_adj is logged once and the guard goes on', () => {
    const k = kit();
    k.state.writeFails = true;
    k.host.start();
    expect(k.logs).toContainEqual(['memory.oom_score', { permitted: false, value: 500 }]);
    expect(k.helpers[0].sent).toEqual([{ type: 'roots', pids: [100] }]);
    k.host.stop();
  });

  test('a kill: the agent is told why in its thread, and the log has sizes and the thread id only', () => {
    const k = kit();
    k.host.start();
    k.kill();
    expect(k.told).toEqual([[T1, killMessage(3400, 4096)]]);
    expect(k.told[0][1]).toBe("The command that was running was stopped because it used too much of the workspace's memory (3400 of 4096 MB). Do not run it again as it is. Do the work in smaller parts: read only the needed columns, use chunks, or aggregate in SQL.");
    expect(k.notices).toEqual([]);
    const log = k.logs.find((l) => l[0] === 'memory.kill')![1];
    expect(log).toEqual({ thread: T1, harness: false, rssMb: 3400, usedMb: 3530, limitMb: 4096, processes: 1, signal: 'SIGTERM', lagMs: 3 });
    k.host.stop();
  });

  test('a thread that cannot take a message (a terminal) gets the line as a notice', () => {
    const k = kit();
    k.state.tellFails = true;
    k.host.start();
    k.kill();
    expect(k.notices).toEqual([[T1, killMessage(3400, 4096)]]);
    k.host.stop();
  });

  test('the thread process itself was stopped: a line for the person, no message that would start it again', () => {
    const k = kit();
    k.host.start();
    k.kill({ harness: true });
    expect(k.told).toEqual([]);
    expect(k.notices).toEqual([[T1, HARNESS_STOPPED_NOTICE]]);
    k.host.stop();
  });

  test('a command outside every thread: logged with no thread, nobody is told', () => {
    const k = kit();
    k.host.start();
    k.kill({ threadRoot: null });
    expect(k.told).toEqual([]);
    expect(k.logs.find((l) => l[0] === 'memory.kill')![1].thread).toBeNull();
    k.host.stop();
  });

  test('one process for several threads: the threads with an open turn are told, in words that fit', () => {
    const k = kit([{ id: T1, pid: 100, working: true }, { id: T2, pid: 100, working: true }, { id: 'idle', pid: 100, working: false }]);
    k.host.start();
    k.kill();
    expect(k.told).toEqual([[T1, killMessage(3400, 4096, true)], [T2, killMessage(3400, 4096, true)]]);
    expect(k.told[0][1]).toMatch(/^A command in this workspace was stopped .* If it was your command, do not run it again as it is\./);
    expect(k.logs.find((l) => l[0] === 'memory.kill')![1].thread).toBeNull();
    k.host.stop();
  });

  test('the third kill in a thread within ten minutes stops the turn and tells the person, not the agent', () => {
    const k = kit();
    k.host.start();
    k.kill(); k.advance(60_000); k.kill(); k.advance(60_000);
    expect(k.told).toHaveLength(2);
    k.kill();
    expect(k.told).toHaveLength(2);
    expect(k.interrupts).toEqual([T1]);
    expect(k.notices).toEqual([[T1, LOOP_STOPPED_NOTICE]]);
    expect(k.logs).toContainEqual(['memory.turn_stopped', { thread: T1, kills: 3 }]);
    // Kills more than ten minutes apart never add up.
    k.advance(11 * 60_000); k.kill(); k.advance(11 * 60_000); k.kill(); k.advance(11 * 60_000); k.kill();
    expect(k.told).toHaveLength(5);
    expect(k.interrupts).toHaveLength(1);
    k.host.stop();
  });

  test('a program that starts again and again: after the third kill the thread gets nothing more, the log has every kill', () => {
    const k = kit();
    k.host.start();
    for (let i = 0; i < 300; i++) { k.kill(); k.advance(100); } // 30 seconds of kills
    expect(k.told).toHaveLength(2);
    expect(k.interrupts).toEqual([T1]);
    expect(k.notices).toEqual([[T1, LOOP_STOPPED_NOTICE]]);
    expect(k.logs.filter((l) => l[0] === 'memory.kill')).toHaveLength(300);
    expect(k.logs.filter((l) => l[0] === 'memory.turn_stopped')).toHaveLength(1);
    // Still nothing while the kills go on: every kill keeps the ten minutes open.
    for (let i = 0; i < 20; i++) { k.advance(60_000); k.kill(); }
    expect(k.told).toHaveLength(2);
    expect(k.notices).toHaveLength(1);
    // Ten quiet minutes later a kill is news again.
    k.advance(10 * 60_000 + 1); k.kill();
    expect(k.told).toHaveLength(3);
    k.host.stop();
  });

  test('a thread with no open turn: the person gets a line, the agent gets no message (it would start a turn)', () => {
    const k = kit([{ id: T1, pid: 100, working: false }]);
    k.host.start();
    k.kill();
    expect(k.told).toEqual([]);
    expect(k.notices).toEqual([[T1, killNotice(3400, 4096)]]);
    expect(k.notices[0][1]).toBe("A command of this thread was stopped because it used too much of the workspace's memory (3400 of 4096 MB).");
    // A program of that idle thread that starts again: three lines in ten minutes, no turn is stopped.
    for (let i = 0; i < 30; i++) { k.advance(2_000); k.kill(); }
    expect(k.told).toEqual([]);
    expect(k.notices.map((n) => n[1])).toEqual([killNotice(3400, 4096), killNotice(3400, 4096), LOOP_QUIET_NOTICE]);
    expect(k.interrupts).toEqual([]);
    expect(k.logs.filter((l) => l[0] === 'memory.turn_stopped')).toEqual([]);
    k.host.stop();
  });

  test('a turn that cannot be stopped (a terminal thread): no log line says that it was', () => {
    const k = kit();
    k.state.canInterrupt = false;
    k.host.start();
    k.kill(); k.kill(); k.kill(); k.kill();
    expect(k.interrupts).toEqual([T1]);
    expect(k.logs.filter((l) => l[0] === 'memory.turn_stopped')).toEqual([]);
    expect(k.notices).toEqual([[T1, LOOP_QUIET_NOTICE]]);
    k.host.stop();
  });

  test('a thread process that is stopped again and again counts the same way', () => {
    const k = kit();
    k.host.start();
    for (let i = 0; i < 10; i++) { k.kill({ harness: true }); k.advance(5_000); }
    expect(k.told).toEqual([]);
    expect(k.notices).toHaveLength(3);
    k.host.stop();
  });

  test('the heartbeat object: reading, peak since the last accepted beat, kills and the time of the last one', () => {
    const k = kit();
    k.host.start();
    expect(k.host.snapshot()).toBeUndefined();
    expect(memoryGuardActive()).toBe(false);
    k.sample(800, 950);
    expect(memoryGuardActive()).toBe(true);
    expect(boxCapabilities({})).toContain(MEMORY_GUARD_CAPABILITY);
    expect(k.logs).toContainEqual(['memory.guard_started', { limitMb: 4096, usedMb: 800, actPercent: 85 }]);
    expect(k.host.snapshot()).toEqual({ limitMb: 4096, usedMb: 800, peakMb: 950, kills: 0, lastKillAt: null });
    k.sample(3600); k.kill(); k.sample(700);
    const beat = k.host.snapshot()!;
    expect(beat).toEqual({ limitMb: 4096, usedMb: 700, peakMb: 3600, kills: 1, lastKillAt: new Date(1_000_000).toISOString() });
    expect(Object.keys(beat).sort()).toEqual(['kills', 'lastKillAt', 'limitMb', 'peakMb', 'usedMb']);
    // A higher reading between the beat's body and the platform's answer is kept for the next beat.
    k.sample(3900); k.sample(600);
    k.host.heartbeatAccepted(beat);
    expect(k.host.snapshot()!.peakMb).toBe(3900);
    k.host.heartbeatAccepted(k.host.snapshot()!);
    expect(k.host.snapshot()).toMatchObject({ usedMb: 600, peakMb: 600, kills: 1 });
    k.host.stop();
    expect(memoryGuardActive()).toBe(false);
    expect(k.host.snapshot()).toBeUndefined();
  });

  test('a helper that ends is started again; the capability is not reported in between', () => {
    vi.useFakeTimers();
    const k = kit();
    k.host.start();
    k.sample(800);
    k.helpers[0].exit(1);
    expect(memoryGuardActive()).toBe(false);
    expect(k.logs).toContainEqual(['memory.guard_helper_ended', { exitCode: 1, restartMs: 1000 }]);
    vi.advanceTimersByTime(1000);
    expect(k.helpers).toHaveLength(2);
    expect(k.helpers[1].sent).toEqual([{ type: 'roots', pids: [100] }]);
    k.sample(810);
    expect(memoryGuardActive()).toBe(true);
    // A message of the old helper no longer counts.
    k.helpers[0].message({ type: 'kill', threadRoot: 100, harness: false, rssMb: 1, usedMb: 1, limitMb: 1, processes: 1, signal: 'SIGKILL', lagMs: 0 });
    expect(k.told).toEqual([]);
    k.host.stop();
    k.helpers[1].exit(0);
    vi.advanceTimersByTime(60_000);
    expect(k.helpers).toHaveLength(2); // stopped: no new helper
  });

  test('a helper that sends nothing for 15 seconds is ended, when the next check a second later agrees', () => {
    vi.useFakeTimers();
    const k = kit();
    k.host.start();
    k.advance(16_000);
    vi.advanceTimersByTime(1000);
    expect(k.helpers[0].killed).toBe(false); // the first check only notes it
    k.advance(1_000);
    vi.advanceTimersByTime(1000);
    expect(k.helpers[0].killed).toBe(true);
    k.host.stop();
  });

  test('the daemon itself was busy for 16 seconds: the helper\'s waiting messages are read first, it is not ended', () => {
    vi.useFakeTimers();
    const k = kit();
    k.host.start();
    k.sample(800);
    k.advance(16_000); // the event loop did not run: no message was read, no timer ran
    vi.advanceTimersByTime(1000); // the timer runs before the messages
    k.sample(810); // then the messages that waited
    k.advance(1_000);
    vi.advanceTimersByTime(1000);
    expect(k.helpers[0].killed).toBe(false);
    expect(k.helpers).toHaveLength(1);
    k.host.stop();
  });

  test('only a message of the known shape counts: the helper runs as the agent user', () => {
    expect(parseGuardEvent({ type: 'kill', threadRoot: 100, harness: false, rssMb: 1, usedMb: 2, limitMb: 3, processes: 1, signal: 'SIGKILL', lagMs: 0, command: 'python x.py' }))
      .toEqual({ type: 'kill', threadRoot: 100, harness: false, rssMb: 1, usedMb: 2, limitMb: 3, processes: 1, signal: 'SIGKILL', lagMs: 0 });
    for (const bad of [null, 'kill', { type: 'kill' }, { type: 'kill', threadRoot: '100', harness: false, rssMb: 1, usedMb: 2, limitMb: 3, processes: 1, signal: 'SIGKILL', lagMs: 0 },
      { type: 'kill', threadRoot: 100, harness: false, rssMb: 1, usedMb: 2, limitMb: 3, processes: 1, signal: 'SIGSTOP', lagMs: 0 },
      { type: 'sample', usedMb: -1, limitMb: 1, peakMb: 1 }, { type: 'sample', usedMb: 'many', limitMb: 1, peakMb: 1 }, { type: 'other' }]) {
      expect(parseGuardEvent(bad)).toBeNull();
    }
    const k = kit();
    k.host.start();
    k.helpers[0].message({ type: 'kill', threadRoot: 100 });
    expect(k.told).toEqual([]);
    expect(k.host.snapshot()).toBeUndefined();
    k.host.stop();
  });
});
