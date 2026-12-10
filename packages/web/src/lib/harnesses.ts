import type { HarnessSettingsResponse, ProviderName, TerminalType } from '../api/types';
import { HARNESSES, type Harness } from '../../../core/src/providers/catalog';
export { HARNESSES, defaultModeFor, harnessLabel } from '../../../core/src/providers/catalog';
export type { Harness } from '../../../core/src/providers/catalog';

type DaemonLists = Pick<HarnessSettingsResponse, 'opencodeModels' | 'codexModels' | 'codexDefaultModel' | 'cliModels' | 'cliDefaultModels'>;

/** True when a harness's model list is served by the daemon (`features.models`: `'curated'` or `'cli'`). */
export function usesDaemonModels(type: string | null | undefined): boolean {
  const source = HARNESSES.find((h) => h.type === type)?.features.models;
  return source === 'curated' || source === 'cli';
}

/**
 * The daemon-sent model list for a harness (`features.models`: `'curated'` or `'cli'`). Empty when
 * the harness ships its list in `HARNESSES`, or when the daemon did not send one yet.
 */
export function daemonModelsFor(type: string | null | undefined, hs: Partial<DaemonLists> | null | undefined): { label: string; model: string }[] {
  const h = HARNESSES.find((x) => x.type === type);
  if (!h || !hs) return [];
  if (h.features.models === 'curated') return hs.opencodeModels ?? [];
  if (h.features.models === 'cli') {
    const live = hs.cliModels?.[h.type];
    if (live) return live;
    // Older daemons sent only `codexModels` (before `cliModels` carried every CLI-listed harness).
    return h.type === 'codex' ? (hs.codexModels ?? []) : [];
  }
  return [];
}

/** The daemon-reported default model for a CLI-listed harness, or null when none is named. */
export function daemonDefaultModelFor(h: Harness, hs: Partial<DaemonLists> | null | undefined): { model: string; label: string } | null {
  if (h.features.models !== 'cli' || !hs) return null;
  if (hs.cliDefaultModels && h.type in hs.cliDefaultModels) return hs.cliDefaultModels[h.type] ?? null;
  return h.type === 'codex' ? (hs.codexDefaultModel ?? null) : null;
}

/**
 * The models a menu offers for a harness. OpenCode's list is a daemon setting; CLI-listed harnesses
 * (`features.models === 'cli'`: Codex, Antigravity) use what the installed CLI offers, with "Default"
 * naming the configured model when there is one, falling back to HARNESSES when the daemon sent no
 * list (an older daemon, offline, or not yet loaded). The rest ship in HARNESSES.
 */
export function harnessModels(h: Harness, hs: Partial<DaemonLists> | null | undefined): { label: string; model: string | null }[] {
  // The harness's `features.models` says where its list comes from, never its name.
  if (h.features.models === 'curated') return hs?.opencodeModels ?? [];
  if (h.features.models !== 'cli') return h.models;
  const def = daemonDefaultModelFor(h, hs)?.label;
  const live = daemonModelsFor(h.type, hs);
  const named = live.length ? live : h.models.filter((m) => m.model !== null);
  return [{ label: def ? `Default (${def})` : 'Default', model: null }, ...named];
}

/** Wire types for the agent CLIs — everything except the plain shell. */
export const AGENT_TYPES: TerminalType[] = HARNESSES.filter((h) => h.provider !== null).map((h) => h.type);

/** Everything the THREADS list owns: the agents, plus the plain shell. */
export const THREAD_TYPES: TerminalType[] = HARNESSES.map((h) => h.type);

/** The install command per CLI, shown beside the Install button. Mirrors core's INSTALL_COMMANDS. */
export const INSTALL_COMMAND: Record<ProviderName, string> = {
  claude: 'npm install -g --prefix "$HOME/.dispatch/tools" @anthropic-ai/claude-code',
  codex: 'npm install -g --prefix "$HOME/.dispatch/tools" @openai/codex',
  grok: 'curl -fsSL https://x.ai/cli/install.sh | bash',
  opencode: 'npm install -g --prefix "$HOME/.dispatch/tools" opencode-ai',
  agy: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
};

/** CLIs that sign in inside the app, with a link and a code: no terminal. */
export const IN_APP_SIGN_IN: readonly ProviderName[] = ['agy'];

/** What Install runs, where that is not a shell command (core setup/agy-install.ts). */
export const INSTALL_NOTE: Partial<Record<ProviderName, string>> = {
  agy: 'Downloads Antigravity from Google, checks the file and Google\u2019s signature, and puts it in ~/.dispatch/tools/bin.',
};

/**
 * The PLAIN login command per CLI. Mirrors core's LOGIN_COMMANDS.
 *
 * Not the bare TUI: `claude` and `grok` on their own open a full-screen UI that renders the
 * sign-in link as an unclickable region and never prints it — a dead end on a phone.
 */
export const LOGIN_COMMAND: Record<ProviderName, string> = {
  claude: 'claude auth login',
  codex: 'codex login',
  grok: 'grok login',
  opencode: 'opencode auth login',
  agy: 'agy',
};
