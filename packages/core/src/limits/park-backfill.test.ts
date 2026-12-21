// The guarded boot backfill of the pause rows' account (plan 2026-12-21, 4.2).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import * as parksDb from '../db/usage-limits.js';
import * as appState from '../db/app-state.js';
import { backfillParkAccounts, guessParkAccount, PARK_ACCOUNT_FLAG, type BackfillAccounts } from './park-backfill.js';
import { CHAT_ID } from './service.js';
import type { AccountProvider } from '../providers/account-providers.js';

let db: Database.Database;
let listed: Partial<Record<AccountProvider, string[]>>;
let whole: Partial<Record<AccountProvider, boolean>>;
const accounts: BackfillAccounts = {
  list: (p) => (listed[p] ?? ['cli']).map((id) => ({ id })),
  loadedWhole: (p) => whole[p] ?? true,
};

const thread = (id: string, type: string, config: Record<string, unknown>) => {
  if (!sessionsDb.getById(db, 'proj')) sessionsDb.create(db, { id: 'proj', provider: 'claude-code', name: 'p', workingDir: '/tmp/p' });
  terminalsDb.create(db, { id, sessionId: 'proj', type, label: id, config });
};
const park = (id: string, provider = 'claude-code') => parksDb.upsert(db, {
  terminal_id: id, provider, kind: 'session', resets_at: 1, wake_at: 2, message: 'm', parsed: 1, attempts: 0, state: 'parked', parked_at: 1,
}, 1);
const accountOf = (id: string) => parksDb.get(db, id)!.account_id;

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  listed = { claude: ['cli', 'ultra'], codex: ['cli', 'work'] };
  whole = {};
});
afterEach(() => db.close());

describe('the migration', () => {
  it('adds account_id and moved_at to usage_limit_parks', () => {
    const cols = (db.prepare('PRAGMA table_info(usage_limit_parks)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['account_id', 'moved_at']));
  });
});

describe('backfillParkAccounts', () => {
  it('saved account, removed account, no account, Chat, and the spawn rule', () => {
    thread('pinned', 'claude-code', { accountId: 'ultra' });
    thread('removed', 'claude-code', { accountId: 'gone' });
    thread('unpinned', 'claude-code', {});
    thread('company', 'claude-code', { accountId: 'ultra', modelSource: 'company', model: 'claude-x' });
    thread('codexPretty', 'codex', { accountId: 'work', transport: 'structured' });
    thread('codexCli', 'codex', { accountId: 'work' });
    thread('shell', 'shell', {});
    for (const id of ['pinned', 'removed', 'unpinned', 'company', 'codexCli', 'shell']) park(id);
    park('codexPretty', 'codex');
    park(CHAT_ID);
    backfillParkAccounts(db, accounts, () => 'ultra');
    expect(accountOf('pinned')).toBe('ultra');
    expect(accountOf('removed')).toBeNull(); // two accounts listed: it could have run on either
    expect(accountOf('unpinned')).toBeNull();
    expect(accountOf('company')).toBeNull(); // the relay, not a login, even with an older pin
    expect(accountOf('codexPretty')).toBe('cli'); // the shared app-server runs on the CLI login
    expect(accountOf('codexCli')).toBe('work');
    expect(accountOf('shell')).toBeNull(); // not an account provider
    expect(accountOf(CHAT_ID)).toBe('ultra');
    expect(appState.get(db, PARK_ACCOUNT_FLAG)).toBe('1');
  });

  it('with one listed account, an unpinned thread can only have run on it', () => {
    listed = { claude: ['cli'] };
    thread('a', 'claude-code', {});
    park('a'); park(CHAT_ID);
    backfillParkAccounts(db, accounts, () => null);
    expect(accountOf('a')).toBe('cli');
    expect(accountOf(CHAT_ID)).toBe('cli');
  });

  it('null for every row of a provider whose list did not load whole', () => {
    whole = { claude: false };
    thread('a', 'claude-code', { accountId: 'ultra' });
    thread('b', 'codex', { accountId: 'work' });
    park('a'); park('b', 'codex');
    backfillParkAccounts(db, accounts, () => null);
    expect(accountOf('a')).toBeNull();
    expect(accountOf('b')).toBe('work');
  });

  it('runs once: a second run changes nothing, a genuine null written since included', () => {
    thread('a', 'claude-code', { accountId: 'ultra' });
    park('a');
    backfillParkAccounts(db, accounts, () => null);
    expect(accountOf('a')).toBe('ultra');
    // A company-model thread's pause written by this version, with an older pin in its config.
    thread('b', 'claude-code', { accountId: 'ultra' });
    park('b');
    backfillParkAccounts(db, accounts, () => null);
    expect(accountOf('b')).toBeNull();
  });

  it('guessParkAccount keeps the pin of a listed account and nothing else', () => {
    expect(guessParkAccount('claude-code', { accountId: 'ultra' }, accounts)).toBe('ultra');
    expect(guessParkAccount('grok', {}, accounts)).toBe('cli'); // its list holds the CLI login alone here
  });
});
