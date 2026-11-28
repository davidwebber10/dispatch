import { agyCommand } from '../setup/agy-path.js';
import { DEFAULT_TELEMETRY } from './telemetry.js';
import type { SessionProvider } from './types.js';

/**
 * Google Antigravity CLI (`agy`). Dispatch drives it Pretty-ONLY, through its headless stream:
 *
 *   agy --input-format stream-json --output-format stream-json
 *
 * One process takes many user turns, one JSON line each, and writes `init`, `step_update` and
 * `result` lines (structured/agy-translate.ts). Docs: https://antigravity.google/docs/cli/headless/
 *
 * NOT YET RUN AGAINST THE REAL CLI. This was built from the vendor's documents only (2026-11-27,
 * CLI 1.5.18). docs/providers.md lists what must be checked on a signed-in machine.
 *
 * What the headless mode does not have, and what Dispatch does about it:
 *   - No approval request. A tool that needs approval is refused by the CLI. An autonomous thread
 *     therefore runs with `--dangerously-skip-permissions` (added by structured/agy-manager.ts).
 *     A supervised thread runs without the flag, and the thread says so.
 *   - No interrupt message and no model switch message. The manager ends the process and starts a
 *     new one with `--conversation <id>`.
 *   - No system prompt flag and no per-process MCP flag. Both ride a per-thread folder passed with
 *     `--add-dir` (providers/antigravity-home.ts).
 *
 * The model and the conversation id are NOT in these arguments: the manager adds them at each
 * process start, because both can change during one Dispatch session.
 *
 * Sign-in is the CLI's own (Google account in the OS keyring, or an API key set up in the CLI's
 * settings). Dispatch stores no Antigravity credential.
 */
export const antigravityProvider: SessionProvider = {
  name: 'antigravity',
  structured: { protocol: 'agy-json', disabledBy: 'DISPATCH_ANTIGRAVITY_PRETTY' },
  telemetry: { ...DEFAULT_TELEMETRY },
  displayName: 'Antigravity',
  // No status hooks: the manager's own turn boundaries drive status (same as Grok and OpenCode).
  statusStrategy: 'hooks',

  buildStructuredCommand({ antigravityDir }) {
    return {
      command: agyCommand(), // the full path where known: a thread needs no PATH entry
      args: [
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        ...(antigravityDir ? ['--add-dir', antigravityDir] : []),
      ],
    };
  },

  // Unreachable: createTerminal stamps every antigravity row transport:'structured'. Throwing keeps
  // that rule loud. A terminal (PTY) mode is not built.
  buildNewCommand() {
    throw new Error('Antigravity is Pretty-only: no PTY transport');
  },
  buildResumeCommand() {
    throw new Error('Antigravity is Pretty-only: no PTY transport');
  },
  buildRunnerCommand() {
    throw new Error('Antigravity has no headless runner');
  },
};
