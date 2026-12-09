// The "/" command registry for Pretty threads, overseers and Chat. Pure and import-light on
// purpose: the web imports it too (like catalog.ts), so the menu and the daemon's checks cannot drift.
import { HARNESSES, harnessFeatures } from './catalog.js';
import { CODEX_ALL_EFFORTS } from './codex-efforts.js';

export type SlashSurface = 'thread' | 'overseer' | 'chat';
export type SlashHarness = 'claude-code' | 'codex' | 'grok' | 'opencode' | 'antigravity';

export interface SlashCommand {
  name: string;
  description: string;
  takesArgs: boolean;
  /** Set when the command is listed but cannot run here; the menu greys it and shows this. */
  disabledReason?: string;
}

interface Def { name: string; description: string; takesArgs: boolean; surfaces: SlashSurface[] }

const DEFS: Def[] = [
  { name: 'model', description: 'Change the model', takesArgs: true, surfaces: ['thread', 'overseer', 'chat'] },
  { name: 'effort', description: 'Change the effort level', takesArgs: true, surfaces: ['thread', 'overseer', 'chat'] },
  { name: 'compact', description: 'Summarize the conversation to free context', takesArgs: false, surfaces: ['thread', 'overseer'] },
  { name: 'stop', description: 'Stop the current turn', takesArgs: false, surfaces: ['thread', 'overseer', 'chat'] },
  { name: 'cli', description: 'Switch this thread to the CLI', takesArgs: false, surfaces: ['thread'] },
  { name: 'restart', description: 'Restart this thread', takesArgs: false, surfaces: ['thread'] },
];
const KNOWN = new Set(DEFS.map((d) => d.name));

/**
 * The effort levels of each harness that has an effort control (catalog `features.effort`): its adapter's own
 * data. Claude's list is `CLAUDE_EFFORT_LEVELS` (sessions/cc-sessions.ts).
 */
export const EFFORT_LEVELS: Record<'claude-code' | 'codex', readonly string[]> = {
  'claude-code': ['low', 'medium', 'high', 'xhigh', 'max'],
  // Every effort any Codex model takes. Which of them a given model takes is codexEffortsFor (codex-efforts.ts).
  codex: CODEX_ALL_EFFORTS,
};

const LATER = 'Not yet available for this agent';

/** Every effort a harness takes, or null for a harness with no effort control (catalog `features.effort`). */
export function effortLevelsOf(harness: string | null | undefined): readonly string[] | null {
  if (harnessFeatures(harness).effort === 'none') return null;
  return EFFORT_LEVELS[harness as keyof typeof EFFORT_LEVELS] ?? null;
}

/** The commands a composer lists, in menu order. A command the harness cannot run is kept, with a reason. */
export function slashCommandsFor(surface: SlashSurface, harness: SlashHarness): SlashCommand[] {
  // Each command a harness cannot run reads its feature (catalog `features`, `modes`), never its name.
  const f = harnessFeatures(harness);
  const bothModes = (HARNESSES.find((h) => h.type === harness)?.modes.length ?? 0) > 1;
  return DEFS.filter((d) => d.surfaces.includes(surface))
    .filter((d) => !(d.name === 'cli' && !bothModes)) // a Pretty-only harness has no CLI mode to switch to
    .map((d) => {
      const c: SlashCommand = { name: d.name, description: d.description, takesArgs: d.takesArgs };
      // /model works for every harness (the chip switches them all); effort and compact only where the harness has them.
      if (f.effort === 'none' && d.name === 'effort') c.disabledReason = LATER;
      if (!f.compact && d.name === 'compact') c.disabledReason = 'This agent has no compact';
      return c;
    });
}

export interface ParsedSlash { name: string; args: string; known: boolean }

/**
 * A message that starts with `/word`, or null. No leading space: that is the escape that sends a
 * literal `/model` as text (verified: Claude passes ` /effort high` to the model). A path such as
 * `/usr/bin` is not a word (the slash is followed by more path), so it is null too.
 */
export function parseSlash(text: string): ParsedSlash | null {
  const m = /^\/([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  const name = m[1].toLowerCase();
  return { name, args: (m[2] ?? '').trim(), known: KNOWN.has(name) };
}

export interface ModelChoice { value: string; label: string }

/** The models the New Thread modal offers for a harness (no "Default": a live switch needs a concrete model). */
export function catalogModelChoices(harness: SlashHarness): ModelChoice[] {
  const list = HARNESSES.find((h) => h.type === harness)?.models ?? [];
  return list.filter((m): m is { label: string; model: string } => !!m.model).map((m) => ({ value: m.model, label: m.label }));
}

/**
 * The model a typed `/model <arg>` names: an option's label or id (case-insensitive), or an error listing the
 * choices. The options are the chip's own list (web: modelOptionsFor; daemon: the catalog), so the menu, the
 * chip and the daemon cannot disagree about which models exist.
 */
export function resolveModelArg(options: readonly ModelChoice[], arg: string): { model: string } | { error: string } {
  const want = arg.trim().toLowerCase();
  // "GPT-6.1 Sol" is also found as "6.1 sol" (the short label older builds showed).
  const short = (label: string) => label.toLowerCase().replace(/^gpt-/, '');
  const hit = options.find((o) => o.label.toLowerCase() === want || short(o.label) === want || o.value.toLowerCase() === want);
  if (hit) return { model: hit.value };
  const choices = options.map((o) => o.value).join(', ');
  return { error: choices ? `Unknown model "${arg}". Choose one of: ${choices}.` : `Unknown model "${arg}".` };
}

/** `levels`: the efforts to match against when the host knows better than the fixed list (a Codex model's own). */
export function resolveEffortArg(harness: SlashHarness, arg: string, levels?: readonly string[]): { effort: string } | { error: string } {
  const allowed = levels ?? effortLevelsOf(harness);
  if (!allowed) return { error: LATER + '.' };
  const want = arg.trim().toLowerCase();
  if (allowed.includes(want)) return { effort: want };
  return { error: `Unknown effort "${arg}". Choose one of: ${allowed.join(', ')}.` };
}

/**
 * Check an effort for a harness. Returns an error text, or null when it is fine. Claude and Codex only in this phase.
 * `ctx.codexEfforts`: the efforts the thread's model takes (they differ by model); without it, any model's.
 */
export function validateEffort(
  harness: string,
  effort: unknown,
  ctx?: { codexEfforts?: readonly string[]; codexModel?: string },
): string | null {
  const all = effortLevelsOf(harness);
  if (!all) return LATER + '.';
  if (typeof effort !== 'string' || !effort) return 'effort must be a level name.';
  // A per-model harness (catalog `features.effort`): the efforts of the thread's model, when the caller knows them.
  const perModel = harnessFeatures(harness).effort === 'per-model';
  const allowed = perModel && ctx?.codexEfforts ? ctx.codexEfforts : all;
  if (!allowed.includes(effort)) {
    const who = perModel && ctx?.codexModel ? `${ctx.codexModel} does not take that effort. ` : 'Unknown effort level. ';
    return `${who}Choose one of: ${allowed.join(', ')}.`;
  }
  return null;
}
