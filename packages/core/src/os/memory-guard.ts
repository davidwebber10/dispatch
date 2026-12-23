// packages/core/src/os/memory-guard.ts
// The memory guard of a hosted box: a runaway command must end, not the box.
//
// A box has no swap. When a command fills the memory, the kernel does not end it for a long time: it
// drops the file cache first, the program code of every process with it, and the box stops answering
// while it still counts as running. So the guard acts BEFORE that state, like earlyoom does.
//
// This file is the logic only, with every read, signal and clock injected: how much memory is used,
// which processes hold it, which one to stop. It runs in a small helper process
// (memory-guard-helper.ts) that the daemon starts (memory-guard-host.ts): the daemon's own event loop
// can be busy for longer than a fast command needs to fill the memory.
//
// Thresholds (percent of the limit; `actPercent` is DISPATCH_MEMORY_GUARD_PERCENT, default 85):
//   act   85 %  the largest command gets SIGTERM, and SIGKILL one second later if it is still there.
//               15 % left (614 MB of 4 GB) is more than the file cache the running programs need, and
//               more than a fast command fills between two readings.
//   hard  92 %  no wait: SIGKILL at once. Also when the growth of the last reading would reach this
//               level within the one second a SIGTERM gets.
// Reading interval: (distance to `act`) / 32 GB per second, between 10 ms and 100 ms. One process
// fills about 9 GB per second on a fast machine (measured): a reading once a second, or 4 GB per
// second as the plan, lost that race and the kernel's own killer ran first. A reading is three small
// files, so ten a second on an idle box cost almost nothing (the proof measures it). While the memory
// fills fast the interval goes down to 2 ms: six processes on four processors fill 4 GB in about 50 ms.
//
// === AGENT NOTES ===
// - No daemon module is imported here: the helper process loads this file and nothing else.
// - Never signal by name. Every signal goes to one pid whose start time was read again just before
//   (the kernel gives a new process a new start time, so a reused pid is not signalled).
// - `used` leaves out the file cache (active and inactive): the kernel can drop it. Do not count it,
//   or a command that only reads a large file is stopped.

export interface GuardIo {
  /** The text of a file, or null when it cannot be read. */
  readFile(file: string): string | null;
  readdir(dir: string): string[] | null;
  /** Send a signal to one process. False: the process is gone, or the signal was refused. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): boolean;
}

export interface MemoryReading { usedMb: number; limitMb: number }

const MiB = 1024 * 1024;
/** A cgroup without a limit prints `max` (v2) or a number near 2^63 (v1). */
const NO_LIMIT = 2 ** 60;

export const DEFAULT_ACT_PERCENT = 85;
/** `hard` is this many points above `act`. */
const HARD_ABOVE_ACT = 7;
/** How long a SIGTERM gets before SIGKILL. */
export const TERM_GRACE_MS = 1_000;
/** After a SIGKILL: how long the guard waits for the memory to come back before it picks another process. */
export const SETTLE_MS = 3_000;
/** At the hard level a second process is picked this soon after a SIGKILL. */
const HARD_SETTLE_MS = 300;
/** While a killed process ends: a rise of the use by this share of the limit shows that another process fills the memory. */
const RISING_SHARE = 0.02;
/** The fill rate the reading interval is planned for: 32 GB per second (several processes at once). */
const FILL_MB_PER_MS = 32;
export const MIN_POLL_MS = 10;
/** The shortest interval, only while the memory fills fast. */
export const FAST_POLL_MS = 2;
export const MAX_POLL_MS = 100;
/** The growth is measured over this long: one 10 ms interval of a program that takes memory in steps says nothing. */
const RATE_WINDOW_MS = 300;
const SAMPLE_EVERY_MS = 1_000;
const NO_VICTIM_EVERY_MS = 60_000;

const int = (text: string | null | undefined): number | null => {
  const t = text?.trim();
  return t && /^\d+$/.test(t) ? Number(t) : null;
};
const limitOf = (text: string | null | undefined): number | null => {
  const n = int(text);
  return n !== null && n > 0 && n < NO_LIMIT ? n : null;
};
/** One `name value` line of a cgroup `memory.stat` file. */
const statLine = (stat: string | null, name: string): number => {
  const m = stat ? new RegExp(`^${name} (\\d+)$`, 'm').exec(stat) : null;
  return m ? Number(m[1]) : 0;
};
const meminfoKb = (text: string | null, name: string): number | null => {
  const m = text ? new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text) : null;
  return m ? Number(m[1]) : null;
};

/**
 * The memory of this box: its limit and what is used of it, without the file cache.
 *
 * Two views, and the one with less memory left counts:
 *   the cgroup (v2, else v1): usage minus file cache, against the cgroup's limit or `envLimitMb`;
 *   the machine (/proc/meminfo): MemAvailable, the kernel's own figure of what is left.
 * A managed container platform can run the task in a small virtual machine whose memory is below the
 * limit it reports, or report no cgroup limit at all (`max`): then the machine's view is the true one.
 * `limitMb` is the smallest limit known (cgroup, machine, `envLimitMb`); `usedMb` is that limit minus
 * what is left. Null when nothing can be read (not Linux).
 */
export function readMemory(read: (file: string) => string | null, envLimitMb = 0): MemoryReading | null {
  const limits: number[] = [];
  if (envLimitMb > 0) limits.push(envLimitMb * MiB);
  let left = Infinity;
  let cgUsed: number | null = null;
  let cgLimit: number | null = null;
  const v2 = int(read('/sys/fs/cgroup/memory.current'));
  if (v2 !== null) {
    const stat = read('/sys/fs/cgroup/memory.stat');
    cgUsed = v2 - statLine(stat, 'inactive_file') - statLine(stat, 'active_file');
    cgLimit = limitOf(read('/sys/fs/cgroup/memory.max'));
  } else {
    const v1 = int(read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
    if (v1 !== null) {
      const stat = read('/sys/fs/cgroup/memory/memory.stat');
      cgUsed = v1 - statLine(stat, 'total_inactive_file') - statLine(stat, 'total_active_file');
      // The limit of a parent group (the task's) shows only in `hierarchical_memory_limit`.
      const own = limitOf(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
      const above = limitOf(String(statLine(stat, 'hierarchical_memory_limit')));
      cgLimit = own !== null && above !== null ? Math.min(own, above) : own ?? above;
    }
  }
  if (cgLimit !== null) limits.push(cgLimit);
  const cgCap = limits.length ? Math.min(...limits) : null;
  if (cgUsed !== null && cgCap !== null) left = cgCap - Math.max(0, cgUsed);
  const meminfo = read('/proc/meminfo');
  const total = meminfoKb(meminfo, 'MemTotal');
  const available = meminfoKb(meminfo, 'MemAvailable');
  if (total !== null && total > 0) {
    limits.push(total * 1024);
    if (available !== null) left = Math.min(left, available * 1024);
  }
  if (!limits.length || !Number.isFinite(left)) return null;
  const limit = Math.min(...limits);
  return { usedMb: Math.round(Math.min(limit, Math.max(0, limit - left)) / MiB), limitMb: Math.round(limit / MiB) };
}

/** One process, from /proc. `start` is its start time in clock ticks: with the pid, the identity of a process. */
export interface Proc { pid: number; ppid: number; start: string; state: string; rssKb: number }

function readStat(io: Pick<GuardIo, 'readFile'>, pid: number): { ppid: number; start: string; state: string } | null {
  const stat = io.readFile(`/proc/${pid}/stat`);
  const close = stat ? stat.lastIndexOf(')') : -1; // the name can hold spaces and brackets
  if (!stat || close < 0) return null;
  const f = stat.slice(close + 2).split(' ');
  // After the name: state, parent pid, ...; the start time is field 22 of the line.
  return f.length >= 20 ? { state: f[0], ppid: Number(f[1]), start: f[19] } : null;
}

/** Every process this one can see. `rssKb`: memory the kernel cannot drop (anonymous and shared). */
export function scanProcesses(io: Pick<GuardIo, 'readFile' | 'readdir'>): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const name of io.readdir('/proc') ?? []) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = readStat(io, pid);
    if (!stat) continue;
    const status = io.readFile(`/proc/${pid}/status`) ?? '';
    const kb = (key: string): number => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(status)?.[1] ?? 0);
    out.set(pid, { pid, ...stat, rssKb: kb('RssAnon') + kb('RssShmem') });
  }
  return out;
}

export interface Victim {
  /** The processes to stop, the top one first. */
  pids: Array<{ pid: number; start: string }>;
  rssMb: number;
  /** The process of the thread the victim belongs to, or null (a process outside every thread). */
  threadRoot: number | null;
  /** True: the victim is the thread's own process (the harness), with everything below it. */
  harness: boolean;
}

/** A process tree counts as a victim from this size: 10 % of the limit, between 128 and 512 MB. */
export function minVictimMb(limitMb: number): number {
  return Math.min(512, Math.max(128, Math.round(limitMb * 0.1)));
}

/**
 * The process tree to stop, or null.
 *
 * 1. The largest tree that a thread's process started (a tool command), or that belongs to no thread
 *    (a command that left its thread). Never this process, its parents (the daemon) or pid 1.
 *    Inside that tree the guard goes down while one child tree holds 80 % of it: the shell of a
 *    command stays, the program that holds the memory goes. A harness that starts through a small
 *    launcher is kept the same way.
 * 2. Only when no such tree is large enough: the largest thread process with everything below it.
 *    Nothing smaller would free the memory, and a frozen box stops every thread; a stopped thread
 *    keeps its conversation and starts again on its next message.
 */
export function chooseVictim(
  procs: ReadonlyMap<number, Proc>,
  o: { selfPid: number; roots: ReadonlySet<number>; minVictimMb: number; skip?: ReadonlySet<string> },
): Victim | null {
  const kids = new Map<number, number[]>();
  for (const p of procs.values()) {
    const list = kids.get(p.ppid);
    if (list) list.push(p.pid); else kids.set(p.ppid, [p.pid]);
  }
  const safe = new Set<number>([1, o.selfPid]);
  for (let p = procs.get(o.selfPid); p && p.ppid > 1 && !safe.has(p.ppid); p = procs.get(p.ppid)) safe.add(p.ppid);

  const sums = new Map<number, number>();
  const total = (pid: number): number => {
    const known = sums.get(pid);
    if (known !== undefined) return known;
    sums.set(pid, 0); // a parent loop in a torn reading ends here
    const p = procs.get(pid);
    // A process that already got SIGKILL still shows its memory while the kernel frees it.
    let sum = p && !o.skip?.has(`${p.pid}:${p.start}`) ? p.rssKb : 0;
    for (const k of kids.get(pid) ?? []) sum += total(k);
    sums.set(pid, sum);
    return sum;
  };
  const tree = (top: number): Array<{ pid: number; start: string }> => {
    const out: Array<{ pid: number; start: string }> = [];
    const seen = new Set<number>();
    const queue = [top];
    for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
      const p = procs.get(pid);
      if (!p || seen.has(pid) || safe.has(pid)) continue;
      seen.add(pid);
      out.push({ pid, start: p.start });
      queue.push(...(kids.get(pid) ?? []));
    }
    return out;
  };
  const largest = (pids: Iterable<number>): number | null => {
    let best: number | null = null;
    for (const pid of pids) if (best === null || total(pid) > total(best)) best = pid;
    return best;
  };

  const threadOf = new Map<number, number | null>();
  for (const root of o.roots) for (const k of kids.get(root) ?? []) if (!safe.has(k) && !o.roots.has(k)) threadOf.set(k, root);
  for (const p of procs.values()) {
    if (safe.has(p.pid) || o.roots.has(p.pid) || threadOf.has(p.pid)) continue;
    if (safe.has(p.ppid) || !procs.has(p.ppid)) threadOf.set(p.pid, null);
  }
  let top = largest(threadOf.keys());
  if (top !== null && total(top) >= o.minVictimMb * 1024) {
    const threadRoot = threadOf.get(top) ?? null;
    for (let big = largest(kids.get(top) ?? []); big !== null && total(big) >= 0.8 * total(top); big = largest(kids.get(top) ?? [])) top = big;
    return { pids: tree(top), rssMb: Math.round(total(top) / 1024), threadRoot, harness: false };
  }
  const root = largest([...o.roots].filter((r) => procs.has(r) && !safe.has(r)));
  if (root !== null && total(root) >= o.minVictimMb * 1024) {
    return { pids: tree(root), rssMb: Math.round(total(root) / 1024), threadRoot: root, harness: true };
  }
  return null;
}

/** What the guard tells the daemon. Numbers and a time only: no command line, no file name. */
export type GuardEvent =
  | { type: 'sample'; usedMb: number; limitMb: number; peakMb: number }
  | { type: 'kill'; threadRoot: number | null; harness: boolean; rssMb: number; usedMb: number; limitMb: number; processes: number; signal: 'SIGTERM' | 'SIGKILL'; lagMs: number }
  /** The SIGTERM did not end it in time: it got SIGKILL. */
  | { type: 'forced'; threadRoot: number | null; processes: number }
  /** The memory is short and no process tree is large enough to help. */
  | { type: 'no_victim'; usedMb: number; limitMb: number };

export interface GuardDeps {
  io: GuardIo;
  now: () => number;
  /** This process: it and its parents are never stopped. */
  selfPid: number;
  envLimitMb?: number;
  actPercent?: number;
  emit: (event: GuardEvent) => void;
}

type Target = { pid: number; start: string };

export class MemoryGuard {
  private roots: ReadonlySet<number> = new Set();
  /** The readings of the last RATE_WINDOW_MS, oldest first: the growth is measured over them, not over one interval. */
  private readonly recent: Array<{ usedMb: number; at: number }> = [];
  /** The victim that got SIGTERM and is not gone yet. */
  private pending: { victim: Victim; termAt: number } | null = null;
  /** Processes that got SIGKILL and still show in /proc, with the time of the signal. */
  private readonly dying = new Map<string, { target: Target; at: number }>();
  /** The reading at the last SIGKILL. */
  private usedAtKill = 0;
  private peakMb = 0;
  private sampleAt = -Infinity;
  private noVictimAt = -Infinity;
  private readonly actPercent: number;

  constructor(private readonly d: GuardDeps) {
    this.actPercent = d.actPercent && d.actPercent > 0 ? d.actPercent : DEFAULT_ACT_PERCENT;
  }

  /** The process of every live thread (the daemon sends the list each second). */
  setRoots(pids: readonly number[]): void {
    this.roots = new Set(pids.filter((p) => Number.isInteger(p) && p > 1));
  }

  private alive(t: Target): boolean {
    const s = readStat(this.d.io, t.pid);
    return !!s && s.start === t.start && s.state !== 'Z'; // a zombie has given its memory back
  }

  /** Signal one process, only when the pid still names the process that was measured. */
  private signal(t: Target, signal: 'SIGTERM' | 'SIGKILL'): boolean {
    if (t.pid <= 1 || t.pid === this.d.selfPid || !this.alive(t)) return false;
    return this.d.io.kill(t.pid, signal);
  }

  private sigkill(targets: Target[], now: number, usedMb: number): number {
    let sent = 0;
    this.usedAtKill = usedMb;
    for (const t of targets) {
      if (!this.signal(t, 'SIGKILL')) continue;
      sent++;
      this.dying.set(`${t.pid}:${t.start}`, { target: t, at: now });
    }
    return sent;
  }

  /** One reading, and the action it asks for. Returns the time to the next reading in ms. */
  tick(lagMs = 0): number {
    const now = this.d.now();
    const m = readMemory(this.d.io.readFile, this.d.envLimitMb);
    if (!m) return MAX_POLL_MS;
    const actMb = (m.limitMb * this.actPercent) / 100;
    const hardMb = (m.limitMb * Math.min(98, this.actPercent + HARD_ABOVE_ACT)) / 100;
    while (this.recent.length > 1 && now - this.recent[1].at >= RATE_WINDOW_MS) this.recent.shift();
    const ref = this.recent[0];
    const rate = ref && now > ref.at ? Math.max(0, (m.usedMb - ref.usedMb) / (now - ref.at)) : 0;
    this.recent.push({ usedMb: m.usedMb, at: now });
    this.peakMb = Math.max(this.peakMb, m.usedMb);
    const sample = (): void => {
      this.d.emit({ type: 'sample', usedMb: m.usedMb, limitMb: m.limitMb, peakMb: this.peakMb });
      this.peakMb = m.usedMb;
      this.sampleAt = now;
    };
    if (now - this.sampleAt >= SAMPLE_EVERY_MS) sample();

    for (const [key, d] of this.dying) if (!this.alive(d.target)) this.dying.delete(key);

    if (this.pending) {
      const { victim, termAt } = this.pending;
      const left = victim.pids.filter((t) => this.alive(t));
      if (left.length === 0) {
        this.pending = null;
      } else if (now - termAt >= TERM_GRACE_MS || m.usedMb >= hardMb) {
        // It may have started more processes since: take what is below it now.
        const procs = scanProcesses(this.d.io);
        const below = withDescendants(procs, left, this.d.selfPid);
        const sent = this.sigkill(below, now, m.usedMb);
        this.pending = null;
        if (sent > 0) this.d.emit({ type: 'forced', threadRoot: victim.threadRoot, processes: sent });
      } else {
        return MIN_POLL_MS;
      }
    }

    if (m.usedMb >= actMb) {
      // The memory of a killed process comes back while the kernel ends it: wait for that before
      // another process is picked, or one runaway command costs two.
      let newest = -Infinity;
      for (const d of this.dying.values()) newest = Math.max(newest, d.at);
      const settled = now - newest >= (m.usedMb >= hardMb ? HARD_SETTLE_MS : SETTLE_MS);
      // A killed process takes no more memory. When the use still rises, another process fills it
      // (a script that starts the same program again at once): no wait.
      const rising = m.usedMb > this.usedAtKill + m.limitMb * RISING_SHARE;
      if (this.dying.size === 0 || settled || rising) this.act(now, m, rate, hardMb, lagMs, sample);
      return MIN_POLL_MS;
    }
    // A fast fill is followed more closely (several processes at once fill faster than the plan): at
    // twice the measured growth, and down to FAST_POLL_MS while one normal interval of that growth is
    // more than 1 % of the limit. A box that rests near the limit keeps the normal interval.
    const floor = rate * MIN_POLL_MS > m.limitMb * 0.01 ? FAST_POLL_MS : MIN_POLL_MS;
    return Math.min(MAX_POLL_MS, Math.max(floor, Math.round((actMb - m.usedMb) / Math.max(FILL_MB_PER_MS, 2 * rate))));
  }

  private act(now: number, m: MemoryReading, rate: number, hardMb: number, lagMs: number, sample: () => void): void {
    const victim = chooseVictim(scanProcesses(this.d.io), {
      selfPid: this.d.selfPid, roots: this.roots, minVictimMb: minVictimMb(m.limitMb), skip: new Set(this.dying.keys()),
    });
    if (!victim) {
      if (now - this.noVictimAt >= NO_VICTIM_EVERY_MS) {
        this.noVictimAt = now;
        this.d.emit({ type: 'no_victim', usedMb: m.usedMb, limitMb: m.limitMb });
      }
      return;
    }
    // At this growth the memory is at the hard level before a SIGTERM's second is over: no wait.
    const fast = m.usedMb + rate * TERM_GRACE_MS >= hardMb;
    let sent = 0;
    if (fast) sent = this.sigkill(victim.pids, now, m.usedMb);
    else for (const t of victim.pids) if (this.signal(t, 'SIGTERM')) sent++;
    if (sent === 0) return; // it ended by itself between the reading and the signal
    if (!fast) this.pending = { victim, termAt: now };
    sample();
    this.d.emit({
      type: 'kill', threadRoot: victim.threadRoot, harness: victim.harness, rssMb: victim.rssMb, usedMb: m.usedMb, limitMb: m.limitMb,
      processes: sent, signal: fast ? 'SIGKILL' : 'SIGTERM', lagMs: Math.round(lagMs),
    });
  }
}

/** The given processes and everything below them now, the given ones first. Never this process or pid 1. */
function withDescendants(procs: ReadonlyMap<number, Proc>, tops: Target[], selfPid: number): Target[] {
  const out = new Map<number, Target>();
  for (const t of tops) out.set(t.pid, t);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of procs.values()) {
      if (out.has(p.pid) || !out.has(p.ppid) || p.pid <= 1 || p.pid === selfPid) continue;
      out.set(p.pid, { pid: p.pid, start: p.start });
      grew = true;
    }
  }
  return [...out.values()];
}

/**
 * Run the guard until the returned function is called. Each reading plans the next; `lagMs` is how late
 * a reading ran (the log of a kill carries it, so a late guard shows).
 */
export function runGuardLoop(guard: Pick<MemoryGuard, 'tick'>, clock: () => number = Date.now): () => void {
  let stopped = false;
  let due = clock();
  let timer: NodeJS.Timeout;
  const step = (): void => {
    if (stopped) return;
    let delay = MAX_POLL_MS;
    try { delay = guard.tick(Math.max(0, clock() - due)); } catch { /* one failed reading must not end the guard */ }
    due = clock() + delay;
    timer = setTimeout(step, delay);
  };
  timer = setTimeout(step, 0);
  return () => { stopped = true; clearTimeout(timer); };
}
