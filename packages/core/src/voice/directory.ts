/**
 * Voice (4.18.0): the engine's thread directory. A thread by its name, for `read_thread` from any
 * target (and later "switch to"). Moved from EndlessService.voiceThread (4.17.0), unchanged.
 */
import type Database from 'better-sqlite3';
import * as sessionsDb from '../db/sessions.js';
import * as terminalsDb from '../db/terminals.js';
import { redactKeys } from '../auth/redact-keys.js';

export interface DirectoryThread { id: string; label: string; projectName: string; status: string; lastActivityAt: string | null }
export interface FoundThread { id: string; label: string; project: string; status: string; output: string }
export interface ThreadDirectory { thread(name: string): FoundThread | null }

/** Every thread of every project. */
export function listThreads(db: Database.Database): DirectoryThread[] {
  return sessionsDb.list(db).flatMap((s) => terminalsDb.listBySession(db, s.id).map((t) => ({
    id: t.id, label: t.label, projectName: s.name, status: t.status, lastActivityAt: t.last_activity_at,
  })));
}

/**
 * The best match of a spoken name: the same label, then a label that holds the words. Null: no thread fits.
 * At least half of the words of the name must be in the label: one shared word of four is not a match.
 */
export function findThread<T extends DirectoryThread>(name: string, threads: readonly T[]): T | null {
  const NOISE = new Set(['the', 'a', 'an', 'thread', 'threads', 'one', 'about', 'for', 'of', 'to', 'that', 'on']);
  const want = name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !NOISE.has(w));
  if (!want.length) return null;
  let best: { score: number; hits: number; t: T } | null = null;
  for (const t of threads) {
    const label = t.label.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);
    const hits = want.filter((w) => label.includes(w)).length;
    if (!hits) continue;
    // All the words of the name, then the shorter label (the closer match), then the newer thread.
    const score = hits * 1000 - label.length + (hits === want.length ? 500 : 0);
    if (!best || score > best.score || (score === best.score && (t.lastActivityAt ?? '') > (best.t.lastActivityAt ?? ''))) best = { score, hits, t };
  }
  if (!best || best.hits * 2 < want.length) return null;
  return best.t;
}

export function createThreadDirectory(o: { db: Database.Database; finalOutput?: (terminalId: string) => string }): ThreadDirectory {
  return {
    thread(name) {
      const t = findThread(name, listThreads(o.db));
      if (!t) return null;
      let output = '';
      try { output = o.finalOutput?.(t.id) ?? ''; } catch { /* a thread with no transcript: no output */ }
      return { id: t.id, label: t.label, project: t.projectName, status: t.status, output: redactKeys(output) };
    },
  };
}
