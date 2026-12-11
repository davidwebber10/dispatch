import { redactKeys } from '../auth/redact-keys.js';
import type { EndlessKind, EndlessMessage, EndlessStore } from '../endless/store.js';
import { cutMiddle, logQueries, rankLog, READ_MAX_CHARS, READ_MAX_EVENTS, type LogEvent, type LogHit, type LogKind, type LogSize, type LogStats, type LogThread } from './event-log.js';

/**
 * Chat in memory: the Chat scope (spec 2026-11-17-memory-design.md, 4.4 "Chat").
 *
 * Chat keeps every message in its own append-only table (`endless_messages`, with its own full-text
 * index). Memory does not copy it: this adapter reads that table and gives it the shape of one project's
 * log with one thread, so search, ranged reads and cites work as they do for a project. Its whole history
 * is there from the start. Chat's summary tree and views are not touched.
 *
 * Who reads it: Chat itself (reader mode) and the person (the Memory view). A thread never does: a thread
 * key reads only its own project's log (MemoryService.logProject), and the Chat scope is no project.
 *
 * Left out: a tool call whose name holds "secret" and its result (EndlessStore.memoryRange). Dispatch keys
 * are redacted, as in a project's log. `memory_sql` does not run here: Chat's table is in the daemon's own
 * database, which also holds the secrets.
 */

/** The id of the Chat scope where a project id goes (routes, cites). No project id has this form. */
export const CHAT_SCOPE = 'chat';
/** The one thread of the Chat scope. */
export const CHAT_THREAD = 'chat';

const KIND: Record<EndlessKind, LogKind> = { user: 'user', unii: 'assistant', tool: 'tool_call', echo: 'tool_result', work: 'user', note: 'user' };
const iso = (ms: number | null): string | null => (ms == null ? null : new Date(ms).toISOString());
/** A Chat tool row is `<name> <input JSON>`. */
const toolOf = (m: EndlessMessage): { name: string | null; text: string } => {
  if (m.kind !== 'tool') return { name: null, text: m.text };
  const sp = m.text.indexOf(' ');
  return sp > 0 ? { name: m.text.slice(0, sp), text: m.text.slice(sp + 1) } : { name: m.text, text: '' };
};

function toEvent(m: EndlessMessage): LogEvent {
  const { name, text } = toolOf(m);
  const { text: body, cut } = cutMiddle(redactKeys(text));
  return {
    seq: m.i + 1, thread: CHAT_THREAD, ord: m.i + 1, kind: KIND[m.kind] ?? 'user', tool: name,
    callId: m.kind === 'tool' || m.kind === 'echo' ? m.ref : null, error: m.isError === true, cut, text: body, ref: `chat#${m.i}`, at: iso(m.createdAt),
  };
}

/**
 * A snippet with no part of a Dispatch key. FTS5 cuts a snippet at word edges, and `_` and `-` are edges, so a
 * snippet can start inside a key, after its prefix, where redactKeys does not see it (security review
 * 2026-12-10). Every piece of each key in the message is masked.
 */
const KEY_IN_TEXT = /(?:dtk|dck|dsk|dpk)_([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g;
export function redactSnippet(snippet: string, text: string): string {
  let out = redactKeys(snippet);
  for (const m of text.matchAll(KEY_IN_TEXT)) {
    for (const piece of m[1].split(/[_-]+/)) if (piece.length >= 4) out = out.split(piece).join('[redacted]');
  }
  return out;
}

export class ChatLog {
  constructor(private readonly store: Pick<EndlessStore, 'memoryRange' | 'memorySearch' | 'memoryStats'>) {}

  stats(): LogStats | null {
    const s = this.store.memoryStats();
    return s.messages ? { events: s.messages, threads: 1, since: iso(s.first), last: iso(s.last) } : null;
  }

  thread(): LogThread | null {
    const s = this.store.memoryStats();
    return s.messages ? { id: CHAT_THREAD, name: 'Chat', harness: 'chat', createdAt: iso(s.first), firstAt: iso(s.first), lastAt: iso(s.last), events: s.messages } : null;
  }

  /** The first and last event number of Chat's one thread (ord = message index + 1); null when it is empty. */
  ordRange(): { first: number; last: number } | null {
    const s = this.store.memoryStats();
    return s.messages ? { first: 1, last: s.maxI + 1 } : null;
  }

  size(): LogSize | null {
    const s = this.store.memoryStats();
    // Chat's messages are stored once, in Chat's own table: memory adds no file. `bytes` is their text.
    return s.messages ? { bytes: s.chars, events: s.messages, oldest: iso(s.first), textChars: s.chars, toolResultChars: s.echoChars } : null;
  }

  search(q: string, limit = 20, now = Date.now()): LogHit[] {
    const n = Math.max(1, Math.min(limit, 100));
    const queries = logQueries(q);
    if (!queries) return [];
    const seen = new Set<number>();
    const out: (LogHit & { score: number; all: boolean })[] = [];
    for (const [match, all] of [[queries.all, true], [queries.any, false]] as const) {
      if (!match) continue;
      const rows = this.store.memorySearch(match, n);
      for (const r of rows) {
        if (seen.has(r.i)) continue;
        seen.add(r.i);
        const kind = KIND[r.kind] ?? 'user';
        const at = iso(r.createdAt);
        out.push({
          project: CHAT_SCOPE, seq: r.i + 1, thread: CHAT_THREAD, threadName: 'Chat', ord: r.i + 1, kind,
          tool: r.kind === 'tool' ? r.text.split(' ', 1)[0] : null, at, snippet: redactSnippet(r.snippet, r.text), all, score: rankLog(r.score, kind, at, now),
        });
      }
      if (all && rows.length >= n) break;
    }
    return out.sort((a, b) => (a.all === b.all ? a.score - b.score : a.all ? -1 : 1)).slice(0, n).map(({ score: _s, all: _a, ...hit }) => hit);
  }

  /** Events `from`..`to` (ord = message index + 1), with the same limits as a project's log. */
  read(from: number, to: number): { events: LogEvent[]; truncated: boolean; next: number | null; last: number } {
    const last = this.store.memoryStats().maxI + 1;
    if (to < from) return { events: [], truncated: false, next: null, last };
    const rows = this.store.memoryRange(Math.max(0, from - 1), to - 1, READ_MAX_EVENTS + 1);
    const events: LogEvent[] = [];
    let chars = 0;
    let truncated = false;
    for (const m of rows) {
      const e = toEvent(m);
      if (events.length >= READ_MAX_EVENTS || (events.length > 0 && chars + e.text.length > READ_MAX_CHARS)) { truncated = true; break; }
      events.push(e);
      chars += e.text.length;
    }
    return { events, truncated, next: truncated && events.length ? events[events.length - 1].ord + 1 : null, last };
  }
}

/** What `memory_describe` gives for the Chat scope. */
export const CHAT_SCHEMA_DESCRIPTION = [
  'The Chat scope: every message of Dispatch Chat, the one ongoing conversation that spans all projects, word for word.',
  `One thread, "${CHAT_THREAD}". Event numbers (ord) are the message numbers, from 1.`,
  'Kinds: user (the person, a thread report or an import), assistant (Chat\'s words), tool_call (Chat called a tool), tool_result.',
  'memory_sql does not run here; use memory_search and memory_read_log. A secret tool\'s call and result are left out.',
].join('\n');
