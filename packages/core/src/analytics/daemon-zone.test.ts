// The date bug of 4.16.1: a browser in another zone than the daemon showed days that moved by one.
// The fix gives the web the zone of the daemon (GET /api/analytics/tracking, `timeZone`), and the web
// counts its days on that clock. That works only if the zone is the clock of SQLite's `localtime`,
// which puts each turn on a day: this file holds that, near midnight, in a zone that is not UTC.
process.env.TZ = 'America/Indianapolis';

import { describe, it, expect } from 'vitest';
import express from 'express';
import request from 'supertest';
import Database from 'better-sqlite3';
import { initSchema } from '../db/schema.js';
import { createAnalyticsRouter, daemonTimeZone } from '../routes/analytics.js';

/** The day of an instant in a zone, as the web counts it (parts.tsx localDayString with a zone). */
const dayIn = (iso: string, zone: string): string => {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(iso))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}`;
};

describe('the zone of the daemon is the clock of its days', () => {
  it('is the zone of the process', () => {
    expect(daemonTimeZone()).toBe('America/Indianapolis');
  });

  it("SQLite's localtime and the zone give the same day, just before and just after midnight", () => {
    const db = new Database(':memory:');
    const local = db.prepare("SELECT date(?, 'localtime')").pluck();
    for (const iso of [
      '2026-11-29T04:59:59.000Z', // Nov 28, 23:59:59 (UTC-5): the UTC date is already Nov 29
      '2026-11-29T05:00:00.000Z', // Nov 29, 00:00
      '2026-11-01T03:59:59.000Z', // Oct 31, 23:59:59 (UTC-4, daylight time)
      '2026-11-01T04:00:00.000Z', // Nov 1, 00:00: the day the clocks go back
      '2026-03-08T04:59:59.000Z', // Mar 7, 23:59:59 (UTC-5)
      '2026-03-09T04:00:00.000Z', // Mar 9, 00:00 (UTC-4, after the clocks went forward)
    ]) {
      expect([iso, local.get(iso)]).toEqual([iso, dayIn(iso, daemonTimeZone())]);
    }
    db.close();
  });

  it('GET /api/analytics/tracking gives the zone', async () => {
    const db = new Database(':memory:');
    initSchema(db);
    const app = express();
    app.use('/api/analytics', createAnalyticsRouter(db));
    const res = await request(app).get('/api/analytics/tracking');
    expect(res.status).toBe(200);
    expect(res.body.timeZone).toBe('America/Indianapolis');
    db.close();
  });
});
