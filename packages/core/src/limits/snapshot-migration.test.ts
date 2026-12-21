import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as appState from '../db/app-state.js';
import { AccountsStore } from '../auth/accounts.js';
import { LimitSnapshots, KEY, HISTORY_KEY } from './snapshot.js';
import { migrateLimitSnapshots, MIGRATION_FLAG, BACKUP_SUFFIX } from './snapshot-migration.js';

// Plan 2026-12-21, 4.1: the cleanup runs through the LIVE store (it holds both blobs in memory), then a record,
// then a reload from the same DB. Forgotten accounts stay forgotten; the recorded figure is there.

const NOW = Date.parse('2026-12-21T19:00:00Z');
const W = (p: number) => ({ seven_day: { usedPercent: p, resetsAt: NOW + 86_400_000 }, five_hour: { usedPercent: p, resetsAt: NOW + 3_600_000 } });

let root: string;
let db: Database.Database;
let accounts: AccountsStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-migrate-'));
  db = new Database(':memory:');
  initSchema(db);
  accounts = new AccountsStore(path.join(root, 'data'), path.join(root, 'home'));
  accounts.upsertClaudeConfigDir({ id: 'u1', label: 'Personal Ultra', configDir: path.join(root, 'u1') });
  accounts.addCodex('Work');
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

/** The state of 2026-12-21: Team figures misfiled under u1, an orphan of a removed Claude account, and others. */
function seed(): void {
  const s = new LimitSnapshots(db);
  s.record('claude-code', 'team-login', W(100), NOW - 60_000);
  s.record('claude-code', 'acct:u1', W(100), NOW - 60_000, undefined, false, undefined, 'u1');
  s.record('claude-code', 'token:16c0ff', W(5), NOW - 60_000, undefined, false, undefined, 'd701965d');
  s.record('codex', 'codex-login', W(3), NOW - 60_000);
  s.record('codex', 'codex-gone', W(4), NOW - 60_000, undefined, false, undefined, 'c0ffee00');
  s.record('mystery', 'm', W(6), NOW - 60_000, undefined, false, undefined, 'x1');
}

describe('migrateLimitSnapshots', () => {
  it('backs up, forgets the added Claude accounts and the orphans, and holds across a record and a reload', () => {
    seed();
    const oldSnap = appState.get(db, KEY);
    const oldHistory = appState.get(db, HISTORY_KEY);
    const live = new LimitSnapshots(db);
    const r = migrateLimitSnapshots(live, accounts, db);
    expect(r).toEqual({ ran: true, forgot: ['u1'], orphans: ['claude-code@d701965d', 'codex@c0ffee00'] });
    // A figure recorded after the cleanup, through the same live store.
    live.record('claude-code', 'acct:u1', { seven_day: { usedPercent: 2, resetsAt: NOW + 86_400_000 } }, NOW, 'Ultra', true, undefined, 'u1');
    const reloaded = new LimitSnapshots(db);
    expect(Object.keys(reloaded.get('claude-code', 'acct:u1', 'u1')!.windows)).toEqual(['seven_day']);
    expect(reloaded.history('claude-code', 'acct:u1', 'u1').five_hour).toBeUndefined(); // the misfiled samples are gone
    expect(reloaded.get('claude-code', 'team-login')!.windows.five_hour.usedPercent).toBe(100); // the CLI login keeps its own
    expect(reloaded.get('codex', 'codex-login')).not.toBeNull();
    expect(reloaded.get('mystery', 'm', 'x1')).not.toBeNull(); // not an account provider: kept
    expect(reloaded.keys()).toEqual(expect.not.arrayContaining([{ provider: 'claude-code', accountId: 'd701965d' }, { provider: 'codex', accountId: 'c0ffee00' }]));
    expect(appState.get(db, `${KEY}${BACKUP_SUFFIX}`)).toBe(oldSnap);
    expect(appState.get(db, `${HISTORY_KEY}${BACKUP_SUFFIX}`)).toBe(oldHistory);
    expect(appState.get(db, MIGRATION_FLAG)).toBeTruthy();
  });

  it('runs once: a second run changes nothing, the backup included', () => {
    seed();
    const live = new LimitSnapshots(db);
    migrateLimitSnapshots(live, accounts, db);
    live.record('claude-code', 'acct:u1', { seven_day: { usedPercent: 2, resetsAt: NOW + 86_400_000 } }, NOW, 'Ultra', true, undefined, 'u1');
    const after = { snap: appState.get(db, KEY), bak: appState.get(db, `${KEY}${BACKUP_SUFFIX}`) };
    expect(migrateLimitSnapshots(new LimitSnapshots(db), accounts, db)).toEqual({ ran: false, forgot: [], orphans: [] });
    expect({ snap: appState.get(db, KEY), bak: appState.get(db, `${KEY}${BACKUP_SUFFIX}`) }).toEqual(after);
  });

  it('every step is safe to run twice when the flag was never set (a crash before the end)', () => {
    seed();
    const live = new LimitSnapshots(db);
    migrateLimitSnapshots(live, accounts, db);
    const bak = appState.get(db, `${KEY}${BACKUP_SUFFIX}`);
    db.prepare('DELETE FROM app_state WHERE key = ?').run(MIGRATION_FLAG);
    const again = migrateLimitSnapshots(live, accounts, db);
    expect(again.ran).toBe(true);
    expect(again.orphans).toEqual([]);
    expect(appState.get(db, `${KEY}${BACKUP_SUFFIX}`)).toBe(bak); // the first backup is kept
  });

  it('a Claude list that did not load whole: backup only, nothing forgotten, and no flag, so the next start tries again', () => {
    seed();
    const data = path.join(root, 'partial');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'accounts.json'), JSON.stringify({ claude: [{ id: 'u1', label: 'U', token: '', configDir: '/x' }, { id: 'broken' }], codex: [], defaults: {} }));
    const partial = new AccountsStore(data, path.join(root, 'home'));
    const live = new LimitSnapshots(db);
    expect(migrateLimitSnapshots(live, partial, db)).toEqual({ ran: false, forgot: [], orphans: [] });
    expect(live.get('claude-code', 'acct:u1', 'u1')).not.toBeNull();
    expect(live.get('claude-code', 'token:16c0ff', 'd701965d')).not.toBeNull();
    expect(appState.get(db, `${KEY}${BACKUP_SUFFIX}`)).toBeTruthy();
    expect(appState.get(db, MIGRATION_FLAG)).toBeNull();
  });
});
