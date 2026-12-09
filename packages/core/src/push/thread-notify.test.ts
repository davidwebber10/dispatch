// 4.22.0 plan, task 8: the rules of the `notify` thread tool (design 6.2 rule 3).
import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { cleanNoticeText, createThreadNotifier, NOTIFY_LIMIT, NOTIFY_TEXT_MAX, NOTIFY_WINDOW_MS, type ThreadNotifier } from './thread-notify.js';
import { threadPushTitle } from './notify.js';

let db: Database.Database;
let pushed: { terminalId: string; sessionId: string; title: string; text: string; i?: number }[];
let logged: [string, string][];
let logResult: number | null;
let now: number;
let n: ThreadNotifier;

beforeEach(() => {
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 's1', provider: 'claude-code', name: 'salsify', workingDir: '/tmp/salsify' });
  terminalsDb.create(db, { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix login' });
  terminalsDb.create(db, { id: 't3', sessionId: 's1', type: 'claude-code', label: 'Check docs' });
  pushed = []; logged = []; logResult = 12; now = 1_000_000;
  n = createThreadNotifier({
    db,
    push: { notifyNotice: async (t) => { pushed.push(t); } },
    logNotice: (id, text) => { logged.push([id, text]); return logResult; },
    now: () => now,
  });
});

describe('the notify rules', () => {
  it('the limits', () => {
    expect([NOTIFY_LIMIT, NOTIFY_WINDOW_MS, NOTIFY_TEXT_MAX]).toEqual([6, 3_600_000, 500]);
  });

  it("sends the notice with the daemon's title and logs the Chat row", () => {
    expect(n.notify('t1', '  Build is done  ')).toEqual({ ok: true });
    expect(pushed).toEqual([{ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'Build is done', i: 12 }]);
    expect(logged).toEqual([['t1', 'Build is done']]);
  });

  it('a project with no name gives the bare label as the title', () => {
    sessionsDb.create(db, { id: 's2', provider: 'claude-code', name: '', workingDir: '/tmp/x' });
    terminalsDb.create(db, { id: 't2', sessionId: 's2', type: 'claude-code', label: 'Fix login' });
    expect(n.notify('t2', 'x')).toEqual({ ok: true });
    expect(pushed[0].title).toBe('Fix login');
    expect(threadPushTitle(db, 't2')).toEqual({ title: 'Fix login', label: 'Fix login', sessionId: 's2' });
    expect(threadPushTitle(db, 'nope')).toBeNull();
  });

  it.each([
    ['', null], ['   ', null], ['\n\t', null], ['a'.repeat(501), null], [42, null], [{ text: 'x', title: 'Chat' }, null],
    ['a\r\nb\u0000c\u202e', 'a b c'], ['a'.repeat(500), 'a'.repeat(500)], ['  two  words  ', 'two  words'],
    ['\u2066x\u2069\u200by\ufeff', 'x y'], ['a\u0085b\u009fc\u007fd', 'a b c d'], ['\u{1F600}'.repeat(500), '\u{1F600}'.repeat(500)],
    ['\u{1F600}'.repeat(501), null],
  ])('cleanNoticeText(%j)', (raw, out) => expect(cleanNoticeText(raw)).toBe(out));

  it('the seventh notice inside one hour is refused, and a place is free again after the hour', () => {
    for (let k = 0; k < 6; k++) { expect(n.notify('t1', `n${k}`)).toEqual({ ok: true }); now += 60_000; }
    expect(n.notify('t1', 'seven')).toEqual({ ok: false, status: 429, error: 'rate_limited', message: 'This thread sent 6 notices in the last hour. That is the limit. Try again later.' });
    expect(n.notify('t3', 'another thread')).toEqual({ ok: true });
    now += 3_600_000 - 6 * 60_000 + 1;
    expect(n.notify('t1', 'eight')).toEqual({ ok: true });
    expect(pushed.filter((p) => p.terminalId === 't1')).toHaveLength(7);
    expect(logged.filter(([id]) => id === 't1')).toHaveLength(7);   // a refused notice logs no row
  });

  it('a refused text does not count toward the limit', () => {
    for (let k = 0; k < 10; k++) expect(n.notify('t1', '')).toEqual({ ok: false, status: 400, error: 'bad_text', message: 'text must be 1 to 500 characters.' });
    for (let k = 0; k < 6; k++) expect(n.notify('t1', `n${k}`)).toEqual({ ok: true });
    expect(pushed).toHaveLength(6);
    expect(logged).toHaveLength(6);
  });

  it('the notice is still sent when Chat is not ready', () => {
    logResult = null;
    expect(n.notify('t1', 'x')).toEqual({ ok: true });
    expect('i' in pushed[0]).toBe(false);
  });

  it('an unknown thread answers not_found and sends nothing', () => {
    expect(n.notify('nope', 'x')).toEqual({ ok: false, status: 404, error: 'not_found', message: 'thread not found' });
    expect(pushed).toEqual([]); expect(logged).toEqual([]);
  });

  it('a push that rejects does not throw from notify', async () => {
    const m = createThreadNotifier({ db, push: { notifyNotice: async () => { throw new Error('down'); } }, logNotice: () => 1, now: () => now });
    expect(m.notify('t1', 'x')).toEqual({ ok: true });
    await new Promise((r) => setImmediate(r));
  });
});
