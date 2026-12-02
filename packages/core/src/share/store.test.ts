import { describe, expect, test } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { endShareRow, getShare, insertShare, listLiveShares, liveShareFor, updateShare } from './store.js';

function db() { const d = new Database(':memory:'); initSchema(d); return d; }
const row = { id: 'abcdefghijk2', terminalId: 't1', kind: 'cli' as const, mode: 'view' as const, tools: ['Read'], approval: 'ask' as const, history: true, startSeq: 7, pin: 'ABCD2345', expiresAt: 5000, createdAt: 1000 };

describe('thread_shares', () => {
  test('insert, read back, live lookup, update, end', () => {
    const d = db();
    insertShare(d, row);
    expect(getShare(d, row.id)).toEqual({ ...row, endedAt: null });
    expect(liveShareFor(d, 't1')?.id).toBe(row.id);
    expect(listLiveShares(d).map((s) => s.id)).toEqual([row.id]);
    updateShare(d, row.id, { mode: 'interact', tools: ['Read', 'Bash'], approval: 'allow', expiresAt: null });
    expect(getShare(d, row.id)).toMatchObject({ mode: 'interact', tools: ['Read', 'Bash'], approval: 'allow', expiresAt: null });
    expect(endShareRow(d, row.id, 9000)).toBe(true);
    expect(endShareRow(d, row.id, 9001)).toBe(false);
    expect(liveShareFor(d, 't1')).toBeNull();
    expect(listLiveShares(d)).toEqual([]);
    expect(getShare(d, row.id)?.endedAt).toBe(9000);
  });

  test('message_source has the viewer name column', () => {
    const d = db();
    const cols = (d.pragma('table_info(message_source)') as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('name');
  });
});
