/**
 * The account providers (spec 2026-12-08, section 5.1): one table for each harness that can run
 * on more than one login. It replaces the one-by-one `claude`/`codex` tests in core and web.
 *
 * Its only import is a type, so the web imports this file too (as `lib/harnesses.ts` imports
 * `catalog.ts`). Wire names: a usage snapshot and a thread use the terminal type (`type` here:
 * `claude-code`, `codex`, `grok`, `antigravity`); an account list uses the provider (`claude`,
 * `codex`, `grok`, `agy`).
 */
import type { AgentType } from './agent-types.js';

export const ACCOUNT_PROVIDERS = ['claude', 'codex', 'grok', 'agy'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];
/** The providers whose added account is a folder under the data dir. */
export type FolderAccountProvider = Exclude<AccountProvider, 'claude'>;

export interface AccountProviderSpec {
  /** The terminal type of its threads; also the `provider` of a usage snapshot. */
  type: AgentType;
  /** 'Claude' | 'Codex' | 'Grok' | 'Antigravity' */
  title: string;
  /** 'Claude Code' | 'Codex' | 'Grok' | 'Antigravity' */
  harnessTitle: string;
  /** The folder under the data dir that holds the added accounts, or null (Claude keeps tokens). */
  folder: string | null;
  /** The environment of a thread on the added account at `dir`. */
  env: (dir: string) => Record<string, string>;
  /** False: a change of account drops the thread's `external_id` (its resume handle). */
  resumeSurvivesSwitch: boolean;
  /** "Add account…" is offered. */
  addable: boolean;
}

/**
 * Whether an Antigravity account's threads keep the owner's macOS keychain (plan 2026-12-08 Task 11):
 * outcome N, true (`Library` is one link); outcome K, false (`Library/Keychains` is not linked, and
 * Settings → Accounts says what a thread on the account cannot read). K until the owner test runs.
 * providers/agy-account-home.ts builds the home from it.
 */
export const AGY_LINK_KEYCHAINS: boolean = false;

/** The folder, inside a Grok account's folder, that is GROK_HOME for its threads (review A2). */
export const GROK_ACCOUNT_HOME = 'grok-home';

export const ACCOUNT_PROVIDER_SPECS: Record<AccountProvider, AccountProviderSpec> = {
  claude: { type: 'claude-code', title: 'Claude', harnessTitle: 'Claude Code', folder: null, env: () => ({}), resumeSurvivesSwitch: true, addable: true },
  // A Codex session lives in its CODEX_HOME, so it cannot resume under another account.
  codex: { type: 'codex', title: 'Codex', harnessTitle: 'Codex', folder: 'codex-accounts', env: (dir) => ({ CODEX_HOME: dir }), resumeSurvivesSwitch: false, addable: true },
  // A Grok account (plan 2026-12-08 Task 9, outcome A of the Grok login test): its folder holds its
  // own `auth.json`, and GROK_AUTH_PATH points the CLI at it. Config, plugins, memory and sessions
  // stay in the one Grok home, so a thread can change account and continue its conversation.
  // GROK_HOME (review A2): the account's own Grok home (`<dir>/grok-home`, providers/grok-home.ts
  // writeGrokAccountHome), a mirror of ~/.grok with no auth.json, so a Grok that ignores GROK_AUTH_PATH
  // fails safe (no login) and never runs on, or signs in over, the first login. A CLI (PTY) thread
  // replaces it with its per-thread home, which also has no auth.json.
  grok: { type: 'grok', title: 'Grok', harnessTitle: 'Grok', folder: 'grok-accounts', env: (dir) => ({ GROK_AUTH_PATH: `${dir}/auth.json`, GROK_HOME: `${dir}/${GROK_ACCOUNT_HOME}` }), resumeSurvivesSwitch: true, addable: true },
  // An Antigravity account (plan 2026-12-08 Task 13): its folder stands in for the home folder
  // (providers/agy-account-home.ts), and HOME points `agy` at it.
  // resumeSurvivesSwitch is the SAFE value until Task 11's C1 (does a conversation continue under
  // another Google login?) has run with the owner: a switch of account drops the resume handle, as a
  // Codex switch does. The account's `.gemini` is its own (empty) folder for now, so its
  // conversations are not where the other login looks for them anyway.
  agy: { type: 'antigravity', title: 'Antigravity', harnessTitle: 'Antigravity', folder: 'agy-accounts', env: (dir) => ({ HOME: dir }), resumeSurvivesSwitch: false, addable: true },
};

export function isAccountProvider(v: unknown): v is AccountProvider {
  return typeof v === 'string' && (ACCOUNT_PROVIDERS as readonly string[]).includes(v);
}

/** The account provider of a terminal type, or null for a type with no accounts (OpenCode, a shell). */
export function accountProviderOfType(type: string): AccountProvider | null {
  for (const p of ACCOUNT_PROVIDERS) if (ACCOUNT_PROVIDER_SPECS[p].type === type) return p;
  return null;
}
