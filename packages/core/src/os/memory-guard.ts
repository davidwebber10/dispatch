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
//   watch 70 %  from here the sizes of the processes are kept (one scan in ten seconds), so that the
//               decision can tell the command that grew from a large job that only holds its memory.
//   act   85 %  one command gets SIGTERM, and SIGKILL one second later if it is still there.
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
// - A scan of /proc is the costly part (two files for each process). Never scan at each reading: only
//   at a decision, and after a decision without a signal not again for a second.
// - `used` leaves out the file cache (active and inactive) and the kernel's reclaimable caches: the
//   kernel can drop them. Do not count them, or a command that only reads a large file is stopped.
// - Never take the machine's numbers (/proc/meminfo) for the use of a box whose limit is below the
//   machine's memory: the machine holds more than the box. See `readMemory`.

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
/** The watch level is this many points below `act` (70 % by default): from there the sizes of the processes are kept. */
const WATCH_BELOW_ACT = 15;
const WATCH_EVERY_MS = 10_000;
/** A command that is the victim again within this time goes as a whole. */
const SAME_COMMAND_MS = 60_000;
/** After a decision that sent no signal, /proc is read again after this time (a scan is the costly part). */
const RESCAN_MS = 1_000;
/** A new helper waits this long for the list of thread processes before it acts without it. */
const ROOTS_WAIT_MS = 1_000;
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
/** The same, null when the file has no such line. */
const statValue = (stat: string | null, name: string): number | null => {
  const m = stat ? new RegExp(`^${name} (\\d+)$`, 'm').exec(stat) : null;
  return m ? Number(m[1]) : null;
};
const meminfoKb = (text: string | null, name: string): number | null => {
  const m = text ? new RegExp(`^${name}:\\s+(\\d+) kB`, 'm').exec(text) : null;
  return m ? Number(m[1]) : null;
};

/**
 * The memory of this box: its limit and what is used of it, without what the kernel can drop.
 *
 * The limit is the smallest one known: the cgroup's (v2 `memory.max`; v1 `memory.limit_in_bytes` or,
 * for a limit that sits on a parent group, `hierarchical_memory_limit`), and `envLimitMb`. A managed
 * container platform can show no cgroup limit at all and still enforce one on a parent group that is
 * not mounted: there `envLimitMb` is the limit.
 *
 * The use is the cgroup's own count, never the machine's while the cgroup's limit is the smaller one:
 * such a platform runs the task in a virtual machine about twice its size, and /proc/meminfo then
 * counts the machine's own memory and says nothing about the task.
 *   v2: `memory.current` minus the file cache and `slab_reclaimable`.
 *   v1: `total_rss` + `total_shmem`. `memory.usage_in_bytes` counts all kernel memory there and v1 has
 *       no line for the part the kernel can drop (the names of many files a command touched), so the
 *       use is what the processes hold. Kernel memory that cannot be dropped (page tables, stacks) is
 *       not in it: some tens of MB, far inside the 15 % that `act` keeps free.
 * The machine's view (MemTotal, MemAvailable) counts only when the machine is smaller than every
 * other limit, or when no other limit is known. Null when nothing can be read that describes this box.
 */
export function readMemory(read: (file: string) => string | null, envLimitMb = 0): MemoryReading | null {
  let cgUsed: number | null = null;
  let cgLimit: number | null = null;
  const v2 = int(read('/sys/fs/cgroup/memory.current'));
  if (v2 !== null) {
    const stat = read('/sys/fs/cgroup/memory.stat');
    cgUsed = v2 - statLine(stat, 'inactive_file') - statLine(stat, 'active_file') - statLine(stat, 'slab_reclaimable');
    cgLimit = limitOf(read('/sys/fs/cgroup/memory.max'));
  } else {
    const stat = read('/sys/fs/cgroup/memory/memory.stat');
    const total = (name: string): number | null => statValue(stat, `total_${name}`) ?? statValue(stat, name);
    const rss = total('rss');
    const usage = int(read('/sys/fs/cgroup/memory/memory.usage_in_bytes'));
    if (rss !== null) cgUsed = rss + (total('shmem') ?? 0);
    // A kernel whose memory.stat has no rss line: usage without the file cache.
    else if (usage !== null) cgUsed = usage - (total('inactive_file') ?? 0) - (total('active_file') ?? 0);
    const own = limitOf(read('/sys/fs/cgroup/memory/memory.limit_in_bytes'));
    const above = limitOf(String(statValue(stat, 'hierarchical_memory_limit') ?? ''));
    cgLimit = own !== null && above !== null ? Math.min(own, above) : own ?? above;
  }
  const caps = [envLimitMb > 0 ? envLimitMb * MiB : null, cgLimit].filter((n): n is number => n !== null);
  const cap = caps.length ? Math.min(...caps) : null;
  const meminfo = read('/proc/meminfo');
  const machineKb = meminfoKb(meminfo, 'MemTotal');
  const machine = machineKb !== null && machineKb > 0 ? machineKb * 1024 : null;
  const availableKb = meminfoKb(meminfo, 'MemAvailable');

  let limit: number;
  let left: number;
  if (cap !== null && (machine === null || machine >= cap)) {
    // The usual box: the limit is below the machine's memory. Only the cgroup knows what the box uses.
    if (cgUsed === null) return null;
    limit = cap;
    left = cap - cgUsed;
  } else if (machine !== null && availableKb !== null) {
    // The machine is smaller than every limit it was given, or no limit is known: the machine is the limit.
    limit = machine;
    left = Math.min(availableKb * 1024, cap !== null && cgUsed !== null ? cap - cgUsed : Infinity);
  } else {
    return null;
  }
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
  /** `pid:start` of the top process of the command, when it stays (only a part below it goes): it can start that part again. */
  left: string | null;
}

/** A process tree counts as a victim from this size: 10 % of the limit, between 128 and 512 MB. */
export function minVictimMb(limitMb: number): number {
  return Math.min(512, Math.max(128, Math.round(limitMb * 0.1)));
}

/**
 * The process tree to stop, or null.
 *
 * 1. A tree that a thread's process started (a tool command), or that belongs to no thread (a command
 *    that left its thread). Never this process, its parents (the daemon) or pid 1. With an earlier
 *    scan (`before`): the tree that GREW most since, when that growth is `minGrowthMb` or more, so a
 *    large job that only holds its memory stays and the command that fills the memory goes. Else the
 *    largest tree, when it is `minVictimMb` or more.
 *    Inside that tree the guard goes down while one child tree holds 80 % of it: the shell of a
 *    command stays, the program that holds the memory goes. A harness that starts through a small
 *    launcher is kept the same way. But a command whose top process is `again` (the guard stopped a
 *    part of it a moment ago, and it is the victim again) goes as a whole: a loop or a supervisor
 *    that starts the same program again must end.
 * 2. Only when no such tree is large enough: the largest thread process with everything below it.
 *    Nothing smaller would free the memory, and a frozen box stops every thread; a stopped thread
 *    keeps its conversation and starts again on its next message.
 */
export function chooseVictim(
  procs: ReadonlyMap<number, Proc>,
  o: {
    selfPid: number; roots: ReadonlySet<number>; minVictimMb: number; skip?: ReadonlySet<string>;
    before?: ReadonlyMap<number, Proc>; minGrowthMb?: number; again?: string | null;
  },
): Victim | null {
  const kids = new Map<number, number[]>();
  for (const p of procs.values()) {
    const list = kids.get(p.ppid);
    if (list) list.push(p.pid); else kids.set(p.ppid, [p.pid]);
  }
  const safe = new Set<number>([1, o.selfPid]);
  for (let p = procs.get(o.selfPid); p && p.ppid > 1 && !safe.has(p.ppid); p = procs.get(p.ppid)) safe.add(p.ppid);

  /** The sum over a process and everything below it now. */
  const sumOf = (rss: (p: Proc) => number): ((pid: number) => number) => {
    const sums = new Map<number, number>();
    const sum = (pid: number): number => {
      const known = sums.get(pid);
      if (known !== undefined) return known;
      sums.set(pid, 0); // a parent loop in a torn reading ends here
      const p = procs.get(pid);
      // A process that already got SIGKILL still shows its memory while the kernel frees it.
      let n = p && !o.skip?.has(`${p.pid}:${p.start}`) ? rss(p) : 0;
      for (const k of kids.get(pid) ?? []) n += sum(k);
      sums.set(pid, n);
      return n;
    };
    return sum;
  };
  const total = sumOf((p) => p.rssKb);
  // What the same processes held at the earlier scan (a process that was not there held nothing).
  const earlier = sumOf((p) => { const b = o.before?.get(p.pid); return b && b.start === p.start ? b.rssKb : 0; });
  const key = (pid: number): string | null => { const p = procs.get(pid); return p ? `${p.pid}:${p.start}` : null; };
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
  let grew = false;
  if (o.before && o.minGrowthMb) {
    let most: number | null = null;
    for (const pid of threadOf.keys()) if (most === null || total(pid) - earlier(pid) > total(most) - earlier(most)) most = pid;
    if (most !== null && total(most) - earlier(most) >= o.minGrowthMb * 1024) { top = most; grew = true; }
  }
  if (top !== null && (grew || total(top) >= o.minVictimMb * 1024)) {
    const threadRoot = threadOf.get(top) ?? null;
    const command = top;
    if (key(command) !== o.again) {
      for (let big = largest(kids.get(top) ?? []); big !== null && total(big) >= 0.8 * total(top); big = largest(kids.get(top) ?? [])) top = big;
    }
    return { pids: tree(top), rssMb: Math.round(total(top) / 1024), threadRoot, harness: false, left: top === command ? null : key(command) };
  }
  const root = largest([...o.roots].filter((r) => procs.has(r) && !safe.has(r)));
  if (root !== null && total(root) >= o.minVictimMb * 1024) {
    return { pids: tree(root), rssMb: Math.round(total(root) / 1024), threadRoot: root, harness: true, left: null };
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
  /** The top process of the last victim's command, when it stayed, and when: the victim again soon, it goes as a whole. */
  private left: { key: string; at: number } | null = null;
  /** Scans of /proc from the watch level on, the older first: the tree that grew is found against them. */
  private scans: Array<{ procs: ReadonlyMap<number, Proc>; usedMb: number }> = [];
  private scanAt = -Infinity;
  /** After a decision that sent no signal: no new scan of /proc before this time, unless the use rises. */
  private quiet = { until: -Infinity, usedMb: 0 };
  private rootsKnown = false;
  private firstAt: number | null = null;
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
    this.rootsKnown = true;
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
    this.firstAt ??= now;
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

    // From the watch level on: a scan of /proc every ten seconds, the last two kept. Below it: none.
    let scanned = false;
    if (m.usedMb < (m.limitMb * (this.actPercent - WATCH_BELOW_ACT)) / 100) {
      this.scans = [];
      this.scanAt = -Infinity;
    } else if (now - this.scanAt >= WATCH_EVERY_MS) {
      this.scans = [...this.scans.slice(-1), { procs: scanProcesses(this.d.io), usedMb: m.usedMb }];
      this.scanAt = now;
      scanned = true;
    }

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
      // A new helper acts only when it knows the thread processes (the daemon sends them at once), or
      // it takes a thread's own process for a command.
      const ready = this.rootsKnown || now - (this.firstAt ?? now) >= ROOTS_WAIT_MS;
      // Nothing could be stopped a moment ago: the same scan again would say the same, and costs.
      const quiet = now < this.quiet.until && m.usedMb <= this.quiet.usedMb + m.limitMb * RISING_SHARE;
      if (ready && !quiet && (this.dying.size === 0 || settled || rising) && !this.act(now, m, rate, hardMb, lagMs, sample)) {
        this.quiet = { until: now + RESCAN_MS, usedMb: m.usedMb };
      }
      return MIN_POLL_MS;
    }
    // A fast fill is followed more closely (several processes at once fill faster than the plan): at
    // twice the measured growth, and down to FAST_POLL_MS while one normal interval of that growth is
    // more than 1 % of the limit. A box that rests near the limit keeps the normal interval.
    // A scan took time and the reading above is that much older: read again at once.
    if (scanned) return FAST_POLL_MS;
    const floor = rate * MIN_POLL_MS > m.limitMb * 0.01 ? FAST_POLL_MS : MIN_POLL_MS;
    return Math.min(MAX_POLL_MS, Math.max(floor, Math.round((actMb - m.usedMb) / Math.max(FILL_MB_PER_MS, 2 * rate))));
  }

  /** Pick a victim and signal it. False: no signal was sent. */
  private act(now: number, m: MemoryReading, rate: number, hardMb: number, lagMs: number, sample: () => void): boolean {
    const victim = chooseVictim(scanProcesses(this.d.io), {
      selfPid: this.d.selfPid, roots: this.roots, minVictimMb: minVictimMb(m.limitMb), skip: new Set(this.dying.keys()),
      // Growth that counts: more than the readings move by themselves, and a good part of what the box lost since.
      before: this.scans[0]?.procs, minGrowthMb: Math.max(m.limitMb * RISING_SHARE, (m.usedMb - (this.scans[0]?.usedMb ?? 0)) / 3),
      again: this.left && now - this.left.at < SAME_COMMAND_MS ? this.left.key : null,
    });
    if (!victim) {
      if (now - this.noVictimAt >= NO_VICTIM_EVERY_MS) {
        this.noVictimAt = now;
        this.d.emit({ type: 'no_victim', usedMb: m.usedMb, limitMb: m.limitMb });
      }
      return false;
    }
    // At this growth the memory is at the hard level before a SIGTERM's second is over: no wait.
    const fast = m.usedMb + rate * TERM_GRACE_MS >= hardMb;
    let sent = 0;
    if (fast) sent = this.sigkill(victim.pids, now, m.usedMb);
    else for (const t of victim.pids) if (this.signal(t, 'SIGTERM')) sent++;
    if (sent === 0) return false; // it ended by itself between the reading and the signal
    if (!fast) this.pending = { victim, termAt: now };
    this.left = victim.left ? { key: victim.left, at: now } : null;
    sample();
    this.d.emit({
      type: 'kill', threadRoot: victim.threadRoot, harness: victim.harness, rssMb: victim.rssMb, usedMb: m.usedMb, limitMb: m.limitMb,
      processes: sent, signal: fast ? 'SIGKILL' : 'SIGTERM', lagMs: Math.round(lagMs),
    });
    return true;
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
