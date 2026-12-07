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
// The check needs CAP_SYS_PTRACE in the daemon (it reads another user's /proc/<pid>/fd). Without it
// the binding is off, the box logs that once at start, and it does not report `thread-keys-v1`.
import type { Request } from 'express';
import type { KeyPrincipal } from '../auth/principals.js';
import { connectionFromTree, realProc, type ProcReader } from './peer-process.js';

export type KeyBindingCheck = (principal: KeyPrincipal, req: Pick<Request, 'socket'>) => boolean;

export interface KeyBindingDeps {
  /** The pid the daemon spawned for a thread (its PTY or its structured process), or null when it has none. */
  rootPid: (terminalId: string) => number | null;
  proc?: ProcReader;
}

export const KEY_NOT_BOUND_MESSAGE =
  'This Dispatch key belongs to another thread. A key works only from the thread it was made for.';

let active = false;

/** True when this daemon enforces the binding (it is reported as the capability `thread-keys-v1`). */
export function keyBindingActive(): boolean { return active; }

/** Tests only. */
export function setKeyBindingActiveForTest(v: boolean): void { active = v; }

/**
 * The check for the principal middleware. Thread and shell keys are bound; chat and plugin keys are
 * not (they have no thread process). A positive answer is kept per socket, so a keep-alive connection
 * is looked up once per thread process.
 */
export function createKeyBinding(deps: KeyBindingDeps): KeyBindingCheck {
  const proc = deps.proc ?? realProc;
  const seen = new WeakMap<object, Map<string, number>>();
  active = true;
  return (principal, req) => {
    if (principal.kind !== 'thread' && principal.kind !== 'shell') return true;
    const root = deps.rootPid(principal.terminalId);
    if (!root || root <= 1) return false;
    const socket = req.socket as (Request['socket'] & object) | undefined;
    if (!socket) return false;
    if (seen.get(socket)?.get(principal.terminalId) === root) return true;
    const ok = connectionFromTree(
      { remoteAddress: socket.remoteAddress, remotePort: socket.remotePort, localPort: socket.localPort },
      root,
      proc,
    );
    if (ok) {
      const m = seen.get(socket) ?? new Map<string, number>();
      m.set(principal.terminalId, root);
      seen.set(socket, m);
    }
    return ok;
  };
}
