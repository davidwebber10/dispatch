import { describe, expect, test } from 'vitest';
import {
  chooseVictim, MemoryGuard, minVictimMb, readMemory, runGuardLoop, scanProcesses,
  FAST_POLL_MS, MAX_POLL_MS, MIN_POLL_MS, SETTLE_MS, TERM_GRACE_MS, type GuardEvent, type GuardIo,
} from './memory-guard.js';

const MiB = 1024 * 1024;
const files = (o: Record<string, string>) => (f: string): string | null => o[f] ?? null;
const meminfo = (totalMb: number, availableMb: number): string => `MemTotal:       ${totalMb * 1024} kB\nMemFree:        1 kB\nMemAvailable:   ${availableMb * 1024} kB\n`;

describe('readMemory: the limit and what is used of it', () => {
  test('cgroup v2: the file cache is not used memory', () => {
    const m = readMemory(files({
      '/sys/fs/cgroup/memory.max': `${4096 * MiB}\n`,
      '/sys/fs/cgroup/memory.current': `${3000 * MiB}\n`,
      '/sys/fs/cgroup/memory.stat': `anon ${1400 * MiB}\nfile ${1600 * MiB}\ninactive_file ${1000 * MiB}\nactive_file ${500 * MiB}\n`,
      '/proc/meminfo': meminfo(8000, 6000),
    }));
    expect(m).toEqual({ limitMb: 4096, usedMb: 1500 });
  });

  test('cgroup v2: kernel caches the kernel can drop are not used memory either', () => {
    // A command touched many files: 900 MB of reclaimable slab, and no more memory of its own.
    const read = (slabMb: number) => readMemory(files({
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.current': `${(2600 + slabMb + 500) * MiB}\n`,
      '/sys/fs/cgroup/memory.stat': `anon ${2600 * MiB}\ninactive_file ${300 * MiB}\nactive_file ${200 * MiB}\nslab_reclaimable ${slabMb * MiB}\nslab_unreclaimable ${40 * MiB}\n`,
      '/proc/meminfo': meminfo(8000, 5000),
    }), 4096);
    expect(read(0)).toEqual({ limitMb: 4096, usedMb: 2600 });
    expect(read(900)).toEqual({ limitMb: 4096, usedMb: 2600 });
  });

  test('no cgroup limit ("max"): the limit of the environment counts', () => {
    const m = readMemory(files({
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.current': `${2048 * MiB}\n`,
      '/sys/fs/cgroup/memory.stat': 'inactive_file 0\nactive_file 0\n',
      '/proc/meminfo': meminfo(16000, 12000),
    }), 4096);
    expect(m).toEqual({ limitMb: 4096, usedMb: 2048 });
  });

  test('no cgroup limit and none from the environment: the machine is the limit', () => {
    const m = readMemory(files({
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.current': `${1000 * MiB}\n`,
      '/proc/meminfo': meminfo(3900, 900),
    }));
    expect(m).toEqual({ limitMb: 3900, usedMb: 3000 });
  });

  test('a machine smaller than the limit it was given: the smaller limit, and the smaller rest', () => {
    // The task was given 4096 MB, the virtual machine has 3900 MB and only 300 MB of it are left.
    const m = readMemory(files({
      '/sys/fs/cgroup/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.current': `${3300 * MiB}\n`,
      '/sys/fs/cgroup/memory.stat': 'inactive_file 0\nactive_file 0\n',
      '/proc/meminfo': meminfo(3900, 300),
    }), 4096);
    expect(m).toEqual({ limitMb: 3900, usedMb: 3600 });
  });

  test('the smallest known limit wins', () => {
    const m = readMemory(files({
      '/sys/fs/cgroup/memory.max': `${4096 * MiB}\n`,
      '/sys/fs/cgroup/memory.current': `${1024 * MiB}\n`,
      '/proc/meminfo': meminfo(8000, 7000),
    }), 3072);
    expect(m).toEqual({ limitMb: 3072, usedMb: 1024 });
  });

  test('cgroup v1: the limit of the parent group, and total_* for the file cache', () => {
    const m = readMemory(files({
      '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n',
      '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${2500 * MiB}\n`,
      '/sys/fs/cgroup/memory/memory.stat': `cache 1\nhierarchical_memory_limit ${4096 * MiB}\ntotal_inactive_file ${300 * MiB}\ntotal_active_file ${200 * MiB}\n`,
      '/proc/meminfo': meminfo(7800, 5000),
    }));
    expect(m).toEqual({ limitMb: 4096, usedMb: 2000 });
  });

  test('nothing to read (not Linux): null', () => {
    expect(readMemory(() => null, 4096)).toBeNull();
  });
});

/**
 * The files of a managed container task as measured on one (cgroup v1, 4096 MB task): the group shows
 * no limit of its own (the limit sits on a parent group that is not mounted), there is no
 * memory.current and no memory.max, and the virtual machine is about twice the task.
 */
function managedTaskV1(o: { rssMb: number; shmemMb?: number; fileMb?: number; kernelMb?: number; hierarchicalMb?: number; machineKb?: number; machineLeftMb?: number }): (f: string) => string | null {
  const NONE = '9223372036854771712';
  const shmem = o.shmemMb ?? 0;
  const file = o.fileMb ?? 330;
  const lines = (prefix: string): string => [
    `${prefix}cache ${(file + shmem) * MiB}`, `${prefix}rss ${o.rssMb * MiB}`, `${prefix}rss_huge 0`, `${prefix}shmem ${shmem * MiB}`,
    `${prefix}mapped_file ${80 * MiB}`, `${prefix}dirty 135168`, `${prefix}writeback 0`, `${prefix}swap 0`,
    `${prefix}pgpgin 482493`, `${prefix}pgpgout 343765`, `${prefix}pgfault 512523`, `${prefix}pgmajfault 132`,
    `${prefix}inactive_anon ${(o.rssMb + shmem) * MiB}`, `${prefix}active_anon 0`,
    `${prefix}inactive_file ${Math.round(file * 0.7) * MiB}`, `${prefix}active_file ${Math.round(file * 0.3) * MiB}`, `${prefix}unevictable 0`,
  ].join('\n');
  const limits = `hierarchical_memory_limit ${o.hierarchicalMb ? o.hierarchicalMb * MiB : NONE}\nhierarchical_memsw_limit ${NONE}`;
  const machineKb = o.machineKb ?? 7_947_640;
  return files({
    '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${NONE}\n`,
    '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${(o.rssMb + shmem + file + (o.kernelMb ?? 87)) * MiB}\n`,
    '/sys/fs/cgroup/memory/memory.stat': `${lines('')}\n${limits}\n${lines('total_')}\n`,
    '/proc/meminfo': `MemTotal:        ${machineKb} kB\nMemFree:          412345 kB\nMemAvailable:    ${(o.machineLeftMb ?? 6900) * 1024} kB\nBuffers:           52000 kB\n`,
  });
}

describe('readMemory on a managed container task (cgroup v1, the limit on a parent group, a machine twice the task)', () => {
  test('at rest: the limit is the one of the environment, the use is what the processes hold', () => {
    // 607 MB of usage: 190 MB of processes, 330 MB of file cache, 87 MB of kernel memory.
    expect(readMemory(managedTaskV1({ rssMb: 190 }), 4096)).toEqual({ limitMb: 4096, usedMb: 190 });
  });

  test('the machine has 7.9 GB for a 4 GB task: its numbers are never the limit and never the use', () => {
    // The machine itself uses 3.8 GB; the task uses 190 MB.
    expect(readMemory(managedTaskV1({ rssMb: 190, machineLeftMb: 3900 }), 4096)).toEqual({ limitMb: 4096, usedMb: 190 });
    // The same for an 8 GB task on a 9.7 GB machine.
    expect(readMemory(managedTaskV1({ rssMb: 400, machineKb: 9_700_000, machineLeftMb: 5000 }), 8192)).toEqual({ limitMb: 8192, usedMb: 400 });
  });

  test('the limit of the parent group shows in hierarchical_memory_limit: it is used, and the smaller of the two counts', () => {
    expect(readMemory(managedTaskV1({ rssMb: 190, hierarchicalMb: 4096 }))).toEqual({ limitMb: 4096, usedMb: 190 });
    expect(readMemory(managedTaskV1({ rssMb: 190, hierarchicalMb: 4096 }), 4096)).toEqual({ limitMb: 4096, usedMb: 190 });
    expect(readMemory(managedTaskV1({ rssMb: 190, hierarchicalMb: 3900 }), 4096)).toEqual({ limitMb: 3900, usedMb: 190 });
    expect(readMemory(managedTaskV1({ rssMb: 190, hierarchicalMb: 8192 }), 4096)).toEqual({ limitMb: 4096, usedMb: 190 });
    // An 8 GB task (`hierarchical_memory_limit 8589934592`) on its 9.7 GB machine, with and without the variable.
    expect(readMemory(managedTaskV1({ rssMb: 400, hierarchicalMb: 8192, machineKb: 9_700_000 }))).toEqual({ limitMb: 8192, usedMb: 400 });
    expect(readMemory(managedTaskV1({ rssMb: 400, hierarchicalMb: 8192, machineKb: 9_700_000 }), 8192)).toEqual({ limitMb: 8192, usedMb: 400 });
  });

  test('a command that fills the memory shows; file cache and kernel memory do not', () => {
    expect(readMemory(managedTaskV1({ rssMb: 3500 }), 4096)).toEqual({ limitMb: 4096, usedMb: 3500 });
    // A command read a 3 GB file and touched many files: 900 MB more kernel memory that the kernel can drop.
    expect(readMemory(managedTaskV1({ rssMb: 190, fileMb: 3000, kernelMb: 987 }), 4096)).toEqual({ limitMb: 4096, usedMb: 190 });
  });

  test('memory in a memory file system counts: the kernel cannot drop it', () => {
    expect(readMemory(managedTaskV1({ rssMb: 190, shmemMb: 600 }), 4096)).toEqual({ limitMb: 4096, usedMb: 790 });
  });

  test('no limit from the environment and none in the group: only the machine is known (the host must set the limit)', () => {
    expect(readMemory(managedTaskV1({ rssMb: 190, machineLeftMb: 6900 }))).toEqual({ limitMb: 7761, usedMb: 861 });
  });

  test('a limit below the machine and no group file to read: null, the machine\'s numbers do not describe the box', () => {
    expect(readMemory(files({ '/proc/meminfo': meminfo(7761, 3900) }), 4096)).toBeNull();
  });
});

/** A stand-in box: processes, memory that follows them, and a record of every signal. */
interface P { pid: number; ppid: number; mb: number; start?: string; ignoresTerm?: boolean; state?: string }
function box(o: { limitMb?: number; baseMb?: number; procs: P[]; selfPid?: number; managedV1?: { cacheMb: number } }) {
  const procs = new Map<number, P>(o.procs.map((p) => [p.pid, { start: `${1000 + p.pid}`, ...p }]));
  const signals: Array<[number, string]> = [];
  const events: GuardEvent[] = [];
  let now = 0;
  let scans = 0;
  const limitMb = o.limitMb ?? 4096;
  const used = () => (o.baseMb ?? 300) + [...procs.values()].reduce((a, p) => a + p.mb, 0);
  const io: GuardIo = {
    readFile: (f) => {
      // The measured layout: v1, no limit in the group, a machine twice the task that also holds other memory.
      if (o.managedV1 && (f.startsWith('/sys/fs/cgroup/') || f === '/proc/meminfo')) return managedTaskV1({ rssMb: used(), fileMb: o.managedV1.cacheMb, machineLeftMb: 300 })(f);
      if (f === '/sys/fs/cgroup/memory.max') return `${limitMb * MiB}`;
      if (f === '/sys/fs/cgroup/memory.current') return `${used() * MiB}`;
      if (f === '/sys/fs/cgroup/memory.stat') return 'inactive_file 0\nactive_file 0\n';
      const m = /^\/proc\/(\d+)\/(stat|status)$/.exec(f);
      const p = m ? procs.get(Number(m[1])) : undefined;
      if (!m || !p) return null;
      if (m[2] === 'status') return `Name:\tx\nPPid:\t${p.ppid}\nRssAnon:\t${p.mb * 1024} kB\nRssShmem:\t0 kB\n`;
      // A name with a space and a bracket, as a real program can have.
      return `${p.pid} (py thon) x) ${p.state ?? 'S'} ${p.ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${p.start} 0 0`;
    },
    readdir: (d) => { scans++; return d === '/proc' ? ['self', 'meminfo', ...[...procs.keys()].map(String)] : null; },
    kill: (pid, signal) => {
      signals.push([pid, signal]);
      const p = procs.get(pid);
      if (!p) return false;
      if (signal === 'SIGKILL' || !p.ignoresTerm) procs.delete(pid);
      return true;
    },
  };
  const guard = new MemoryGuard({ io, now: () => now, selfPid: o.selfPid ?? 50, emit: (e) => events.push(e), envLimitMb: o.managedV1 ? limitMb : 0 });
  return {
    procs, signals, events, guard, io,
    scans: () => scans,
    at: (ms: number) => { now = ms; },
    kills: () => events.filter((e) => e.type === 'kill') as Array<Extract<GuardEvent, { type: 'kill' }>>,
  };
}

// The usual tree: pid 1 is the daemon, 50 its guard helper, 100 a thread's harness.
const DAEMON: P = { pid: 1, ppid: 0, mb: 150 };
const HELPER: P = { pid: 50, ppid: 1, mb: 30 };
const HARNESS: P = { pid: 100, ppid: 1, mb: 250 };

describe('chooseVictim: which process tree goes', () => {
  const choose = (procs: P[], roots: number[], skip?: Set<string>) => {
    const b = box({ procs });
    return chooseVictim(scanProcesses(b.io), { selfPid: 50, roots: new Set(roots), minVictimMb: minVictimMb(4096), skip });
  };
  const pids = (v: ReturnType<typeof choose>) => v?.pids.map((p) => p.pid);

  test('the minimum size of a victim: 10 % of the limit, between 128 and 512 MB', () => {
    expect([1024, 4096, 8192, 16384].map(minVictimMb)).toEqual([128, 410, 512, 512]);
  });

  test('the program that holds the memory goes; the command shell and the harness stay', () => {
    const v = choose([DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }, { pid: 201, ppid: 200, mb: 3000 }], [100]);
    expect(pids(v)).toEqual([201]);
    expect(v).toMatchObject({ rssMb: 3000, threadRoot: 100, harness: false });
    expect(v!.pids[0].start).toBe('1201');
  });

  test('a harness behind a small launcher is kept the same way', () => {
    // 100 is the launcher the daemon started, 110 the real harness, 120 its command shell, 121 the program.
    const v = choose([DAEMON, HELPER, { pid: 100, ppid: 1, mb: 40 }, { pid: 110, ppid: 100, mb: 300 }, { pid: 120, ppid: 110, mb: 2 }, { pid: 121, ppid: 120, mb: 3200 }], [100]);
    expect(pids(v)).toEqual([121]);
    expect(v!.threadRoot).toBe(100);
  });

  test('a program with several heavy children goes as one tree', () => {
    const workers = [301, 302, 303, 304].map((pid) => ({ pid, ppid: 300, mb: 700 }));
    const v = choose([DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }, { pid: 300, ppid: 200, mb: 60 }, ...workers], [100]);
    expect(pids(v)).toEqual([300, 301, 302, 303, 304]);
    expect(v!.rssMb).toBe(2860);
  });

  test('of two threads, the larger command', () => {
    const v = choose([DAEMON, HELPER, HARNESS, { pid: 400, ppid: 1, mb: 250 }, { pid: 201, ppid: 100, mb: 900 }, { pid: 401, ppid: 400, mb: 1800 }], [100, 400]);
    expect(pids(v)).toEqual([401]);
    expect(v!.threadRoot).toBe(400);
  });

  test('a command that left its thread (its parent is the daemon now) is a victim with no thread', () => {
    const v = choose([DAEMON, HELPER, HARNESS, { pid: 600, ppid: 1, mb: 2500 }], [100]);
    expect(pids(v)).toEqual([600]);
    expect(v!.threadRoot).toBeNull();
  });

  test('never the daemon, the guard itself or pid 1, however large', () => {
    expect(choose([{ ...DAEMON, mb: 3000 }, { ...HELPER, mb: 900 }, HARNESS], [100])).toBeNull();
    // The daemon is not pid 1 here (an init process is): it is the guard's parent and still safe.
    const b = box({ procs: [{ pid: 1, ppid: 0, mb: 1 }, { pid: 7, ppid: 1, mb: 3000 }, { pid: 50, ppid: 7, mb: 30 }, { pid: 100, ppid: 7, mb: 100 }] });
    expect(chooseVictim(scanProcesses(b.io), { selfPid: 50, roots: new Set([100]), minVictimMb: 410 })).toBeNull();
  });

  test('a large harness is kept while a command is large enough to help', () => {
    const v = choose([DAEMON, HELPER, { ...HARNESS, mb: 2600 }, { pid: 201, ppid: 100, mb: 600 }], [100]);
    expect(pids(v)).toEqual([201]);
    expect(v!.harness).toBe(false);
  });

  test('only the harness is large: the thread process goes, with everything below it', () => {
    const v = choose([DAEMON, HELPER, { ...HARNESS, mb: 2900 }, { pid: 201, ppid: 100, mb: 40 }, { pid: 400, ppid: 1, mb: 200 }], [100, 400]);
    expect(pids(v)).toEqual([100, 201]);
    expect(v).toMatchObject({ threadRoot: 100, harness: true, rssMb: 2940 });
  });

  test('with an earlier scan: the tree that grew goes, not a larger one that only holds its memory', () => {
    const steady = { pid: 401, ppid: 400, mb: 1500 };
    const at = (mb: number) => box({ procs: [DAEMON, HELPER, HARNESS, { pid: 400, ppid: 1, mb: 250 }, steady, { pid: 200, ppid: 100, mb: 3 }, { pid: 201, ppid: 200, mb }] });
    const before = scanProcesses(at(700).io);
    const pick = (mb: number) => chooseVictim(scanProcesses(at(mb).io), { selfPid: 50, roots: new Set([100, 400]), minVictimMb: 410, before, minGrowthMb: 205 });
    expect(pick(1300)).toMatchObject({ pids: [{ pid: 201 }], rssMb: 1300, threadRoot: 100 }); // grew 600 MB; the steady job is larger
    expect(pick(800)).toMatchObject({ pids: [{ pid: 401 }], threadRoot: 400 }); // 100 MB is no growth to speak of: the largest
    // A program that was not there at the earlier scan grew by all it holds.
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 400, ppid: 1, mb: 250 }, steady, { pid: 300, ppid: 100, mb: 300, start: '9' }] });
    expect(chooseVictim(scanProcesses(b.io), { selfPid: 50, roots: new Set([100, 400]), minVictimMb: 410, before, minGrowthMb: 205 })).toMatchObject({ pids: [{ pid: 300 }], rssMb: 300 });
  });

  test('a command that is the victim again goes as a whole: its top process and everything below it', () => {
    // A supervisor (200) that starts its program through a new small shell each time (201).
    const procs = [DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }, { pid: 201, ppid: 200, mb: 2 }, { pid: 202, ppid: 201, mb: 3000 }];
    const first = choose(procs, [100]);
    expect(first).toMatchObject({ pids: [{ pid: 202 }], left: '200:1200' });
    const b = box({ procs });
    const again = chooseVictim(scanProcesses(b.io), { selfPid: 50, roots: new Set([100]), minVictimMb: 410, again: '200:1200' });
    expect(again).toMatchObject({ threadRoot: 100, harness: false, left: null, rssMb: 3005 });
    expect(pids(again)).toEqual([200, 201, 202]);
    // A command that went as a whole leaves nothing that can start it again.
    expect(choose([DAEMON, HELPER, HARNESS, { pid: 202, ppid: 100, mb: 3000 }], [100])).toMatchObject({ pids: [{ pid: 202 }], left: null });
    // Another process with the same number (a new command) is not that command.
    expect(pids(chooseVictim(scanProcesses(b.io), { selfPid: 50, roots: new Set([100]), minVictimMb: 410, again: '200:77' }))).toEqual([202]);
  });

  test('nothing is large enough: no victim', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ pid: 100 + i, ppid: 1, mb: 250 }));
    expect(choose([DAEMON, HELPER, ...many], many.map((p) => p.pid))).toBeNull();
  });

  test('a process that already got SIGKILL does not count again', () => {
    const procs = [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 3000 }, { pid: 202, ppid: 100, mb: 500 }];
    expect(pids(choose(procs, [100], new Set(['201:1201'])))).toEqual([202]);
  });
});

describe('MemoryGuard: one reading, one decision', () => {
  test('a normal 1.5 GB job is not touched, and an idle box is read ten times a second', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1500 }] });
    b.guard.setRoots([100]);
    for (let t = 0; t < 60_000; t += 250) { b.at(t); expect(b.guard.tick()).toBeGreaterThanOrEqual(MIN_POLL_MS); }
    expect(b.signals).toEqual([]);
    expect(b.kills()).toEqual([]);
    const idle = box({ procs: [DAEMON, HELPER, HARNESS] });
    expect(idle.guard.tick()).toBe(86); // 2751 MB below 85 %, at 32 GB per second
    const large = box({ limitMb: 16384, procs: [DAEMON, HELPER, HARNESS] });
    expect(large.guard.tick()).toBe(MAX_POLL_MS);
  });

  test('the reading interval shrinks as the memory fills', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1500 }] });
    expect(b.guard.tick()).toBe(39); // 1252 MB below 85 %, at 32 GB per second
    b.procs.get(201)!.mb = 2600; // 152 MB below: 5 ms away, so the floor
    expect(b.guard.tick()).toBe(FAST_POLL_MS); // the first reading above the watch level scans /proc, and reads again at once
    expect(b.guard.tick()).toBe(MIN_POLL_MS);
  });

  test('fast growth is followed more closely: readings down to 2 ms, and back when it stops', () => {
    const b = box({ limitMb: 8192, procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 500 }] });
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 3000; // 2500 MB in 100 ms: the plan of 32 GB per second would read again in 100 ms
    b.at(100);
    expect(b.guard.tick()).toBe(65); // 3233 MB below 85 %, at twice the measured 25 MB per ms
    b.procs.get(201)!.mb = 6180; // 53 MB below 85 %
    b.at(150);
    expect(b.guard.tick()).toBe(FAST_POLL_MS);
    b.at(1000); // the same distance and no growth: a box that rests near the limit
    expect(b.guard.tick()).toBe(MIN_POLL_MS);
    expect(b.signals).toEqual([]);
  });

  test('slow growth past 85 %: SIGTERM to the program, and the log has sizes and the thread only', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }, { pid: 201, ppid: 200, mb: 1000 }] });
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 2800; // 3533 MB of 4096: 86 %
    b.at(60_000);
    expect(b.guard.tick(12)).toBe(MIN_POLL_MS);
    expect(b.signals).toEqual([[201, 'SIGTERM']]);
    expect(b.kills()).toEqual([{ type: 'kill', threadRoot: 100, harness: false, rssMb: 2800, usedMb: 3533, limitMb: 4096, processes: 1, signal: 'SIGTERM', lagMs: 12 }]);
    b.at(60_050); b.guard.tick();
    expect(b.signals).toHaveLength(1); // the memory is back: nothing more
  });

  test('a program that ignores SIGTERM gets SIGKILL after one second, with what it started since', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1000, ignoresTerm: true }] });
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 2800;
    b.at(60_000); b.guard.tick();
    expect(b.signals).toEqual([[201, 'SIGTERM']]);
    b.procs.set(202, { pid: 202, ppid: 201, mb: 10, start: '9' });
    b.at(60_000 + TERM_GRACE_MS - 50); b.guard.tick();
    expect(b.signals).toHaveLength(1);
    b.at(60_000 + TERM_GRACE_MS); b.guard.tick();
    expect(b.signals.slice(1)).toEqual([[201, 'SIGKILL'], [202, 'SIGKILL']]);
    expect(b.events.at(-1)).toEqual({ type: 'forced', threadRoot: 100, processes: 2 });
    expect(b.kills()).toHaveLength(1); // one kill, counted once
  });

  test('fast growth: SIGKILL at once, no second of grace', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 2000 }] });
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 2780; // +780 MB in 500 ms, now at 85.7 %
    b.at(500); b.guard.tick();
    expect(b.signals).toEqual([[201, 'SIGKILL']]);
    expect(b.kills()[0].signal).toBe('SIGKILL');
  });

  test('at 92 %: SIGKILL at once, also for a program that already got SIGTERM', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1000, ignoresTerm: true }] });
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 2800;
    b.at(60_000); b.guard.tick();
    expect(b.signals).toEqual([[201, 'SIGTERM']]);
    b.procs.get(201)!.mb = 3100; // 93.5 %
    b.at(60_050); b.guard.tick();
    expect(b.signals.at(-1)).toEqual([201, 'SIGKILL']);
  });

  test('a pid that names another process by now is not signalled', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 2800 }] });
    b.guard.setRoots([100]);
    const read = b.io.readFile;
    let stats = 0;
    // The scan reads the process once; before the signal its start time has changed (a new process took the pid).
    // (Two scans read it first: the one of the watch level and the one of the decision.)
    b.io.readFile = (f) => (f === '/proc/201/stat' && ++stats > 2 ? read(f)!.replace(' 1201 ', ' 7777 ') : read(f));
    b.at(60_000); b.guard.tick();
    expect(b.signals).toEqual([]);
    expect(b.kills()).toEqual([]);
  });

  test('several heavy commands: the largest goes, the reading is taken again, the rest stay', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 400, ppid: 1, mb: 250 }, { pid: 201, ppid: 100, mb: 1300 }, { pid: 401, ppid: 400, mb: 1000 }, { pid: 402, ppid: 400, mb: 700 }] });
    b.guard.setRoots([100, 400]);
    b.at(60_000); b.guard.tick(); // 3980 MB: 97 %
    expect(b.signals).toEqual([[201, 'SIGKILL']]);
    for (let t = 60_050; t < 70_000; t += 50) { b.at(t); b.guard.tick(); } // 2680 MB: 65 %
    expect(b.signals).toHaveLength(1);
    expect([...b.procs.keys()]).toEqual(expect.arrayContaining([401, 402]));
  });

  test('a killed process that is still ending is not answered with a second kill', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 2900 }, { pid: 202, ppid: 100, mb: 500 }] });
    b.guard.setRoots([100]);
    const kill = b.io.kill;
    b.io.kill = (pid, signal) => { if (pid !== 201) return kill(pid, signal); b.signals.push([pid, signal]); return true; }; // 201 stays in /proc with its memory
    b.at(0); b.guard.tick(); // 4133 > limit: hard
    expect(b.signals).toEqual([[201, 'SIGKILL']]);
    b.at(250); b.guard.tick();
    expect(b.signals).toHaveLength(1);
    // Still at the hard level 300 ms later: the next one goes, and the one that is ending is not picked again.
    b.at(300); b.guard.tick();
    expect(b.signals.slice(1)).toEqual([[202, 'SIGKILL']]);
    expect(SETTLE_MS).toBeGreaterThan(300);
  });

  test('the use rises while a killed process ends: no wait, and the shell that started the program again goes too', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 2 }, { pid: 201, ppid: 200, mb: 2000 }] });
    b.guard.setRoots([100]);
    const kill = b.io.kill;
    b.io.kill = (pid, signal) => { if (pid !== 201) return kill(pid, signal); b.signals.push([pid, signal]); return true; }; // 201 is slow to end
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 2760; b.at(300); b.guard.tick(); // 3492 MB, fast growth
    expect(b.signals).toEqual([[201, 'SIGKILL']]);
    // The command shell starts the same program again at once; the first one still gives its memory back.
    b.procs.get(201)!.mb = 2300;
    b.procs.set(202, { pid: 202, ppid: 200, mb: 450 });
    b.at(320); b.guard.tick(); // 3482 MB: no rise, the guard waits
    expect(b.signals).toHaveLength(1);
    b.procs.get(202)!.mb = 950; // 3982 MB: a rise of 490 MB since the kill
    b.at(340); b.guard.tick();
    expect(b.signals.slice(1).map(([pid]) => pid).sort()).toEqual([200, 201, 202]);
    expect(b.kills()).toHaveLength(2);
  });

  test('a loop that starts the same program again ends at the second kill', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }] });
    b.guard.setRoots([100]);
    let t = 0;
    for (let cycle = 0; cycle < 20 && b.procs.has(200); cycle++) {
      b.procs.set(300 + cycle, { pid: 300 + cycle, ppid: 200, mb: 3000, start: `${5000 + cycle}` });
      for (let i = 0; i < 30; i++) { t += 10; b.at(t); b.guard.tick(); }
    }
    expect(b.kills().map((k) => k.processes)).toEqual([1, 2]); // the program; then the shell and the program
    expect(b.procs.has(200)).toBe(false);
    expect(b.procs.has(100)).toBe(true);
  });

  test('the same for a loop that left its thread (its parent is the daemon)', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 600, ppid: 1, mb: 3 }] });
    b.guard.setRoots([100]);
    let t = 0;
    for (let cycle = 0; cycle < 20 && b.procs.has(600); cycle++) {
      b.procs.set(700 + cycle, { pid: 700 + cycle, ppid: 600, mb: 3000, start: `${5000 + cycle}` });
      for (let i = 0; i < 30; i++) { t += 10; b.at(t); b.guard.tick(); }
    }
    expect(b.kills()).toHaveLength(2);
    expect(b.kills().every((k) => k.threadRoot === null)).toBe(true);
    expect(b.procs.has(600)).toBe(false);
  });

  test('a restart more than a minute later is a new command: the shell stays', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 200, ppid: 100, mb: 3 }, { pid: 300, ppid: 200, mb: 3000 }] });
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.set(301, { pid: 301, ppid: 200, mb: 3000 });
    b.at(61_000); b.guard.tick();
    expect(b.signals.map(([pid]) => pid)).toEqual([300, 301]);
  });

  test('on a managed container task (cgroup v1): the guard acts at 85 % of the limit of the environment', () => {
    // 3 GB of file cache, and a machine with only 300 MB left of its own: neither is the box's use.
    const b = box({ baseMb: 0, managedV1: { cacheMb: 3000 }, procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1500 }] });
    b.guard.setRoots([100]);
    for (let t = 0; t < 5_000; t += 100) { b.at(t); b.guard.tick(); }
    expect(b.signals).toEqual([]); // 1930 MB of 4096
    let t = 5_000;
    for (let mb = 1500; mb <= 3600 && !b.kills().length; mb += 20) { b.procs.get(201)!.mb = mb; t += 100; b.at(t); b.guard.tick(); }
    expect(b.kills()).toHaveLength(1);
    expect(b.kills()[0]).toMatchObject({ threadRoot: 100, limitMb: 4096, signal: 'SIGTERM' });
    expect(b.kills()[0].usedMb).toBeGreaterThanOrEqual(3482);
    expect(b.kills()[0].usedMb).toBeLessThan(3482 + 40);
  });

  test('a steady job in one thread and a command that grows in another: the one that grows goes', () => {
    // 1500 MB that only sit there, and a command that reaches 85 % of the box at 1100 MB.
    const b = box({ baseMb: 200, procs: [DAEMON, HELPER, HARNESS, { pid: 110, ppid: 1, mb: 250 }, { pid: 201, ppid: 110, mb: 1500 }, { pid: 301, ppid: 100, mb: 100 }] });
    b.guard.setRoots([100, 110]);
    let t = 0;
    for (let mb = 100; mb <= 1400 && !b.kills().length; mb += 20) { b.procs.get(301)!.mb = mb; t += 100; b.at(t); b.guard.tick(); }
    expect(b.kills()).toHaveLength(1);
    expect(b.kills()[0]).toMatchObject({ threadRoot: 100, harness: false });
    expect(b.kills()[0].rssMb).toBeLessThan(1500);
    expect(b.signals.map(([pid]) => pid)).toEqual([301]);
    expect(b.procs.has(201)).toBe(true);
  });

  test('a thread process fills the memory while a small command starts: the small command is not the one that grew', () => {
    const b = box({ baseMb: 200, procs: [DAEMON, HELPER, { pid: 100, ppid: 1, mb: 2700 }] }); // 75 %
    b.guard.setRoots([100]);
    b.at(0); b.guard.tick();
    b.procs.get(100)!.mb = 3250;
    b.procs.set(300, { pid: 300, ppid: 100, mb: 100 }); // new, 100 MB: a sixth of what the box lost
    b.at(2_000); b.guard.tick();
    expect(b.kills()).toHaveLength(1);
    expect(b.kills()[0]).toMatchObject({ threadRoot: 100, harness: true });
  });

  test('the sizes are kept only from the watch level on: one scan in ten seconds, none below', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 1500 }] }); // 54 %
    b.guard.setRoots([100]);
    for (let t = 0; t < 30_000; t += 50) { b.at(t); b.guard.tick(); }
    expect(b.scans()).toBe(0);
    b.procs.get(201)!.mb = 2400; // 76 %
    b.at(30_000);
    expect(b.guard.tick()).toBe(FAST_POLL_MS); // the scan took time: the next reading comes at once
    expect(b.guard.tick()).toBeGreaterThanOrEqual(MIN_POLL_MS);
    for (let t = 30_050; t < 60_000; t += 50) { b.at(t); b.guard.tick(); }
    expect(b.scans()).toBe(3);
    expect(b.signals).toEqual([]);
  });

  test('short memory and nothing to stop: /proc is read again once a second, not at each reading', () => {
    const many: P[] = Array.from({ length: 12 }, (_, i) => ({ pid: 100 + i, ppid: 1, mb: 280 }));
    const b = box({ baseMb: 100, procs: [DAEMON, HELPER, ...many] });
    b.guard.setRoots(many.map((p) => p.pid));
    let ticks = 0;
    for (let t = 0; t < 9_000; ticks++) { b.at(t); t += b.guard.tick(); }
    expect(ticks).toBe(900); // the memory itself is still read at each interval
    expect(b.scans()).toBe(10); // nine decisions and the one scan of the watch level
    expect(b.signals).toEqual([]);
    // A rise of the use is a reason to look again at once.
    const before = b.scans();
    b.procs.set(900, { pid: 900, ppid: 100, mb: 450 });
    b.at(9_010); b.guard.tick();
    expect(b.scans()).toBe(before + 1);
    expect(b.signals).toEqual([[900, 'SIGKILL']]);
  });

  test('a new helper does not act before it knows the thread processes', () => {
    // A thread's process of 450 MB with a 600 MB command, and a larger command in another thread.
    const procs = (): P[] => [DAEMON, HELPER, { pid: 100, ppid: 1, mb: 900 }, { pid: 200, ppid: 100, mb: 1000 }, { pid: 110, ppid: 1, mb: 300 }, { pid: 210, ppid: 110, mb: 1100 }];
    const b = box({ procs: procs() });
    b.at(0); b.guard.tick();
    b.at(500); b.guard.tick();
    expect(b.signals).toEqual([]); // without the list, the thread process 100 with its command would go as one tree
    b.guard.setRoots([100, 110]);
    b.at(510); b.guard.tick();
    expect(b.signals.map(([pid]) => pid)).toEqual([210]);
    // The list never comes (the daemon is busy): after one second the guard acts without it.
    const c = box({ procs: procs() });
    c.at(0); c.guard.tick(); c.at(990); c.guard.tick();
    expect(c.signals).toEqual([]);
    c.at(1000); c.guard.tick();
    expect(c.signals.map(([pid]) => pid).sort()).toEqual([100, 200]);
  });

  test('short memory and nothing large enough: one notice a minute, no signal', () => {
    const many = Array.from({ length: 13 }, (_, i) => ({ pid: 100 + i, ppid: 1, mb: 260 }));
    const b = box({ procs: [DAEMON, HELPER, ...many] });
    b.guard.setRoots(many.map((p) => p.pid));
    for (const t of [0, 50, 30_000, 60_000]) { b.at(t); b.guard.tick(); }
    expect(b.signals).toEqual([]);
    expect(b.events.filter((e) => e.type === 'no_victim')).toHaveLength(2);
  });

  test('a reading each second for the heartbeat, with the peak since the last one', () => {
    const b = box({ procs: [DAEMON, HELPER, HARNESS, { pid: 201, ppid: 100, mb: 100 }] });
    b.at(0); b.guard.tick();
    b.procs.get(201)!.mb = 900; b.at(400); b.guard.tick();
    b.procs.get(201)!.mb = 200; b.at(1000); b.guard.tick();
    expect(b.events).toEqual([
      { type: 'sample', usedMb: 830, limitMb: 4096, peakMb: 830 },
      { type: 'sample', usedMb: 930, limitMb: 4096, peakMb: 1630 },
    ]);
  });

  test('the memory cannot be read: no signal, and the guard keeps asking', () => {
    const events: GuardEvent[] = [];
    const guard = new MemoryGuard({ io: { readFile: () => null, readdir: () => null, kill: () => { throw new Error('never'); } }, now: () => 0, selfPid: 50, emit: (e) => events.push(e) });
    expect(guard.tick()).toBe(MAX_POLL_MS);
    expect(events).toEqual([]);
  });
});

describe('runGuardLoop', () => {
  test('each reading plans the next, a failed one does not end the loop, and stop ends it', async () => {
    let ticks = 0;
    const lags: number[] = [];
    const stop = runGuardLoop({ tick: (lag) => { lags.push(lag ?? -1); if (++ticks === 2) throw new Error('one bad reading'); return 5; } });
    await new Promise((r) => setTimeout(r, 1200)); // the failed reading waits the longest interval once
    stop();
    const seen = ticks;
    expect(seen).toBeGreaterThanOrEqual(3);
    expect(lags.every((l) => l >= 0)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(ticks).toBe(seen);
  });
});
