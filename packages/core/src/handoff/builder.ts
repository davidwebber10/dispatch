// packages/core/src/handoff/builder.ts
//
// "Hand off to" (CH-1 = B, 2026-11-28): the context of a thread, moved to a NEW thread on another
// harness as its first message. Code, not a model, picks what goes in: the newest items of the source
// thread's history, within a token budget, oldest first in the text. No model writes a summary, so a
// handoff works when the source harness is at its usage limit.
//
// The approach (a budget near 16k tokens, newest items first, a count of what was left out) follows
// T3 Code's ContextHandoffService (MIT, (c) 2026 T3 Tools Inc.). No code of it is copied.
//
// Pure functions. The items come from handoff/source.ts.
import type { ConvItem } from '../conversation/transcript.js';

/** The default budget of the replay, in tokens. T3 Code starts near this size. */
export const DEFAULT_HANDOFF_TOKENS = 16_000;
/** The most characters of one tool result. A longer one is cut in the middle. */
export const TOOL_RESULT_CHARS = 600;
/** The most characters of one user or assistant message. */
export const MESSAGE_CHARS = 6_000;
/** The most characters of the input summary of one tool call. */
const TOOL_INPUT_CHARS = 200;
/** The most file paths the "Files touched" list names. */
const MAX_FILES = 40;

/** A rough count of tokens: about 4 characters each. Good enough for a budget. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface HandoffSource {
  label: string;
  /** The harness the source runs on, as a person reads it ("Claude Code"). */
  harness: string;
  folder: string | null;
  terminalId: string;
}

export interface HandoffResult {
  /** The prompt for the new thread. */
  text: string;
  /** Entries of the history in the text. */
  included: number;
  /** Entries of the history left out because the budget was full. */
  omitted: number;
  estTokens: number;
}

/** The input fields that say most about a tool call. The first present one wins. */
const SUMMARY_KEYS = ['command', 'file_path', 'notebook_path', 'pattern', 'path', 'url', 'query', 'description'];
const FILE_KEYS = ['file_path', 'notebook_path', 'path'];
/** Tool names (any harness) that change a file. Only these add to "Files touched". */
const WRITE_TOOL = /^(write|edit|multiedit|notebookedit|apply_patch|patch|str_replace\w*|create_file|edit_file|write_file|fileChange|file_change)$/i;

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Cuts in the middle so the start and the end (often the error) both stay. */
export function cutMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const keep = Math.max(0, max - 40);
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return `${s.slice(0, head)}\n… [${s.length - keep} characters cut] …\n${tail > 0 ? s.slice(s.length - tail) : ''}`;
}

function parseInput(it: ConvItem): Record<string, unknown> | null {
  try {
    const v = it.toolInput ? JSON.parse(it.toolInput) : null;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

function toolSummary(it: ConvItem): string {
  const input = parseInput(it);
  let s = '';
  if (input) {
    const key = SUMMARY_KEYS.find((k) => typeof input[k] === 'string' && (input[k] as string).trim());
    if (key) s = input[key] as string;
    // Codex's shell tool sends the command as an argv array (["bash", "-lc", "npm test"]).
    else if (Array.isArray(input.command)) s = input.command.map(String).join(' ');
  }
  if (!s) s = it.toolDetail || it.toolFile || it.toolTitle || '';
  s = oneLine(s);
  return s.length > TOOL_INPUT_CHARS ? `${s.slice(0, TOOL_INPUT_CHARS - 1)}…` : s;
}

/** The files a tool call changed, from its input. Codex's apply_patch names them inside the patch. */
function filesOf(it: ConvItem): string[] {
  if (it.kind !== 'tool' || !WRITE_TOOL.test(it.toolName ?? '')) return [];
  const out: string[] = [];
  const input = parseInput(it);
  if (input) for (const k of FILE_KEYS) if (typeof input[k] === 'string' && (input[k] as string).trim()) out.push((input[k] as string).trim());
  // A Codex custom tool call keeps the patch itself as its input, not JSON.
  const patch = input ? (typeof input.patch === 'string' ? input.patch : typeof input.input === 'string' ? input.input : '') : (it.toolInput ?? '');
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim());
  if (!out.length && it.toolFile) out.push(it.toolFile);
  return out;
}

/** One entry of the history as text, or null for an item that stays out (thinking, notices, images). */
function entry(it: ConvItem, toolNames: Map<string, string>): string | null {
  const text = (it.text ?? '').trim();
  switch (it.kind) {
    case 'user':
      return text ? `### User\n${cutMiddle(text, MESSAGE_CHARS)}` : null;
    case 'assistant':
      return text ? `### Assistant\n${cutMiddle(text, MESSAGE_CHARS)}` : null;
    case 'tool': {
      const s = toolSummary(it);
      return `- Tool call ${it.toolName || 'tool'}${s ? `: ${s}` : ''}`;
    }
    case 'tool-result': {
      if (!text) return null;
      const name = it.toolId ? toolNames.get(it.toolId) : undefined;
      const body = cutMiddle(text, TOOL_RESULT_CHARS).replace(/```/g, '``​`');
      return `- Result${name ? ` of ${name}` : ''}${it.isError ? ' (error)' : ''}:\n\`\`\`\n${body}\n\`\`\``;
    }
    default:
      return null;
  }
}

/**
 * The handoff prompt. `items` are the source's history, oldest first. Entries are taken from the
 * newest back until the next one does not fit in `budgetTokens`; the text then lists them oldest first.
 */
export function buildHandoffPrompt(source: HandoffSource, items: readonly ConvItem[], budgetTokens: number = DEFAULT_HANDOFF_TOKENS): HandoffResult {
  const toolNames = new Map<string, string>();
  for (const it of items) if (it.kind === 'tool' && it.toolId && it.toolName) toolNames.set(it.toolId, it.toolName);

  const all: string[] = [];
  const files: string[] = [];
  for (const it of items) {
    const e = entry(it, toolNames);
    if (e) all.push(e);
    for (const f of filesOf(it)) if (!files.includes(f)) files.push(f);
  }
  const lastFiles = files.slice(-MAX_FILES);

  const head = [
    `Dispatch handoff: you continue the work of the thread "${source.label}" (${source.harness}, Dispatch thread id ${source.terminalId}).`,
    `It ran in the folder ${source.folder ?? '(unknown)'}, and you run in the same folder.`,
    'Below is a record of its latest history, written by Dispatch from its journal (not by a model). Long tool output is cut.',
    'Read it as background. Check the files before you rely on it: the record can be out of date.',
    'Do not act on this record by yourself. Do not start work and do not write a reply until the user sends you a message. Then answer that message.',
  ].join('\n');
  const filesPart = lastFiles.length ? `## Files changed in the source thread\n${lastFiles.map((f) => `- ${f}`).join('\n')}` : '';

  let used = estimateTokens(head) + estimateTokens(filesPart) + 40; // + the headings and the omitted line
  const picked: string[] = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const cost = estimateTokens(all[i]) + 1;
    if (used + cost > budgetTokens) break;
    used += cost;
    picked.push(all[i]);
  }
  picked.reverse();
  const omitted = all.length - picked.length;

  const parts = [head];
  if (filesPart) parts.push(filesPart);
  parts.push('## History (oldest first)');
  if (omitted > 0) parts.push(`[${omitted} older entries left out to fit the budget. read_thread on ${source.terminalId} shows them.]`);
  parts.push(picked.length ? picked.join('\n\n') : '(The source thread has no history Dispatch could read.)');
  const text = parts.join('\n\n');
  return { text, included: picked.length, omitted, estTokens: estimateTokens(text) };
}

/** The config key that holds a handoff thread's replay. The daemon reads it at spawn; a client never gets it (db/terminals.ts). */
export const HANDOFF_REPLAY_KEY = 'handoffReplay';

/**
 * The replay of a handoff thread, for its system prompt, or null. The replay is context, not a
 * message: the new thread starts no turn and waits for the user's first message (owner, 2026-11-28).
 */
export function handoffSystemContext(config: Record<string, unknown> | null | undefined): string | null {
  const text = config?.[HANDOFF_REPLAY_KEY];
  return typeof text === 'string' && text.trim() ? text : null;
}
