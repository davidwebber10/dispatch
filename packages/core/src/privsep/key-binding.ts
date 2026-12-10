// packages/core/src/privsep/key-binding.ts
// Thread-key binding on a hosted box (docs/hosted-privilege-separation.md, section 6, "One thread's
// key in another thread's hands").
//
// Every workload runs as the one agent user, so a thread can read the key of another live thread
// (its process environment is readable to the same user). With the binding, a thread or shell key is
// accepted only on a connection whose client end is held by the process that the daemon spawned for
// that thread, or by a process below it (privsep/peer-process.ts). The key of thread A, used from a
// process of thread B, of a shell, or of an orphan, gets 403 `key_not_bound` on every route.
//
// On a box whose workloads are non-dumpable, every process of the thread that holds the connection must
// also be non-dumpable: another workload can write into the memory of a dumpable one (a statically
// linked program of the thread). That check finds the holders again on every request, so a socket
// shared later (a fork, a passed descriptor) cannot carry a dumpable writer past a cached answer.
//
// The check needs CAP_SYS_PTRACE in the daemon (it reads another user's /proc/<pid>/fd). Without it
// the binding is off, the box logs that once at start, and it does not report `thread-keys-v1`.
import type { Request } from 'express';
import type { KeyPrincipal } from '../auth/principals.js';
import { canonicalAddress, holderInTree, holdersInTree, notDumpable, realProc, stillHolds, type ProcReader } from './peer-process.js';

export type KeyBindingCheck = (principal: KeyPrincipal, req: Pick<Request, 'socket'>) => boolean;

export interface KeyBindingDeps {
  /** The pid the daemon spawned for a thread (its PTY or its structured process), or null when it has none. */
  rootPid: (terminalId: string) => number | null;
  proc?: ProcReader;
  /**
   * True when a key counts only from a NON-dumpable process (read at each request). On a box whose
   * workloads are proven non-dumpable (selfcheck: workload-nodump): a dumpable process of a thread (a
   * statically linked program) never holds the key (docker/hosted/workload-keys.h), and another workload
   * can write into its memory, so a request from it is refused. Default: false.
   */
  nonDumpableOnly?: () => boolean;
}

export const KEY_NOT_BOUND_MESSAGE =
  'This Dispatch key belongs to another thread. A key works only from the thread it was made for.';

let active = false;

/** True when this daemon enforces the binding (it is reported as the capability `thread-keys-v1`). */
export function keyBindingActive(): boolean { return active; }

/** Tests only. */
export function setKeyBindingActiveForTest(v: boolean): void { active = v; }

/** The daemon's end of a bound key's connection must be one of these: the address threads are given (DISPATCH_API). */
const LOOPBACK_ENDS = new Set(['127.0.0.1', '0000:0000:0000:0000:0000:0000:0000:0001']);

/**
 * The check for the principal middleware. Thread and shell keys are bound; chat and plugin keys are
 * not (they have no thread process).
 *
 * - The daemon's end of the connection must be 127.0.0.1 or ::1 (the address a thread is given). The
 *   daemon also listens on its other addresses for the router, but a key is never used there.
 * - The first request on a socket finds the process that holds its client end (the full 4-tuple, a
 *   unique row). Every later request on the same socket checks that this process still holds it and is
 *   still below the thread's root (`stillHolds`), so nothing is trusted for the socket's whole life.
 */
export function createKeyBinding(deps: KeyBindingDeps): KeyBindingCheck {
  const proc = deps.proc ?? realProc;
  const seen = new WeakMap<object, Map<string, { root: number; pid: number; inode: string }>>();
  active = true;
  return (principal, req) => {
    if (principal.kind !== 'thread' && principal.kind !== 'shell') return true;
    const root = deps.rootPid(principal.terminalId);
    if (!root || root <= 1) return false;
    const socket = req.socket as (Request['socket'] & object) | undefined;
    if (!socket) return false;
    const end = socket.localAddress ? canonicalAddress(socket.localAddress) : null;
    if (!end || !LOOPBACK_ENDS.has(end)) return false;
    const peer = { remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, localAddress: socket.localAddress, localPort: socket.localPort };
    if (deps.nonDumpableOnly?.() === true) {
      const all = holdersInTree(peer, root, proc);
      return all !== null && all.pids.every((pid) => notDumpable(pid, proc));
    }
    const known = seen.get(socket)?.get(principal.terminalId);
    if (known && known.root === root && stillHolds(known.pid, known.inode, root, proc)) return true;
    const found = holderInTree(peer, root, proc);
    const m = seen.get(socket) ?? new Map<string, { root: number; pid: number; inode: string }>();
    if (!found) { m.delete(principal.terminalId); return false; }
    m.set(principal.terminalId, { root, ...found });
    seen.set(socket, m);
    return true;
  };
}
