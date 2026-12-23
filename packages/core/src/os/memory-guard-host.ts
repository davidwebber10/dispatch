// packages/core/src/os/memory-guard-host.ts
// The daemon's side of the memory guard (memory-guard.ts: what it does and why).
//
// OFF BY DEFAULT. Nothing here runs unless the host sets DISPATCH_MEMORY_GUARD=1 (caps.ts), and only on
// Linux. A local install sets nothing: `createMemoryGuardHost` returns null and the daemon wires nothing.
//
// What this file does:
//   - starts the helper process (memory-guard-helper.ts) and starts it again when it ends;
//   - sends it the process of every live thread each second, so it knows a thread's own process (kept
//     while a command below it holds the memory) from a command;
//   - raises `oom_score_adj` of each thread process, which every command below it inherits: if the
//     kernel's own out-of-memory killer runs first, it takes a workload and not the daemon;
//   - after a kill, tells the agent why in the thread itself (the normal send to a thread: a running
//     turn reads it at its next step), so it does not run the same command again;
//   - keeps the figures of the heartbeat's `memory` object, and the capability `memory-guard-v1`.
//
// A loop is closed here: the third kill in one thread within ten minutes stops that turn and tells the
// person, instead of telling the agent a third time. A thread gets at most three lines in any ten
// minutes, whatever starts again; more kills in that time are only logged.
// Only a thread with an open turn gets the message for the agent: in an idle thread it would start a
// turn nobody asked for, so there the person gets a line.
import { fork } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { memoryGuardOn, memoryGuardPercent, memoryLimitMb } from '../caps.js';
import { readMemory, type GuardEvent } from './memory-guard.js';

/** The heartbeat's `memory` object (the platform contract): numbers and a time only. */
export interface HeartbeatMemory {
  limitMb: number;
  usedMb: number;
  /** The highest `usedMb` since the last heartbeat the platform accepted. */
  peakMb: number;
  /** Guard kills since the daemon started. */
  kills: number;
  lastKillAt: string | null;
}

export interface MemoryGuardSettings { limitMb: number; actPercent: number }

/** The settings, read from the environment. Null: the guard is off (every local install). */
export function memoryGuardSettings(platform: NodeJS.Platform = process.platform): MemoryGuardSettings | null {
  if (platform !== 'linux' || !memoryGuardOn()) return null;
  return { limitMb: memoryLimitMb(), actPercent: memoryGuardPercent() };
}

/** Workloads get this `oom_score_adj`: half of the memory is added to their score, so the kernel takes one of them before the daemon. */
export const WORKLOAD_OOM_SCORE_ADJ = 500;
const STRIKES = 3;
const STRIKE_WINDOW_MS = 10 * 60_000;
const ROOTS_EVERY_MS = 1_000;
/** A helper that sent nothing for this long is ended and started again (it sends a reading each second). */
const SILENT_MS = 15_000;
const RESTART_MAX_MS = 30_000;

/** What the agent reads after its command was stopped. It names no product: a host's assistant reads it too. */
export function killMessage(rssMb: number, limitMb: number, shared = false): string {
  const start = shared
    ? `A command in this workspace was stopped because it used too much of the workspace's memory (${rssMb} of ${limitMb} MB). If it was your command, do not run it again as it is.`
    : `The command that was running was stopped because it used too much of the workspace's memory (${rssMb} of ${limitMb} MB). Do not run it again as it is.`;
  return `${start} Do the work in smaller parts: read only the needed columns, use chunks, or aggregate in SQL.`;
}
/** What the person reads when a command of an idle thread was stopped (no agent is working there to tell). */
export function killNotice(rssMb: number, limitMb: number): string {
  return `A command of this thread was stopped because it used too much of the workspace's memory (${rssMb} of ${limitMb} MB).`;
}
export const HARNESS_STOPPED_NOTICE = 'This thread was stopped because the workspace was almost out of memory. Send a message to continue.';
export const LOOP_STOPPED_NOTICE = `Commands in this thread used too much memory ${STRIKES} times in ten minutes, so the turn was stopped. Ask for the work in smaller parts.`;
/** The same count in a thread where no turn could be stopped (an idle thread, a terminal). */
export const LOOP_QUIET_NOTICE = `Commands in this thread used too much memory ${STRIKES} times in ten minutes. More stops in this time are not shown here.`;

/** The helper process, as the host uses it (a test gives a stand-in). */
export interface GuardHelper {
  send(message: unknown): void;
  onMessage(cb: (message: unknown) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
}

export interface MemoryGuardThread { id: string; pid: number; /** A turn is open. */ working: boolean }

export interface MemoryGuardHostDeps {
  settings: MemoryGuardSettings;
  /** Every thread with a live process. */
  threads: () => MemoryGuardThread[];
  /** A message the agent reads (the normal send to a thread). Throws when the thread cannot take one. */
  tell: (threadId: string, text: string) => void;
  /** A line the person sees in the thread. */
  notice: (threadId: string, message: string) => void;
  /** Stop the open turn of a thread. False: nothing was stopped (no open turn that can be stopped). */
  interrupt: (threadId: string) => boolean;
  log: (event: string, fields: Record<string, unknown>, level?: 'info' | 'warn') => void;
  /** Test seams. */
  startHelper?: (settings: MemoryGuardSettings) => GuardHelper | null;
  writeFile?: (file: string, text: string) => void;
  now?: () => number;
}

let active = false;
/** True while the guard runs and reads the memory (reported as the capability `memory-guard-v1`). */
export function memoryGuardActive(): boolean { return active; }

function startHelperProcess(settings: MemoryGuardSettings): GuardHelper | null {
  const script = fileURLToPath(new URL('./memory-guard-helper.js', import.meta.url));
  if (!fs.existsSync(script)) return null; // a daemon run from its sources has no built helper
  // An empty environment and a small heap: the helper needs neither a secret nor memory.
  const child = fork(script, [String(settings.limitMb), String(settings.actPercent)], {
    env: {}, execArgv: ['--max-old-space-size=32'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.on('error', () => { /* the exit follows */ });
  return {
    send: (m) => { if (child.connected) child.send(m as never, () => { /* a closed channel: the exit follows */ }); },
    onMessage: (cb) => { child.on('message', cb); },
    onExit: (cb) => { child.on('exit', (code) => cb(code)); },
    kill: () => { try { child.kill('SIGKILL'); } catch { /* gone */ } },
  };
}

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e8;

/** A message of the helper, checked: it runs as the agent user, so nothing it sends is trusted beyond its shape. */
export function parseGuardEvent(m: unknown): GuardEvent | null {
  const e = m as Record<string, unknown> | null;
  if (!e || typeof e !== 'object') return null;
  const root = e.threadRoot === null || (count(e.threadRoot) && Number.isInteger(e.threadRoot));
  if (e.type === 'sample' && count(e.usedMb) && count(e.limitMb) && count(e.peakMb)) return { type: 'sample', usedMb: e.usedMb, limitMb: e.limitMb, peakMb: e.peakMb };
  if (e.type === 'no_victim' && count(e.usedMb) && count(e.limitMb)) return { type: 'no_victim', usedMb: e.usedMb, limitMb: e.limitMb };
  if (e.type === 'forced' && root && count(e.processes)) return { type: 'forced', threadRoot: e.threadRoot as number | null, processes: e.processes };
  if (e.type === 'kill' && root && typeof e.harness === 'boolean' && count(e.rssMb) && count(e.usedMb) && count(e.limitMb) && count(e.processes)
    && (e.signal === 'SIGTERM' || e.signal === 'SIGKILL') && count(e.lagMs)) {
    return { type: 'kill', threadRoot: e.threadRoot as number | null, harness: e.harness, rssMb: e.rssMb, usedMb: e.usedMb, limitMb: e.limitMb, processes: e.processes, signal: e.signal, lagMs: e.lagMs };
  }
  return null;
}

export class MemoryGuardHost {
  private helper: GuardHelper | null = null;
  private rootsTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private started = false;
  private fails = 0;
  private helperSince = 0;
  private lastMessageAt = 0;
  private silentSeen = false;
  private reading: { usedMb: number; limitMb: number } | null = null;
  private peakMb = 0;
  private kills = 0;
  private lastKillAt: string | null = null;
  private readonly marked = new Set<number>();
  private oomScoreLogged = false;
  private readonly strikes = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(private readonly deps: MemoryGuardHostDeps) {
    this.now = deps.now ?? Date.now;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.startHelper();
    this.rootsTimer = setInterval(() => { try { this.sendRoots(); } catch { /* the next second tries again */ } }, ROOTS_EVERY_MS);
    this.rootsTimer.unref?.();
  }

  stop(): void {
    this.started = false;
    active = false;
    if (this.rootsTimer) clearInterval(this.rootsTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.rootsTimer = this.restartTimer = null;
    this.helper?.kill();
    this.helper = null;
  }

  private startHelper(): void {
    if (!this.started) return;
    let helper: GuardHelper | null = null;
    try { helper = (this.deps.startHelper ?? startHelperProcess)(this.deps.settings); } catch { helper = null; }
    if (!helper) {
      this.deps.log('memory.guard_not_started', { reason: 'no helper program' }, 'warn');
      return;
    }
    this.helper = helper;
    this.helperSince = this.lastMessageAt = this.now();
    this.silentSeen = false;
    helper.onMessage((m) => { if (this.helper === helper) this.onEvent(parseGuardEvent(m)); });
    helper.onExit((code) => {
      if (this.helper !== helper) return;
      this.helper = null;
      active = false;
      if (!this.started) return;
      // Start it again: after a second, then slower when it keeps ending.
      this.fails = this.now() - this.helperSince >= 60_000 ? 0 : this.fails + 1;
      const delay = Math.min(RESTART_MAX_MS, 500 * 2 ** this.fails);
      this.deps.log('memory.guard_helper_ended', { exitCode: code, restartMs: delay }, 'warn');
      this.restartTimer = setTimeout(() => this.startHelper(), delay);
      this.restartTimer.unref?.();
    });
    try { this.sendRoots(); } catch { /* the next second tries again */ }
  }

  /** The thread processes, to the helper; each new one gets its `oom_score_adj`. */
  private sendRoots(): void {
    const helper = this.helper;
    if (!helper) return;
    // A helper that sent nothing for too long is ended (its exit starts a new one), but only when the
    // next check, a second later, still has nothing: after a pause of the daemon itself its messages
    // wait unread, and this timer runs before they are read.
    const silent = this.now() - this.lastMessageAt > SILENT_MS;
    if (silent && this.silentSeen) { this.silentSeen = false; helper.kill(); return; }
    this.silentSeen = silent;
    const pids = [...new Set(this.deps.threads().map((t) => t.pid).filter((p) => Number.isInteger(p) && p > 1))];
    for (const pid of this.marked) if (!pids.includes(pid)) this.marked.delete(pid);
    for (const pid of pids) {
      if (this.marked.has(pid)) continue;
      this.marked.add(pid);
      let permitted = true;
      try { (this.deps.writeFile ?? fs.writeFileSync)(`/proc/${pid}/oom_score_adj`, String(WORKLOAD_OOM_SCORE_ADJ)); } catch { permitted = false; }
      if (!this.oomScoreLogged) { this.oomScoreLogged = true; this.deps.log('memory.oom_score', { permitted, value: WORKLOAD_OOM_SCORE_ADJ }, permitted ? 'info' : 'warn'); }
    }
    helper.send({ type: 'roots', pids });
  }

  private onEvent(ev: GuardEvent | null): void {
    if (!ev) return;
    this.lastMessageAt = this.now();
    if (ev.type === 'sample') {
      if (!active) this.deps.log('memory.guard_started', { limitMb: ev.limitMb, usedMb: ev.usedMb, actPercent: this.deps.settings.actPercent });
      active = true;
      this.reading = { usedMb: ev.usedMb, limitMb: ev.limitMb };
      this.peakMb = Math.max(this.peakMb, ev.peakMb, ev.usedMb);
    } else if (ev.type === 'no_victim') {
      this.deps.log('memory.no_victim', { usedMb: ev.usedMb, limitMb: ev.limitMb }, 'warn');
    } else if (ev.type === 'forced') {
      const threads = this.threadsOf(ev.threadRoot);
      this.deps.log('memory.kill_forced', { thread: threads.length === 1 ? threads[0].id : null, processes: ev.processes }, 'warn');
    } else {
      this.onKill(ev);
    }
  }

  /**
   * The threads a killed command can belong to. One process can serve several threads (a harness that
   * shares it): then the command belongs to one with an open turn.
   */
  private threadsOf(root: number | null): MemoryGuardThread[] {
    if (root === null) return [];
    let owners: MemoryGuardThread[] = [];
    try { owners = this.deps.threads().filter((t) => t.pid === root); } catch { /* no thread is told */ }
    return owners.length > 1 ? owners.filter((t) => t.working) : owners;
  }

  private onKill(ev: Extract<GuardEvent, { type: 'kill' }>): void {
    const now = this.now();
    this.kills++;
    this.lastKillAt = new Date(now).toISOString();
    const threads = this.threadsOf(ev.threadRoot);
    // Sizes and the thread id only: no command line, no file name.
    this.deps.log('memory.kill', {
      thread: threads.length === 1 ? threads[0].id : null, harness: ev.harness, rssMb: ev.rssMb, usedMb: ev.usedMb, limitMb: ev.limitMb,
      processes: ev.processes, signal: ev.signal, lagMs: ev.lagMs,
    }, 'warn');
    for (const t of threads) {
      try { this.tellThread(t, ev, threads.length > 1, now); } catch { /* the kill is done and logged */ }
    }
  }

  private tellThread(thread: MemoryGuardThread, ev: Extract<GuardEvent, { type: 'kill' }>, shared: boolean, now: number): void {
    const id = thread.id;
    // The brake, before everything else: each kill of the last ten minutes counts (one more than the
    // limit is enough to know), and past the limit a thread gets nothing more. The log has every kill.
    const recent = [...(this.strikes.get(id) ?? []).filter((t) => now - t < STRIKE_WINDOW_MS), now].slice(-(STRIKES + 1));
    this.strikes.set(id, recent);
    if (recent.length > STRIKES) return;
    if (recent.length === STRIKES) {
      // The agent was told twice and ran a too-large command again: stop the turn, tell the person.
      let stopped = false;
      if (thread.working) { try { stopped = this.deps.interrupt(id); } catch { /* the notice still tells the person */ } }
      if (stopped) this.deps.log('memory.turn_stopped', { thread: id, kills: STRIKES }, 'warn');
      this.deps.notice(id, stopped ? LOOP_STOPPED_NOTICE : LOOP_QUIET_NOTICE);
      return;
    }
    // The thread's own process is gone: a message would start it again. The person gets a line instead.
    if (ev.harness) { this.deps.notice(id, HARNESS_STOPPED_NOTICE); return; }
    // No open turn: a message would start one (a model call nobody asked for). The person gets the line.
    if (!thread.working) { this.deps.notice(id, killNotice(ev.rssMb, ev.limitMb)); return; }
    const text = killMessage(ev.rssMb, ev.limitMb, shared);
    try { this.deps.tell(id, text); } catch { this.deps.notice(id, text); }
  }

  /** The heartbeat's `memory` object, or undefined while there is no reading. */
  snapshot(): HeartbeatMemory | undefined {
    if (!this.reading || !active) return undefined;
    return { limitMb: this.reading.limitMb, usedMb: this.reading.usedMb, peakMb: Math.max(this.peakMb, this.reading.usedMb), kills: this.kills, lastKillAt: this.lastKillAt };
  }

  /** The platform accepted a heartbeat with this object: the peak starts again (unless a higher one came since). */
  heartbeatAccepted(sent: HeartbeatMemory): void {
    if (this.peakMb <= sent.peakMb) this.peakMb = this.reading?.usedMb ?? 0;
  }
}

/** The guard of this host, or null when it is off (every local install) or the memory cannot be read. */
export function createMemoryGuardHost(deps: Omit<MemoryGuardHostDeps, 'settings'> & { settings?: MemoryGuardSettings | null }): MemoryGuardHost | null {
  const settings = deps.settings === undefined ? memoryGuardSettings() : deps.settings;
  if (!settings) return null;
  if (deps.settings === undefined && !readMemory((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }, settings.limitMb)) {
    deps.log('memory.guard_not_started', { reason: 'the memory cannot be read' }, 'warn');
    return null;
  }
  return new MemoryGuardHost({ ...deps, settings });
}

/** Test seam: forget the module state. */
export function resetMemoryGuardForTest(): void { active = false; }
