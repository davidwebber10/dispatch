// The days and the hours of the Overview are local to the daemon. The zone is fixed, and it is not
// UTC, so that an instant and its local day do not fall on the same boundary. The range below
// also holds the end of daylight saving time (2026-11-01).
process.env.TZ = 'America/New_York';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import * as usageDb from '../db/usage.js';
import { series } from './queries.js';
import { overview } from './overview.js';

/** Saturday 2026-11-28, 22:00 in New York: the next day in UTC. */
const NOW = new Date('2026-11-29T03:00:00.000Z');
/** Local midnight, 29 days before today (2026-10-30, still daylight time). */
const FROM = '2026-10-30T04:00:00.000Z';

describe('overview: local days and hours', () => {
  let d: Database.Database;
  let seq = 0;
  const turn = (startedAt: string, seconds = 60) => {
    const id = `turn-${++seq}`;
    usageDb.openTurn(d, { id, terminalId: 't1', projectId: 'proj1', provider: 'claude-code', model: 'claude-opus-5', role: 'agent', startedAt, transport: 'structured' });
    usageDb.closeTurn(d, id, new Date(Date.parse(startedAt) + seconds * 1000).toISOString(), 'idle');
  };
  beforeEach(() => { d = new Database(':memory:'); initSchema(d); seq = 0; });

  it('the range counts local days, across the change of the clock', () => {
    const o = overview(d, { from: FROM }, NOW);
    expect(o.range).toEqual({ from: FROM, to: NOW.toISOString(), days: 30 });
    expect(o.headline.rangeDays).toBe(30);
  });

  it('the heatmap, the calendar, the active days, the records and the streak use the local day and hour of each turn', () => {
    turn('2026-11-24T03:30:00.000Z');   // Monday 2026-11-23, 22:30 in New York
    turn('2026-11-25T02:00:00.000Z');   // Tuesday 2026-11-24, 21:00
    turn('2026-11-25T04:59:00.000Z');   // Tuesday 2026-11-24, 23:59
    turn('2026-11-29T02:30:00.000Z');   // Saturday 2026-11-28, 21:30: today
    turn('2026-10-31T03:30:00.000Z');   // Friday 2026-10-30, 23:30 daylight time: the first day of the range
    const o = overview(d, { from: FROM }, NOW);
    expect(o.heatmap[1][22]).toBe(1);
    expect(o.heatmap[2][21]).toBe(1);
    expect(o.heatmap[2][23]).toBe(1);
    expect(o.heatmap[6][21]).toBe(1);
    expect(o.heatmap[5][23]).toBe(1);
    expect(o.calendar.start).toBe('2026-05-31');
    expect(o.calendar.values[176]).toBe(1);   // 2026-11-23
    expect(o.calendar.values[177]).toBe(2);   // 2026-11-24
    expect(o.calendar.values[181]).toBe(1);   // 2026-11-28, today
    expect(o.calendar.values[152]).toBe(1);   // 2026-10-30
    expect(o.headline.activeDays).toBe(4);
    expect(o.records.busiestDay).toEqual({ day: '2026-11-24', turns: 2 });
    expect(o.headline).toMatchObject({ currentStreak: 1, bestStreak: 2 });
  });

  // The definition of the local day, weekday and hour of a turn is SQLite's `localtime`, as in
  // queries.ts. This ledger has a turn each 37 minutes for a year, across the two changes of the
  // clock, and the Overview must put each one where SQLite puts it.
  it('each turn is on the local day, weekday and hour that SQLite gives', () => {
    const insert = d.prepare(`INSERT INTO usage_turns (id, terminal_id, project_id, provider, model, started_at, ended_at, outcome, telemetry_version, duration_ms)
      VALUES (?, 't1', 'proj1', 'claude-code', 'claude-opus-5', ?, ?, 'idle', 1, 60000)`);
    const first = Date.parse('2025-12-01T00:07:00.000Z');
    d.transaction(() => {
      for (let i = 0, ms = first; ms < NOW.getTime(); i++, ms += 37 * 60_000) insert.run(`r${i}`, new Date(ms).toISOString(), new Date(ms + 60_000).toISOString());
    })();
    const o = overview(d, {}, NOW);
    const to = NOW.toISOString();
    const heat = d.prepare(`SELECT CAST(strftime('%w', started_at, 'localtime') AS INTEGER) AS weekday, CAST(strftime('%H', started_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS n
      FROM usage_turns WHERE started_at >= ? AND started_at < ? GROUP BY 1, 2`).all(new Date(NOW.getTime() - 90 * 86_400_000).toISOString(), to) as { weekday: number; hour: number; n: number }[];
    const expectedHeat = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const row of heat) expectedHeat[row.weekday][row.hour] = row.n;
    expect(o.heatmap).toEqual(expectedHeat);
    const days = d.prepare(`SELECT date(started_at, 'localtime') AS day, COUNT(*) AS n FROM usage_turns WHERE started_at < ? GROUP BY 1 ORDER BY 1`).all(to) as { day: string; n: number }[];
    const byDay = new Map(days.map((row) => [row.day, row.n]));
    const start = Date.parse(`${o.calendar.start}T00:00:00.000Z`);
    expect(o.calendar.values).toEqual(o.calendar.values.map((_, i) => byDay.get(new Date(start + i * 86_400_000).toISOString().slice(0, 10)) ?? 0));
    expect(o.calendar.values.reduce((a, b) => a + b, 0)).toBeGreaterThan(6000);
    expect(o.headline.activeDays).toBe(days.length);
    expect(o.headline.bestStreak).toBe(days.length);
    const busiest = days.reduce((best, row) => (row.n >= best.n ? row : best));
    expect(o.records.busiestDay).toEqual({ day: busiest.day, turns: busiest.n });
  });

  // The Overview and series() read one clock (SQLite's `localtime`): the same ledger gives the same days.
  it('the active days of a range are the days of series(), across the change of the clock', () => {
    for (let ms = Date.parse('2026-10-20T00:00:01.234Z'); ms < Date.parse('2026-11-19T00:00:00.000Z'); ms += 3_600_000) turn(new Date(ms).toISOString(), 30);
    for (const hour of ['03', '04', '05']) turn(`2026-11-01T${hour}:59:59.999Z`);   // the last millisecond of an hour, on the day of the change
    const now = new Date('2026-11-20T00:00:00.000Z');
    const from = '2026-10-23T00:00:00.000Z';
    const o = overview(d, { from }, now);
    const days = new Map(series(d, { from, to: now.toISOString(), metric: 'turns', groupBy: 'none' }).map((point) => [point.day, point.value]));
    expect(o.headline.activeDays).toBe(days.size);
    expect(o.headline.turns).toBe([...days.values()].reduce((a, b) => a + b, 0));
    const start = Date.parse(`${o.calendar.start}T00:00:00.000Z`);
    const all = new Map(series(d, { to: now.toISOString(), metric: 'turns', groupBy: 'none' }).map((point) => [point.day, point.value]));
    expect(o.calendar.values).toEqual(o.calendar.values.map((_, i) => all.get(new Date(start + i * 86_400_000).toISOString().slice(0, 10)) ?? 0));
  });

  it('the first week of the calendar starts on the local Sunday', () => {
    // Sunday 2026-11-29, 00:30 in New York: a new week began.
    const o = overview(d, {}, new Date('2026-11-29T05:30:00.000Z'));
    expect(o.calendar.start).toBe('2026-06-07');
    expect(o.calendar.values).toHaveLength(182);
  });
});
