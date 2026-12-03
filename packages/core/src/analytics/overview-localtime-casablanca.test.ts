// A zone where the clock of the Node process and SQLite's `localtime` do not agree for each
// instant (Morocco stops its daylight time for Ramadan; the two read the rule of that in two
// ways: 114,520 of 262,848 instants of 2025 to 2027 differ). The Overview and `series()` must
// give the same local days in this zone also: the two read ONE clock, SQLite's `localtime`.
process.env.TZ = 'Africa/Casablanca';

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { series } from './queries.js';
import { overview } from './overview.js';

describe('overview: one clock for the local days (a zone where the process clock and SQLite differ)', () => {
  let d: Database.Database;
  const START = Date.parse('2026-01-05T00:00:00.000Z');
  /** One turn each 47 minutes for 330 days, and the last millisecond before each fourth hour. */
  beforeEach(() => {
    d = new Database(':memory:');
    initSchema(d);
    const insert = d.prepare(`INSERT INTO usage_turns (id, terminal_id, project_id, provider, model, started_at, ended_at, outcome, telemetry_version, duration_ms)
      VALUES (?, ?, 'proj1', 'claude-code', 'claude-opus-5', ?, ?, 'idle', 1, 60000)`);
    d.transaction(() => {
      let i = 0;
      const add = (ms: number) => { i += 1; insert.run(`r${i}`, `t${i % 7}`, new Date(ms).toISOString(), new Date(ms + 60_000).toISOString()); };
      for (let ms = START + 1234; ms < START + 330 * 86_400_000; ms += 47 * 60_000) add(ms);
      for (let ms = START + 4 * 3_600_000 - 1; ms < START + 330 * 86_400_000; ms += 4 * 3_600_000) add(ms);
    })();
  });

  // Ranges that end in each part of the year: before, in and after the pause of the daylight time.
  it.each([['2026-02-10T12:00:00.000Z', 20], ['2026-03-15T12:00:00.000Z', 30], ['2026-04-20T03:30:00.000Z', 45], ['2026-11-28T23:30:00.000Z', 90]] as const)(
    'now %s, the last %i days: the active days, the calendar and the busiest day are those of series()', (nowIso, days) => {
      const now = new Date(nowIso);
      const from = new Date(now.getTime() - days * 86_400_000).toISOString();
      const to = now.toISOString();
      const o = overview(d, { from }, now);
      const byDay = new Map(series(d, { from, to, metric: 'turns', groupBy: 'none' }).map((point) => [point.day, point.value]));
      expect(o.headline.activeDays).toBe(byDay.size);
      // The calendar holds the 26 weeks that end with the week of now, whatever the range is: each day of it is a day of the series of all time.
      const all = new Map(series(d, { metric: 'turns', groupBy: 'none' }).map((point) => [point.day, point.value]));
      const start = Date.parse(`${o.calendar.start}T00:00:00.000Z`);
      expect(o.calendar.values).toEqual(o.calendar.values.map((_, i) => all.get(new Date(start + i * 86_400_000).toISOString().slice(0, 10)) ?? 0));
      // Today is the local day of SQLite: the last day of the series is in the last week of the calendar.
      const today = (d.prepare("SELECT date(?, 'localtime')").pluck().get(to)) as string;
      const todayIndex = (Date.parse(`${today}T00:00:00.000Z`) - start) / 86_400_000;
      expect(todayIndex).toBeGreaterThanOrEqual(175);
      expect(todayIndex).toBeLessThan(182);
      expect(new Date(`${today}T00:00:00.000Z`).getUTCDay()).toBe(todayIndex - 175);
      // Two days with the same number of turns: the later day.
      const busiest = [...all].reduce((best, row) => (row[1] >= best[1] ? row : best));
      expect(o.records.busiestDay).toEqual({ day: busiest[0], turns: busiest[1] });
      // The days of the range: from the local day of `from` to the local day of the last instant before `to`.
      const local = d.prepare("SELECT CAST(strftime('%s', date(?, 'localtime')) AS INTEGER) / 86400").pluck();
      expect(o.headline.rangeDays).toBe((local.get(new Date(now.getTime() - 1).toISOString()) as number) - (local.get(from) as number) + 1);
    });

  it('the heatmap and the busiest hour are the local weekday and hour of SQLite', () => {
    const now = new Date('2026-04-20T03:30:00.000Z');
    const to = now.toISOString();
    const o = overview(d, { from: '2026-01-01T00:00:00.000Z' }, now);
    const heat = d.prepare(`SELECT CAST(strftime('%w', started_at, 'localtime') AS INTEGER) AS weekday, CAST(strftime('%H', started_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS n
      FROM usage_turns WHERE started_at >= ? AND started_at < ? GROUP BY 1, 2`).all(new Date(now.getTime() - 90 * 86_400_000).toISOString(), to) as { weekday: number; hour: number; n: number }[];
    const expected = Array.from({ length: 7 }, () => Array(24).fill(0));
    for (const row of heat) expected[row.weekday][row.hour] = row.n;
    expect(o.heatmap).toEqual(expected);
    const hours = d.prepare(`SELECT CAST(strftime('%H', started_at, 'localtime') AS INTEGER) AS hour, COUNT(*) AS n FROM usage_turns
      WHERE started_at >= '2026-01-01T00:00:00.000Z' AND started_at < ? GROUP BY 1 ORDER BY n DESC, hour LIMIT 1`).get(to) as { hour: number; n: number };
    expect(o.insights.find((i) => i.id === 'busyHour')).toMatchObject({ hour: hours.hour });
  });
});
