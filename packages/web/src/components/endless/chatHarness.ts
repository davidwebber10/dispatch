import type { ChatSettings } from '../../api/types';
import { friendlyModelName, modelOptionsFor, type ModelOption, type NamedModel } from '../../lib/modelName';
import type { SlashHarness } from '../../lib/slash';

/**
 * Chat's harness (2026-11-28): Claude (the default) or Codex runs the turns. Each harness keeps its own model and effort,
 * and the settings the daemon sends are those of the harness in use. A daemon from before the setting sends no harness:
 * that is Claude.
 */
export type ChatHarness = 'claude' | 'codex';

export const harnessOf = (s: ChatSettings | null | undefined): ChatHarness => (s?.harness === 'codex' ? 'codex' : 'claude');
/** The harness name the "/" menu and the effort lists use. */
export const slashHarnessOf = (s: ChatSettings | null | undefined): SlashHarness => (harnessOf(s) === 'codex' ? 'codex' : 'claude-code');
/** The harnesses this daemon can run Chat on (Claude only on an older daemon). */
export const harnessesOf = (s: ChatSettings | null | undefined): ChatHarness[] => (s?.harnesses?.length ? s.harnesses : ['claude']);

/** The option value of Codex's own default model (`model: null` on the daemon). */
export const CODEX_DEFAULT_VALUE = 'default';

/** The model the next turn runs, as the card's list names it. */
export const chatActiveModel = (s: ChatSettings): string => s.model ?? (harnessOf(s) === 'codex' ? CODEX_DEFAULT_VALUE : s.defaultModel);

/** The model's name for the header and the menu ("Codex default" when Codex runs its own config's model). */
export function chatModelName(s: ChatSettings | null | undefined): string | undefined {
  if (!s) return undefined;
  if (harnessOf(s) === 'codex') return s.model ? friendlyModelName(s.model) ?? s.model : 'Codex default';
  return friendlyModelName(s.model ?? s.defaultModel);
}

/** The models the card and `/model` offer for the harness in use. `codexModels`: the installed Codex's list, when the daemon sent one. */
export function chatModelOptions(s: ChatSettings | null | undefined, codexModels: NamedModel[] = []): ModelOption[] {
  if (harnessOf(s) === 'codex') {
    return [
      { value: CODEX_DEFAULT_VALUE, label: 'Codex default', hint: 'The model in your Codex config' },
      ...modelOptionsFor('codex', codexModels, s?.model ?? undefined),
    ];
  }
  return modelOptionsFor('claude-code', [], s?.model ?? s?.defaultModel);
}

/** A picked option as the daemon takes it: Codex's default is `null`. */
export const modelChange = (s: ChatSettings, value: string): string | null =>
  harnessOf(s) === 'codex' && value === CODEX_DEFAULT_VALUE ? null : value;

export const HARNESS_LABEL: Record<ChatHarness, string> = { claude: 'Claude', codex: 'Codex' };

/** The harness Chat runs on when nothing else is set (and on a daemon from before the setting). */
export const CHAT_DEFAULT_HARNESS: ChatHarness = 'claude';

/**
 * The harness's name for the Chat header and menu line, or null on the default harness: on another one the line names
 * it too (the account ring and the connectors are the default's). This file is Chat's harness adapter: the views ask
 * it, never a harness name.
 */
export const chatHarnessTag = (s: ChatSettings | null | undefined): string | null => {
  const h = harnessOf(s);
  return h === CHAT_DEFAULT_HARNESS ? null : HARNESS_LABEL[h];
};

/** What changes on Codex, said once on the card (and kept short for a phone). */
export const CODEX_NOTE =
  'Codex has no claude.ai connectors: Gmail, Google Drive and Google Calendar from Claude are not available. ' +
  'Codex uses its own apps and MCP servers. Memory stays on Claude.';

/** The note the card shows under the harness choice for the harness in use, if it has one. */
export const CHAT_HARNESS_NOTE: Partial<Record<ChatHarness, string>> = { codex: CODEX_NOTE };
