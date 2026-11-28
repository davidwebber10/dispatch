// Chat's sign-in pill (owner, 2026-11-28: "when Chat gets logged out why can't it just show me a login pill
// and I click to log back in?"). The daemon records which accounts are signed out for Chat (its own turn,
// or a thread that Chat started) when the failure happens, and clears it when the account signs in or a
// turn works again. No timer, no scan.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SignedOutRecord, wireChatThreadSignedOut, type SignedOutEntry } from '../../src/endless/signed-out.js';

const frame = (accountId: string, provider = 'claude') => ({ type: 'system', subtype: 'auth_required', provider, accountId, reason: 'The login expired', detail: 'Failed to authenticate', at: 1 });

describe('SignedOutRecord', () => {
  let changes: SignedOutEntry[][];
  let rec: SignedOutRecord;
  beforeEach(() => { changes = []; rec = new SignedOutRecord((e) => changes.push(e), () => 1000); });

  it('a Chat turn on a signed-out account makes an entry, announced at once', () => {
    rec.chatFailed('claude', 'cli', 'The login was refused');
    expect(rec.list()).toEqual([{ provider: 'claude', accountId: 'cli', signedOut: true, at: 1000, reason: 'The login was refused', chat: true, threads: [] }]);
    expect(changes).toHaveLength(1);
  });

  it('a stopped Chat thread joins the entry of its account, once', () => {
    rec.threadFailed({ id: 't1', label: 'Fix the build', sessionId: 'p1' }, 'claude', 'cli', 'The login expired');
    rec.threadFailed({ id: 't2', label: 'Review', sessionId: 'p1' }, 'claude', 'cli', 'The login expired');
    rec.threadFailed({ id: 't1', label: 'Fix the build', sessionId: 'p1' }, 'claude', 'cli', 'The login expired');
    expect(rec.list()).toHaveLength(1);
    expect(rec.list()[0]).toMatchObject({ signedOut: true, chat: false, threads: [{ id: 't1' }, { id: 't2' }] });
  });

  it('a sign-in of the account keeps its stopped threads, for "Restart N stopped threads"', () => {
    rec.chatFailed('claude', 'cli', 'x');
    rec.threadFailed({ id: 't1', label: 'A', sessionId: 'p1' }, 'claude', 'cli', 'x');
    rec.signedIn('claude', 'cli');
    expect(rec.list()).toEqual([expect.objectContaining({ signedOut: false, chat: false, threads: [expect.objectContaining({ id: 't1' })] })]);
  });

  it('a sign-in of an account with no stopped thread clears its entry', () => {
    rec.chatFailed('claude', 'work', 'x');
    rec.signedIn('claude', 'work');
    expect(rec.list()).toEqual([]);
  });

  it('a sign-in of ANOTHER account changes nothing, and does not announce', () => {
    rec.chatFailed('claude', 'work', 'x');
    const n = changes.length;
    rec.signedIn('claude', 'cli');
    rec.signedIn('codex', 'work');
    expect(rec.list()).toHaveLength(1);
    expect(changes).toHaveLength(n);
  });

  it('a Chat turn that worked clears Chat\'s entry', () => {
    rec.chatFailed('claude', 'work', 'x');
    rec.chatSucceeded('claude', 'work');
    expect(rec.list()).toEqual([]);
  });

  it('a thread that ran a good turn leaves the entry; the entry goes with its last reason', () => {
    rec.threadFailed({ id: 't1', label: 'A', sessionId: 'p1' }, 'claude', 'cli', 'x');
    rec.threadFailed({ id: 't2', label: 'B', sessionId: 'p1' }, 'claude', 'cli', 'x');
    rec.threadSucceeded('t1');
    expect(rec.list()[0].threads.map((t) => t.id)).toEqual(['t2']);
    rec.threadSucceeded('t2');
    expect(rec.list()).toEqual([]);
  });

  it('Dismiss hides the entry until the next failure', () => {
    rec.chatFailed('claude', 'cli', 'x');
    rec.dismiss('claude', 'cli');
    expect(rec.list()).toEqual([]);
    rec.chatFailed('claude', 'cli', 'again');
    expect(rec.list()).toHaveLength(1);
  });

  it('a new failure after a sign-in marks the account signed out again', () => {
    rec.threadFailed({ id: 't1', label: 'A', sessionId: 'p1' }, 'claude', 'cli', 'x');
    rec.signedIn('claude', 'cli');
    rec.chatFailed('claude', 'cli', 'y');
    expect(rec.list()[0]).toMatchObject({ signedOut: true, chat: true, reason: 'y' });
  });

  it('sets no timer', () => {
    vi.useFakeTimers();
    try {
      const r = new SignedOutRecord(() => {});
      r.chatFailed('claude', 'cli', 'x');
      r.threadFailed({ id: 't1', label: 'A', sessionId: 'p1' }, 'claude', 'cli', 'x');
      r.signedIn('claude', 'cli');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});

describe('wireChatThreadSignedOut: the threads that Chat started', () => {
  let db: Database.Database;
  let m: EventEmitter;
  let rec: SignedOutRecord;
  let off: () => void;
  const seed = (id: string, origin?: string) => {
    if (!sessionsDb.getById(db, 'p1')) sessionsDb.create(db, { id: 'p1', provider: 'claude-code', name: 'Project', workingDir: '/tmp' });
    terminalsDb.create(db, { id, sessionId: 'p1', type: 'claude-code', label: `Thread ${id}`, config: { transport: 'structured', ...(origin ? { origin } : {}) } });
  };
  beforeEach(() => {
    db = new Database(':memory:');
    initSchema(db);
    m = new EventEmitter();
    rec = new SignedOutRecord(() => {});
    off = wireChatThreadSignedOut({ db, managers: [m as never], record: rec });
  });
  afterEach(() => { off(); db.close(); });

  it('a Chat-started thread that fails on its login is recorded under the account the frame names', () => {
    seed('t1', 'endless');
    m.emit('auth-required', 't1', frame('work'));
    expect(rec.list()).toEqual([expect.objectContaining({ provider: 'claude', accountId: 'work', signedOut: true, chat: false, threads: [{ id: 't1', label: 'Thread t1', sessionId: 'p1' }] })]);
  });

  it('an ordinary thread is not recorded', () => {
    seed('t2');
    m.emit('auth-required', 't2', frame('cli'));
    seed('t3', 'agent');
    m.emit('auth-required', 't3', frame('cli'));
    expect(rec.list()).toEqual([]);
  });

  it('a Codex Chat thread is recorded under its Codex account; a harness with no accounts is not', () => {
    seed('t4', 'endless');
    m.emit('auth-required', 't4', frame('cx2', 'codex'));
    seed('t5', 'endless');
    m.emit('auth-required', 't5', { type: 'system', subtype: 'auth_required', provider: 'grok', reason: 'Not signed in', detail: '', at: 1 });
    expect(rec.list().map((e) => [e.provider, e.accountId, e.threads.map((t) => t.id)])).toEqual([['codex', 'cx2', ['t4']]]);
  });

  it('the end of the failed turn itself is not a good turn; the next good turn clears the thread', () => {
    seed('t1', 'endless');
    m.emit('auth-required', 't1', frame('cli'));
    m.emit('idle', 't1'); // Codex and ACP end the failed turn with idle
    expect(rec.list()[0].threads.map((t) => t.id)).toEqual(['t1']);
    m.emit('idle', 't1'); // a later turn worked
    expect(rec.list()).toEqual([]);
  });

  it('Claude ends the failed turn with `failed`: the next idle is the good turn', () => {
    seed('t1', 'endless');
    m.emit('auth-required', 't1', frame('cli'));
    m.emit('failed', 't1');
    expect(rec.list()).toHaveLength(1);
    m.emit('needs-help', 't1');
    expect(rec.list()).toEqual([]);
  });

  it('an archived Chat thread is not recorded', () => {
    seed('t1', 'endless');
    db.prepare('UPDATE terminals SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), 't1');
    m.emit('auth-required', 't1', frame('cli'));
    expect(rec.list()).toEqual([]);
  });

  it('the unwire removes every listener', () => {
    off();
    expect(m.listenerCount('auth-required') + m.listenerCount('idle') + m.listenerCount('failed')).toBe(0);
    off = () => {};
  });
});
