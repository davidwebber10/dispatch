// packages/core/src/privsep/spawn-guard.ts
// The one chokepoint that makes every child process a workload (design section 4).
//
// On a box with privilege separation the daemon is root. A child inherits the parent's user unless
// the spawn says otherwise, and the daemon has about forty spawn sites, so "remember the option at
// each site" would fail open. Instead the process-creation entry points themselves are replaced,
// once, before any other module runs:
//
//   ChildProcess.prototype.spawn   used by spawn, exec, execFile and fork
//   spawnSync, execFileSync, execSync
//   the PTY library's spawn
//
// Each call is given the agent's uid and gid (the caller cannot choose another), and the variables
// in NEVER_INHERITED are removed from its environment. In the forked child the runtime calls
// setgroups(0), setgid and setuid before exec; the kernel then clears every capability. There is
// no way to ask for a child that runs as the daemon user.
//
// When the image has the workload program (cfg.workloadExec, docker/hosted/workload-exec.c), every
// child also starts through it: it installs a seccomp filter (no ptrace, process_vm_readv/writev or
// pidfd_getfd) and executes the real program in the same process. So one workload cannot reach into
// another workload of the same user, for example to copy the connection a thread's key is bound to.
import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import type { PrivsepConfig } from './config.js';
import { NEVER_INHERITED } from './secrets.js';

const never = new Set<string>(NEVER_INHERITED);

/** An `envPairs` array ("NAME=value") without the variables no child may see. */
export function scrubEnvPairs(pairs: readonly string[]): string[] {
  return pairs.filter((p) => { const i = p.indexOf('='); return !never.has(i < 0 ? p : p.slice(0, i)); });
}

/** An environment object without the variables no child may see. */
export function scrubEnv<T extends Record<string, string | undefined>>(env: T): T {
  const out = { ...env };
  for (const name of never) delete out[name];
  return out;
}

const isOptions = (a: unknown): a is Record<string, unknown> =>
  a !== null && typeof a === 'object' && !Array.isArray(a);

/**
 * True when `file` names a program a child could start: a path with a slash to an executable file, or a
 * name found on `envPath`. The guard wraps only such a start: for anything else the spawn fails as it
 * did before (ENOENT), instead of the wrapper failing later with exit 127.
 */
export function resolvesToProgram(file: unknown, envPath: string | undefined, cwd?: unknown, isExec: (p: string) => boolean = isExecutableFile): boolean {
  if (typeof file !== 'string' || !file) return false;
  if (file.includes('/')) return isExec(path.resolve(typeof cwd === 'string' ? cwd : process.cwd(), file));
  for (const dir of (envPath ?? '').split(':')) {
    if (dir && isExec(path.join(dir, file))) return true;
  }
  return false;
}

function isExecutableFile(p: string): boolean {
  try { const st = fs.statSync(p); return st.isFile() && (st.mode & 0o111) !== 0; } catch { return false; }
}

const pathOfPairs = (pairs: unknown): string | undefined => {
  if (!Array.isArray(pairs)) return process.env.PATH;
  const hit = (pairs as string[]).find((p) => typeof p === 'string' && p.startsWith('PATH='));
  return hit ? hit.slice(5) : undefined;
};

/** A `shell` option on a separated box: the workload program in its `-c` mode. A shell of the caller's choice is refused. */
function shellThrough(wrapper: string, shell: unknown): string {
  if (shell === true || shell === undefined || shell === wrapper || shell === '/bin/sh') return wrapper;
  throw new Error('privilege separation: a spawn with a shell other than /bin/sh is not supported on this box');
}

/**
 * The arguments of a synchronous spawn, started through the workload program (`wrapper FILE ARGV0
 * ARG...`, or the wrapper as the shell). Without a wrapper, unchanged.
 */
export function wrapSyncArgs(name: string, args: readonly unknown[], wrapper: string | null | undefined): unknown[] {
  if (!wrapper) return [...args];
  const out = [...args];
  let at = -1;
  for (let i = 1; i < out.length; i++) if (isOptions(out[i])) { at = i; break; }
  const opts: Record<string, unknown> = at >= 0 ? { ...(out[at] as Record<string, unknown>) } : {};
  if (name === 'execSync') {
    opts.shell = shellThrough(wrapper, opts.shell);
    return [out[0], opts];
  }
  if (opts.shell !== undefined && opts.shell !== false) {
    opts.shell = shellThrough(wrapper, opts.shell);
    if (at >= 0) out[at] = opts; else out.push(opts);
    return out;
  }
  const file = out[0];
  const envPath = isOptions(opts.env) ? (opts.env as Record<string, string | undefined>).PATH : process.env.PATH;
  if (!resolvesToProgram(file, envPath, opts.cwd)) return out;
  const argv = Array.isArray(out[1]) ? (out[1] as unknown[]) : [];
  const argv0 = typeof opts.argv0 === 'string' ? opts.argv0 : file;
  delete opts.argv0;
  return [wrapper, [file, argv0, ...argv], opts];
}

/**
 * The argument list of a synchronous spawn with the identity forced into its options object
 * (`file[, args][, options]` and `command[, options]` both end with the options).
 */
export function forceIdentityArgs(args: readonly unknown[], cfg: Pick<PrivsepConfig, 'agentUid' | 'agentGid'>): unknown[] {
  const out = [...args];
  let at = -1;
  for (let i = 1; i < out.length; i++) if (isOptions(out[i])) { at = i; break; }
  const base = at >= 0 ? (out[at] as Record<string, unknown>) : {};
  const next: Record<string, unknown> = { ...base, uid: cfg.agentUid, gid: cfg.agentGid };
  if (isOptions(base.env)) next.env = scrubEnv(base.env as Record<string, string | undefined>);
  if (at >= 0) out[at] = next; else out.push(next);
  return out;
}

export interface GuardTargets {
  /** The `child_process` module object (its exports are replaced in place). */
  cp: typeof childProcess;
  /** The PTY module object, when the library is present. */
  pty?: { spawn: (...a: any[]) => any } | null;
  /** Called after the exports changed, so ESM importers see them. */
  sync?: () => void;
  chown?: (p: string, uid: number, gid: number) => void;
}

const INSTALLED = Symbol.for('dispatch.privsep.spawnGuard');

/** Replace the entry points on the given module objects. Idempotent per module object. */
export function installSpawnGuardOn(cfg: Pick<PrivsepConfig, 'agentUid' | 'agentGid' | 'workloadExec'>, t: GuardTargets): void {
  const wrapper = cfg.workloadExec ?? null;
  const cp = t.cp as typeof childProcess & { [INSTALLED]?: true };
  if (!cp[INSTALLED]) {
    const proto = cp.ChildProcess.prototype as unknown as { spawn: (options: Record<string, unknown>) => unknown };
    const original = proto.spawn;
    proto.spawn = function guardedSpawn(this: unknown, options: Record<string, unknown>) {
      const o = isOptions(options) ? options : {};
      o.uid = cfg.agentUid;
      o.gid = cfg.agentGid;
      if (Array.isArray(o.envPairs)) o.envPairs = scrubEnvPairs(o.envPairs as string[]);
      // Every workload starts through the workload program (its seccomp filter), when the image has it.
      if (wrapper && o.file !== wrapper && resolvesToProgram(o.file, pathOfPairs(o.envPairs), o.cwd)) {
        o.args = [wrapper, o.file, ...(Array.isArray(o.args) && o.args.length ? o.args : [o.file])];
        o.file = wrapper;
      }
      return original.call(this, o);
    };
    for (const name of SYNC_ENTRY_POINTS) {
      const fn = cp[name] as (...a: unknown[]) => unknown;
      (cp as unknown as Record<string, unknown>)[name] = function guardedSync(this: unknown, ...args: unknown[]) {
        return fn.apply(this, forceIdentityArgs(wrapSyncArgs(name, args, wrapper), cfg));
      };
    }
    cp[INSTALLED] = true;
    t.sync?.();
  }
  const pty = t.pty as (Record<string, unknown> & { [INSTALLED]?: true }) | null | undefined;
  if (pty && !pty[INSTALLED]) {
    const chown = t.chown ?? ((p, uid, gid) => fs.chownSync(p, uid, gid));
    // Every export of the PTY library that starts a process: `spawn` and its two older names.
    for (const name of PTY_ENTRY_POINTS) {
      const original = pty[name];
      if (typeof original !== 'function') continue;
      pty[name] = function guardedPty(file: unknown, args: unknown, options: unknown) {
        const base = isOptions(options) ? options : {};
        const next: Record<string, unknown> = { ...base, uid: cfg.agentUid, gid: cfg.agentGid };
        if (isOptions(base.env)) next.env = scrubEnv(base.env as Record<string, string | undefined>);
        let f = file;
        let a = args;
        const envPath = isOptions(base.env) ? (base.env as Record<string, string | undefined>).PATH : process.env.PATH;
        if (wrapper && (Array.isArray(args) || args === undefined) && resolvesToProgram(file, envPath, base.cwd)) {
          f = wrapper;
          a = [file, file, ...((args as unknown[] | undefined) ?? [])];
        }
        const term = (original as (...a: unknown[]) => unknown).call(pty, f, a, next);
        // The slave device belongs to whoever opened it (the daemon). Programs that reopen their
        // terminal by path need it to be the agent's.
        const slave = (term as { _pty?: unknown })._pty;
        if (typeof slave === 'string' && slave.startsWith('/dev/')) { try { chown(slave, cfg.agentUid, cfg.agentGid); } catch { /* the PTY still works through its open descriptors */ } }
        return term;
      };
    }
    pty[INSTALLED] = true;
  }
}

/**
 * The exports of the PTY library that start a process. `fork` and `createTerminal` are older names of
 * `spawn`; they are replaced too, so no name of the library starts a child as the daemon user. (Its
 * `native` binding is never called by the daemon: tests/privsep/spawn-sites.test.ts keeps it so.)
 */
export const PTY_ENTRY_POINTS = ['spawn', 'fork', 'createTerminal'] as const;

/** The process-creating exports of `child_process` that the guard replaces by name (the rest go through the prototype). */
export const SYNC_ENTRY_POINTS = ['spawnSync', 'execFileSync', 'execSync'] as const;

/** Install on the real modules of this process. */
export function installSpawnGuard(cfg: PrivsepConfig): void {
  const require = createRequire(import.meta.url);
  let pty: { spawn: (...a: any[]) => any } | null = null;
  try { pty = require('node-pty'); } catch { pty = null; }
  installSpawnGuardOn(cfg, { cp: require('node:child_process'), pty, sync: syncBuiltinESMExports });
}

export interface GuardCheck { via: string; uid: string }

/**
 * Start `id -u` through every entry point and return what each child answered. The daemon refuses
 * to start unless every answer is the agent uid.
 */
export async function probeSpawnGuard(): Promise<GuardCheck[]> {
  const cp = await import('node:child_process');
  const out: GuardCheck[] = [];
  const text = (b: unknown) => String(b ?? '').trim();
  out.push({ via: 'spawnSync', uid: text(cp.spawnSync('id', ['-u']).stdout) });
  out.push({ via: 'execFileSync', uid: text(cp.execFileSync('id', ['-u'])) });
  out.push({ via: 'execSync', uid: text(cp.execSync('id -u')) });
  out.push({ via: 'spawn', uid: await new Promise<string>((resolve) => {
    let s = ''; const c = cp.spawn('id', ['-u']); c.stdout.on('data', (d) => { s += d; }); c.on('error', () => resolve('error')); c.on('close', () => resolve(s.trim()));
  }) });
  out.push({ via: 'execFile', uid: await new Promise<string>((resolve) => { cp.execFile('id', ['-u'], (err, stdout) => resolve(err ? 'error' : text(stdout))); }) });
  out.push({ via: 'exec', uid: await new Promise<string>((resolve) => { cp.exec('id -u', (err, stdout) => resolve(err ? 'error' : text(stdout))); }) });
  out.push({ via: 'fork', uid: await new Promise<string>((resolve) => {
    let s = '';
    // `node -e CODE probe`: the module path is only an argument of the inline script.
    const c = cp.fork('probe', [], { execArgv: ['-e', 'process.stdout.write(String(process.getuid()))'], silent: true });
    c.stdout?.on('data', (d) => { s += d; }); c.on('error', () => resolve('error')); c.on('close', () => resolve(s.trim()));
  }) });
  try {
    // The module object the guard changed (`require`), so every name of it is asked, the older ones too.
    const pty = createRequire(import.meta.url)('node-pty') as Record<string, unknown>;
    type Term = { onData(f: (d: string) => void): void; onExit(f: () => void): void };
    for (const name of PTY_ENTRY_POINTS) {
      const start = pty[name];
      if (typeof start !== 'function') continue;
      out.push({ via: name === 'spawn' ? 'pty' : `pty.${name}`, uid: await new Promise<string>((resolve) => {
        let s = '';
        try {
          const t = (start as (...a: unknown[]) => Term).call(pty, 'id', ['-u'], { cwd: '/', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
          t.onData((d) => { s += d; }); t.onExit(() => resolve(s.trim()));
        } catch { resolve('error'); }
      }) });
    }
    // And the way the daemon's own code reaches it (an ES import of the same module).
    const esm = await import('node-pty');
    out.push({ via: 'pty.import', uid: await new Promise<string>((resolve) => {
      let s = '';
      const t = esm.spawn('id', ['-u'], { cwd: '/', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
      t.onData((d) => { s += d; }); t.onExit(() => resolve(s.trim()));
    }) });
  } catch { out.push({ via: 'pty', uid: 'unavailable' }); }
  return out;
}
