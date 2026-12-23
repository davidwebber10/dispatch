// packages/core/src/os/memory-guard-helper.ts
// The helper process of the memory guard (memory-guard.ts has the logic; memory-guard-host.ts starts
// this file with `fork`). A process of its own, because the daemon's event loop can be busy for longer
// than a fast command needs to fill the memory, and this loop does nothing but read and signal.
//
// It loads no daemon module and holds no secret: its arguments are two numbers, its input is the list
// of thread process ids, and its output is numbers (GuardEvent). With privilege separation it runs as
// the agent user, like every child of the daemon: it can signal the workloads and cannot signal the daemon.
import fs from 'node:fs';
import { MemoryGuard, runGuardLoop, type GuardEvent } from './memory-guard.js';

const [limitMb, actPercent] = process.argv.slice(2).map(Number);

const guard = new MemoryGuard({
  io: {
    readFile: (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } },
    readdir: (d) => { try { return fs.readdirSync(d); } catch { return null; } },
    kill: (pid, signal) => { try { return process.kill(pid, signal); } catch { return false; } },
  },
  now: Date.now,
  selfPid: process.pid,
  envLimitMb: Number.isFinite(limitMb) ? limitMb : 0,
  actPercent: Number.isFinite(actPercent) ? actPercent : undefined,
  emit: (event: GuardEvent) => { try { process.send?.(event); } catch { /* the daemon is gone: the exit below follows */ } },
});

process.on('message', (m: unknown) => {
  const pids = (m as { type?: unknown; pids?: unknown } | null)?.type === 'roots' ? (m as { pids?: unknown }).pids : null;
  if (Array.isArray(pids)) guard.setRoots(pids.filter((p): p is number => typeof p === 'number'));
});
// The daemon ended: so does its guard.
process.on('disconnect', () => process.exit(0));
runGuardLoop(guard);
