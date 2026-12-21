// packages/core/src/limits/snapshot-migration.ts
// The one-time cleanup of the usage snapshots after the misfiled figures of plan 2026-12-21 (section 4.1).
//
// Until 4.27.x a stream figure of a thread with no saved account was filed under TODAY's default account. After
// a change of the default, a process still on the CLI login (a Team seat) filed its figures, every window and
// its history, under an added account (a personal Ultra login with no 5-hour window). This drops the figures of
// each added Claude account once, so the next read of that account refills them from its own login.
//
// It runs through the live LimitSnapshots: that store holds both blobs in memory from its constructor, so a
// rewrite of app_state behind it would be lost at the next `record`. It runs at boot, right after the store is
// built and before any reader, listener or manager event is wired (daemon/wire-limits.ts).
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import { CLI_ACCOUNT_ID } from '../auth/accounts.js';
import { accountProviderOfType, type AccountProvider } from '../providers/account-providers.js';
import { HISTORY_KEY, KEY, type LimitSnapshots } from './snapshot.js';

export const MIGRATION_FLAG = 'usage_limit_multi_account_v1';
/** The old blobs are kept under `<key><suffix>`, written once. No code reads them; a later release can drop them. */
export const BACKUP_SUFFIX = '.bak.multi-account-v1';

/** What the cleanup needs from the account store (AccountsStore). */
export interface MigrationAccounts {
  list(provider: AccountProvider): { id: string }[];
  loadedWhole(provider: AccountProvider): boolean;
}

export interface MigrationResult { ran: boolean; forgot: string[]; orphans: string[] }

/**
 * 1. Back up the two blobs, once.
 * 2. Forget each added Claude account (figures and history: the misfiled samples went into both).
 * 3. Forget the keys of an account that is no longer listed, for an account provider only, and only when that
 *    provider's list loaded whole. Never the bare provider key (the CLI login), never a key of another provider.
 * 4. Set the flag, only when the Claude list loaded whole: a partial list tries again at the next boot.
 * Every step is safe to run twice. Never throws: a failure leaves the flag unset.
 */
export function migrateLimitSnapshots(snapshots: LimitSnapshots, accounts: MigrationAccounts, db: Database.Database): MigrationResult {
  const result: MigrationResult = { ran: false, forgot: [], orphans: [] };
  try {
    if (appState.get(db, MIGRATION_FLAG)) return result;
    for (const key of [KEY, HISTORY_KEY]) {
      const bak = `${key}${BACKUP_SUFFIX}`;
      const v = appState.get(db, key);
      if (v !== null && appState.get(db, bak) === null) appState.set(db, bak, v);
    }
    if (!accounts.loadedWhole('claude')) {
      console.warn('[usage-limit] the Claude accounts list did not load whole: the snapshot cleanup waits for the next start');
      return result;
    }
    result.ran = true;
    for (const a of accounts.list('claude')) {
      if (a.id === CLI_ACCOUNT_ID) continue;
      snapshots.forget('claude-code', a.id);
      result.forgot.push(a.id);
    }
    for (const { provider, accountId } of snapshots.keys()) {
      if (accountId === CLI_ACCOUNT_ID) continue;
      const p = accountProviderOfType(provider);
      if (!p || !accounts.loadedWhole(p)) continue;
      if (accounts.list(p).some((a) => a.id === accountId)) continue;
      snapshots.forget(provider, accountId);
      result.orphans.push(`${provider}@${accountId}`);
    }
    appState.set(db, MIGRATION_FLAG, new Date().toISOString());
    if (result.forgot.length || result.orphans.length) {
      console.log(`[usage-limit] snapshot cleanup: ${result.forgot.length} added Claude account(s) will read again, ${result.orphans.length} removed account(s) dropped`);
    }
  } catch (err) {
    console.warn('[usage-limit] the snapshot cleanup failed; it runs again at the next start:', err);
  }
  return result;
}
