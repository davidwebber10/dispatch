import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn } from 'child_process';
import type { DaemonController, DaemonInstallOptions } from './daemon.js';

export interface WslDaemonDeps {
  dataDir(): string;
  execFileSync(cmd: string, args: string[]): string;
  readFile(p: string): string;
  writeFile(p: string, s: string): void;
  unlink(p: string): void;
  spawnDetached(cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv; logDir?: string }): void;
  kill(pid: number, sig: number | NodeJS.Signals): void;
  env: NodeJS.ProcessEnv;
  /** Number of 100ms polls `restart()` waits for the old daemon to exit before giving up.
   *  Defaults to 300 (30s). Tests override with a small number to keep real-time cost down —
   *  the wait uses a real Atomics.wait sleep. */
  waitIterations?: number;
}

const TASK = 'Dispatch';

/** fs/child_process-backed deps for the real WSL runtime. */
export const defaultWslDaemonDeps: WslDaemonDeps = {
  dataDir: () => path.join(os.homedir(), '.dispatch'),
  execFileSync: (cmd, args) => execFileSync(cmd, args, { encoding: 'utf-8' }),
  readFile: (p) => fs.readFileSync(p, 'utf-8'),
  writeFile: (p, s) => fs.writeFileSync(p, s),
  unlink: (p) => fs.unlinkSync(p),
  spawnDetached: (cmd, args, o) => {
    const logDir = o?.logDir ?? path.join(os.homedir(), '.dispatch', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const out = fs.openSync(path.join(logDir, 'dispatch.out.log'), 'a', 0o600);
    let err: number | undefined;
    try {
      err = fs.openSync(path.join(logDir, 'dispatch.err.log'), 'a', 0o600);
      const child = spawn(cmd, args, { detached: true, stdio: ['ignore', out, err], ...(o?.env ? { env: o.env } : {}) });
      child.on('error', error => fs.appendFileSync(path.join(logDir, 'dispatch.err.log'), `${error.message}\n`));
      child.unref();
    } finally {
      fs.closeSync(out);
      if (err !== undefined) fs.closeSync(err);
    }
  },
  kill: (pid, sig) => process.kill(pid, sig),
  env: process.env,
};

/**
 * Variables a restart does not take from the shell that ran it. Each one moves the folder where a
 * harness keeps its login or its sessions. The logon task starts the daemon with `wsl.exe --exec`,
 * which reads no rc file, so these are unset after a reboot. A restart from an interactive shell used
 * to carry them in, and every self-update restart since kept them: the daemon then ran the harness
 * against a different folder than the one its threads were made in (Codex resumes failed with "no
 * rollout found"). Dropping them makes a restart start the daemon as the logon task does. A value
 * recorded in daemon.json still applies.
 */
export const SHELL_ONLY_ENV = ['CODEX_HOME', 'CODEX_SQLITE_HOME', 'CLAUDE_CONFIG_DIR', 'GROK_HOME', 'GROK_AUTH_PATH'] as const;

function restartEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of SHELL_ONLY_ENV) delete out[k];
  return out;
}

export function createWslDaemon(d: WslDaemonDeps): DaemonController {
  const pidFile = () => path.join(d.dataDir(), 'daemon.pid');
  const optsFile = () => path.join(d.dataDir(), 'daemon.json');
  const readPid = (): number | null => {
    try { const n = parseInt(d.readFile(pidFile()).trim(), 10); return Number.isInteger(n) ? n : null; }
    catch { return null; }
  };
  const alive = (pid: number) => { try { d.kill(pid, 0); return true; } catch { return false; } };
  // The basename we expect to see in a live pid's /proc/<pid>/cmdline. Falls back to the
  // literal 'server.js' when daemon.json can't be read, so identity checks still work even
  // if the install record is missing or corrupt.
  const entryBasename = (): string => {
    try {
      const opts = JSON.parse(d.readFile(optsFile())) as DaemonInstallOptions;
      return path.basename(opts.entry);
    } catch { return 'server.js'; }
  };
  // Guards against SIGTERM-ing a recycled pid: the recorded pid may have exited and been
  // reused by an unrelated process by the time we act on it. If we can't read the cmdline
  // at all (proc gone, or a non-Linux test environment), treat the pid as NOT ours.
  const ownsPid = (pid: number, basename: string): boolean => {
    try {
      const cmdline = d.readFile(`/proc/${pid}/cmdline`);
      return cmdline.includes(basename);
    } catch { return false; }
  };

  const stop = () => {
    const pid = readPid();
    if (!pid || !ownsPid(pid, entryBasename())) return;
    d.kill(pid, 'SIGTERM');
  };

  return {
    install(opts: DaemonInstallOptions) {
      const distro = d.env.WSL_DISTRO_NAME ?? 'Ubuntu';
      // wsl.exe's `--exec` does naive whitespace splitting on the TR string schtasks.exe
      // invokes — it does NOT understand shell quoting, so a quoted `"/usr/bin/node"` is
      // exec'd literally (quotes included) and fails with ENOENT (verified live: Last
      // Result -1). The TR below is therefore built WITHOUT quotes. That means none of its
      // components may contain a space, so refuse up front rather than register a task that
      // will silently fail at next logon.
      for (const [label, value] of [
        ['node path', opts.nodePath],
        ['repo root', opts.repoRoot],
        ['WSL distro name', distro],
      ] as const) {
        if (/\s/.test(value)) {
          throw new Error(
            `dispatch: the ${label} ("${value}") contains a space — paths containing spaces ` +
            `are not supported for the logon task; reinstall dispatch under a space-free path.`,
          );
        }
      }
      d.writeFile(optsFile(), JSON.stringify(opts));
      // The wsl.exe process anchors the distro VM's lifetime AND the daemon's interop context.
      // Absolute node + absolute CLI entry, no PATH dependency: the ONLOGON scheduled task
      // runs on a bare, non-login PATH that doesn't include nvm-installed node, so the
      // `bin/dispatch` sh shim's bare `exec node` would otherwise fail silently at logon.
      const tr = `wsl.exe -d ${distro} --exec ${opts.nodePath} ${opts.repoRoot}/packages/cli/dist/index.js daemon-run`;
      try {
        d.execFileSync('schtasks.exe', ['/Create', '/F', '/SC', 'ONLOGON', '/TN', TASK, '/TR', tr]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `dispatch: failed to register the Windows logon task (${msg}).\n` +
          `Run this manually in an elevated PowerShell:\n` +
          `  schtasks.exe /Create /F /SC ONLOGON /TN Dispatch /TR '${tr}'\n` +
          `In the meantime, 'dispatch run' works in the foreground.`,
        );
      }
      d.execFileSync('schtasks.exe', ['/Run', '/TN', TASK]);
    },
    uninstall() {
      // Deleting a Windows scheduled task does not stop its running process.
      // Signal the verified daemon before removing its identity/config files.
      stop();
      d.execFileSync('schtasks.exe', ['/Delete', '/F', '/TN', TASK]);
      // Best-effort: state files may already be gone, and that's fine.
      try { d.unlink(optsFile()); } catch { /* ignore */ }
      try { d.unlink(pidFile()); } catch { /* ignore */ }
    },
    start() { d.execFileSync('schtasks.exe', ['/Run', '/TN', TASK]); },
    stop,
    restart() {
      const pid = readPid();
      if (pid && ownsPid(pid, entryBasename())) {
        d.kill(pid, 'SIGTERM');
        // Default 300 * 100ms = 30s. Live Tier-3 hardware showed a SIGTERM'd daemon with
        // active PTY sessions can take well over 5s to unwind, so the grace window has to
        // be generous. Tests inject a small `waitIterations` to keep real-time cost down —
        // this loop performs a real Atomics.wait sleep each iteration.
        const waitIterations = d.waitIterations ?? 300;
        const until = Date.now() + waitIterations * 100;
        // Bounded busy-loop rather than a single blocking wait: on the main thread
        // Atomics.wait is fine for a fixed sleep, but polling alive() in between lets
        // us stop as soon as the process actually exits instead of always waiting the
        // full interval.
        for (let i = 0; i < waitIterations && alive(pid) && Date.now() < until; i++) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        }
        // One last alive() sample after the loop gives up its budget: the old daemon may
        // have died in the gap right at the end of the window (observed live — the throw
        // fired correctly, but the daemon then exited moments later, leaving nothing
        // running after a self-update). Only throw for a pid still verifiably alive right
        // now; a late death should proceed to spawn instead of leaving the system dead.
        if (alive(pid)) {
          throw new Error(`previous daemon (pid ${pid}) did not exit within ${waitIterations / 10}s; refusing to spawn a second instance`);
        }
      }
      // If the recorded pid wasn't verifiably ours, we deliberately did not kill it above —
      // it's unsafe to signal a pid we can't identify. We still proceed to spawn the new
      // instance; the persisted install options (env/port) always win via the PORT override.
      const opts = JSON.parse(d.readFile(optsFile())) as DaemonInstallOptions;
      d.spawnDetached(opts.nodePath, [opts.entry], { env: { ...restartEnv(d.env), ...opts.env, PORT: String(opts.port) }, logDir: opts.logDir });
    },
    installedNode() {
      try { return (JSON.parse(d.readFile(optsFile())) as DaemonInstallOptions).nodePath || null; } catch { return null; }
    },
    status() { const pid = readPid(); return pid && alive(pid) ? { loaded: true, pid } : { loaded: false }; },
  };
}
