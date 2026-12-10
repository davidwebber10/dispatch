// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import { rangeInstant } from './queries.js';
import { overview } from './overview.js';
import { thread, threads } from './threads.js';

/*
 * The bounds of a range. The routes check them (routes/analytics.ts). The functions that make
 * dates from a bound guard themselves also: a direct call with a value that is not an instant
 * must not throw (`from: '-200000-01-01T00:00:00.000Z'` threw "RangeError: Invalid time value"),
 * and an empty `to` must not make the Overview disagree with itself. Such a value is no bound.
 */
const NOW = new Date('2026-11-28T12:00:00.000Z');

describe('rangeInstant', () => {
  it('gives an instant between 2000 and 2100 as the ledger writes it, and null for each other value', () => {
    expect(rangeInstant('2026-11-12T05:00:00.000Z')).toBe('2026-11-12T05:00:00.000Z');
    expect(rangeInstant('2026-11-12T05:00:00Z')).toBe('2026-11-12T05:00:00.000Z');
    expect(rangeInstant('2026-11-12T07:00+02:00')).toBe('2026-11-12T05:00:00.000Z');
    expect(rangeInstant('2000-01-01T00:00:00.000Z')).toBe('2000-01-01T00:00:00.000Z');
    expect(rangeInstant('2099-12-31T23:59:59.999Z')).toBe('2099-12-31T23:59:59.999Z');
    for (const bad of ['', ' ', 'not-a-date', '2026-11-12', '2026-11-12T05:00:00', '1999-12-31T23:59:59.999Z', '2100-01-01T00:00:00.000Z',
      '-200000-01-01T00:00:00.000Z', '+275760-09-13T00:00:00.000Z', '2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00.000Z', undefined, null, 5, ['2026-11-12T05:00:00.000Z']]) {
      expect(rangeInstant(bad), String(bad)).toBeNull();
    }
  });
});

describe('a bound that is not an instant is no bound: the payloads do not throw', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    for (const [id, at, outcome] of [['a', '2026-11-20T10:00:00.000Z', 'needs_help'], ['b', '2026-11-20T11:00:00.000Z', 'idle']] as const) {
      usageDb.openTurn(d, { id, terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: 'agent', startedAt: at, transport: 'structured', surface: 'thread' });
      usageDb.closeTurn(d, id, new Date(Date.parse(at) + 60_000).toISOString(), outcome);
    }
  });

  const BAD = [
    { from: '-200000-01-01T00:00:00.000Z' }, { to: '-271821-04-20T00:00:00.000Z' }, { from: '-271821-04-20T00:00:00.000Z', to: '+275760-09-13T00:00:00.000Z' },
    { from: 'not-a-date' }, { to: 'not-a-date' }, { to: '' }, { from: '' }, { from: '', to: '' },
  ];

  it.each(BAD)('overview(%j) is the answer for all time', (query) => {
    expect(overview(d, query, NOW)).toEqual(overview(d, {}, NOW));
    expect(overview(d, query, NOW).headline.turns).toBe(2);
  });

  it.each(BAD)('threads(%j) and thread(%j) are the answers for all time', (query) => {
    expect(threads(d, query, NOW)).toEqual(threads(d, {}, NOW));
    expect(thread(d, 't1', query, NOW)).toEqual(thread(d, 't1', {}, NOW));
    expect(threads(d, query, NOW).total).toBe(1);
  });

  it('a valid bound with a zone is read as an instant', () => {
    expect(overview(d, { from: '2026-11-20T12:30:00+02:00' }, NOW).headline.turns).toBe(1);
    expect(threads(d, { from: '2026-11-20T12:30:00+02:00' }, NOW).rows[0].turns).toBe(1);
    expect(overview(d, { from: '2026-11-20T12:30:00+02:00' }, NOW).range.from).toBe('2026-11-20T10:30:00.000Z');
  });
});
