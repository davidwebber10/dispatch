import os from 'os';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import type { Platform, TailscaleStatus } from './types.js';
import { encodeClaudeProjectDir } from './encode.js';
import { installBrowserShim } from '../auth/shim.js';
import { createDarwinDaemon } from './daemon-darwin.js';
import { isLoopbackAddress, isLoopbackHost } from '../files/reveal.js';
import { TAILSCALE_MAC_APP_BIN, TAILSCALE_STATUS_MAX_BUFFER, tailscaleCliEnv } from './tailscale-env.js';

type TsStatusRunner = (
  bin: string, args: string[], opts: { timeout: number; maxBuffer: number; env: Record<string, string> },
  cb: (err: Error | null, stdout: string) => void,
) => unknown;

const NO_TAILSCALE: TailscaleStatus = { ip: null, hostname: null, online: false };

/**
 * This Mac's Tailscale status (GET /api/state/tailscale). Only `Self` is read, so `--peers=false` keeps the
 * output small on any tailnet; the buffer bound is a second guard. The env makes the app binary a CLI
 * under launchd (platform/tailscale-env.ts).
 */
export function tailscaleStatusWith(run: TsStatusRunner): Promise<TailscaleStatus> {
  return new Promise<TailscaleStatus>((resolve) => {
    run(
      TAILSCALE_MAC_APP_BIN, ['status', '--json', '--peers=false'],
      { timeout: 5000, maxBuffer: TAILSCALE_STATUS_MAX_BUFFER, env: tailscaleCliEnv() },
      (err, stdout) => {
        if (err) return resolve(NO_TAILSCALE);
        try {
          const self = JSON.parse(stdout).Self || {};
          resolve({
            ip: (self.TailscaleIPs || [])[0] || null,
            hostname: self.HostName || null,
            online: self.Online || false,
          });
        } catch {
          resolve(NO_TAILSCALE);
        }
      },
    );
  });
}

type LoginRunner = (cmd: string, args: string[], opts: { encoding: 'utf-8'; timeout: number; stdio: ['ignore', 'pipe', 'ignore']; cwd: string }) => string | Buffer;

/**
 * The PATH a login shell builds, as the shell gives it.
 *
 * The shell runs from the home directory, not the repo: a version manager's cd hook (fnm use-on-cd,
 * nvm) reads the repo's .nvmrc and would put another Node first. The PATH is otherwise left alone, so
 * every thread keeps the tools (`claude`, `codex`, `pnpm`) the person's own shell would give it.
 * The updater pins the daemon's Node itself (update/apply.ts).
 */
export function resolveLoginPathWith(run: LoginRunner, envShell: string | undefined, home: string): string | undefined {
  try {
    const shell = envShell || '/bin/zsh';
    const out = run(
      shell,
      ['-ilc', 'echo -n "__DISPATCH_PATH_START__${PATH}__DISPATCH_PATH_END__"'],
      { encoding: 'utf-8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], cwd: home },
    );
    const m = String(out).match(/__DISPATCH_PATH_START__(.*?)__DISPATCH_PATH_END__/s);
    const p = m?.[1]?.trim();
    return p && p.length > 0 ? p : undefined;
  } catch {
    return undefined;
  }
}

export const darwin: Platform = {
  id: 'darwin',
  defaultShell: () => ({ command: process.env.SHELL || '/bin/zsh', args: [] }),
  resolveLoginPath: () => resolveLoginPathWith(execFileSync, process.env.SHELL, os.homedir()),
  dataDir: () => path.join(os.homedir(), '.dispatch'),
  logDir: () => path.join(os.homedir(), 'Library', 'Logs', 'dispatch'),
  resolveCommand: (name) => {
    try {
      return execFileSync('which', [name], { encoding: 'utf-8' }).trim() || null;
    } catch {
      return null;
    }
  },
  listProcessIds: () => {
    try {
      return execFileSync('ps', ['-eo', 'pid'], { encoding: 'utf-8' })
        .split('\n').map((l) => Number(l.trim())).filter(Number.isInteger);
    } catch {
      return [];
    }
  },
  claudeProjectDir: (workDir) =>
    path.join(os.homedir(), '.claude', 'projects', encodeClaudeProjectDir(workDir, 'darwin')),
  installBrowserShim: (opts) => installBrowserShim(opts),
  daemon: createDarwinDaemon(),
  flavor: 'macos',
  fileManagerName: 'Finder',
  // Argument array, never a shell string: a file named `$(rm -rf ~).png` is just a filename.
  // Absolute binary path, never a PATH lookup: the daemon runs under launchd, whose environment
  // is minimal and need not contain /usr/bin.
  revealInFileManager: (absPaths) =>
    new Promise((resolve, reject) =>
      execFile('/usr/bin/open', ['-R', ...absPaths], { timeout: 3000 }, (err) => (err ? reject(err) : resolve()))),
  isLocalClient: (c) => !c.proxied && isLoopbackAddress(c.remoteAddress) && isLoopbackHost(c.host),
  isHostGatewayPeer: () => false,
  toolPlatformKey: () => (process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'),
  tailscaleStatus: () => tailscaleStatusWith((bin, args, opts, cb) => execFile(bin, args, { ...opts, encoding: 'utf-8' }, (err, stdout) => cb(err, String(stdout ?? '')))),
};
