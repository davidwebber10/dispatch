// Unprefixed 'child_process', matching the rest of core — the `node:`-prefixed specifier
// resolves to a type here that is missing the EventEmitter surface (`.on`).
import { spawn, type ChildProcess } from 'child_process';
import { PROVIDER_NAMES, detectProvider, type ProviderName, type ProviderStatus } from './detect.js';
import { installAgy, type InstallStep } from './agy-install.js';

/**
 * The install command for each agent CLI, taken from that vendor's own documented
 * one-liner. These are CONSTANTS, looked up by a name that is checked against
 * PROVIDER_NAMES first — nothing a caller sends is ever interpolated into a shell string.
 */
export const INSTALL_COMMANDS: Record<ProviderName, string> = {
  // System Node installations (the usual Ubuntu/WSL setup) have a root-owned
  // global prefix. Install into the same user-owned bin directory that every
  // agent's spawn environment already includes, without sudo or npm config edits.
  claude: 'npm install -g --prefix "$HOME/.dispatch/tools" @anthropic-ai/claude-code',
  codex: 'npm install -g --prefix "$HOME/.dispatch/tools" @openai/codex',
  grok: 'curl -fsSL https://x.ai/cli/install.sh | bash',
  opencode: 'npm install -g --prefix "$HOME/.dispatch/tools" opencode-ai',
  // The vendor's one-liner, for a person at a terminal. Dispatch does NOT run it: see setup/agy-install.ts.
  agy: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
};

/**
 * How each CLI is signed in afterwards. Installing never authenticates.
 *
 * These are the PLAIN login commands, not the interactive TUIs. That distinction is the
 * whole point: bare `claude` and bare `grok` open a full-screen UI that renders the sign-in
 * link as an unclickable region and never prints it — a dead end on a phone. `claude auth
 * login`, `codex login` and `grok login` each print the URL outright, which is what lets
 * Dispatch relay it (verified against all three under a real PTY).
 */
export const LOGIN_COMMANDS: Record<ProviderName, string> = {
  claude: 'claude auth login',
  codex: 'codex login',
  grok: 'grok login',
  opencode: 'opencode auth login',
  // No login subcommand: the first interactive run signs in.
  agy: 'agy',
};

/** The same commands as argv, for spawning one directly rather than through a shell. */
export const LOGIN_ARGV: Record<ProviderName, { command: string; args: string[] }> = {
  claude: { command: 'claude', args: ['auth', 'login'] },
  codex: { command: 'codex', args: ['login'] },
  grok: { command: 'grok', args: ['login'] },
  opencode: { command: 'opencode', args: ['auth', 'login'] },
  agy: { command: 'agy', args: [] },
};

/** Grok downloads a ~130MB binary; a cold npm global install is slower than it looks. */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;
/** Only the tail of the log comes back — enough to diagnose, small enough to ship. */
const MAX_OUTPUT_CHARS = 4000;

export interface InstallResult {
  ok: boolean;
  /** Tail of the combined stdout/stderr, for showing the user what happened. */
  output: string;
  /** Freshly re-detected status, so the caller never has to guess whether it worked. */
  status: ProviderStatus;
  /** The command to sign in, which the install itself does not do. */
  loginCommand: string;
}

export type ShellRunner = (command: string) => Promise<{ ok: boolean; output: string }>;

export function isProviderName(name: string): name is ProviderName {
  return (PROVIDER_NAMES as readonly string[]).includes(name);
}

function tail(s: string): string {
  return s.length <= MAX_OUTPUT_CHARS ? s : `…\n${s.slice(-MAX_OUTPUT_CHARS)}`;
}

/**
 * Default runner: a LOGIN shell, because these one-liners assume the user's own
 * environment. `npm` usually lives behind nvm, which only exists once the profile has
 * been sourced — the daemon's own inherited PATH is not enough.
 */
const defaultRun: ShellRunner = (command) =>
  new Promise((resolve) => {
    const child: ChildProcess = spawn('bash', ['-lc', command], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const collect = (b: Buffer) => { out += b.toString(); };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      out += '\n[dispatch] install timed out after 10 minutes.';
    }, INSTALL_TIMEOUT_MS);

    child.on('error', (err: Error) => {
      clearTimeout(timer);
      resolve({ ok: false, output: `${out}\n${String(err)}` });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, output: out });
    });
  });

/** What an install is doing now, so a screen can show it (and show it again after a reload). */
export interface InstallProgress {
  state: 'idle' | 'installing' | 'installed' | 'failed';
  step: string | null;
  percent: number | null;
  version: string | null;
  error: string | null;
}

const IDLE: InstallProgress = { state: 'idle', step: null, percent: null, version: null, error: null };
const progress = new Map<ProviderName, InstallProgress>();
const running = new Map<ProviderName, Promise<InstallResult>>();

export function installProgress(name: ProviderName): InstallProgress {
  return progress.get(name) ?? IDLE;
}

/** Test seam. */
export function _resetInstallProgress(): void {
  progress.clear();
  running.clear();
}

/** An install that Dispatch does itself, in place of a shell command. */
export type NativeInstaller = (onStep: (s: InstallStep) => void) => Promise<{ ok: boolean; output: string }>;
const NATIVE: Partial<Record<ProviderName, NativeInstaller>> = { agy: (onStep) => installAgy(onStep) };

/**
 * Install one agent CLI, then re-detect it. A second call while one runs joins it.
 *
 * `ok` reflects what is ON DISK afterwards, not merely the installer's exit code: an
 * installer can exit 0 having put the binary somewhere the daemon cannot see, and the
 * honest answer there is "not installed". The re-detection is the source of truth.
 */
export function installProvider(name: ProviderName, run: ShellRunner = defaultRun, native: NativeInstaller | undefined = NATIVE[name]): Promise<InstallResult> {
  const already = running.get(name);
  if (already) return already;
  const set = (patch: Partial<InstallProgress>) => progress.set(name, { ...installProgress(name), ...patch });
  progress.set(name, { ...IDLE, state: 'installing', step: 'Starting' });
  const job = (async (): Promise<InstallResult> => {
    const { ok: exitedClean, output } = native
      ? await native((s) => set({ step: s.step, percent: s.percent }))
      : (set({ step: 'Running the installer' }), await run(INSTALL_COMMANDS[name]));
    // fresh: this just changed what is on disk, so a cached signed-in verdict from before
    // the install would be reporting a world that no longer exists.
    set({ step: 'Checking the install', percent: null });
    const status = await detectProvider(name, { fresh: true });
    const ok = exitedClean && status.installed;
    set(ok
      ? { state: 'installed', step: null, version: status.version ?? null }
      : { state: 'failed', step: null, error: tail(output) || 'The installer finished, but the program was not found.' });
    return { ok, output: tail(output), status, loginCommand: LOGIN_COMMANDS[name] };
  })().catch((err: unknown) => {
    set({ state: 'failed', step: null, percent: null, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }).finally(() => running.delete(name));
  running.set(name, job);
  return job;
}
