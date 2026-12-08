import { codexRunnerFrame } from '../analytics/normalize.js';
import { normalizeCodex } from '../status/events.js';
import { DEFAULT_TELEMETRY } from './telemetry.js';
import type { SessionProvider, SecretsMcpInjection, StatusHooksInjection } from './types.js';

// Run Codex fully autonomously: skip every approval prompt AND drop the sandbox. This is the
// Codex analogue of Claude's `--dangerously-skip-permissions`, and Dispatch applies it to every
// Codex launch (new, resume, and the exec runner) the same way Claude always skips permissions —
// a Dispatch thread is an autonomous agent, not an interactive session that should stop to ask.
// It is a global flag (shown at the root of `codex --help`), so it precedes any subcommand.
const FULL_PERMISSIONS = '--dangerously-bypass-approvals-and-sandbox';

// Keep terminal threads inline with scrollback; the fullscreen alternate screen is
// awkward to navigate in Dispatch's mobile terminal. Apply to new and resumed TUIs.
const INLINE_TUI = '--no-alt-screen';

// Codex `-c` overrides are global options and must precede the subcommand.
// Returns [] when Doppler isn't connected.
function mcpArgs(secretsMcp?: SecretsMcpInjection): string[] {
  return secretsMcp?.codexArgs ?? [];
}

// `-c notify=[...]` registers a program Codex runs on `agent-turn-complete`.
// Like mcpArgs, these are global `-c` overrides and must precede the subcommand.
function hookArgs(statusHooks?: StatusHooksInjection): string[] {
  return statusHooks?.codexNotifyArgs ?? [];
}

// Pins the model for a codex thread. `--model <slug>` (e.g. 'gpt-5.6-sol') is a
// global option → like the -c overrides it must precede any subcommand (`resume`).
// Omitted → codex uses its configured default model.
function modelArgs(model?: string): string[] {
  return model ? ['--model', model] : [];
}

// Pins the reasoning effort for a codex thread, so a CLI launch keeps what the owner picked in Pretty.
// `-c` is a global override and must precede `resume`. The value is a TOML string.
function effortArgs(effort?: string): string[] {
  return effort && /^[a-z]+$/.test(effort) ? ['-c', `model_reasoning_effort="${effort}"`] : [];
}

/** Seconds an unsubscribed, idle thread stays loaded in the shared `codex app-server` (see buildStructuredCommand). */
export const CODEX_THREAD_UNLOAD_DELAY_SECS = 10;

export const codexProvider: SessionProvider = {
  name: 'codex',
  structured: { protocol: 'codex-rpc', disabledBy: 'DISPATCH_CODEX_PRETTY' },
  // Not bound to one thread: Pretty runs every Codex thread in ONE app-server process, so all of them
  // are one process tree and each one's key counts from the others' processes; the CLI view reads its
  // key from a file the agent user owns, which every workload can read. A Codex `user` turn is
  // `user-unbound` (sessions/turn-source.ts).
  keyBound: false,
  telemetry: { ...DEFAULT_TELEMETRY, runnerFrame: codexRunnerFrame, hookNames: ['codex'], normalizeHook: normalizeCodex, ptyCapture: 'codex-transcript' },
  displayName: 'Codex',
  statusStrategy: 'pty-timing',
  buildNewCommand({ prompt, secretsMcp, statusHooks, model, effort }) {
    // Without FULL_PERMISSIONS an interactive Codex thread launches with Codex's default
    // approval policy + sandbox and stalls waiting for approvals — the bug this fixes.
    const args: string[] = [FULL_PERMISSIONS, INLINE_TUI, ...mcpArgs(secretsMcp), ...hookArgs(statusHooks), ...modelArgs(model), ...effortArgs(effort)];
    if (prompt) args.push(prompt);
    return { command: 'codex', args };
  },

  buildResumeCommand({ externalSessionId, secretsMcp, statusHooks, model, effort }) {
    // A resumed thread must run as autonomously as a fresh one — same FULL_PERMISSIONS flag,
    // preceding the `resume` subcommand.
    return { command: 'codex', args: [FULL_PERMISSIONS, INLINE_TUI, ...mcpArgs(secretsMcp), ...hookArgs(statusHooks), ...modelArgs(model), ...effortArgs(effort), 'resume', externalSessionId] };
  },

  // Branch = `codex fork <id>`: a new session seeded with the source's history, the
  // original rollout untouched. Same permission/TUI flags as resume, ahead of the subcommand.
  buildBranchCommand({ sourceSessionId, secretsMcp, statusHooks }) {
    return { command: 'codex', args: [FULL_PERMISSIONS, INLINE_TUI, ...mcpArgs(secretsMcp), ...hookArgs(statusHooks), 'fork', sourceSessionId] };
  },

  buildStatusHooks({ serverUrl, terminalId, codexHelperPath }) {
    // Codex `notify` runs a program on turn completion, appending the event JSON
    // as the final argv arg. The helper forwards it to the events route, which
    // marks the thread idle and captures the thread-id on the first turn.
    const url = `${serverUrl}/api/events/codex/${terminalId}`;
    const notify = JSON.stringify(['node', codexHelperPath, url]);
    return { codexArgs: ['-c', `notify=${notify}`] };
  },

  buildStructuredCommand() {
    // Codex "Pretty" speaks the app-server v2 JSON-RPC protocol over stdio (base `codex
    // app-server`, NO subcommand — the spike-verified stdio channel). Unlike Claude, whose
    // model/resume ride in argv, Codex pins its model + resumes out-of-band via JSON-RPC
    // (thread/start model, thread/resume) — so `resumeSessionId`/`model` are NOT appended here;
    // CodexStructuredSessionManager applies them (via StructuredSpawnOpts.resumeId/model).
    //
    // IDENTITY-FREE on purpose (M3): every Codex Pretty thread shares this ONE process, whose
    // argv belongs to whichever thread spawned it first. So no MCP `-c` args (they carry the
    // per-thread dispatch identity) and no developer_instructions: both ride each thread's own
    // thread/start `config` / `developerInstructions` (SecretsMcpInjection.codexThreadConfig).
    //
    // The ONE exception is `thread_unload_delay_secs`: a global app-server setting, not thread
    // identity. CodexStructuredSessionManager releases a killed thread with `thread/unsubscribe`,
    // but codex-cli 0.163.0 only unloads it (and stops its ~8-process MCP set) once it has been
    // unsubscribed AND idle for this long; the default is far too long (>12 s measured, ~30 min
    // by the app-server's own default), so every ended thread would leak its tool set meanwhile.
    return { command: 'codex', args: ['app-server', '-c', `thread_unload_delay_secs=${CODEX_THREAD_UNLOAD_DELAY_SECS}`] };
  },

  buildRunnerCommand({ prompt, secretsMcp }) {
    // `codex exec` runs non-interactively and EXITS when the task is complete
    // (the process-exit is our run-completion fallback).
    //   --json              emit newline-delimited JSON events (thread/turn/item +
    //                       a final turn.completed with token usage) that the
    //                       RunStreamParser turns into live steps + telemetry.
    //   --dangerously-bypass-approvals-and-sandbox
    //                       run fully autonomously with no approval prompts,
    //                       mirroring Claude's --dangerously-skip-permissions.
    //   --skip-git-repo-check
    //                       allow running in working dirs that aren't git repos.
    // -c overrides (Doppler MCP) precede the `exec` subcommand. Prompt is positional.
    return {
      command: 'codex',
      args: [...mcpArgs(secretsMcp), 'exec', '--json', FULL_PERMISSIONS, '--skip-git-repo-check', prompt],
    };
  },
};
