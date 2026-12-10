import type { ChatSettings } from '../../api/types';

/**
 * Chat's fast mode (owner, 2026-11-28): one switch in Settings > Chat, Off by default, for both harnesses. Claude
 * replies come about 2.5x faster for about 2x the cost, billed to extra usage credits; Codex asks for its fast tier,
 * which uses the plan's limits faster at no extra charge. Only Chat replies use it: threads, workers and the memory
 * compactions keep normal speed (the daemon decides, core/src/endless/claude-args.ts).
 */
export const FAST_CLAUDE_WARNING =
  'Claude: about 2x the cost per reply. Fast replies bill to extra usage credits, which cost real money even on a subscription plan.';
export const FAST_CODEX_WARNING = 'Codex: uses your plan usage faster (about 2.5x). No extra charge.';
/** Each harness's fast-mode warning, keyed like Chat's harness (endless/chatHarness.ts). */
export const FAST_WARNING = { claude: FAST_CLAUDE_WARNING, codex: FAST_CODEX_WARNING } as const;

/** The warnings in reading order: the harness in use first, then the rest. */
export const fastWarnings = (harness: keyof typeof FAST_WARNING): string[] =>
  [FAST_WARNING[harness], ...Object.entries(FAST_WARNING).filter(([h]) => h !== harness).map(([, w]) => w)];

export const FAST_SCOPE = 'Only Chat replies are affected. Threads, workers and memory compactions keep normal speed.';
export const FAST_OLD_DAEMON = 'Update Dispatch to use fast mode.';

/** The daemon knows the setting (a daemon from before it sends no `fastAvailable`). */
export const fastKnown = (s: ChatSettings | null | undefined): boolean => typeof s?.fastAvailable === 'boolean';

/** The next Chat reply runs fast: the switch is on and the model in use has fast mode. */
export const fastOn = (s: ChatSettings | null | undefined): boolean => !!s?.fast && s.fastAvailable === true;
