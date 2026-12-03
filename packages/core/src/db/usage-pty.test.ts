import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from './schema.js';
import * as ptyDb from './usage-pty.js';

const S = {
  terminal_id: 'term1', transcript_path: '/tmp/a.jsonl', byte_offset: 128,
  last_total_input: 0, last_total_output: 0, last_total_cached: 0,
  updated_at: '2026-08-14T10:00:00.000Z',
};

describe('usage_pty_state', () => {
  let d: Database.Database;
  beforeEach(() => { d = new Database(':memory:'); initSchema(d); });

  it('round-trips state and replaces on a second put', () => {
    ptyDb.putState(d, S);
    expect(ptyDb.getState(d, 'term1')!.byte_offset).toBe(128);
    ptyDb.putState(d, { ...S, byte_offset: 512 });
    expect(ptyDb.getState(d, 'term1')!.byte_offset).toBe(512);
    const n = (d.prepare('SELECT COUNT(*) AS n FROM usage_pty_state').get() as { n: number }).n;
    expect(n).toBe(1);
  });

  it('keeps a byte offset per subagent file, and a put without offsets keeps the stored ones', () => {
    ptyDb.putState(d, S);
    expect(ptyDb.getState(d, 'term1')!.aux_offsets).toBeNull(); // not seeded: the capture must not read from 0
    ptyDb.putState(d, { ...S, aux_offsets: JSON.stringify({ 'agent-a.jsonl': 40 }) });
    expect(JSON.parse(ptyDb.getState(d, 'term1')!.aux_offsets!)).toEqual({ 'agent-a.jsonl': 40 });
    ptyDb.putState(d, { ...S, byte_offset: 999 });
    expect(JSON.parse(ptyDb.getState(d, 'term1')!.aux_offsets!)).toEqual({ 'agent-a.jsonl': 40 });
  });

  it('adds the aux_offsets column to a database made before it existed', () => {
    const old = new Database(':memory:');
    old.exec(`CREATE TABLE usage_pty_state (terminal_id TEXT PRIMARY KEY, transcript_path TEXT NOT NULL,
      byte_offset INTEGER NOT NULL DEFAULT 0, last_total_input INTEGER NOT NULL DEFAULT 0,
      last_total_output INTEGER NOT NULL DEFAULT 0, last_total_cached INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
      INSERT INTO usage_pty_state VALUES ('term1', '/tmp/a.jsonl', 128, 0, 0, 0, '2026-08-14T10:00:00.000Z');`);
    initSchema(old); initSchema(old);
    expect(ptyDb.getState(old, 'term1')).toMatchObject({ byte_offset: 128, aux_offsets: null });
  });

  it('returns null for a thread it has never seen', () => {
    expect(ptyDb.getState(d, 'nope')).toBeNull();
  });

  it('deleteState drops the row, so the next read sees a first-sight thread again', () => {
    ptyDb.putState(d, S);
    expect(ptyDb.getState(d, 'term1')).not.toBeNull();
    ptyDb.deleteState(d, 'term1');
    expect(ptyDb.getState(d, 'term1')).toBeNull();
  });

  it('deleteState on a terminal with no stored state is a harmless no-op', () => {
    expect(() => ptyDb.deleteState(d, 'never-seen')).not.toThrow();
    expect(ptyDb.getState(d, 'never-seen')).toBeNull();
  });

  // The atomicity guard. If the row lands but the state does not, the next turn
  // re-reads the same range and double-counts.
  it('recordTurn writes the row and the state together, or neither', () => {
    ptyDb.recordTurn(d, {
      id: 'turn1', terminalId: 'term1', projectId: 'p1', provider: 'claude-code',
      model: 'claude-opus-5', role: '', startedAt: '2026-08-14T10:00:00.000Z',
      endedAt: '2026-08-14T10:00:30.000Z', outcome: 'idle',
      input: 10, output: 20, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    }, { ...S, byte_offset: 900 });

    expect((d.prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n).toBe(1);
    expect(ptyDb.getState(d, 'term1')!.byte_offset).toBe(900);
  });

  it('recordTurn rolls back the row when the state write fails', () => {
    d.exec('DROP TABLE usage_pty_state');
    expect(() => ptyDb.recordTurn(d, {
      id: 'turn2', terminalId: 'term1', projectId: 'p1', provider: 'claude-code',
      model: '', role: '', startedAt: '2026-08-14T10:00:00.000Z',
      endedAt: '2026-08-14T10:00:30.000Z', outcome: 'idle',
      input: 1, output: 1, cacheRead: 0, cacheCreate: 0, messages: 1, toolCalls: 0, backfilled: false,
    }, S)).toThrow();
    expect((d.prepare('SELECT COUNT(*) AS n FROM usage_turns').get() as { n: number }).n).toBe(0);
  });
});
