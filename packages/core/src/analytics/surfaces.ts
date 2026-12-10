import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import * as usageDb from '../db/usage.js';
import { recordMeasurement, type Coverage, type Tokens } from '../db/telemetry.js';

/**
 * Usage that is not a turn of a thread: Chat's own turns and memory summaries, voice sessions,
 * and plugin model calls. Each event writes ONE closed turn to the ledger, when it happens.
 * There is no import of older events.
 *
 * These rows have no thread. `terminalId` is a fixed synthetic id (`chat`, `voice`,
 * `assist:<pluginId>`), so a reader that means "threads" filters on `usage_turns.surface`
 * (db/usage.ts THREAD_SURFACES_SQL).
 *
 * Privacy: counts, ids, model names and dollars only. Never text.
 */
export interface SurfaceTurn {
  surface: Exclude<usageDb.Surface, 'thread' | 'scheduled'>;
  /**
   * A stable id of the event (a voice session id, the uuid of a result frame). A second call with
   * the same key writes nothing. With no key, each call is an event of its own.
   */
  key?: string;
  terminalId: string;
  /** '' when the event belongs to no project. */
  projectId?: string;
  provider: string;
  model: string;
  role?: string;
  accountId?: string;
  effort?: string;
  /** true = fast mode, false = standard speed, null or absent = not known. */
  fast?: boolean | null;
  /** ISO time of the end of the event. The start is this time less `durationMs`. */
  endedAt: string;
  durationMs: number;
  outcome?: 'idle' | 'error';
  tokens: Tokens;
  coverage?: Coverage;
  /** Dollars that the provider reported, or real spend at the price of the API. Null or absent: none. */
  reportedCostUsd?: number | null;
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

/**
 * Write one closed turn for an event of a surface. One transaction: the turn is opened, gets its
 * facts and is closed, so the ledger never holds an open turn for a surface.
 *
 * It never throws: the caller is Chat, a voice session or a plugin call, and none of them may
 * fail because the ledger could not be written. Returns true when a turn was written.
 */
export function recordSurfaceTurn(db: Database.Database, t: SurfaceTurn): boolean {
  try {
    if (!db.open) return false;
    return db.transaction((): boolean => {
      const id = t.key ? `${t.surface}:${t.key}` : randomUUID();
      if (db.prepare('SELECT 1 FROM usage_turns WHERE id=?').get(id)) return false;
      const durationMs = count(t.durationMs);
      const ended = Date.parse(t.endedAt);
      const endedAt = Number.isFinite(ended) ? new Date(ended).toISOString() : new Date().toISOString();
      const startedAt = new Date(Date.parse(endedAt) - durationMs).toISOString();
      usageDb.openTurn(db, {
        id, terminalId: t.terminalId, projectId: t.projectId ?? '', provider: t.provider, model: t.model, role: t.role ?? '',
        startedAt, transport: 'structured', surface: t.surface, effort: t.effort ?? '', accountId: t.accountId ?? '',
      });
      const context = { terminalId: t.terminalId, provider: t.provider, sessionId: '', now: endedAt };
      recordMeasurement(db, id, context, {
        input: count(t.tokens.input), output: count(t.tokens.output), cacheRead: count(t.tokens.cacheRead), cacheCreate: count(t.tokens.cacheCreate),
        model: t.model, source: 'structured', eventId: `${id}:usage`, coverage: t.coverage ?? 'reported',
      });
      const cost = t.reportedCostUsd;
      if (typeof cost === 'number' && Number.isFinite(cost) && cost >= 0) recordMeasurement(db, id, context, {
        input: 0, output: 0, cacheRead: 0, cacheCreate: 0, model: t.model, source: 'structured', kind: 'cost',
        eventId: `${id}:cost`, coverage: 'reported', reportedCostUsd: cost,
      });
      usageDb.closeTurn(db, id, endedAt, t.outcome ?? 'idle');
      // The exact length of the event, not the difference of two rounded times.
      db.prepare('UPDATE usage_turns SET duration_ms=?, fast=? WHERE id=?').run(durationMs, typeof t.fast === 'boolean' ? (t.fast ? 1 : 0) : null, id);
      return true;
    })();
  } catch (err) {
    console.warn(`Usage capture failed (${t.surface}):`, err instanceof Error ? err.message : String(err));
    return false;
  }
}
