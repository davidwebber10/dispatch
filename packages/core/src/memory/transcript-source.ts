import fs from 'node:fs';
import path from 'node:path';
import type { ConvItem } from '../conversation/transcript.js';
import type { TranscriptLocation } from '../conversation/reader.js';
import { TRANSCRIPT_OPEN_FLAGS, openedTranscriptTrusted } from '../conversation/transcript-trust.js';
import type { MessageJournal, JournalItem } from '../journal/journal.js';
import type { LogEventInput } from './event-log.js';

/**
 * The new events of one thread, from where its cursor stopped, for the event log (memory/event-log.ts).
 * Kept: the person's words, the agent's words, each tool call (name and input as JSON) and each tool
 * result, verbatim. Not kept: thinking, images, and the harness's own context items and notices (the
 * line parsers and the journal recorder already mark those).
 *
 *   A Claude Code or Codex thread (terminal or Pretty): its harness file (Claude JSONL, Codex rollout),
 *   by byte offset. The file is complete and Dispatch never trims it.
 *   Any other harness (Grok, OpenCode): the message journal, by seq.
 */

/** At most this much of a file is read in one pass; the next pass goes on from there. */
export const FILE_CHUNK_BYTES = 4 * 1024 * 1024;

export interface FileIncrement { events: LogEventInput[]; source: string; offset: number; more: boolean }

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- a harness's own JSON line

const json = (v: unknown): string => {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v ?? {}); } catch { return String(v); }
};

/**
 * The raw tool blocks of one line, in order, so the parsed items get the exact input JSON and the call id
 * (the parsers keep a display form: Bash shows its bare command, and Codex items carry no call id).
 */
function rawTools(raw: Raw | null): { calls: { id?: string; name?: string; input: string }[]; results: { id?: string }[] } {
  const calls: { id?: string; name?: string; input: string }[] = [];
  const results: { id?: string }[] = [];
  if (!raw) return { calls, results };
  const content = raw.message?.content;
  if (Array.isArray(content)) { // Claude
    for (const b of content) {
      if (b?.type === 'tool_use') calls.push({ id: typeof b.id === 'string' ? b.id : undefined, name: b.name, input: json(b.input) });
      else if (b?.type === 'tool_result') results.push({ id: typeof b.tool_use_id === 'string' ? b.tool_use_id : undefined });
    }
  }
  const p = raw.type === 'response_item' ? raw.payload : null; // Codex
  if (p && typeof p === 'object') {
    const id = typeof p.call_id === 'string' ? p.call_id : undefined;
    if (p.type === 'function_call') calls.push({ id, name: p.name, input: typeof p.arguments === 'string' ? p.arguments : json(p.arguments) });
    else if (p.type === 'custom_tool_call') calls.push({ id, name: p.name, input: typeof p.input === 'string' ? p.input : json(p.input) });
    else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') results.push({ id });
  }
  return { calls, results };
}

/** The log events of one line of a harness file. */
export function eventsOfLine(line: string, parseLine: (l: string) => ConvItem[], fallbackRef: string): LogEventInput[] {
  const items = parseLine(line);
  if (!items.length) return [];
  let raw: Raw | null = null;
  if (items.some((i) => i.kind === 'tool' || i.kind === 'tool-result')) { try { raw = JSON.parse(line); } catch { raw = null; } }
  const { calls, results } = rawTools(raw);
  let c = 0;
  let r = 0;
  const out: LogEventInput[] = [];
  for (const item of items) {
    const ref = item.uuid ?? fallbackRef;
    const at = item.ts ?? null;
    if ((item.kind === 'user' || item.kind === 'assistant') && item.text?.trim()) {
      out.push({ kind: item.kind, text: item.text, ref, at });
    } else if (item.kind === 'tool') {
      const rawCall = calls[c++];
      out.push({ kind: 'tool_call', toolName: item.toolName ?? rawCall?.name ?? 'tool', callId: item.toolId ?? rawCall?.id ?? null, text: rawCall?.input ?? item.toolInput ?? '', ref, at });
    } else if (item.kind === 'tool-result') {
      const rawResult = results[r++];
      out.push({ kind: 'tool_result', callId: item.toolId ?? rawResult?.id ?? null, isError: item.isError === true, text: item.text ?? '', ref, at });
    }
  }
  return out;
}

/**
 * Read the complete lines of `loc.file` after `offset` (at most FILE_CHUNK_BYTES). A file other than the
 * cursor's `source`, or one shorter than the offset (replaced), is read from its start (a resumed Claude
 * session's new file repeats old lines with their ids; EventLog.append leaves those out). Null when the
 * file cannot be opened as a trusted transcript.
 */
export async function readFileIncrement(loc: TranscriptLocation, source: string | null, offset: number): Promise<FileIncrement | null> {
  let fh: fs.promises.FileHandle;
  // O_NONBLOCK: a FIFO in a transcript's place never blocks the reader (security review 2026-12-10).
  try { fh = await fs.promises.open(loc.file, READ_FLAGS); } catch { return null; }
  try {
    const st = await fh.stat();
    if (!openedTranscriptTrusted(st)) return null;
    let start = source === loc.file ? offset : 0;
    if (start > st.size) start = 0;
    const length = Math.min(st.size - start, FILE_CHUNK_BYTES);
    if (length <= 0) return { events: [], source: loc.file, offset: start, more: false };
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    // Only whole lines: a line that the harness is still writing waits for the next pass.
    const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (end < 0) return { events: [], source: loc.file, offset: start, more: false };
    const text = buf.subarray(0, end + 1).toString('utf8');
    const events: LogEventInput[] = [];
    let at = start;
    for (const line of text.split('\n')) {
      const lineStart = at;
      at += Buffer.byteLength(line, 'utf8') + 1;
      if (!line.trim()) continue;
      events.push(...eventsOfLine(line, loc.parseLine, `@${lineStart}`));
    }
    const next = start + end + 1;
    return { events, source: loc.file, offset: next, more: next < st.size };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c: any) => (typeof c === 'string' ? c : typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('\n');
  if (content == null) return '';
  return json(content);
}

/** The id of the tool call whose subagent wrote this journal item; null for the thread's own items. */
export function journalSubagentOf(item: JournalItem): string | null {
  const p = item.payload as Raw | null;
  return p && typeof p.parent_tool_use_id === 'string' && p.parent_tool_use_id ? p.parent_tool_use_id : null;
}

/** The log events of one journal item (a Claude-shaped frame), the thread's own or a subagent's. */
export function eventsOfJournalItem(item: JournalItem): LogEventInput[] {
  if (item.kind !== 'user' && item.kind !== 'assistant' && item.kind !== 'tool') return [];
  const p = item.payload as Raw | null;
  if (!p) return [];
  const role: 'user' | 'assistant' = p.type === 'assistant' || p.message?.role === 'assistant' ? 'assistant' : item.kind === 'assistant' ? 'assistant' : 'user';
  const ref = `#${item.seq}`;
  const at = item.at;
  const c = p.message?.content;
  if (typeof c === 'string') return c.trim() && item.kind !== 'tool' ? [{ kind: role, text: c, ref, at }] : [];
  if (!Array.isArray(c)) return [];
  const out: LogEventInput[] = [];
  const texts: string[] = [];
  const flush = () => { if (texts.length) { out.push({ kind: role, text: texts.join('\n'), ref, at }); texts.length = 0; } };
  for (const b of c) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) texts.push(b.text);
    else if (b.type === 'tool_use') { flush(); out.push({ kind: 'tool_call', toolName: typeof b.name === 'string' ? b.name : 'tool', callId: typeof b.id === 'string' ? b.id : null, text: json(b.input), ref, at }); }
    else if (b.type === 'tool_result') { flush(); out.push({ kind: 'tool_result', callId: typeof b.tool_use_id === 'string' ? b.tool_use_id : null, isError: b.is_error === true, text: resultText(b.content), ref, at }); }
  }
  flush();
  return out;
}

/**
 * The journal rows after `afterSeq` (at most `limit`), as events, with the seq to store. A subagent's items
 * (a frame with `parent_tool_use_id`) go to `subagents`, keyed by the id of the tool call that started it.
 */
export function readJournalIncrement(journal: MessageJournal, terminalId: string, afterSeq: number, limit = 500): { events: LogEventInput[]; subagents: Map<string, LogEventInput[]>; lastSeq: number; more: boolean } {
  const page = journal.page(terminalId, { afterSeq, limit });
  const events: LogEventInput[] = [];
  const subagents = new Map<string, LogEventInput[]>();
  let lastSeq = afterSeq;
  for (const item of page.items) {
    lastSeq = Math.max(lastSeq, item.seq);
    const parent = journalSubagentOf(item);
    const out = eventsOfJournalItem(item);
    if (!out.length) continue;
    if (parent) subagents.set(parent, [...(subagents.get(parent) ?? []), ...out]);
    else events.push(...out);
  }
  return { events, subagents, lastSeq, more: page.hasMore };
}

/** A Claude Code subagent transcript beside its thread's file: `<session>/subagents/agent-<id>.jsonl`. */
export interface SubagentFile { agent: string; file: string; label: string; parentCall: string | null }

/** Most bytes of a subagent's `.meta.json` that are read. */
const META_MAX_BYTES = 64 * 1024;
const READ_FLAGS = TRANSCRIPT_OPEN_FLAGS | (fs.constants.O_NONBLOCK ?? 0);

/** A small JSON file read through one descriptor: never a link, never a FIFO, a plain file of at most `max` bytes. */
async function readSmallJson(file: string, max: number): Promise<Raw | null> {
  let fh: fs.promises.FileHandle;
  try { fh = await fs.promises.open(file, READ_FLAGS); } catch { return null; }
  try {
    const st = await fh.stat();
    if (!openedTranscriptTrusted(st) || st.size > max) return null;
    const buf = Buffer.alloc(st.size);
    const { bytesRead } = await fh.read(buf, 0, st.size, 0);
    const v = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Raw : null;
  } catch { return null; } finally { await fh.close().catch(() => {}); }
}

/** True when `p` is a real folder (not a link). */
async function realDir(p: string): Promise<boolean> {
  try { return (await fs.promises.lstat(p)).isDirectory(); } catch { return false; }
}

/**
 * The subagent transcripts of a thread's harness file, when the harness keeps them beside it (Claude Code:
 * `<file without .jsonl>/subagents/agent-<id>.jsonl`, with `agent-<id>.meta.json` naming the parent's tool call).
 * Empty for any other file. A link is never followed.
 */
export async function subagentFiles(file: string): Promise<SubagentFile[]> {
  if (!file.endsWith('.jsonl')) return [];
  const session = file.slice(0, -'.jsonl'.length);
  const dir = `${session}/subagents`;
  // Neither folder may be a link, and each one must resolve inside the transcript's own folder.
  if (!(await realDir(session)) || !(await realDir(dir))) return [];
  let names: string[];
  let home: string;
  try {
    home = await fs.promises.realpath(path.dirname(file));
    if (!(await fs.promises.realpath(dir)).startsWith(home + path.sep)) return [];
    names = await fs.promises.readdir(dir);
  } catch { return []; }
  const out: SubagentFile[] = [];
  for (const name of names.sort()) {
    const m = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/.exec(name);
    if (!m) continue;
    // A plain file of this user (never a link, a FIFO or a device), inside the transcript's folder.
    try {
      const st = await fs.promises.lstat(`${dir}/${name}`);
      if (!openedTranscriptTrusted(st)) continue;
    } catch { continue; }
    // The meta file through one descriptor: no link is followed. No meta: the subagent still goes in, with no link to its call.
    const meta: Raw = (await readSmallJson(`${dir}/agent-${m[1]}.meta.json`, META_MAX_BYTES)) ?? {};
    const label = typeof meta.description === 'string' && meta.description.trim() ? meta.description.trim()
      : typeof meta.agentType === 'string' && meta.agentType ? meta.agentType : 'Subagent';
    out.push({ agent: m[1], file: `${dir}/${name}`, label: `Subagent: ${label}`.slice(0, 200), parentCall: typeof meta.toolUseId === 'string' ? meta.toolUseId : null });
  }
  return out;
}
