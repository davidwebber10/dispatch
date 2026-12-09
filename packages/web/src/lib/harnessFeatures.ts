import { HARNESSES, harnessFeatures, harnessLabel as coreHarnessLabel, type HarnessFeatures } from '../../../core/src/providers/catalog';

/**
 * What a thread's harness can do, read from core's one table (providers/catalog.ts `features`).
 * A view asks these, never `type === 'claude-code'` (AGENTS.md, "Harness-neutral features"):
 * a new harness gets every control it supports by adding its catalog row.
 */
export const featuresOf = (type: string | null | undefined): HarnessFeatures => harnessFeatures(type);

const AGENTS = new Set<string>(HARNESSES.filter((h) => h.provider !== null).map((h) => h.type));

/** An agent harness thread (any CLI Dispatch runs), not the shell, a file or a browser tab. */
export const isAgentType = (type: string | null | undefined): boolean => !!type && AGENTS.has(type);

/** A chat thread: an agent thread on the structured (Pretty) transport, whatever its harness. */
export const isChatThread = (type: string | null | undefined, config: unknown): boolean =>
  isAgentType(type) && (config as { transport?: string } | null | undefined)?.transport === 'structured';

/** The harness runs both CLI and Pretty, so its threads get the CLI ⇄ Pretty switch. */
export const hasModeSwitch = (type: string | null | undefined): boolean =>
  (HARNESSES.find((h) => h.type === type)?.modes.length ?? 0) > 1;

/** The mode a thread of this harness starts on by default (when the row does not say). */
export const defaultsToPretty = (type: string | null | undefined): boolean => {
  const h = HARNESSES.find((x) => x.type === type);
  return !!h && (h.defaultMode ?? h.modes[0]) === 'pretty';
};

/** The harness's own name ("Codex"), for text a person reads: core's catalog `harnessLabel`. An unknown type reads as itself. */
export const harnessLabel = (type: string | null | undefined): string => coreHarnessLabel(String(type ?? ''));
