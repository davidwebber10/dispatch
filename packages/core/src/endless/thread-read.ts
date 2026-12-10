// packages/core/src/endless/thread-read.ts
//
// Chat's read_thread, read_agent and list_threads (2026-12-08). Three faults made Chat see an
// empty thread where there was one:
//   1. An 8-character id prefix (the form list_threads links and labels show) matched no thread,
//      and the conversation route answers an unknown id with an empty page: it read as "no output".
//   2. `tail` went to the route as a count of transcript LINES. A Claude transcript closes a turn
//      with lines that hold no message (system, data-flow-records, api-request, queue-operation...),
//      so a small tail held only those, or only tool calls, and no text.
//   3. list_threads sent every thread (437 rows, about 101k characters).
// Here: a ref resolves to one thread or fails with a clear error; a read counts MESSAGES and pages
// back through the transcript until it has them; a list is filtered, newest first.

import type Database from 'better-sqlite3';
import type { ConvItem } from '../conversation/transcript.js';
import type { ConvPage, ConvPageOptions } from '../conversation/reader.js';

export class ThreadRefError extends Error {}

/** One thread id from a full id or a unique prefix of one (at least 4 characters). */
export function resolveThreadRef(db: Database.Database, ref: string): string {
  const want = String(ref ?? '').trim();
  if (!want) throw new ThreadRefError('id is required');
  const exact = db.prepare('SELECT id FROM terminals WHERE id = ?').get(want) as { id: string } | undefined;
  if (exact) return exact.id;
  const unknown = new ThreadRefError(`No thread has the id "${want}". Use a full id or a unique prefix of one from list_threads.`);
  // Ids are UUIDs: hex and dashes only. This also keeps LIKE wildcards out of the query.
  if (!/^[0-9a-f-]{4,}$/i.test(want)) throw unknown;
  const rows = db.prepare('SELECT id, label FROM terminals WHERE id LIKE ? ORDER BY last_activity_at DESC LIMIT 6')
    .all(`${want.toLowerCase()}%`) as { id: string; label: string }[];
  if (rows.length === 0) throw unknown;
  if (rows.length > 1) {
    const names = rows.slice(0, 5).map((r) => `${r.id} (${r.label})`).join(', ');
    throw new ThreadRefError(`The id "${want}" fits ${rows.length > 5 ? 'more than 5' : rows.length} threads: ${names}. Use a longer prefix or the full id.`);
  }
  return rows[0].id;
}

export interface ThreadMessage { role: 'user' | 'assistant'; text: string; at?: string }
export interface ThreadReadDeps {
  conversation?: (terminalId: string, opts: ConvPageOptions) => Promise<ConvPage>;
  /** The texts of the thread's last turn: the live session's, for a harness with no transcript. */
  finalOutput?: (terminalId: string) => string;
}

export const DEFAULT_TAIL = 10;
export const MAX_TAIL = 60;
const PAGE_LINES = 500;
/** At most 20,000 lines: a thread of only tool calls must not read its whole history. */
const MAX_PAGES = 40;
const USER_CHARS = 2000;

const isMessage = (it: ConvItem): boolean => (it.kind === 'user' || it.kind === 'assistant') && !!it.text?.trim();

/**
 * The thread's newest `tail` messages (the user's and the assistant's texts), oldest first, and the
 * tools it ran since the first of them. A turn in progress shows its text so far and its tools.
 */
export async function readThreadMessages(deps: ThreadReadDeps, terminalId: string, tail = DEFAULT_TAIL): Promise<{ messages: ThreadMessage[]; tools: string[] }> {
  const want = Math.min(Math.max(1, Math.floor(tail) || DEFAULT_TAIL), MAX_TAIL);
  const chunks: ConvItem[][] = [];
  let found = 0;
  if (deps.conversation) {
    let page = await deps.conversation(terminalId, { limit: PAGE_LINES });
    for (let n = 0; !page.unsupported; n++) {
      chunks.unshift(page.items);
      found += page.items.filter(isMessage).length;
      if (found >= want || !page.hasMore || page.startLine <= 0 || n + 1 >= MAX_PAGES) break;
      const before = page.startLine;
      page = await deps.conversation(terminalId, { before, limit: PAGE_LINES });
      if (page.startLine >= before) break; // no progress
    }
  }
  const items = chunks.flat();
  const idx = items.map((it, i) => (isMessage(it) ? i : -1)).filter((i) => i >= 0).slice(-want);
  const messages: ThreadMessage[] = idx.map((i) => {
    const it = items[i];
    let text = String(it.text).trim();
    if (it.kind === 'user' && text.length > USER_CHARS) text = `${text.slice(0, USER_CHARS)}… [cut: ${text.length} characters]`;
    return { role: it.kind as 'user' | 'assistant', text, ...(it.ts ? { at: it.ts } : {}) };
  });
  const from = idx.length ? idx[0] : 0;
  const tools = items.slice(from).filter((it) => it.kind === 'tool' && it.toolName).map((it) => String(it.toolName)).slice(-30);
  if (!messages.length) {
    // No transcript (Grok, OpenCode, a shell), or none on disk yet: the live session's last turn.
    let live = '';
    try { live = deps.finalOutput?.(terminalId)?.trim() ?? ''; } catch { /* no live session */ }
    if (live) messages.push({ role: 'assistant', text: live });
  }
  return { messages, tools };
}

export interface ThreadRow { id: string; project: string; projectName: string; label: string; type: string; status: string; lastActivityAt: string | null }
export interface ThreadFilter { project?: string; status?: string | string[]; since?: string; query?: string; limit?: number; all?: boolean }

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const RECENT_MS = 24 * 3600_000;
const LIVE = new Set(['working', 'needs_input']);

/** A time from "30m", "24h", "7d" (before now) or an ISO date. */
function sinceMs(since: string, now: number): number {
  const rel = /^(\d+)\s*([mhd])$/i.exec(since.trim());
  if (rel) return now - Number(rel[1]) * ({ m: 60_000, h: 3600_000, d: 86_400_000 } as Record<string, number>)[rel[2].toLowerCase()];
  const at = Date.parse(since);
  if (!Number.isFinite(at)) throw new ThreadRefError(`since must be like "30m", "24h", "7d" or an ISO date, not "${since}"`);
  return at;
}

/**
 * The threads that fit the filter, newest activity first. With no filter: the live threads (working,
 * needs_input) and the ones active in the last 24 hours, so the default answer stays small.
 */
export function filterThreads(rows: ThreadRow[], f: ThreadFilter, now = Date.now()): { threads: ThreadRow[]; total: number; matched: number; note?: string } {
  const statuses = (Array.isArray(f.status) ? f.status : f.status ? String(f.status).split(',') : []).map((s) => s.trim()).filter(Boolean);
  const project = f.project?.trim().toLowerCase() ?? '';
  const query = f.query?.trim().toLowerCase() ?? '';
  const since = f.since?.trim() ? sinceMs(f.since, now) : null;
  const filtered = !!(project || query || statuses.length || since !== null);
  const at = (r: ThreadRow) => (r.lastActivityAt ? Date.parse(r.lastActivityAt) : NaN);
  const fits = rows.filter((r) => {
    if (project && r.project.toLowerCase() !== project && !r.projectName.toLowerCase().includes(project)) return false;
    if (statuses.length && !statuses.includes(r.status)) return false;
    if (query && !r.label.toLowerCase().includes(query)) return false;
    if (since !== null && !(at(r) >= since)) return false;
    if (!filtered && !f.all && !LIVE.has(r.status) && !(at(r) >= now - RECENT_MS)) return false;
    return true;
  });
  const key = (r: ThreadRow) => (Number.isFinite(at(r)) ? at(r) : 0);
  fits.sort((a, b) => key(b) - key(a));
  const limit = Math.min(Math.max(1, Math.floor(Number(f.limit)) || DEFAULT_LIMIT), MAX_LIMIT);
  const threads = fits.slice(0, limit);
  const notes: string[] = [];
  if (!filtered && !f.all) notes.push('Only the live threads and the ones active in the last 24 hours. Filter with project, status, since or query, or pass all: true.');
  if (fits.length > threads.length) notes.push(`Showing ${threads.length} of ${fits.length}: raise limit or filter more.`);
  return { threads, total: rows.length, matched: fits.length, ...(notes.length ? { note: notes.join(' ') } : {}) };
}
