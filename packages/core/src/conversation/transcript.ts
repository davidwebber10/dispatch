/**
 * Parses Claude Code's interactive session transcript JSONL
 * (~/.claude/projects/<enc-cwd>/<sessionId>.jsonl) into a flat conversation for
 * Normal Mode. Each line is an independent JSON entry; we keep the human prompts,
 * assistant text/thinking, tool calls and tool results, and skip the bookkeeping
 * entries (mode/permission-mode/file-history-snapshot, isMeta users, and most attachments —
 * EXCEPT `queued_command` attachments, which are the human's own MID-TURN posts and must
 * render as user turns; see the queued_command branch in parseEntry).
 */

import { classifyUserText, CONTEXT_NOTICE, SENT_MARK, isTaskNotification } from './task-notification.js';

export interface ConvItem {
  /** 'notice' — a system-injected event Claude Code writes as a `user` line but which is not
   *  the human speaking (today: background-task completions, see task-notification.ts). The
   *  View renders it as a muted inline row, never a user bubble; `text` is the summary only. */
  kind: 'user' | 'assistant' | 'thinking' | 'tool' | 'tool-result' | 'notice' | 'image';
  text?: string;
  toolName?: string;
  toolTitle?: string;
  toolDetail?: string;
  /** tool_use block id (kind 'tool') / tool_use_id (kind 'tool-result'). Carrying the id lets
   *  the web pair a call with its result POSITION-INDEPENDENTLY — required for Grok/ACP
   *  transcripts, which interleave thinking blocks between a tool_use and its tool_result, so
   *  the web's adjacency fallback (its only option when ids are absent) pairs nothing and every
   *  reloaded call renders permanently "running…". */
  toolId?: string;
  isError?: boolean;
  ts?: string;
  uuid?: string;
  line?: number;       // source JSONL line index (set by the caller; enables jump-to)
  toolInput?: string;  // the tool call's raw arguments (pretty JSON), for the Input tab
  toolFile?: string;   // file path argument, for output-language inference
  /** Who sent a 'user'-kind item — set by the caller (SessionService.getConversation) from
   *  the durable message_source table, since the raw transcript line itself has no such
   *  field (see db/message-source.ts). Undefined for untagged/legacy turns — renders as a
   *  plain "You" bubble, same as today. */
  source?: 'user' | 'coordinator' | 'viewer' | 'mcp';
  /** The shared viewer who wrote a `viewer`-source item (message_source.name). */
  viewerName?: string;
  /** image (kind 'image') — a pasted picture recovered from a mid-turn `queued_command`
   *  attachment. `imageUrl` is a data: URI (inline base64) or a remote URL. `imageFromUser`
   *  right-aligns it with the human's turn (matches the web ConvItem twin in api/types.ts). */
  imageUrl?: string;
  imageMime?: string;
  imageFromUser?: boolean;
}

export function parseClaudeTranscript(text: string): ConvItem[] {
  const items: ConvItem[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: any;
    try { obj = JSON.parse(trimmed); } catch { continue; } // partial/garbled line
    items.push(...parseEntry(obj));
  }
  return items;
}

function parseEntry(o: any): ConvItem[] {
  if (!o || typeof o !== 'object') return [];
  const ts = str(o.timestamp);
  const uuid = str(o.uuid);
  const msg = o.message;

  if (o.type === 'user' && msg) {
    if (o.isMeta) return []; // injected context / system reminders
    const c = msg.content;
    if (typeof c === 'string') {
      if (!c.trim()) return [];
      const it = userOrNotice(c, ts, uuid, o);
      return it ? [it] : [];
    }
    if (Array.isArray(c)) {
      const out: ConvItem[] = [];
      for (const b of c) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const it = userOrNotice(b.text, ts, uuid, o);
          if (it) out.push(it);
        } else if (b.type === 'tool_result') {
          out.push({ kind: 'tool-result', toolId: str(b.tool_use_id), text: stringifyContent(b.content), isError: b.is_error === true, ts, uuid });
        } else if (b.type === 'image') {
          // A user-attached image on a NORMAL turn (not the queued_command shape below).
          // Dropping these was why a sent screenshot vanished — and so couldn't be tapped —
          // once the view rebuilt from disk instead of the live echo (reported 2026-08-16).
          const img = imageItem(b);
          if (img) out.push({ ...img, ts, uuid });
        }
      }
      return out;
    }
    return [];
  }

  if (o.type === 'assistant' && msg && Array.isArray(msg.content)) {
    const out: ConvItem[] = [];
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ kind: 'assistant', text: b.text, ts, uuid });
      } else if (b.type === 'thinking') {
        out.push({ kind: 'thinking', text: str(b.thinking), ts, uuid });
      } else if (b.type === 'tool_use') {
        const name = str(b.name) ?? 'tool';
        const file = b.input?.file_path ?? b.input?.path ?? b.input?.notebook_path;
        out.push({
          kind: 'tool', toolId: str(b.id), toolName: name, toolTitle: toolTitle(name, b.input), toolDetail: toolDetail(name, b.input),
          toolInput: toolInputString(name, b.input), toolFile: file ? String(file) : undefined, ts, uuid,
        });
      }
    }
    return out;
  }

  // Mid-turn user posts: a message sent while the assistant was working is persisted NOT as a
  // `user` turn but as a `queued_command` attachment (its text + any pasted images in
  // attachment.prompt — verified against real transcripts). Skipping it, as the generic
  // bookkeeping-attachment case does, is exactly why mid-turn posts vanish when the view
  // rebuilds from disk even though the live view showed them (the daemon echoes each send).
  // `commandMode: 'prompt'` scopes this to real typed prompts, not queued slash-commands.
  if (o.type === 'attachment' && o.attachment?.type === 'queued_command' && o.attachment.commandMode === 'prompt') {
    const p = o.attachment.prompt;
    if (typeof p === 'string') {
      if (!p.trim()) return [];
      const it = userOrNotice(p, ts, uuid, o);
      return it ? [it] : [];
    }
    if (Array.isArray(p)) {
      const out: ConvItem[] = [];
      for (const b of p) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const it = userOrNotice(b.text, ts, uuid, o);
          if (it) out.push(it);
        } else if (b.type === 'image') {
          const img = imageItem(b);
          if (img) out.push({ ...img, ts, uuid });
        }
      }
      return out;
    }
    return [];
  }

  return [];
}

/**
 * A pasted image block from a queued_command's prompt → a user-attached 'image' ConvItem.
 * Inline base64 becomes a data: URI; a remote URL is used verbatim. A local path ref is
 * skipped — the REST parser has no session to build the sandboxed byte route (the live ws
 * path resolves those), matching this parser's existing no-images-for-paths stance.
 */
function imageItem(b: any): ConvItem | undefined {
  const src = b?.source ?? {};
  if (src.type === 'base64' && src.data) {
    const mime = str(src.media_type) || 'image/png';
    return { kind: 'image', imageUrl: `data:${mime};base64,${src.data}`, imageMime: mime, imageFromUser: true };
  }
  if ((src.type === 'url' || src.type === 'uri') && (src.url || src.uri)) {
    return { kind: 'image', imageUrl: str(src.url) ?? str(src.uri), imageFromUser: true };
  }
  return undefined;
}

/**
 * Classify one `user`-role text body (see classifyUserText). Claude Code writes two kinds of
 * non-human turn on this same line type with no `isMeta` flag for the guard above to catch:
 * background-task completions (`<task-notification>`) and slash-command echoes (e.g.
 * `<local-command-stdout>Compacted</local-command-stdout>`). Both would otherwise render as a
 * user bubble full of raw XML. A task notification and a command echo with output are demoted
 * to a muted 'notice' (the notification is what CAUSES the assistant's next action; a `/compact`
 * echo is a useful "this happened here" marker); a contentless echo is dropped → null.
 */
function userOrNotice(text: string, ts?: string, uuid?: string, line?: any): ConvItem | null {
  // A message someone SENT (an event that carries the daemon's mark) is the sender's words, shown as written.
  if (line && line[SENT_MARK] === true) return { kind: 'user', text, ts, uuid };
  const c = classifyUserText(text);
  // A task notification is the CLI's only when the line says so (origin.kind, written on disk by the CLI):
  // otherwise the text is someone's message that looks like one, shown as written.
  if (c.kind === 'notice' && isTaskNotification(text) && line?.origin?.kind !== 'task-notification') return { kind: 'user', text, ts, uuid };
  // Harness context (a system reminder, a caveat): a muted line, never a bubble, never nothing.
  if (c.kind === 'context') return { kind: 'notice', text: CONTEXT_NOTICE, ts, uuid };
  // A command echo: a muted line with ALL of its text (no tag hides words; a contentless echo is not dropped).
  if (c.kind === 'drop' || c.kind === 'notice') {
    const all = c.kind === 'notice' && isTaskNotification(text) ? c.text : collapseTags(text);
    return all ? { kind: 'notice', text: all, ts, uuid } : null;
  }
  return { kind: 'user', text, ts, uuid };
}

/** The words of a body of tags: every tag removed, white space collapsed. */
function collapseTags(text: string): string {
  return text.replace(/<\/?[A-Za-z][\w-]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function toolTitle(name: string, input: any): string {
  if (name === 'TodoWrite') return 'Updated plan';
  const file = input?.file_path ?? input?.path ?? input?.notebook_path;
  if (file) return `${name} ${basename(String(file))}`;
  return name;
}

function toolDetail(name: string, input: any): string | undefined {
  if (input == null) return undefined;
  if (typeof input === 'string') return truncate(input, 240);
  if (name === 'Bash') return truncate(str(input.command) ?? '', 240);
  if (input.file_path || input.path) return str(input.file_path ?? input.path);
  if (input.pattern) return `pattern: ${truncate(String(input.pattern), 160)}`;
  if (input.url) return str(input.url);
  if (input.description) return truncate(String(input.description), 160);
  try { return truncate(JSON.stringify(input), 240); } catch { return undefined; }
}

// The tool call's arguments, for the Input tab. Bash shows the bare command;
// everything else shows pretty-printed JSON.
function toolInputString(name: string, input: any): string | undefined {
  if (input == null) return undefined;
  if (typeof input === 'string') return input;
  if (name === 'Bash' && typeof input.command === 'string') return input.command;
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
}

function stringifyContent(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c?.type === 'text' ? c.text : c?.text ?? '')).filter(Boolean).join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

function basename(p: string): string {
  const parts = p.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}
function truncate(s: string, n: number): string { return s.length <= n ? s : s.slice(0, n - 1) + '…'; }
function str(v: unknown): string | undefined { return typeof v === 'string' ? v : undefined; }
