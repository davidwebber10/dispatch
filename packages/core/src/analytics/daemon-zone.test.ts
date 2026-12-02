// The date bug of 4.16.1: a browser in another zone than the daemon showed days that moved by one.
// The fix gives the web the zone of the daemon (GET /api/analytics/tracking, `timeZone`), and the web
// counts its days on that clock. That works only if the zone is the clock of SQLite's `localtime`,
// which puts each turn on a day: this file holds that, near midnight, in a zone that is not UTC.
//
// Two clocks read TZ. Node's Intl reads it with its own zone data (ICU); SQLite's `localtime` reads it
// with the C library and the zone files of the system. A name that ICU knows but the system has no
// file for (America/Indianapolis on Ubuntu 24.04, where old alias names moved to tzdata-legacy) gives
// a zone in Intl and UTC in SQLite. The zone the daemon gives must then be UTC, the clock of its days.
process.env.TZ = 'America/Indiana/Indianapolis';

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { createAnalyticsRouter, daemonTimeZone, zoneOfClock } from '../routes/analytics.js';

/** The day of an instant in a zone, as the web counts it (parts.tsx localDayString with a zone). */
const dayIn = (iso: string, zone: string): string => {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
};

const NEAR_MIDNIGHT = [
  '2026-11-29T04:59:59.000Z', // Nov 28, 23:59:59 (UTC-5): the UTC date is already Nov 29
  '2026-11-29T05:00:00.000Z', // Nov 29, 00:00
  '2026-11-01T03:59:59.000Z', // Oct 31, 23:59:59 (UTC-4, daylight time)
  '2026-11-01T04:00:00.000Z', // Nov 1, 00:00: the day the clocks go back
  '2026-03-08T04:59:59.000Z', // Mar 7, 23:59:59 (UTC-5)
  '2026-03-09T04:00:00.000Z', // Mar 9, 00:00 (UTC-4, after the clocks went forward)
];

/** Each instant with its day by SQLite's `localtime`, and with its day on the clock of `zone`. */
const days = (db: Database.Database, zone: string) => {
  const local = db.prepare("SELECT date(?, 'localtime')").pluck();
  return {
    sqlite: NEAR_MIDNIGHT.map((iso) => [iso, local.get(iso)]),
    zone: NEAR_MIDNIGHT.map((iso) => [iso, dayIn(iso, zone)]),
  };
};

/**
 * The zones the daemon may give for TZ=America/Indiana/Indianapolis. ICU names it by its CLDR name
 * (America/Indianapolis) in Node 22 and 24, and a later ICU may give the IANA name: both are right.
 * On a system with no zone files at all, SQLite is on UTC, and the daemon must say UTC.
 */
const expectedZones = (db: Database.Database): string[] =>
  db.prepare("SELECT date('2026-11-29T04:59:59.000Z', 'localtime')").pluck().get() === '2026-11-29'
    ? ['UTC']
    : ['America/Indianapolis', 'America/Indiana/Indianapolis'];

describe('the zone of the daemon is the clock of its days', () => {
  it('is the zone of the process', () => {
    const db = new Database(':memory:');
    expect(expectedZones(db)).toContain(daemonTimeZone(db));
    db.close();
  });

  it("SQLite's localtime and the zone give the same day, just before and just after midnight", () => {
    const db = new Database(':memory:');
    const { sqlite, zone } = days(db, daemonTimeZone(db));
    expect(sqlite).toEqual(zone);
    db.close();
  });

  it('GET /api/analytics/tracking gives the zone', async () => {
    const db = new Database(':memory:');
    initSchema(db);
    const app = express();
    app.use('/api/analytics', createAnalyticsRouter(db));
    const res = await request(app).get('/api/analytics/tracking');
    expect(res.status).toBe(200);
    expect(expectedZones(db)).toContain(res.body.timeZone);
    db.close();
  });

  describe('TZ is a name that the zone files of the system may not have', () => {
    let before: string | undefined;
    beforeAll(() => { before = process.env.TZ; process.env.TZ = 'America/Indianapolis'; });
    afterAll(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });

    it("the zone is still the clock of SQLite's localtime (UTC where the system lacks the name)", () => {
      const db = new Database(':memory:');
      const { sqlite, zone } = days(db, daemonTimeZone(db));
      expect(sqlite).toEqual(zone);
      db.close();
    });
  });
});

describe('zoneOfClock: the zone that names the clock of the C library', () => {
  /** The offset (ms) of a zone from UTC at an instant, by Intl: a C clock that reads the zone right. */
  const offsetIn = (zone: string) => (ms: number): number => {
    const p: Record<string, string> = {};
    for (const x of new Intl.DateTimeFormat('en-US', {
      timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms))) p[x.type] = x.value;
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second)) - ms;
  };
  const YEAR = 2026;

  it('keeps the zone of Intl when the C library reads the same clock', () => {
    expect(zoneOfClock('America/Indianapolis', offsetIn('America/Indianapolis'), YEAR)).toBe('America/Indianapolis');
    expect(zoneOfClock('Europe/London', offsetIn('Europe/London'), YEAR)).toBe('Europe/London');
    expect(zoneOfClock('UTC', () => 0, YEAR)).toBe('UTC');
  });

  it('gives UTC when the C library fell back to UTC and the zone of Intl is not UTC', () => {
    expect(zoneOfClock('America/Indianapolis', () => 0, YEAR)).toBe('UTC');
    // London is on UTC in winter: the months of summer time in the probes tell the two apart.
    expect(zoneOfClock('Europe/London', () => 0, YEAR)).toBe('UTC');
  });

  it('keeps the zone of Intl when the two clocks differ but the C library is not on UTC', () => {
    // Casablanca: ICU and the zone files of the system read the rule of Ramadan in two ways. That is
    // no fallback, and no other name fits the clock of SQLite better, so the zone stays.
    const casablanca = offsetIn('Africa/Casablanca');
    expect(zoneOfClock('Africa/Casablanca', (ms) => casablanca(ms) + 3_600_000, YEAR)).toBe('Africa/Casablanca');
  });
});
