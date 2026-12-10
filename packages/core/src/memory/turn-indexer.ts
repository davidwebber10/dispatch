import type Database from 'better-sqlite3';
import * as store from '../db/memory.js';
import type { TranscriptLocation } from '../conversation/reader.js';
import type { MessageJournal } from '../journal/journal.js';
import { readFileIncrement, readJournalIncrement, subagentFiles } from './transcript-source.js';
import { subagentThreadId, type EventLog, type LogEventInput, type LogPosition, type ThreadSnapshot } from './event-log.js';

/**
 * The writer of the event log, L2 (spec 2026-11-17-memory-design.md, decision 9). It appends the new
 * events of a thread (words, tool calls, tool results) to its project's log file, from where the
 * thread's cursor stopped. No model is called. Events are only ever added.
 *
 * When: a thread settles (its turn ended), and once at start for every thread (the catch-up after a
 * stop). One thread at a time, with a yield to the event loop between reads.
 *
 * A thread that is off the record, or whose project is not remembered, is read but not kept: its
 * cursor moves on, so a later switch back on does not bring the words of that time in.
 * Paused or off: nothing is read, and the cursor stays (the words come in when memory goes on).
 */
export interface TurnIndexerDeps {
  db: Database.Database;
  /** The harness file of a Claude Code or Codex thread (sessions/thread-transcripts.ts). */
  locate: (terminalId: string) => TranscriptLocation | null | 'unsupported';
  journal?: MessageJournal;
  /** The project log files. */
  log: EventLog;
  /** Memory is on and not paused. */
  active: () => boolean;
  /** Off the record, or its project is not remembered: read, not kept. */
  skip: (terminalId: string) => boolean;
}

const FILE_HARNESSES = new Set(['claude-code', 'codex']);
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));

export class TurnIndexer {
  private readonly queue = new Set<string>();
  private draining: Promise<void> | null = null;

  constructor(private readonly deps: TurnIndexerDeps) {}

  /** Index this thread soon (after the threads already waiting). */
  schedule(terminalId: string): void {
    this.queue.add(terminalId);
    void this.drain();
  }

  /** Every thread of a harness that has words, once (the start catch-up). Resolves when the queue is empty. */
  catchUp(): Promise<void> {
    // Memory off or paused: no harness file is read (the person has not opted in). Turning it on calls this again.
    if (!this.deps.active()) return this.idle();
    const rows = this.deps.db.prepare("SELECT id FROM terminals WHERE type != 'shell' ORDER BY created_at ASC").all() as { id: string }[];
    for (const r of rows) this.queue.add(r.id);
    return this.drain();
  }

  /** Resolves when every scheduled thread is indexed. */
  idle(): Promise<void> { return this.draining ?? Promise.resolve(); }

  private drain(): Promise<void> {
    if (this.draining) return this.draining;
    this.draining = (async () => {
      try {
        while (this.queue.size) {
          const [id] = this.queue;
          this.queue.delete(id);
          try { await this.indexThread(id); } catch (err) { console.warn(`[memory] could not index thread ${id}:`, err); }
          await yieldToLoop();
        }
      } finally {
        this.draining = null;
      }
    })();
    return this.draining;
  }

  /**
   * Append events to the thread's project log, unless the thread is kept out. Returns how many went in.
   * `subagents`: the turns of subagents the thread ran in the same chunk, each to a log thread of its own
   * that names this thread and the tool call that started it; all in one transaction.
   */
  private keep(terminalId: string, events: LogEventInput[], pos: LogPosition, subagents?: Map<string, LogEventInput[]>): number {
    if ((!events.length && !subagents?.size) || this.deps.skip(terminalId)) return 0;
    const row = this.terminal(terminalId);
    if (!row) return 0;
    const thread: ThreadSnapshot = { id: terminalId, label: row.label, harness: row.type, createdAt: row.created_at };
    const chunks: { thread: ThreadSnapshot; events: LogEventInput[]; pos?: LogPosition }[] = [];
    for (const [call, evs] of subagents ?? []) {
      chunks.push({ thread: { id: subagentThreadId(terminalId, call), label: 'Subagent', harness: row.type, createdAt: null, parent: { thread: terminalId, call } }, events: evs });
    }
    chunks.push({ thread, events, pos }); // the thread's own chunk last: its position is the cursor's check
    return this.deps.log.appendBatch(row.session_id, chunks);
  }

  private terminal(terminalId: string): { session_id: string; type: string; label: string; created_at: string } | undefined {
    return this.deps.db.prepare('SELECT session_id, type, label, created_at FROM terminals WHERE id = ?').get(terminalId) as
      { session_id: string; type: string; label: string; created_at: string } | undefined;
  }

  /**
   * The subagent transcripts beside a thread's harness file (Claude Code keeps one file per subagent). Each
   * goes to a log thread of its own, with a cursor of its own (keyed by that log thread's id) that works as the
   * thread's: the log first, then the cursor; and a thread kept out moves the cursor on and keeps nothing.
   */
  private async keepSubagentFiles(terminalId: string, loc: TranscriptLocation): Promise<number> {
    const files = await subagentFiles(loc.file);
    const row = files.length ? this.terminal(terminalId) : undefined;
    if (!row) return 0;
    const { db } = this.deps;
    let kept = 0;
    for (const f of files) {
      const id = subagentThreadId(terminalId, f.agent);
      const snap: ThreadSnapshot = { id, label: f.label, harness: row.type, createdAt: null, parent: { thread: terminalId, call: f.parentCall } };
      for (;;) {
        if (!db.open || !this.deps.active()) return kept;
        const cur = store.getCursor(db, id);
        const pos = this.deps.log.position(row.session_id, id);
        if (pos && pos.src === cur.source && pos.offset > cur.fileOffset) { store.moveCursor(db, id, { fileOffset: pos.offset }); continue; }
        const inc = await readFileIncrement({ file: f.file, parseLine: loc.parseLine }, cur.source, cur.fileOffset);
        if (!inc || !db.open) break;
        if (inc.source === cur.source && inc.offset === cur.fileOffset) break;
        if (inc.events.length && !this.deps.skip(terminalId)) {
          kept += this.deps.log.appendBatch(row.session_id, [{ thread: snap, events: inc.events, pos: { src: inc.source, offset: inc.offset } }]);
        }
        store.moveCursor(db, id, { source: inc.source, fileOffset: inc.offset });
        if (!inc.more) break;
        await yieldToLoop();
      }
    }
    return kept;
  }

  /**
   * Where the log says this thread's newest chunk ended, when that is AFTER the cursor in the same source:
   * the daemon stopped between the log write and the cursor move. The reader then moves the cursor there and
   * does not append the chunk again.
   */
  private logAhead(terminalId: string, src: string | null, at: number): number | null {
    if (!src) return null;
    const row = this.deps.db.prepare('SELECT session_id FROM terminals WHERE id = ?').get(terminalId) as { session_id: string } | undefined;
    const pos = row ? this.deps.log.position(row.session_id, terminalId) : null;
    return pos && pos.src === src && pos.offset > at ? pos.offset : null;
  }

  /** Read the thread to its end. Returns the number of events kept. */
  async indexThread(terminalId: string): Promise<number> {
    const { db } = this.deps;
    if (!this.deps.active() || !db.open) return 0;
    const row = db.prepare('SELECT type FROM terminals WHERE id = ?').get(terminalId) as { type: string } | undefined;
    if (!row) return 0;
    let kept = 0;
    if (FILE_HARNESSES.has(row.type)) {
      const loc = this.deps.locate(terminalId);
      if (!loc || loc === 'unsupported') return 0;
      for (;;) {
        const cur = store.getCursor(db, terminalId);
        const ahead = this.logAhead(terminalId, cur.source, cur.fileOffset);
        if (ahead !== null) { store.moveCursor(db, terminalId, { fileOffset: ahead }); continue; }
        const inc = await readFileIncrement(loc, cur.source, cur.fileOffset);
        if (!inc || !db.open) break;
        if (inc.source === cur.source && inc.offset === cur.fileOffset) break;
        // The log first (with the chunk's end, in one transaction), then the cursor: a stop in between
        // finds the log ahead of the cursor next time, and the chunk is not appended again.
        kept += this.keep(terminalId, inc.events, { src: inc.source, offset: inc.offset });
        store.moveCursor(db, terminalId, { source: inc.source, fileOffset: inc.offset });
        if (!inc.more) break;
        await yieldToLoop();
      }
      if (db.open) kept += await this.keepSubagentFiles(terminalId, loc);
      return kept;
    }
    const journal = this.deps.journal;
    if (!journal) return 0;
    for (;;) {
      const cur = store.getCursor(db, terminalId);
      const ahead = this.logAhead(terminalId, 'journal', cur.lastSeq);
      if (ahead !== null) { store.moveCursor(db, terminalId, { lastSeq: ahead, source: 'journal' }); continue; }
      const inc = readJournalIncrement(journal, terminalId, cur.lastSeq);
      if (inc.lastSeq === cur.lastSeq) return kept;
      kept += this.keep(terminalId, inc.events, { src: 'journal', offset: inc.lastSeq }, inc.subagents);
      store.moveCursor(db, terminalId, { lastSeq: inc.lastSeq, source: 'journal' });
      if (!inc.more) return kept;
      await yieldToLoop();
    }
  }
}
