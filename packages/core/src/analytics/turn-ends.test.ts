// Day buckets are local time: fix the zone before anything reads the clock.
process.env.TZ = 'UTC';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import * as sessionsDb from '../db/sessions.js';
import { recordMeasurement } from '../db/telemetry.js';
import { TURN_ENDS, turnEnd } from './queries.js';
import { usageView } from './usage-view.js';
import { thread } from './threads.js';
import { overview } from './overview.js';

/*
 * How a turn ended has ONE naming on the screen (queries.ts turnEnd). The block "How turns end"
 * of the Usage view, the marks of one thread, and the Overview read it. Before, an `exit` was
 * "Interrupted" in Usage and "other" in a thread, and a `scheduled` end was "Finished" in Usage
 * and "other" in a thread.
 */
const NOW = new Date('2026-11-28T12:00:00.000Z');
const OUTCOMES = ['idle', 'scheduled', 'needs_help', 'error', 'interrupted', 'exit', 'a-new-end'];

describe('how a turn ended: one naming', () => {
  let d: Database.Database;
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    sessionsDb.create(d, { id: 'proj1', provider: 'claude-code', name: 'Project One', workingDir: '/tmp/p1' });
    // One thread, one turn for each outcome, one hour apart. The `scheduled` turn is the longest, with a tool call.
    OUTCOMES.forEach((outcome, i) => {
      const id = `turn-${i}`;
      const at = `2026-11-20T${String(8 + i).padStart(2, '0')}:00:00.000Z`;
      usageDb.openTurn(d, { id, terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: 'agent', startedAt: at, transport: 'structured', surface: 'thread', coverage: 'reported' });
      if (outcome === 'scheduled') recordMeasurement(d, id, { terminalId: 't1', provider: 'claude-code', sessionId: 's', now: at },
        { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: 'claude-opus-5', source: 'structured', eventId: `${id}:t`, coverage: 'reported', kind: 'tool', toolCalls: 1, toolName: 'Read' });
      usageDb.closeTurn(d, id, new Date(Date.parse(at) + (outcome === 'scheduled' ? 1800 : 60) * 1000).toISOString(), outcome);
    });
  });

  it('the rule: finished, asked, error, interrupted, and other for an end that it does not know', () => {
    expect(TURN_ENDS).toEqual(['other', 'finished', 'asked', 'error', 'interrupted']);
    expect(OUTCOMES.map((outcome) => turnEnd(outcome))).toEqual(['finished', 'finished', 'asked', 'error', 'interrupted', 'interrupted', 'other']);
    expect([turnEnd(null), turnEnd('')]).toEqual(['other', 'other']);
  });

  it('the Usage view and the marks of a thread give the same ends for the same ledger', () => {
    const expected = { finished: 2, asked: 1, error: 1, interrupted: 2, other: 1 };
    expect(usageView(d, {}).outcomes).toEqual(expected);
    const marks = thread(d, 't1', {}, NOW)!.marks;
    expect(marks.map((mark) => mark.outcome)).toEqual(['finished', 'finished', 'asked', 'error', 'interrupted', 'interrupted', 'other']);
    const counted: Record<string, number> = { finished: 0, asked: 0, error: 0, interrupted: 0, other: 0 };
    for (const mark of marks) counted[mark.outcome] += 1;
    expect(counted).toEqual(expected);
  });

  it('the Overview reads the same ends: the turn that asked, and a run that finished (`idle` or `scheduled`)', () => {
    const o = overview(d, {}, NOW);
    expect(o.tiles.asked).toMatchObject({ asked: 1, turns: 7 });
    // The longest run that finished: the `scheduled` turn of 30 minutes.
    expect(o.insights.find((i) => i.id === 'longestRun')).toMatchObject({ seconds: 1800, toolCalls: 1, startedAt: '2026-11-20T09:00:00.000Z' });
  });
});
