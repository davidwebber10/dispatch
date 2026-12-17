/**
 * Which account a thread belongs to. `config.accountId` says it: a thread saves the account it starts on, so a
 * later change of the default account cannot move it. A thread made before that has no saved account; then only
 * a fact may answer (its Codex conversation is in the folder of one login), never a guess.
 */
import { accountProviderOfType } from '../providers/account-providers.js';
import { harnessFeatures } from '../providers/catalog.js';

/** The accounts a thread type can run on. The daemon gets it from `AccountsStore.directory()`. */
export interface AccountDirectory {
  has: (type: string, accountId: string) => boolean;
  defaultId: (type: string) => string;
  /**
   * The accounts whose login folder holds a conversation. Null: the conversation of this harness does not
   * say which account it ran on.
   */
  holders: (type: string, conversationId: string) => string[] | null;
}

type Config = Record<string, any>;

/** The account saved on a thread, or null. */
export function savedAccount(config: Config): string | null {
  return typeof config.accountId === 'string' && config.accountId ? config.accountId : null;
}

/**
 * The account a thread's conversation is on, or null when nothing says it. `pretty`: the thread runs on its
 * harness's structured manager. The Pretty threads of a harness that share one process (Codex) run on the CLI
 * login, whatever account the row names.
 */
export function knownAccount(type: string, config: Config, conversationId: string | null, pretty: boolean, directory: AccountDirectory | undefined): string | null {
  if (accountProviderOfType(type) === null) return null;
  if (pretty && harnessFeatures(type).sharedPrettyProcess) return 'cli';
  const saved = savedAccount(config);
  if (saved) return saved;
  const holders = conversationId ? directory?.holders(type, conversationId) : null;
  return holders?.length === 1 ? holders[0] : null;
}
