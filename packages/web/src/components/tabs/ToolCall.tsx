import { CaretRight, FileText } from '@phosphor-icons/react';
import type { ConvItem } from '../../api/types';
import { langFromPath } from '../../lib/markdown';
import { HighlightedCode } from '../HighlightedCode';
import { partAttr, partName, openAttr, TOGGLE_ATTR } from '../../share/presence/parts';
import { getToolView, parseToolInput } from './toolviews/registry';
import { can } from '../../lib/profile';
import { useToolExpanded, useToolTab, uiKeyOf } from '../../hooks/useToolUIState';
import { fontVar } from '../../lib/fontSize';
import { askLook } from './chat/askLook';
import { ConnectCard } from '../connections/ConnectCard';
import { notConnectedOf } from '../../stores/osConnections';
import { toolLook } from './chat/timeline/toolLook';
import { LookToolRow, callFrameStyle, shelfMargin } from './chat/timeline/toolLookViews';
import { useToolCallsView } from '../../lib/toolCallsMode';
import { openKey, openKeyAttr, useSharedOpen } from '../../share/openSync';

/**
 * One mono glyph per tool family (2026-08-16 pretty-chat redesign): the leading column of a
 * machinery row identifies the KIND of call at a glance — $ shell, ≡ read, ✎ edit, ⌕ search,
 * ◇ subagent, ⚙ everything else — the way a prompt char identifies a terminal line.
 */
export function toolGlyph(name?: string): string {
  const n = (name ?? '').toLowerCase();
  if (n === 'bash' || n.endsWith('shell') || n === 'run_terminal_command') return '$';
  if (n === 'read' || n === 'notebookread' || n === 'read_file') return '≡';
  if (n === 'edit' || n === 'write' || n === 'notebookedit' || n === 'search_replace' || n === 'multiedit') return '✎';
  if (n === 'grep' || n === 'glob' || n === 'websearch' || n.includes('search')) return '⌕';
  if (n === 'task' || n === 'agent') return '◇';
  return '⚙';
}

/**
 * Human arg summary for a machinery row. Raw JSON inputs — `{"query":"x","limit":5}`,
 * the shape every MCP tool and most built-ins send — read as noise in a one-line row, so
 * an object input becomes up to three `key: value` pairs (salient keys first, nested
 * objects skipped) joined with `·`. A non-JSON detail (Bash commands, extracted paths)
 * passes through untouched.
 */
export function inputSummary(tool: Pick<ConvItem, 'toolDetail' | 'toolInput'>): string | undefined {
  const detail = tool.toolDetail;
  if (detail && !detail.trimStart().startsWith('{')) return detail;
  const raw = tool.toolInput;
  if (!raw?.trim()) return detail;
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return detail ?? undefined; }
  if (input == null || typeof input !== 'object' || Array.isArray(input)) return detail ?? undefined;
  const scalar = (v: unknown): string | null => {
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' || typeof x === 'number')) return v.join(' ');
    return null; // nested object / empty array → not row material
  };
  const PRIORITY = ['command', 'file_path', 'path', 'pattern', 'query', 'q', 'url', 'prompt', 'description', 'name'];
  const rank = (k: string) => { const i = PRIORITY.indexOf(k); return i === -1 ? PRIORITY.length : i; };
  const parts: string[] = [];
  for (const [k, v] of Object.entries(input as Record<string, unknown>).sort((a, b) => rank(a[0]) - rank(b[0]))) {
    const s = scalar(v);
    if (s == null || s === '') continue;
    const flat = s.replace(/\s+/g, ' ');
    parts.push(`${k}: ${flat.length > 80 ? `${flat.slice(0, 79)}…` : flat}`);
    if (parts.length >= 3) break;
  }
  return parts.length ? parts.join(' · ') : detail;
}

/**
 * Best-effort +added −removed for an Edit/Write/MultiEdit input, for the row's right meta —
 * the design's `+33 −9`. Line counts of new_string vs old_string; a Write is all additions.
 * Null for anything unparseable: the meta then falls back to output lines, never a fake stat.
 */
export function editDiffStat(toolName?: string, toolInput?: string): { add: number; del: number } | null {
  const n = (toolName ?? '').toLowerCase();
  if (!['edit', 'write', 'notebookedit', 'multiedit'].includes(n) || !toolInput) return null;
  try {
    const p = JSON.parse(toolInput) as { old_string?: string; new_string?: string; content?: string; edits?: { old_string?: string; new_string?: string }[] };
    const count = (s?: string) => (s ? s.split('\n').length : 0);
    if (n === 'write') return p.content !== undefined ? { add: count(p.content), del: 0 } : null;
    const edits = Array.isArray(p.edits) ? p.edits : [{ old_string: p.old_string, new_string: p.new_string }];
    let add = 0;
    let del = 0;
    for (const e of edits) {
      if (e.old_string === undefined && e.new_string === undefined) return null;
      add += count(e.new_string);
      del += count(e.old_string);
    }
    return { add, del };
  } catch {
    return null;
  }
}

/** A tool call: single-line summary; expand to an Input/Output tabbed, syntax-
 *  highlighted shelf. If it references a file, the shelf offers "View file".
 *  Recognized tools (query, edit, todo, web) get a rich body via the registry;
 *  everything else falls back to the generic Input/Output panel. */
export function ToolCall({ tool, result, onViewFile }: { tool: ConvItem; result?: ConvItem; onViewFile?: (path: string) => void }) {
  // Keyed by the tool's OWN stable id (never the paired result's) — see useToolUIState's
  // doc comment for why this must survive a remount instead of living in plain useState.
  // `toolId ?? uuid` (not the reverse): useStructuredChat upgrades EVERY content block of
  // an assistant message to that message's single `uuid` once the whole-message event
  // lands, so in a settled message with parallel tool calls every ToolCall would otherwise
  // share one expansion key — expanding one expands all of them, including members of
  // sibling ToolGroups (which key off `toolId ?? uuid` for the same reason).
  const id = uiKeyOf(tool);
  // Shown (lib/toolCallsMode.ts) lists every call as its row; the shelf stays closed until a tap (owner
  // 2026-11-28: an open shelf on every call was too much). The epoch still resets the rows on a switch.
  const mode = useToolCallsView();
  const [open, setOpen] = useToolExpanded(id, false, mode.epoch);
  const [tab, setTab] = useToolTab(id, 'output');
  // Shared open state (share/openSync.ts): on a live share, opening this call opens it on every page.
  const shareKey = openKey('tool', tool.toolId);
  const share = useSharedOpen(shareKey, open, setOpen);
  const name = tool.toolTitle ?? tool.toolName ?? 'Tool';
  const input = tool.toolInput ?? '';
  const out = result?.text ?? '';
  const hasIn = !!input.trim();
  const hasOut = !!out.trim();
  const err = result?.isError;
  const lines = hasOut ? out.split('\n').length : 0;
  const view = getToolView(tool.toolName, parseToolInput(tool.toolInput));
  // The OS look for a business person (no raw JSON): a tool name a person can read, in OS type.
  const plainRow = askLook() && !can('tool-json');
  const headerName = plainRow ? readableToolName(view?.label?.(tool) ?? name) : view?.label?.(tool) ?? name;
  const rowFont = plainRow ? '400 13px var(--font-sans)' : '400 11.5px var(--font-mono)';
  // The raw input/output expander is a developer feature (lib/profile.ts 'tool-json'); a tool with
  // its own readable view (a diff, a file) still opens. The one-line row always shows.
  const expandable = (hasIn || hasOut) && (can('tool-json') || !!view?.expanded);
  const effTab: 'input' | 'output' = (tab === 'input' && hasIn) ? 'input' : (hasOut ? 'output' : 'input');
  const content = effTab === 'input' ? input : out;
  const lang = effTab === 'input' ? (tool.toolName === 'Bash' ? 'bash' : 'json') : langFromPath(tool.toolFile);
  const diff = editDiffStat(tool.toolName, tool.toolInput);
  // Right meta priority: error > running > edit diff stat > output line count.
  const meta = result
    ? err
      ? { text: 'error', color: 'var(--color-status-red)' }
      : diff
      ? { text: `+${diff.add} −${diff.del}`, color: 'color-mix(in srgb, var(--color-status-green) 60%, var(--color-text-primary))' }
      : { text: `${lines} line${lines !== 1 ? 's' : ''}`, color: 'var(--color-text-tertiary)' }
    : null;
  // A tool-call look direction (toolLook.ts): its own row and frame; the shelf below is the same.
  const look = toolLook();
  // Share pointer precision: the row, its open Input or Output, and the tabs that show them carry part
  // names (share/presence/parts.ts), so a pointer in this output lands here on the other page too.
  const part = partName('tool', tool.toolId);
  const toggle = () => { const next = !open; setOpen(next); share(next); };
  return (
    <div {...partAttr(part)} {...openKeyAttr(shareKey)} style={look === 'current' ? { overflow: 'hidden' } : callFrameStyle(look, tool, result)}>
      {look !== 'current' ? <LookToolRow look={look} tool={tool} result={result} open={open} expandable={expandable} onToggle={toggle} /> : <>
      {/* Machinery row (2026-08-16 redesign): 30px mono line — caret · glyph · name · arg ·
          meta — reading like terminal output rather than a card. Expansion behavior and the
          shelf below are unchanged. */}
      <button
        onClick={() => expandable && toggle()}
        {...{ [TOGGLE_ATTR]: '' }}
        aria-expanded={expandable ? open : undefined}
        style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: expandable ? 'pointer' : 'default', padding: '0 20px', height: 30, display: 'flex', gap: 10, alignItems: 'center' }}
        onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--color-hover)'; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
      >
        {/* Rows carry the column's 20px side padding themselves (MachineryBlock is
            full-bleed), so the hover wash spans the screen while the caret column —
            left-aligned, not centered — puts the chevron exactly on the text rail. */}
        <span style={{ width: 14, flexShrink: 0, display: 'flex', justifyContent: 'flex-start', alignItems: 'center' }}>
          {expandable
            ? <CaretRight size={10} weight="bold" style={{ color: 'var(--color-text-tertiary)', transition: 'transform .12s ease', transform: open ? 'rotate(90deg)' : 'none' }} />
            : <span aria-hidden style={{ font: `400 ${fontVar(10)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{toolGlyph(tool.toolName)}</span>}
        </span>
        {/* flexShrink 0: the name is the single most identifying thing on the row and is almost
            always short, so it never shrinks; the arg detail is the elastic half. maxWidth caps
            the pathological case (a very long MCP tool name). */}
        <span style={{ minWidth: 0, maxWidth: '55%', flexShrink: 0, font: rowFont, color: 'var(--color-text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{headerName}</span>
        {(() => {
          const arg = inputSummary(tool);
          return arg ? (
            <span
              title={tool.toolDetail ?? arg}
              style={{ minWidth: 0, flex: '1 1 auto', font: rowFont, color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
            >
              {arg}
            </span>
          ) : null;
        })()}
        {/* marginLeft:auto, not a flex-grow sibling — plenty of tools populate no detail at all,
            and without this the meta would wander instead of right-aligning. */}
        {meta
          ? <span style={{ marginLeft: 'auto', flexShrink: 0, font: `400 ${fontVar(11)} var(--font-mono)`, color: meta.color }}>{meta.text}</span>
          : <span className="chat-shimmer" style={{ marginLeft: 'auto', flexShrink: 0, fontSize: fontVar(11) }}>running…</span>}
      </button>
      </>}
      {/* A company tool that needs the person's consent first (a company system's `not_connected`): the Connect card, inline. */}
      {(() => { const nc = err ? notConnectedOf(out) : null; return nc ? <ConnectCard compact label={nc.label} connect={nc.connect} /> : null; })()}
      {open && expandable && (
        <div {...partAttr(view && part ? `${part}:view` : undefined)} style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)', overflow: 'hidden', margin: look === 'current' ? '4px 20px 8px' : shelfMargin(look, result, tool) }}>
          {view ? view.expanded(tool, result) : (
            <>
              <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '6px 8px 0', background: 'var(--color-pane)' }}>
                {hasIn && <TabButton active={effTab === 'input'} onClick={() => setTab('input')} shows={part && `${part}:input`}>Input</TabButton>}
                {hasOut && <TabButton active={effTab === 'output'} onClick={() => setTab('output')} shows={part && `${part}:output`}>Output</TabButton>}
                {tool.toolFile && onViewFile && (
                  <button
                    onClick={() => onViewFile(tool.toolFile!)}
                    title={tool.toolFile}
                    style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', color: 'var(--color-accent)', font: `500 ${fontVar(11.5)} var(--font-sans)`, cursor: 'pointer', padding: '3px 4px' }}
                  >
                    <FileText size={13} weight="bold" /> View file
                  </button>
                )}
              </div>
              <pre {...partAttr(part && `${part}:${effTab}`)} className="hljs" style={{ margin: 0, font: `400 ${fontVar(11.5)} var(--font-mono)`, lineHeight: 1.5, padding: '9px 11px', maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                <HighlightedCode code={content} lang={lang} />
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function TabButton({ active, onClick, shows, children }: { active: boolean; onClick: () => void; shows?: string; children: React.ReactNode }) {
  return (
    <button onClick={onClick} {...openAttr(shows)} style={{
      padding: '4px 11px', fontSize: fontVar(11.5), borderRadius: 'var(--radius-sm) var(--radius-sm) 0 0', border: 'none', cursor: 'pointer',
      background: active ? 'var(--color-elevated)' : 'transparent', color: active ? 'var(--color-text-primary)' : 'var(--color-text-secondary)', fontWeight: active ? 600 : 400,
    }}>{children}</button>
  );
}

/**
 * A tool name a person can read (the OS look, business profile): an MCP tool's
 * `mcp__server__do_thing` becomes "do thing"; anything else is unchanged.
 */
export function readableToolName(name: string): string {
  if (!name.startsWith('mcp__')) return name;
  const parts = name.split('__');
  return parts.length >= 3 && parts[parts.length - 1] ? parts[parts.length - 1].replace(/_/g, ' ') : name;
}

/** A tool result, minimized to a one-line summary and expandable on click. */
export function ToolResult({ item }: { item: ConvItem }) {
  // Keyed like ToolCall (tool id first): a stray result's uuid is upgraded mid-turn, which used to
  // reset an open shelf (2026-11-06).
  const mode = useToolCallsView();
  const [open, setOpen] = useToolExpanded(uiKeyOf(item), false, mode.epoch);
  const text = item.text ?? '';
  if (!text.trim() || !can('tool-json')) return null;
  const lines = text.split('\n').length;
  const err = item.isError;
  const color = err ? 'var(--color-status-red)' : 'var(--color-text-secondary)';
  return (
    <div>
      <button
        onClick={() => setOpen((o) => !o)}
        {...{ [TOGGLE_ATTR]: '' }}
        aria-expanded={open}
        style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', cursor: 'pointer', padding: '1px 0', font: `400 ${fontVar(11.5)} var(--font-mono)`, color }}
      >
        <CaretRight size={10} weight="bold" style={{ transition: 'transform .12s ease', transform: open ? 'rotate(90deg)' : 'none' }} />
        {err ? 'Error output' : 'Output'}<span style={{ opacity: 0.6 }}> · {lines} line{lines !== 1 ? 's' : ''}</span>
      </button>
      {open && (
        <pre style={{ margin: '4px 0 0', font: `400 ${fontVar(11.5)} var(--font-mono)`, lineHeight: 1.5, color, background: 'var(--color-elevated)', border: `1px solid ${err ? 'color-mix(in srgb, var(--color-status-red) 30%, transparent)' : 'var(--color-border)'}`, borderRadius: 'var(--radius-md)', padding: '8px 10px', maxHeight: 280, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</pre>
      )}
    </div>
  );
}
