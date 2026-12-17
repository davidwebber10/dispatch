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
  /** True when the accounts list was read and this account is not in it. A list that cannot be read: false. */
  removed: (type: string, accountId: string) => boolean;
  defaultId: (type: string) => string;
  /** Where a conversation is. Null: the conversation of this harness does not say which account it ran on. */
  holders: (type: string, conversationId: string) => ConversationHolders | null;
}

export interface ConversationHolders {
  /** The accounts whose login folder holds the conversation. */
  holding: string[];
  /** The accounts whose login folder could not be read: they may hold it too. */
  unread: string[];
}

type Config = Record<string, any>;

/** The account saved on a thread, or null. An account that was removed counts as not saved. */
export function savedAccount(type: string, config: Config, directory: AccountDirectory | undefined): string | null {
  const id = typeof config.accountId === 'string' && config.accountId ? config.accountId : null;
  return id && !directory?.removed(type, id) ? id : null;
}

/**
 * The account a thread's conversation is on, or null when nothing says it. `pretty`: the thread runs on its
 * harness's structured manager. The Pretty threads of a harness that share one process (Codex) run on the CLI
 * login, whatever account the row names.
 */
export function knownAccount(type: string, config: Config, conversationId: string | null, pretty: boolean, directory: AccountDirectory | undefined): string | null {
  if (accountProviderOfType(type) === null) return null;
  if (pretty && harnessFeatures(type).sharedPrettyProcess) return 'cli';
  const saved = savedAccount(type, config, directory);
  if (saved) return saved;
  const at = conversationId ? directory?.holders(type, conversationId) : null;
  return at?.holding.length === 1 && !at.unread.length ? at.holding[0] : null;
}

/**
 * Whether a conversation stays on a thread that moves to `target`, for a harness whose conversations live in the
 * folder of one login. `known` is knownAccount's answer. When nothing says the account, the conversation stays
 * unless it is found in another login and not in this one: no conversation is dropped on a guess.
 */
export function conversationStays(type: string, conversationId: string, known: string | null, target: string, directory: AccountDirectory | undefined): boolean {
  if (known) return known === target;
  const at = directory?.holders(type, conversationId);
  return !at?.holding.length || at.holding.includes(target) || at.unread.includes(target);
}
