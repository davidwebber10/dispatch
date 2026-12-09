import { HARNESSES } from './catalog.js';
import { getProvider } from './registry.js';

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
// The set is the catalog's `features.coordinator` column (one table, read by the web's seed too).
export const COORDINATOR_CAPABLE_HARNESSES: ReadonlySet<string> = new Set(HARNESSES.filter(h => h.features.coordinator).map(h => h.type));

/** True when a structured transport is enabled (not turned off by its env switch). */
export function structuredEnabled(provider: { structured: { disabledBy?: string } }, env: NodeJS.ProcessEnv = process.env): boolean {
  return !provider.structured.disabledBy || env[provider.structured.disabledBy] !== '0';
}

/**
 * True when a thread of this harness has its key bound to that thread alone (providers: `keyBound`).
 * A shell counts as bound (its key is in its own process). A missing or unknown type, or a provider
 * that throws, does not: a turn that cannot be shown to be bound is never trusted as the person's.
 */
export function keyBoundFor(type: string | undefined): boolean {
  if (type === 'shell') return true;
  if (!type) return false;
  try { return getProvider(type).keyBound !== false; } catch { return false; }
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
        resume: h.features.resume,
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
