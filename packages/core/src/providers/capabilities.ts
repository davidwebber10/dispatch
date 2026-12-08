import { HARNESSES } from './catalog.js';
import { getProvider, listProviders } from './registry.js';

/**
 * Harnesses that may run as the Overseer COORDINATOR (not just a worker). A small allowlist
 * rather than a derived rule: the requirements (native-tool stripping + a coordinator tool
 * policy + a per-harness memory dir — see coordinator-policy.ts / spawn-model.ts) are met by
 * exactly these two today. Grok and OpenCode are workers only.
 */
// The harnesses whose structured managers actually enforce the coordinator membrane (toolPolicy):
// Claude Code (stream-json can_use_tool) and Codex (app-server handleApproval). Grok/OpenCode (ACP)
// do NOT consume toolPolicy, so a coordinator on them would run ungoverned — spawnTerminal fails
// closed for any coordinator whose harness is not in this set (see service.ts).
export const COORDINATOR_CAPABLE_HARNESSES = new Set(['claude-code', 'codex']);

/** True when a structured transport is enabled (not turned off by its env switch). */
export function structuredEnabled(provider: { structured: { disabledBy?: string } }, env: NodeJS.ProcessEnv = process.env): boolean {
  return !provider.structured.disabledBy || env[provider.structured.disabledBy] !== '0';
}

/**
 * The enabled structured transports that run every thread of their harness in one process (today Codex
 * Pretty: one `codex app-server`). Their threads share one process tree, so a key cannot be bound to one
 * of those threads: the box does not report `thread-keys-v1` while the list is not empty.
 */
export function sharedProcessHarnesses(env: NodeJS.ProcessEnv = process.env): string[] {
  return listProviders().filter((p) => p.structured.sharedProcess && structuredEnabled(p, env)).map((p) => p.name);
}

/** Describe what this daemon can run; UI choices and server validation use this together. */
export function harnessCapabilities() {
  return HARNESSES.map(h => {
    if (h.type === 'shell') return { ...h, capabilities: { resume: false, branch: false, permissions: false, telemetry: { structured: false, pty: false }, coordinator: false } };
    const provider = getProvider(h.type);
    const structured = structuredEnabled(provider);
    const modes = h.modes.filter(mode => mode !== 'pretty' || structured);
    return { ...h, modes, defaultMode: h.defaultMode && modes.includes(h.defaultMode) ? h.defaultMode : modes[0],
      capabilities: {
        resume: h.type === 'claude-code' || h.type === 'codex',
        branch: !!provider.buildBranchCommand,
        permissions: structured,
        telemetry: { structured, pty: provider.telemetry.ptyCapture !== null },
        // Requires structured transport too: with structured off, the PTY path is the only
        // one available, and it has no persona/membrane (see coordinator-policy.ts) — a
        // coordinator there would run ungoverned. Reuse `structured` computed above rather
        // than re-deriving it (a second derivation could silently drift out of sync).
        coordinator: structured && COORDINATOR_CAPABLE_HARNESSES.has(h.type),
      } };
  });
}
