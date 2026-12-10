// packages/core/src/handoff/source.ts
//
// The history of a source thread for "Hand off to" (see builder.ts), as ConvItems, oldest first, for
// every harness:
//   - Claude Code and Codex keep a transcript on disk (claude JSONL, codex rollout). The
//     conversation reader pages it (sessions/thread-transcripts.ts).
//   - Every Pretty thread (Grok, OpenCode, and Claude/Codex in Pretty) has the message journal, whose
//     payloads are Claude-shaped wire events (journal/recorder.ts). A thread with no transcript, or
//     an empty one, reads the journal.
import type { ConvItem } from '../conversation/transcript.js';
import { parseClaudeTranscript } from '../conversation/transcript.js';
import type { ConvPage, ConvPageOptions } from '../conversation/reader.js';
import type { JournalItem } from '../journal/journal.js';

/** Harnesses with a transcript on disk. */
const TRANSCRIPT_TYPES = new Set(['claude-code', 'codex']);
/** Stop reading older pages when this many characters are in: about 4x the default budget. */
const ENOUGH_CHARS = 256 * 1024;
const PAGE = 300;
const MAX_PAGES = 40;

export interface HandoffSourceDeps {
  getConversation(terminalId: string, opts: ConvPageOptions): Promise<ConvPage>;
  /** A page of the journal, oldest first; `beforeSeq` for older rows. */
  journalPage(terminalId: string, opts: { limit: number; beforeSeq?: number }): { items: JournalItem[]; hasMore?: boolean };
}

const size = (it: ConvItem): number => (it.text?.length ?? 0) + (it.toolInput?.length ?? 0);

async function fromTranscript(deps: HandoffSourceDeps, terminalId: string): Promise<ConvItem[]> {
  const chunks: ConvItem[][] = [];
  let chars = 0;
  let p = await deps.getConversation(terminalId, { limit: PAGE });
  if (p.unsupported) return [];
  for (let n = 0; ; n++) {
    chunks.push(p.items);
    for (const it of p.items) chars += size(it);
    if (!p.hasMore || p.startLine <= 0 || chars >= ENOUGH_CHARS || n + 1 >= MAX_PAGES) break;
    const before = p.startLine;
    p = await deps.getConversation(terminalId, { before, limit: PAGE });
    if (p.startLine >= before) break; // no progress
  }
  return chunks.reverse().flat();
}

/** The ConvItems of journal rows. A context row (a reminder the harness wrote) and a notice stay out. */
export function journalItemsToConv(rows: readonly JournalItem[]): ConvItem[] {
  const out: ConvItem[] = [];
  for (const row of rows) {
    if (row.kind !== 'user' && row.kind !== 'assistant' && row.kind !== 'tool') continue;
    if (!row.payload || typeof row.payload !== 'object') continue;
    // A subagent's own frames (Claude Task) are its internals, not the thread's conversation.
    if ((row.payload as { parent_tool_use_id?: unknown }).parent_tool_use_id) continue;
    out.push(...parseClaudeTranscript(JSON.stringify(row.payload)));
  }
  return out;
}

function fromJournal(deps: HandoffSourceDeps, terminalId: string): ConvItem[] {
  const chunks: JournalItem[][] = [];
  let chars = 0;
  let before: number | undefined;
  for (let n = 0; n < MAX_PAGES; n++) {
    let page: { items: JournalItem[]; hasMore?: boolean };
    try { page = deps.journalPage(terminalId, { limit: PAGE, ...(before !== undefined ? { beforeSeq: before } : {}) }); } catch { break; }
    if (!page.items.length) break;
    chunks.push(page.items);
    for (const r of page.items) chars += JSON.stringify(r.payload ?? '').length / 2; // a payload is about half markup
    if (!page.hasMore || chars >= ENOUGH_CHARS) break;
    const oldest = page.items[0].seq;
    if (before !== undefined && oldest >= before) break;
    before = oldest;
  }
  return journalItemsToConv(chunks.reverse().flat());
}

/** The source thread's history, oldest first. Empty when nothing can be read. */
export async function loadHandoffItems(deps: HandoffSourceDeps, terminalId: string, type: string): Promise<ConvItem[]> {
  if (TRANSCRIPT_TYPES.has(type)) {
    try {
      const items = await fromTranscript(deps, terminalId);
      if (items.some((it) => it.kind === 'user' || it.kind === 'assistant')) return items;
    } catch { /* fall through to the journal */ }
  }
  return fromJournal(deps, terminalId);
}
