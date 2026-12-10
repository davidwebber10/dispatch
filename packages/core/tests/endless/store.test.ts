import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import { EndlessStore, ftsQuery, SNIPPET_OPEN, SNIPPET_CLOSE } from '../../src/endless/store.js';

let db: Database.Database;
let store: EndlessStore;
beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  store = new EndlessStore(db);
});

describe('EndlessStore', () => {
  it('appends dense ids from 0 and reads them back', () => {
    const a = store.append({ kind: 'user', text: 'hello', project: 'p1' });
    const b = store.append({ kind: 'unii', text: 'hi' });
    expect([a.i, b.i]).toEqual([0, 1]);
    expect(store.count()).toBe(2);
    expect(store.get(0)).toMatchObject({ i: 0, kind: 'user', text: 'hello', project: 'p1', ref: null, media: [] });
  });

  it('size is UTF-8 bytes', () => {
    expect(store.append({ kind: 'user', text: 'héllo 😀' }).size).toBe(11);
    expect(store.get(0)!.size).toBe(11);
  });

  it('keeps the media column as a JSON list', () => {
    store.append({ kind: 'user', text: 'see', media: ['/m/a.png', '/m/b.jpg'] });
    expect(store.get(0)!.media).toEqual(['/m/a.png', '/m/b.jpg']);
  });

  it('is append-only: messages and nodes can never be updated or deleted', () => {
    store.append({ kind: 'user', text: 'x' });
    store.appendNode(0, 0, 'user: x');
    expect(() => db.prepare("UPDATE endless_messages SET text = 'y' WHERE i = 0").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM endless_messages WHERE i = 0').run()).toThrow(/append-only/);
    expect(() => db.prepare("UPDATE endless_nodes SET text = 'y'").run()).toThrow(/append-only/);
    expect(() => db.prepare('DELETE FROM endless_nodes').run()).toThrow(/append-only/);
    expect(() => store.appendNode(0, 0, 'again')).toThrow();
  });

  it('pages history backward with a project filter', () => {
    for (let k = 0; k < 10; k++) store.append({ kind: 'user', text: `m${k}`, project: k % 2 ? 'odd' : 'even' });
    const tail = store.page({ limit: 3 });
    expect(tail.messages.map((m) => m.i)).toEqual([7, 8, 9]);
    expect(tail.hasMore).toBe(true);
    expect(store.page({ before: 7, limit: 3 }).messages.map((m) => m.i)).toEqual([4, 5, 6]);
    expect(store.page({ limit: 3, project: 'odd' }).messages.map((m) => m.i)).toEqual([5, 7, 9]);
    expect(store.page({ before: 2, limit: 5 })).toMatchObject({ hasMore: false });
  });

  it('opens a window around a message', () => {
    for (let k = 0; k < 20; k++) store.append({ kind: 'user', text: `m${k}` });
    const w = store.around(10, 6);
    expect(w.messages.map((m) => m.i)).toEqual([8, 9, 10, 11, 12, 13]);
    expect(w.hasMore).toBe(true);
    expect(w.hasMoreAfter).toBe(true);
  });

  it('gives the page after a message, oldest first (the newer rows of a window)', () => {
    for (let k = 0; k < 20; k++) store.append({ kind: 'user', text: `m${k}`, project: k % 2 ? 'odd' : null });
    const first = store.around(10, 6).messages[0].i;
    const p = store.after({ after: first + 5, limit: 3 });
    expect(p.messages.map((m) => m.i)).toEqual([first + 6, first + 7, first + 8]);
    expect(p).toMatchObject({ hasMore: true, hasMoreAfter: true });
    const last = store.page({ limit: 1 }).messages[0].i;
    expect(store.after({ after: last - 2, limit: 5 })).toMatchObject({ hasMoreAfter: false });
    expect(store.after({ after: last - 2, limit: 5 }).messages.map((m) => m.i)).toEqual([last - 1, last]);
    expect(store.after({ after: last, limit: 5 })).toMatchObject({ messages: [], hasMoreAfter: false, hasMore: true });
    const odd = store.after({ after: first, limit: 2, project: 'odd' });
    expect(odd.messages.every((m) => m.project === 'odd')).toBe(true);
    expect(odd.messages.length).toBe(2);
    expect(odd.messages[0].i).toBeGreaterThan(first);
  });

  it('finds the last run of user messages for a retry', () => {
    store.append({ kind: 'unii', text: 'a' });
    store.append({ kind: 'user', text: 'part 1' });
    store.append({ kind: 'user', text: 'part 2' });
    store.append({ kind: 'tool', text: 'Bash {}' });
    expect(store.lastUserRun().map((m) => m.text)).toEqual(['part 1', 'part 2']);
  });

  it('the view round-trips through a restart unchanged', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'endless-store-'));
    const file = path.join(dir, 'd.db');
    const d1 = new Database(file);
    initSchema(d1);
    const s1 = new EndlessStore(d1);
    s1.saveChatView({ lines: [[2, 0], [1, 2], [0, 6]], batching: true });
    s1.saveCompactionView([[2, 0], [1, 3]]);
    d1.close();
    const d2 = new Database(file);
    initSchema(d2);
    const s2 = new EndlessStore(d2);
    expect(s2.loadChatView()).toEqual({ lines: [[2, 0], [1, 2], [0, 6]], batching: true });
    expect(s2.loadCompactionView()).toEqual([[2, 0], [1, 3]]);
    d2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('FTS finds a logged word, filters by project, and marks the snippet', () => {
    store.append({ kind: 'user', text: 'deploy the salsify connector tonight', project: 'p1' });
    store.append({ kind: 'unii', text: 'the connector is deployed', project: 'p2' });
    store.append({ kind: 'user', text: 'unrelated' });
    const hits = store.search('connector');
    expect(hits.map((h) => h.i)).toEqual([1, 0]);
    expect(hits[1].snippet).toContain(`${SNIPPET_OPEN}connector${SNIPPET_CLOSE}`);
    expect(store.search('connector', { project: 'p1' }).map((h) => h.i)).toEqual([0]);
    expect(store.search('   ')).toEqual([]);
    expect(store.search('"quotes" and (parens)')).toEqual([]);
  });

  it('builds safe FTS queries', () => {
    expect(ftsQuery('a "b"')).toBe('"a"* """b"""*');
    expect(ftsQuery('  ')).toBeNull();
  });

  it('lists unbuilt messages and ready merges for boot recovery', () => {
    for (let k = 0; k < 6; k++) store.append({ kind: 'user', text: `m${k}` });
    for (const k of [0, 1, 2, 3, 5]) store.appendNode(0, k, `n${k}`);
    store.appendNode(1, 0, 'n0 n1');
    expect(store.unbuiltMessages()).toEqual([4]);
    expect(store.readyMerges()).toEqual([{ l: 1, i: 1 }]);
  });

  it('counts messages per project and finds the last of a kind', () => {
    store.append({ kind: 'work', text: '[A] report: one', project: 'p1' });
    store.append({ kind: 'work', text: '[B] report: two', project: 'p1' });
    store.append({ kind: 'user', text: 'x', project: 'p2' });
    expect(store.projectCounts()).toEqual({ p1: 2, p2: 1 });
    expect(store.lastOfKind('work', 'p1')!.text).toBe('[B] report: two');
    expect(store.lastOfKind('work', 'p2')).toBeNull();
  });

  it('lastWorkMentioning gives the newest work message of the project that has the needle', () => {
    store.append({ kind: 'work', text: 'Doc: /x/docs/a.md (branch spec/a)', project: 'p1', ref: 't1' });
    store.append({ kind: 'user', text: 'docs/a.md', project: 'p1' });
    store.append({ kind: 'work', text: 'see docs/a.md again', project: 'p1', ref: 't2' });
    store.append({ kind: 'work', text: 'other docs/a.md', project: 'p2', ref: 't3' });
    store.append({ kind: 'work', text: 'nothing', project: 'p1', ref: 't4' });
    expect(store.lastWorkMentioning('p1', 'docs/a.md')).toMatchObject({ i: 2, ref: 't2' });
    expect(store.lastWorkMentioning('p2', 'docs/a.md')).toMatchObject({ i: 3, ref: 't3' });
    expect(store.lastWorkMentioning('p1', 'docs/b.md')).toBeNull();
  });

  it('state keys upsert', () => {
    expect(store.getState('imported')).toBeNull();
    store.setState('imported', '1');
    store.setState('imported', '2');
    expect(store.getState('imported')).toBe('2');
  });

  it('arms, claims once, and lists pending reports', () => {
    store.armReport('t1', 10);
    store.armReport('t2', 5);
    expect(store.pendingReports()).toEqual(['t2', 't1']);
    expect(store.hasPendingReport('t1')).toBe(true);
    expect(store.claimReport('t1')).toBe(true);
    expect(store.claimReport('t1')).toBe(false);
    expect(store.hasPendingReport('t1')).toBe(false);
    expect(store.pendingReports()).toEqual(['t2']);
  });

  it('every arm owes one report: each claim takes one, the last claim deletes the row', () => {
    store.armReport('t1', 10);
    store.armReport('t1', 20); // a second job while the first one runs
    expect(store.owedReports('t1')).toBe(2);
    expect(store.pendingReports()).toEqual(['t1']);
    expect(store.claimReport('t1')).toBe(true);
    expect(store.owedReports('t1')).toBe(1);
    expect(store.hasPendingReport('t1')).toBe(true);
    expect(store.claimReport('t1')).toBe(true);
    expect(store.owedReports('t1')).toBe(0);
    expect(store.hasPendingReport('t1')).toBe(false);
    expect(store.claimReport('t1')).toBe(false);
  });

  it('claimAllReports takes every owed report of a thread at once', () => {
    store.armReport('t1', 10);
    store.armReport('t1', 20);
    expect(store.claimAllReports('t1')).toBe(true);
    expect(store.hasPendingReport('t1')).toBe(false);
    expect(store.claimAllReports('t1')).toBe(false);
  });

  it('an interim (waiting) report sets a flag once; an arm clears it; the row keeps its owed count', () => {
    expect(store.markWaitingReported('t1')).toBe(false); // nothing owed: no flag
    store.armReport('t1', 10);
    expect(store.waitingReported('t1')).toBe(false);
    expect(store.markWaitingReported('t1')).toBe(true);
    expect(store.waitingReported('t1')).toBe(true);
    expect(store.markWaitingReported('t1')).toBe(false); // a second interim is skipped
    expect(store.owedReports('t1')).toBe(1);
    store.armReport('t1', 20); // Chat sent more work: the next question reports again
    expect(store.waitingReported('t1')).toBe(false);
    expect(store.owedReports('t1')).toBe(2);
    expect(store.markWaitingReported('t1')).toBe(true);
    expect(store.claimAllReports('t1')).toBe(true); // the real ending clears it with the row
    expect(store.waitingReported('t1')).toBe(false);
  });

  it('migration 011 adds waiting_reported to a 010-era table and keeps its rows', () => {
    const old = new Database(':memory:');
    initSchema(old);
    old.exec("DROP TABLE endless_pending_reports; CREATE TABLE endless_pending_reports (terminal_id TEXT PRIMARY KEY, armed_at INTEGER NOT NULL, owed INTEGER NOT NULL DEFAULT 1); INSERT INTO endless_pending_reports VALUES ('t9', 5, 2); DELETE FROM schema_migrations WHERE id = '011-endless-report-waiting'");
    initSchema(old);
    expect(old.prepare('SELECT 1 FROM schema_migrations WHERE id = ?').get('011-endless-report-waiting')).toBeTruthy();
    const s = new EndlessStore(old);
    expect(s.owedReports('t9')).toBe(2);
    expect(s.waitingReported('t9')).toBe(false);
  });

  it('pending reports survive a restart', () => {
    store.armReport('t1', 1);
    expect(new EndlessStore(db).pendingReports()).toEqual(['t1']);
  });
});

// 4.22.0 plan, task 7: the clientId of a Chat send rides its first user row.
describe('EndlessStore clientId', () => {
  it('append keeps clientId, and a row with none has no clientId key', () => {
    expect(store.append({ kind: 'user', text: 'x', clientId: 'c-1' }).clientId).toBe('c-1');
    expect(store.get(0)!.clientId).toBe('c-1');
    expect('clientId' in store.append({ kind: 'user', text: 'y' })).toBe(false);
    expect('clientId' in store.get(1)!).toBe(false);
  });

  it('hasClientId finds a row with this id made at or after the time', () => {
    store.append({ kind: 'user', text: 'x', clientId: 'c-1', createdAt: 1_000 });
    expect(store.hasClientId('c-1', 1_000)).toBe(true);
    expect(store.hasClientId('c-1', 1_001)).toBe(false);
    expect(store.hasClientId('c-2', 0)).toBe(false);
  });
});
