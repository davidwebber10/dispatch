import { describe, expect, test } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { endShareRow, getShare, insertShare, listLiveShares, liveShareFor, liveSharesFor, saveSeen, setShareToolCalls, updateShare } from './store.js';

function db() { const d = new Database(':memory:'); initSchema(d); return d; }
const row = { id: 'abcdefghijk2', terminalId: 't1', kind: 'cli' as const, mode: 'view' as const, tools: ['Read'], approval: 'ask' as const, history: true, startSeq: 7, pin: 'ABCD2345', expiresAt: 5000, createdAt: 1000 };

describe('thread_shares', () => {
  test('insert, read back, live lookup, update, end', () => {
    const d = db();
    insertShare(d, row);
    expect(getShare(d, row.id)).toEqual({ ...row, maskSecrets: true, images: false, tabs: [], toolCalls: false, key: null, seen: {}, hwm: 0, server: null, endedAt: null });
    expect(liveShareFor(d, 't1', 'view')?.id).toBe(row.id);
    expect(liveShareFor(d, 't1', 'interact')).toBeNull();
    insertShare(d, { ...row, id: 'abcdefghijk3', mode: 'interact' });
    expect(liveSharesFor(d, 't1').map((s) => s.mode)).toEqual(['view', 'interact']);
    endShareRow(d, 'abcdefghijk3', 8000);
    expect(listLiveShares(d).map((s) => s.id)).toEqual([row.id]);
    updateShare(d, row.id, { tools: ['Read', 'Bash'], approval: 'allow', expiresAt: null });
    expect(getShare(d, row.id)).toMatchObject({ mode: 'view', tools: ['Read', 'Bash'], approval: 'allow', expiresAt: null, maskSecrets: true });
    updateShare(d, row.id, { tools: ['Read'], approval: 'allow', expiresAt: null, maskSecrets: false });
    expect(getShare(d, row.id)?.maskSecrets).toBe(false);
    expect(endShareRow(d, row.id, 9000)).toBe(true);
    expect(endShareRow(d, row.id, 9001)).toBe(false);
    expect(liveShareFor(d, 't1', 'view')).toBeNull();
    expect(listLiveShares(d)).toEqual([]);
    expect(getShare(d, row.id)?.endedAt).toBe(9000);
  });

  test('the end-to-end key and the prompt counters: kept while live, wiped at the end', () => {
    const d = db();
    const key = 'A'.repeat(43);
    insertShare(d, { ...row, key });
    expect(getShare(d, row.id)).toMatchObject({ key, seen: {} });
    saveSeen(d, row.id, { v1: 1_700_000_000_000_000 });
    expect(getShare(d, row.id)?.seen).toEqual({ v1: 1_700_000_000_000_000 });
    endShareRow(d, row.id, 9000);
    expect(getShare(d, row.id)).toMatchObject({ key: null, seen: {} });
  });

  test("the owner's tool-calls choice is kept per share (hidden until the owner's page says shown)", () => {
    const d = db();
    insertShare(d, row);
    expect(getShare(d, row.id)?.toolCalls).toBe(false);
    setShareToolCalls(d, row.id, true);
    expect(getShare(d, row.id)?.toolCalls).toBe(true);
    // An update of the link's settings leaves it as it is.
    updateShare(d, row.id, { tools: [], approval: 'allow', expiresAt: null });
    expect(getShare(d, row.id)?.toolCalls).toBe(true);
    setShareToolCalls(d, row.id, false);
    expect(getShare(d, row.id)?.toolCalls).toBe(false);
  });

  test('message_source has the viewer name column', () => {
    const d = db();
    const cols = (d.pragma('table_info(message_source)') as { name: string }[]).map((c) => c.name);
    expect(cols).toContain('name');
  });
});

describe('Fable L9: the host counter high-water mark', () => {
  test('is kept per live share and read back', async () => {
    const { saveHwm } = await import('./store.js');
    const d = new Database(':memory:');
    initSchema(d);
    insertShare(d, { id: 'abcdefghjkmn', terminalId: 't1', kind: 'cli', mode: 'view', tools: [], approval: 'filter', history: false, startSeq: 0, pin: 'K7Q2M4XP', key: 'k'.repeat(43), expiresAt: null, createdAt: 1 });
    expect(getShare(d, 'abcdefghjkmn')!.hwm).toBe(0);
    saveHwm(d, 'abcdefghjkmn', 1_234_567);
    expect(getShare(d, 'abcdefghjkmn')!.hwm).toBe(1_234_567);
  });
});
