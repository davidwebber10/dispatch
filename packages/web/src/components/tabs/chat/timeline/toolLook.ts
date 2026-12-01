import type { ConvItem } from '../../../../api/types';

/**
 * Tool-call look directions (explore/tool-call-visuals, 2026-11-27). ONE switch picks how every
 * Pretty view draws its tool calls: the thread view, the worker lightbox, the Control Plane Stream
 * and Chat, for every harness. G is the default (owner 2026-11-28, DEFAULT_TOOL_LOOK); `current`
 * is the look shipped before G, and A-F stay one pick away for a preview.
 *
 * The switch: `?toolLook=<name>` in the page URL (kept in localStorage), or the localStorage key
 * `dispatch.toolLook`. `?toolLook=current` goes back. Read once per page load, so a page never
 * mixes two looks and an open call keeps its DOM node.
 */
// G (owner 2026-11-28): Compact rows on a rail; each row's own tool icon sits on the line, no dots.
export const TOOL_LOOKS = ['current', 'labeled', 'rail', 'cards', 'compact', 'spotlight', 'G'] as const;
export type ToolLook = (typeof TOOL_LOOKS)[number];

const KEY = 'dispatch.toolLook';
/** The look every Pretty view draws when the reader picked none (owner 2026-11-28: G everywhere).
 *  `?toolLook=current` still shows the look shipped before G. */
export const DEFAULT_TOOL_LOOK: ToolLook = 'G';
let cached: ToolLook | null = null;

export function toolLook(): ToolLook {
  if (cached) return cached;
  let pick: string | null = null;
  try {
    const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('toolLook') : null;
    if (q) { pick = q; localStorage.setItem(KEY, q); } else pick = localStorage.getItem(KEY);
  } catch { /* no storage: the default */ }
  if (pick === 'g') pick = 'G';
  cached = (TOOL_LOOKS as readonly string[]).includes(pick ?? '') ? (pick as ToolLook) : DEFAULT_TOOL_LOOK;
  return cached;
}
/** Tests only. */
export function setToolLookForTest(look: ToolLook | null): void { cached = look; }

// ---- Friendly names ---------------------------------------------------------------------------

/** "GoogleAnalytics" -> "Google Analytics", "claude_ai_Gmail" -> "Gmail", "plugin_playwright_playwright" -> "Playwright". */
export function friendlyServer(raw: string): string {
  let s = raw.replace(/^claude_ai_/i, '').replace(/^plugin_([^_]+)_\1$/i, '$1').replace(/^plugin_/i, '');
  s = s.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return s.split(/\s+/).map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w[0].toUpperCase() + w.slice(1))).join(' ');
}

/** "ga_run_report" on Google Analytics -> "Run report". A first word that only repeats the server
 *  (its initials "ga", or its name "acumatica") is dropped. */
export function friendlyAction(fn: string, server: string): string {
  const words = fn.replace(/([a-z])([A-Z])/g, '$1_$2').split(/[_\-\s]+/).filter(Boolean).map((w) => w.toLowerCase());
  const sw = server.toLowerCase().split(/\s+/);
  const initials = sw.map((w) => w[0]).join('');
  if (words.length > 1 && (words[0] === initials || words[0] === sw.join('') || sw.includes(words[0]))) words.shift();
  const out = words.join(' ');
  return out ? out[0].toUpperCase() + out.slice(1) : fn;
}

/** An MCP tool name split: Claude `mcp__server__tool`, Codex `mcp:server/tool`. Null: not MCP. */
export function mcpParts(name?: string): { server: string; action: string } | null {
  if (!name) return null;
  let server: string | undefined, fn: string | undefined;
  if (name.startsWith('mcp__')) { const p = name.split('__'); server = p[1]; fn = p.slice(2).join('__'); }
  else if (name.startsWith('mcp:')) { const p = name.slice(4).split('/'); server = p[0]; fn = p.slice(1).join('/'); }
  if (!server) return null;
  // Dispatch's own Inbox plugin reads as what it is.
  if (server === 'plugin-previews' || server === 'plugin_previews') return { server: 'Inbox', action: fn === 'inbox_secret' ? 'Use a secret' : 'Send a card' };
  const friendly = friendlyServer(server);
  return { server: friendly, action: friendlyAction(fn || server, friendly) };
}

// ---- Human summaries of args and results ------------------------------------------------------

export function parseObj(s?: string): Record<string, unknown> | null {
  try { const v = JSON.parse(s ?? ''); return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null; } catch { return null; }
}
const humanKey = (k: string) => {
  const w = k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().trim();
  return w ? w[0].toUpperCase() + w.slice(1) : k;
};
function humanValue(v: unknown, depth = 0): string | null {
  if (typeof v === 'string') return v.replace(/\s+/g, ' ').trim() || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    const parts = v.map((x) => humanValue(x, depth + 1)).filter((x): x is string => !!x);
    if (!parts.length) return null;
    return parts.length > 3 ? `${parts.slice(0, 3).join(', ')} +${parts.length - 3}` : parts.join(', ');
  }
  if (v && typeof v === 'object' && depth < 2) {
    const o = v as Record<string, unknown>;
    // A range reads as one: {startDate, endDate} -> "7daysAgo to today".
    const start = o.startDate ?? o.start ?? o.from; const end = o.endDate ?? o.end ?? o.to;
    if (start !== undefined && end !== undefined) return `${humanValue(start, depth + 1)} to ${humanValue(end, depth + 1)}`;
    const name = o.name ?? o.fieldName ?? o.id;
    if (typeof name === 'string') return name;
  }
  return null;
}
const PRIORITY = ['query', 'q', 'property', 'pattern', 'url', 'path', 'file_path', 'name', 'id'];

/** Up to `max` args as human pairs ({key: "Property", value: "properties/3141"}), salient first. */
export function argPairs(input?: string, max = 3): { key: string; value: string }[] {
  const o = parseObj(input);
  if (!o) return [];
  const rank = (k: string) => { const i = PRIORITY.indexOf(k); return i === -1 ? PRIORITY.length : i; };
  const out: { key: string; value: string }[] = [];
  for (const [k, v] of Object.entries(o).sort((a, b) => rank(a[0]) - rank(b[0]))) {
    const hv = humanValue(v);
    if (!hv) continue;
    out.push({ key: humanKey(k), value: hv });
    if (out.length >= max) break;
  }
  return out;
}

export type ChipTone = 'muted' | 'ok' | 'err' | 'add' | 'del' | 'warn';
export interface Chip { text: string; tone: ChipTone }

/** The first line of a failed result that says what went wrong. */
export function errorLine(text?: string): string | undefined {
  // The "Exit code 1" line is skipped: the row's exit chip says it once (owner 2026-11-30).
  const line = (text ?? '').split('\n').map((l) => l.trim()).find((l) => l && !/^<\/?tool_use_error>$/.test(l) && !EXIT_LINE.test(l));
  return line ? line.replace(/<\/?tool_use_error>/g, '').slice(0, 160) : undefined;
}

/** How big a result is, in its own unit: rows of a report, items of a list, lines of a file. */
export function resultSize(kind: string, text?: string): string | null {
  const t = (text ?? '').trim();
  if (!t) return kind === 'run' ? 'No output' : null;
  try {
    const v = JSON.parse(t);
    if (Array.isArray(v)) return `${v.length} item${v.length !== 1 ? 's' : ''}`;
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.rowCount === 'number') return `${o.rowCount} row${o.rowCount !== 1 ? 's' : ''}`;
      for (const k of ['rows', 'items', 'results', 'data', 'files', 'messages', 'events']) {
        const a = o[k];
        if (Array.isArray(a)) return `${a.length} ${k === 'data' || k === 'items' || k === 'results' ? 'item' : k.replace(/s$/, '')}${a.length !== 1 ? 's' : ''}`;
      }
      // One list field of another name ("threads"): count it in its own word.
      const lists = Object.entries(o).filter(([, a]) => Array.isArray(a)) as [string, unknown[]][];
      if (lists.length === 1) { const [k, a] = lists[0]; const w = k.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(); return `${a.length} ${a.length === 1 ? w.replace(/s$/, '') : w}`; }
      return `${Object.keys(o).length} field${Object.keys(o).length !== 1 ? 's' : ''}`;
    }
  } catch { /* not JSON */ }
  const n = t.split('\n').length;
  if (kind === 'search') return `${n} match${n !== 1 ? 'es' : ''}`;
  if (kind === 'run') return `${n} line${n !== 1 ? 's' : ''} out`;
  return `${n} line${n !== 1 ? 's' : ''}`;
}

/** The exit code a shell result states ("Exit code 2"), when it states one. */
export function exitCode(text?: string): number | null {
  const m = /exit (?:code|status)[:\s]+(\d+)/i.exec(text ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * A result that failed: its error flag, or, where the flag is lost (Chat keeps a tool result as text
 * only), a text that opens as a failure does: a `<tool_use_error>` or a non-zero "Exit code" on the
 * first line. An exit code later in the output is not a failure of this call.
 */
export function resultFailed(result?: ConvItem): boolean {
  if (!result) return false;
  if (result.isError) return true;
  const t = (result.text ?? '').trimStart();
  return t.startsWith('<tool_use_error>') || /^(?:Error: )?Exit code [1-9]\d*\b/.test(t);
}

/** The first line of a result names its exit code ("Exit code 1"): the chip says it, so the row does not. */
export const EXIT_LINE = /^(?:Error: )?exit (?:code|status)[:\s]+\d+\s*$/i;

/**
 * A shell call whose exit 1 is an answer, not a failure (owner 2026-11-30): grep, rg, find and
 * test/[ with nothing on stderr found nothing ("no match"); diff and cmp with exit 1 found a
 * difference ("differs"). The program that decides the exit is the last stage of the last command.
 * Null: a real failure, or not such a call.
 */
export function quietExit(tool?: ConvItem, result?: ConvItem): 'no match' | 'differs' | null {
  if (!tool || !result || exitCode(result.text) !== 1) return null;
  const p = parseObj(tool.toolInput) ?? {};
  const raw = typeof p.command === 'string' ? p.command : Array.isArray(p.command) ? p.command.join(' ') : tool.toolDetail ?? '';
  const cmd = raw.replace(/^(?:bash|zsh|sh) -lc /, '').replace(/^['"]|['"]$/g, '').trim();
  if (!cmd || cmd.includes('\n')) return null;
  const last = cmd.split(/&&|\|\||;/).pop()!.split('|').pop()!.trim();
  const words = last.split(/\s+/).filter((w) => !/^\w+=/.test(w) && w !== 'command' && w !== 'sudo');
  const prog = (words[0] ?? '').split('/').pop()!;
  const git = prog === 'git' ? words[1] : '';
  if (prog === 'diff' || prog === 'cmp' || git === 'diff') return 'differs';
  if (!['grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'test', '['].includes(prog) && git !== 'grep') return null;
  // Nothing past the exit line: a message there is on stderr, a real error.
  const rest = (result.text ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !EXIT_LINE.test(l));
  return rest.length === 0 ? 'no match' : null;
}

/** A call that failed in the reader's sense: its result failed and it is not a quiet exit. */
export function stepFailed(tool: ConvItem | undefined, result?: ConvItem): boolean {
  return resultFailed(result) && !quietExit(tool, result);
}

export type CallState = 'running' | 'ok' | 'error';
export function callState(result?: ConvItem, tool?: ConvItem): CallState {
  return !result ? 'running' : stepFailed(tool, result) ? 'error' : 'ok';
}

// ---- The Inbox card direction -----------------------------------------------------------------

/**
 * A second switch, apart from the look: a call that posts an Inbox card (the Inbox plugin's
 * `preview` tool) is drawn as the card it sent. `?inboxCard=1` turns it on (kept in localStorage),
 * `?inboxCard=0` off. Off by default.
 */
let inboxCached: boolean | null = null;
export function inboxCardOn(): boolean {
  if (inboxCached !== null) return inboxCached;
  let v: string | null = null;
  try {
    const q = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('inboxCard') : null;
    if (q !== null) { v = q; localStorage.setItem('dispatch.inboxCard', q); } else v = localStorage.getItem('dispatch.inboxCard');
  } catch { /* the default */ }
  inboxCached = v === '1' || v === 'on' || v === 'true';
  return inboxCached;
}
/** Tests only. */
export function setInboxCardForTest(on: boolean | null): void { inboxCached = on; }

/** The Inbox plugin's post tool, under each harness's naming: Claude `mcp__plugin-previews__preview`,
 *  Codex `mcp:plugin-previews/preview`, OpenCode `plugin-previews_preview`, an ACP title
 *  `plugin-previews/preview`, and the hosted title "Put in Inbox". */
export function isInboxSend(name?: string, title?: string): boolean {
  return /plugin-previews(?:__|\/|_|\.|:)preview$/i.test(name ?? '') || /^put in inbox$/i.test((title ?? '').trim());
}
