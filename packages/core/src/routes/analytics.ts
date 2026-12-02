import type { RequestHandler, Router } from 'express';
import { policyRouter, keyRoute, needs } from '../auth/route-policy.js';
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';
import { summary, series, top, records, rangeInstant, ALL_SURFACES } from '../analytics/queries.js';
import { SURFACES } from '../db/usage.js';
import { controlPlaneAnalytics } from '../analytics/control-plane.js';
import { overview } from '../analytics/overview.js';
import { usageView } from '../analytics/usage-view.js';
import { thread, threads, THREADS_SORTS } from '../analytics/threads.js';
import type { ThreadsSort } from '../analytics/threads-types.js';
import { resumeRepairStatus } from '../analytics/repair-resume.js';
import type { Metric, GroupBy, Dimension } from '../analytics/queries.js';

const METRICS: ReadonlySet<string> = new Set(['tokens', 'outputTokens', 'turns', 'duration', 'cost', 'workSeconds', 'toolCalls']);
const GROUPS: ReadonlySet<string> = new Set(['model', 'provider', 'project', 'outcome', 'surface', 'none']);
const DIMENSIONS: ReadonlySet<string> = new Set(['project', 'thread', 'model', 'tool', 'surface']);
/** The values of `?surface=`: one surface, or `all`. With no value, a request is about threads only. */
const SURFACE_VALUES: ReadonlySet<string> = new Set<string>([...SURFACES, ALL_SURFACES]);

export const TRACKING_KEY = 'analytics_tracking_started_at';

/**
 * The instant recording began, stamped once and never moved.
 *
 * `bootAnalytics` (server.ts) calls this on every app start, BEFORE any route is
 * mounted, so the value is the instant the recorder began recording. Analytics
 * is live recording from this instant and nothing else — the history importer
 * was removed by decision (nothing may write turns for the time before this
 * stamp), so the charts' honest floor is exactly this moment.
 *
 * Stamping it on first read instead would put the start at "the first time
 * someone opened the Analytics view", misstating when measurement really began.
 */
export function trackingStartedAt(db: Database.Database): string {
  const existing = appState.get(db, TRACKING_KEY);
  if (existing) return existing;
  const now = new Date().toISOString();
  appState.set(db, TRACKING_KEY, now);
  return now;
}

export function createAnalyticsRouter(db: Database.Database): Router {
  const router = policyRouter();
  // A plugin key with `read:analytics` reads the analytics routes (coach spec section 7.5); all of them only read.
  const readAnalytics = keyRoute({ plugin: needs('read:analytics') });
  // The two threads routes give one row for each thread, with the labels of the threads and of
  // their projects, and the turn times of a thread: what `read:threads` guards on the routes of
  // the threads themselves (routes/terminals.ts). A plugin key needs BOTH permissions for them.
  // The owner and the web session are as before.
  const readThreadAnalytics = keyRoute({ plugin: needs('read:analytics', 'read:threads') });

  /**
   * The bounds of a range, checked ONE time for each route that takes a range. No value, or an
   * empty one: no bound. Each other value must be an ISO instant between the years 2000 and 2100
   * (analytics/queries.ts rangeInstant), or the answer is 400: the queries compare a bound with
   * the ledger as text, and the Overview and the Threads payloads make dates from it.
   */
  const absent = (value: unknown): boolean => value === undefined || value === '';
  const checkRange: RequestHandler = (req, res, next) => {
    for (const name of ['from', 'to'] as const) {
      const value = req.query[name];
      if (!absent(value) && rangeInstant(value) === null) {
        res.status(400).json({ error: `invalid ${name}: it must be an ISO instant with a zone, between the years 2000 and 2100` });
        return;
      }
    }
    next();
  };
  /** A bound that `checkRange` passed, as the ledger writes an instant. */
  const bound = (value: unknown): string | undefined => (absent(value) ? undefined : rangeInstant(value) ?? undefined);

  const range = (q: Record<string, any>) => ({
    from: bound(q.from),
    to: bound(q.to),
    projectId: typeof q.projectId === 'string' ? q.projectId : undefined,
    // No allow-list here: unlike metric/groupBy/dimension, provider is never
    // interpolated into SQL — it only ever reaches queries.ts as a bound `?`
    // parameter (see where() in analytics/queries.ts), so there is nothing for
    // an allow-list to protect against.
    provider: typeof q.provider === 'string' ? q.provider : undefined,
    // The surface of the turns: absent = threads only (`thread` and `scheduled`), `all` = every
    // surface, or one of thread, scheduled, chat, voice, assist (analytics/queries.ts Range).
    // `surfaceError` refuses every other value before this is read.
    surface: typeof q.surface === 'string' && q.surface ? q.surface : undefined,
  });
  /**
   * The error of a `surface` that is not one of the allowed values, or null. An unknown value is
   * refused: with "matches nothing" a wrong name read as a real, empty answer.
   */
  const surfaceError = (q: Record<string, any>): string | null => {
    if (q.surface === undefined || q.surface === '') return null;
    return typeof q.surface === 'string' && SURFACE_VALUES.has(q.surface) ? null : `unknown surface: ${String(q.surface).slice(0, 64)}`;
  };

  router.get('/summary', readAnalytics, checkRange, (req, res) => {
    const badSurface = surfaceError(req.query);
    if (badSurface) { res.status(400).json({ error: badSurface }); return; }
    res.json(summary(db, range(req.query)));
  });

  router.get('/series', readAnalytics, checkRange, (req, res) => {
    const metric = String(req.query.metric ?? 'tokens');
    const groupBy = String(req.query.groupBy ?? 'none');
    if (!METRICS.has(metric)) { res.status(400).json({ error: `unknown metric: ${metric}` }); return; }
    if (!GROUPS.has(groupBy)) { res.status(400).json({ error: `unknown groupBy: ${groupBy}` }); return; }
    const badSurface = surfaceError(req.query);
    if (badSurface) { res.status(400).json({ error: badSurface }); return; }
    res.json(series(db, { ...range(req.query), metric: metric as Metric, groupBy: groupBy as GroupBy }));
  });

  router.get('/top', readAnalytics, checkRange, (req, res) => {
    const dimension = String(req.query.dimension ?? 'project');
    if (!DIMENSIONS.has(dimension)) { res.status(400).json({ error: `unknown dimension: ${dimension}` }); return; }
    const badSurface = surfaceError(req.query);
    if (badSurface) { res.status(400).json({ error: badSurface }); return; }
    res.json(top(db, { ...range(req.query), dimension: dimension as Dimension }));
  });

  // The records take no range and no surface: they are about threads only (analytics/queries.ts records).
  router.get('/records', readAnalytics, (_req, res) => {
    res.json(records(db));
  });

  // The Control Plane view (spec 2026-09-29-control-plane-analytics-design.md): one payload per
  // refresh. The same filters as the Usage routes; every value is a bound parameter.
  router.get('/control-plane', readAnalytics, checkRange, (req, res) => {
    // The Control Plane view reads coordinator and agent turns only: it takes no surface filter.
    const { surface: _surface, ...cpRange } = range(req.query);
    res.json(controlPlaneAnalytics(db, cpRange));
  });

  // The Overview view (spec 2026-11-28-analytics-redesign-design.md, section 2): one payload per
  // refresh. The range, project and provider filters of the other routes; every value is a bound
  // parameter or a comparison in the daemon. It takes no surface filter: analytics/overview.ts
  // states the surface set of each figure.
  router.get('/overview', readAnalytics, checkRange, (req, res) => {
    const { surface: _surface, ...filters } = range(req.query);
    res.json(overview(db, filters));
  });

  // The Usage view (spec 2026-11-28-analytics-redesign-design.md, section 3): one payload per
  // refresh, for what summary, series and top do not give (analytics/usage-view.ts states the rule
  // of each figure). The filters and the surface rule of those routes; every value is a bound parameter.
  router.get('/usage', readAnalytics, checkRange, (req, res) => {
    const badSurface = surfaceError(req.query);
    if (badSurface) { res.status(400).json({ error: badSurface }); return; }
    res.json(usageView(db, range(req.query)));
  });

  // The Threads view (spec 2026-11-28-analytics-redesign-design.md, section 4): the list of the
  // threads of a range, and one thread. The range, project and provider filters of the other
  // routes. They take no surface filter: the two read thread turns only (analytics/threads.ts).
  // `sort` is one of a fixed list; `limit` and `offset` are numbers (threads.ts holds their limits).
  const whole = (value: unknown): number | undefined => {
    const n = typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
    return Number.isFinite(n) ? n : undefined;
  };
  router.get('/threads', readThreadAnalytics, checkRange, (req, res) => {
    // No value, or an empty one: the order of the cost.
    const sort = req.query.sort === undefined || req.query.sort === '' ? 'cost' : String(req.query.sort);
    if (!(THREADS_SORTS as readonly string[]).includes(sort)) { res.status(400).json({ error: `unknown sort: ${sort.slice(0, 64)}` }); return; }
    const { surface: _surface, ...filters } = range(req.query);
    res.json(threads(db, { ...filters, sort: sort as ThreadsSort, limit: whole(req.query.limit), offset: whole(req.query.offset) }));
  });
  router.get('/threads/:terminalId', readThreadAnalytics, checkRange, (req, res) => {
    const { surface: _surface, ...filters } = range(req.query);
    const payload = thread(db, req.params.terminalId, filters);
    if (!payload) { res.status(404).json({ error: 'no turns for this thread' }); return; }
    res.json(payload);
  });

  // When measurement began — the honest floor under every chart. The old
  // /backfill routes are gone with the history importer; nothing may write
  // turns for the time before this stamp.
  // `repair` is the notice of the one-time correction of older numbers
  // (analytics/repair-resume.ts): none, done with its figures, or failed.
  router.get('/tracking', readAnalytics, (_req, res) => {
    // `timeZone` (4.17.0): the zone of this process, the clock of SQLite's `localtime` that puts every
    // turn on a day. The web uses it for its days, so a browser in another zone shows the same days.
    res.json({ trackingStartedAt: trackingStartedAt(db), repair: resumeRepairStatus(db), timeZone: daemonTimeZone(db) });
  });

  return router;
}

/**
 * The zone the web counts its days in: the zone of TZ, else the system zone, as Intl names it, with
 * one correction. Intl reads TZ with its own zone data; SQLite's `localtime` reads it with the C
 * library and the zone files of the system. When the system has no file for the name (an old alias
 * such as America/Indianapolis on Ubuntu 24.04, or a slim image with no zone files), the C library
 * falls back to UTC while Intl still knows the zone. SQLite then puts the turns on UTC days, so the
 * zone is UTC (zoneOfClock).
 *
 * Limits: this finds only that fallback to UTC. It does not make the two clocks agree at every
 * instant. Where the zone data of ICU and of the system read a rule in two ways (Casablanca), or a
 * TZ that the C library reads and ICU does not (a POSIX rule such as `<+03>-3`), the Intl zone stays.
 */
export function daemonTimeZone(db: Database.Database): string {
  const offset = db.prepare("SELECT CAST(strftime('%s', ?, 'localtime') AS INTEGER) - CAST(strftime('%s', ?) AS INTEGER)").pluck();
  const cOffsetMs = (ms: number): number => {
    const iso = new Date(ms).toISOString();
    return Number(offset.get(iso, iso)) * 1000;
  };
  return zoneOfClock(Intl.DateTimeFormat().resolvedOptions().timeZone, cOffsetMs, new Date().getUTCFullYear());
}

/** The offset (ms) of the clock of `zone` from UTC at an instant, by Intl. */
function intlOffsetMs(zone: string, ms: number): number {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms))) p[x.type] = x.value;
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute), Number(p.second));
  return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * The zone that names the clock of the C library, given the zone of Intl and the offset of the C
 * clock (`cOffsetMs`). The probes are noon UTC on the 15th of each month of `year`. If the C clock
 * is UTC at each probe and the Intl zone is not, the C library fell back to UTC: the answer is UTC.
 * Else the Intl zone stays, also where the two read one zone's rules in two ways (Casablanca). The
 * probes are in one year only: they detect the fallback, they do not prove the two agree at all times.
 */
export function zoneOfClock(intlZone: string, cOffsetMs: (ms: number) => number, year: number): string {
  const probes = Array.from({ length: 12 }, (_, month) => Date.UTC(year, month, 15, 12));
  const cIsUtc = probes.every((ms) => cOffsetMs(ms) === 0);
  const intlIsUtc = probes.every((ms) => intlOffsetMs(intlZone, ms) === 0);
  return cIsUtc && !intlIsUtc ? 'UTC' : intlZone;
}
