// The "/" command registry is shared with the daemon (core/src/providers/slash-commands.ts), so the
// menu and the daemon's checks cannot drift apart. Same pattern as lib/harnesses.ts.
export {
  parseSlash, slashCommandsFor, resolveModelArg, resolveEffortArg, catalogModelChoices, EFFORT_LEVELS,
} from '../../../core/src/providers/slash-commands';
export type { SlashCommand, SlashSurface, SlashHarness, ParsedSlash, ModelChoice } from '../../../core/src/providers/slash-commands';
export { effortLevelsOf } from '../../../core/src/providers/slash-commands';
export { codexEffortsFor, codexDefaultEffortFor, CODEX_COMMON_EFFORTS, CODEX_ALL_EFFORTS } from '../../../core/src/providers/codex-efforts';
