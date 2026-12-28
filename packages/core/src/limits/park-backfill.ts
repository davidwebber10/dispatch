// packages/core/src/limits/park-backfill.ts
// Once (plan 2026-12-21, 4.2): give the pause rows written before the `account_id` column the account their
// thread ran on, as well as it can be told. `migrate()` cannot see the accounts list or Chat's setting, so this
// runs at boot in wireLimits, after the accounts load and before `usageLimits.restore()` and the first summary.
//
// Guarded by an app_state flag: a second run would overwrite a genuine null (a company-model thread's pause,
// written by this version) with the thread's pin.
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import * as terminalsDb from '../db/terminals.js';
import { accountProviderOfType, type AccountProvider } from '../providers/account-providers.js';
import { harnessFeatures } from '../providers/catalog.js';
import { isCompanyClaudeThread } from '../os/company-model.js';
import { CHAT_ID } from './service.js';

export const PARK_ACCOUNT_FLAG = 'usage_limit_parks_account_v1';

export interface BackfillAccounts {
  list(provider: AccountProvider): { id: string }[];
  /** The whole list of the provider is known. A partial list cannot prove an account is still listed. */
  loadedWhole(provider: AccountProvider): boolean;
}

/**
 * The account a paused row's thread most likely ran on, by the rule the spawn applies (thread-spawner.ts spawnLogin):
 *   - a provider whose list did not load whole: null (unknown);
 *   - a company-model thread: null, even with an older pin (it runs on the relay);
 *   - a Pretty thread of a harness whose Pretty threads share one process: the CLI login;
 *   - the saved pin, when that account is still listed;
 *   - with one listed account of the provider, that one (nothing else could have run it);
 *   - else null (unknown). No running process is asked: at boot none runs.
 * The guess is wrong for a thread whose account was switched after it paused. Rows live a few hours.
 */
export function guessParkAccount(
  type: string,
  config: Record<string, unknown>,
  accounts: BackfillAccounts,
): string | null {
  const provider = accountProviderOfType(type);
  if (provider === null || !accounts.loadedWhole(provider)) return null;
  if (isCompanyClaudeThread(type, config)) return null;
  if (config.transport === 'structured' && harnessFeatures(type).sharedPrettyProcess) return 'cli';
  const listed = accounts.list(provider).map((a) => a.id);
  const pin = typeof config.accountId === 'string' && config.accountId ? config.accountId : null;
  if (pin && listed.includes(pin)) return pin;
  return listed.length === 1 ? listed[0] : null;
}

/** Fill `account_id` of the rows that have none, once. `chatAccount`: Chat's saved account setting, or null when it follows the default. */
export function backfillParkAccounts(db: Database.Database, accounts: BackfillAccounts, chatAccount: () => string | null): void {
  if (appState.get(db, PARK_ACCOUNT_FLAG)) return;
  const rows = db.prepare('SELECT terminal_id, provider FROM usage_limit_parks WHERE account_id IS NULL').all() as { terminal_id: string; provider: string }[];
  const set = db.prepare('UPDATE usage_limit_parks SET account_id = ? WHERE terminal_id = ? AND account_id IS NULL');
  db.transaction(() => {
    for (const r of rows) {
      let config: Record<string, unknown> = {};
      let type = r.provider;
      if (r.terminal_id === CHAT_ID) {
        // Chat runs on Claude, on its own setting: the pin, else the default (not known here: one listed account only).
        const pin = (() => { try { return chatAccount(); } catch { return null; } })();
        if (pin) config = { accountId: pin };
      } else {
        const t = terminalsDb.getById(db, r.terminal_id);
        if (!t) continue;
        type = t.type;
        try { config = JSON.parse(t.config || '{}') ?? {}; } catch { config = {}; }
      }
      const id = guessParkAccount(type, config, accounts);
      if (id !== null) set.run(id, r.terminal_id);
    }
    appState.set(db, PARK_ACCOUNT_FLAG, '1');
  })();
}
