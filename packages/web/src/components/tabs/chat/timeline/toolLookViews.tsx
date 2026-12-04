import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  CaretRight, CheckCircle, WarningCircle, FileText, PencilSimple, TerminalWindow, MagnifyingGlass, Globe, Robot, Wrench,
  PlugsConnected, ChartLine, EnvelopeSimple, CalendarBlank, GoogleDriveLogo, GithubLogo, Database, ShoppingBag, Browser,
  TagSimple, ChartBar, ChatsCircle, ListChecks, type Icon,
} from '@phosphor-icons/react';
import type { ConvItem } from '../../../../api/types';
import { Spinner } from '../../../common/Spinner';
import { editDiffStat } from '../../ToolCall';
import { fontVar } from '../../../../lib/fontSize';
import { stepKind, stepPhrase, fmtSecs, type FoldStats, type StepKind } from './activityFold';
import type { ToolPair } from './leaves';
import { argPairs, callState, errorLine, exitCode, mcpParts, parseObj, quietExit, resultSize, stepFailed, toolLook, type CallState, type Chip, type ToolLook } from './toolLook';
import { Marquee } from '../../../common/Marquee';
import { useIsMobile } from '../../../../hooks/useIsMobile';

/**
 * The drawn parts of the tool-call look directions (toolLook.ts). Each part takes the data the
 * shipped components already computed, so a direction changes the look only: the pairing, the
 * keys, the open state and the scroll rules stay in renderTimeline, ToolGroup, ToolCall and
 * ActivityFold.
 */

const SANS = (px: number, w = 400) => `${w} ${fontVar(px)} var(--font-sans)`;
const MONO = (px: number, w = 400) => `${w} ${fontVar(px)} var(--font-mono)`;
const HAIR = '1px solid color-mix(in srgb, var(--color-hover) 55%, transparent)';
const C_ERR = 'var(--color-status-red)';
// The words of a failed step: quiet, not red (owner 2026-11-30). Its chip says it failed.
const C_ERR_TEXT = 'var(--color-text-tertiary)';
// A failed step's mark is amber; red is for a turn that ended in error.
const C_WARN = 'var(--color-status-amber)';
const C_ADD = 'color-mix(in srgb, var(--color-status-green) 60%, var(--color-text-primary))';
const ACCENT = 'var(--color-accent)';
const ellipsis: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 };
const clamp = (lines: number): CSSProperties => ({ display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden', wordBreak: 'break-word', minWidth: 0 });

// ---- One call, described ----------------------------------------------------------------------

const KIND_ICON: Record<StepKind, Icon> = {
  read: FileText, edit: PencilSimple, run: TerminalWindow, search: MagnifyingGlass, web: Globe, agent: Robot, mcp: PlugsConnected, other: Wrench,
};
const SERVER_ICONS: [RegExp, Icon][] = [
  [/analytics|metrics|supermetrics|debugbear/i, ChartLine],
  [/gmail|mail/i, EnvelopeSimple],
  [/calendar/i, CalendarBlank],
  [/drive|docs/i, GoogleDriveLogo],
  [/github/i, GithubLogo],
  [/databricks|fivetran|airbyte|sql|warehouse|acumatica/i, Database],
  [/shopify|replo|store/i, ShoppingBag],
  [/playwright|browser|chrome/i, Browser],
  [/tag ?manager|gtm/i, TagSimple],
  [/chat|slack/i, ChatsCircle],
  [/jira|atlassian|linear/i, ListChecks],
  [/dispatch|ledger/i, ChartBar],
];
export function serverIcon(server: string): Icon {
  return SERVER_ICONS.find(([re]) => re.test(server))?.[1] ?? PlugsConnected;
}

export interface CallView {
  kind: StepKind;
  icon: Icon;
  /** The tool server of an MCP call, in words: "Google Analytics". */
  server?: string;
  title: string;
  /** The args in words, or the command itself (`mono`). */
  summary?: { text: string; mono?: boolean; pairs?: { key: string; value: string }[] };
  chips: Chip[];
  state: CallState;
  error?: string;
}

const base = (p: string) => p.split('/').filter(Boolean).pop() ?? p;
const dir = (p: string) => { const s = p.split('/').filter(Boolean); s.pop(); return s.slice(-3).join('/'); };

export function describeCall(tool: ConvItem, result?: ConvItem): CallView {
  const kind = stepKind(tool.toolName);
  const p = parseObj(tool.toolInput) ?? {};
  const state = callState(result, tool);
  const live = state === 'running';
  const file = tool.toolFile ?? (typeof p.file_path === 'string' ? p.file_path : typeof p.path === 'string' ? p.path : undefined);
  let icon = KIND_ICON[kind];
  let server: string | undefined;
  let title = stepPhrase(tool, live);
  let summary: CallView['summary'];
  if (kind === 'mcp') {
    const m = mcpParts(tool.toolName);
    if (m) { server = m.server; title = m.action; icon = serverIcon(m.server); }
    const pairs = argPairs(tool.toolInput);
    if (pairs.length) summary = { text: pairs.map((x) => `${x.key} ${x.value}`).join(' · '), pairs };
  } else if (kind === 'run') {
    const cmd = typeof p.command === 'string' ? p.command : Array.isArray(p.command) ? p.command.join(' ') : tool.toolDetail ?? '';
    const desc = typeof p.description === 'string' ? p.description.trim() : '';
    title = desc || (live ? 'Running a command' : 'Ran a command');
    const clean = cmd.replace(/^(?:bash|zsh|sh) -lc /, '').replace(/^cd \S+ && /, '').trim();
    if (clean) summary = { text: clean, mono: true };
  } else if ((kind === 'read' || kind === 'edit') && file) {
    if (kind === 'edit' && (tool.toolName ?? '').toLowerCase() === 'write') title = `${live ? 'Writing' : 'Wrote'} ${base(file)}`;
    const d = dir(file);
    if (d) summary = { text: d, mono: true };
  } else if (kind === 'search') {
    const where = [p.path, p.glob, p.type].filter((x) => typeof x === 'string' && x).join(' · ');
    if (where) summary = { text: String(where), mono: true };
  } else if (kind === 'web') {
    const url = typeof p.url === 'string' ? p.url : '';
    try { const u = new URL(url); title = `${live ? 'Fetching' : 'Fetched'} ${u.host}`; summary = { text: u.pathname + u.search, mono: true }; } catch { /* keep */ }
  } else if (kind === 'agent') {
    if (typeof p.description === 'string' && p.description) title = p.description;
    if (typeof p.subagent_type === 'string') summary = { text: p.subagent_type };
  } else {
    if ((tool.toolName ?? '') === 'TodoWrite') title = 'Updated the to-do list';
    const pairs = argPairs(tool.toolInput);
    if (pairs.length && (tool.toolName ?? '') !== 'TodoWrite') summary = { text: pairs.map((x) => `${x.key} ${x.value}`).join(' · '), pairs };
  }
  const chips: Chip[] = [];
  const quiet = state === 'ok' ? quietExit(tool, result) : null;
  if (state === 'error') {
    // One label (owner 2026-11-30): the exit code when the result states one, else "Failed".
    const code = exitCode(result?.text);
    chips.push({ text: code !== null && code !== 0 ? `exit ${code}` : 'Failed', tone: 'warn' });
  } else if (quiet) {
    chips.push({ text: quiet, tone: 'muted' });
  } else if (state === 'ok') {
    const d = editDiffStat(tool.toolName, tool.toolInput);
    if (d) { chips.push({ text: `+${d.add}`, tone: 'add' }); if (d.del) chips.push({ text: `−${d.del}`, tone: 'del' }); }
    else {
      const size = resultSize(kind, result?.text);
      if (size) chips.push({ text: size, tone: 'muted' });
    }
  }
  return { kind, icon, server, title, summary, chips, state, error: state === 'error' ? errorLine(result?.text) : undefined };
}

// ---- Small parts ------------------------------------------------------------------------------

const TONE: Record<Chip['tone'], { fg: string; bg: string }> = {
  muted: { fg: 'var(--color-text-tertiary)', bg: 'color-mix(in srgb, var(--color-hover) 70%, transparent)' },
  ok: { fg: C_ADD, bg: 'color-mix(in srgb, var(--color-status-green) 12%, transparent)' },
  add: { fg: C_ADD, bg: 'color-mix(in srgb, var(--color-status-green) 12%, transparent)' },
  del: { fg: C_ERR, bg: 'color-mix(in srgb, var(--color-status-red) 10%, transparent)' },
  err: { fg: C_ERR, bg: 'color-mix(in srgb, var(--color-status-red) 13%, transparent)' },
  warn: { fg: 'var(--color-status-amber)', bg: 'color-mix(in srgb, var(--color-status-amber) 13%, transparent)' },
};
export function ChipView({ chip, plain = false, testId = 'tool-chip' }: { chip: Chip; plain?: boolean; testId?: string }) {
  const t = TONE[chip.tone];
  return (
    <span data-testid={testId} style={{ flexShrink: 0, font: MONO(10.5, 500), color: t.fg, background: plain ? 'none' : t.bg, borderRadius: 'var(--radius-pill)', padding: plain ? 0 : '1px 7px', lineHeight: fontVar(16), whiteSpace: 'nowrap' }}>{chip.text}</span>
  );
}
function Chips({ chips, plain }: { chips: Chip[]; plain?: boolean }) {
  if (!chips.length) return null;
  return <span style={{ display: 'inline-flex', gap: plain ? 8 : 4, flexShrink: 0, alignItems: 'center' }}>{chips.map((c, i) => <ChipView key={i} chip={c} plain={plain} />)}</span>;
}
function Caret({ open, show }: { open: boolean; show: boolean }) {
  if (!show) return <span style={{ width: 10, flexShrink: 0 }} />;
  return <CaretRight size={10} weight="bold" style={{ flexShrink: 0, color: 'var(--color-text-tertiary)', transition: 'transform .12s ease', transform: open ? 'rotate(90deg)' : 'none' }} />;
}
function KindIcon({ v, size = 15, color }: { v: CallView; size?: number; color?: string }) {
  if (v.state === 'running') return <span style={{ width: size, height: size, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Spinner size={Math.round(size * 0.8)} /></span>;
  const I = v.icon;
  return <I size={size} weight="regular" color={color ?? 'var(--color-text-secondary)'} style={{ flexShrink: 0 }} />;
}
/** The args: "Property properties/3141 · Date range 7daysAgo to today", keys quieter than values. */
function Summary({ v, lines, size = 12 }: { v: CallView; lines: number; size?: number }) {
  if (!v.summary) return null;
  const s = v.summary;
  const style: CSSProperties = { font: s.mono ? MONO(size - 0.5) : SANS(size), color: 'var(--color-text-tertiary)', ...(lines === 1 ? ellipsis : clamp(lines)) };
  if (!s.pairs) return <span title={s.text} style={style}>{s.text}</span>;
  return (
    <span title={s.text} style={style}>
      {s.pairs.map((x, i) => (
        <span key={i}>{i > 0 && <span style={{ opacity: 0.6 }}> · </span>}<span style={{ opacity: 0.75 }}>{x.key}</span> <span style={{ color: 'var(--color-text-secondary)' }}>{x.value}</span></span>
      ))}
    </span>
  );
}
function Title({ v, size = 13, weight = 500 }: { v: CallView; size?: number; weight?: number }) {
  return (
    <span style={{ ...ellipsis, font: SANS(size, weight), color: 'var(--color-text-primary)' }}>
      {v.server && <span style={{ color: 'var(--color-text-secondary)', fontWeight: 400 }}>{v.server} · </span>}
      {v.title}
    </span>
  );
}
/** The time this page has seen a call run. Shown only while it runs, never a guess about its start. */
function useSeenFor(running: boolean): number | undefined {
  const [start] = useState(() => Date.now());
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  return running ? Math.round((Date.now() - start) / 1000) : undefined;
}

// ---- The row of one call ----------------------------------------------------------------------

const rowBtn: CSSProperties = { width: '100%', textAlign: 'left', background: 'none', border: 'none', padding: 0, display: 'flex', alignItems: 'center', color: 'inherit' };
function hover(on: boolean) {
  return on ? {
    onMouseEnter: (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.background = 'var(--color-hover)'; },
    onMouseLeave: (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.background = 'none'; },
  } : {};
}

/** The outer frame of one call (its row and its open shelf), per look. */
export function callFrameStyle(look: ToolLook, tool: ConvItem, result?: ConvItem): CSSProperties {
  const state = callState(result, tool);
  if (look === 'cards') {
    return {
      overflow: 'hidden', margin: '0 16px', borderRadius: 'var(--radius-lg)', background: 'var(--color-elevated)',
      border: `1px solid ${state === 'error' ? 'color-mix(in srgb, var(--color-status-amber) 45%, var(--color-border))' : 'var(--color-border)'}`,
    };
  }
  if (look === 'spotlight' && state !== 'ok') {
    return {
      overflow: 'hidden', margin: '6px 16px', borderRadius: 'var(--radius-lg)',
      background: state === 'error' ? 'color-mix(in srgb, var(--color-status-amber) 7%, var(--color-elevated))' : 'color-mix(in srgb, var(--color-accent) 6%, var(--color-elevated))',
      border: `1px solid ${state === 'error' ? 'color-mix(in srgb, var(--color-status-amber) 45%, transparent)' : 'color-mix(in srgb, var(--color-accent) 45%, transparent)'}`,
    };
  }
  return { overflow: 'hidden', position: 'relative' };
}
/** The open shelf's margin inside a call frame. */
export function shelfMargin(look: ToolLook, result?: ConvItem, tool?: ConvItem): string {
  if (look === 'cards' || (look === 'spotlight' && callState(result, tool) !== 'ok')) return '0 10px 10px';
  if (look === 'rail') return '2px 20px 8px 46px';
  if (look === 'compact' || look === 'G') return '2px 20px 6px 41px';
  return '4px 20px 8px';
}

export function LookToolRow({ look, tool, result, open, expandable, onToggle }: { look: ToolLook; tool: ConvItem; result?: ConvItem; open: boolean; expandable: boolean; onToggle: () => void }) {
  const v = describeCall(tool, result);
  const seen = useSeenFor(v.state === 'running');
  const click = () => expandable && onToggle();
  const cursor = expandable ? 'pointer' : 'default';
  const runningMeta = v.state === 'running' ? <span style={{ flexShrink: 0, font: MONO(10.5), color: 'var(--color-text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>{seen ? fmtSecs(seen) : 'running'}</span> : null;

  if (look === 'labeled') {
    return (
      <button type="button" data-testid="tool-row" data-share-toggle="" aria-expanded={expandable ? open : undefined} data-look={look} onClick={click} {...hover(true)} style={{ ...rowBtn, cursor, padding: '8px 20px', gap: 10, alignItems: 'flex-start' }}>
        <span style={{ paddingTop: 1 }}><KindIcon v={v} size={16} /></span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Title v={v} />
            <span style={{ flex: 1 }} />
            <Chips chips={v.chips} />
            {runningMeta}
          </span>
          {v.error ? <span style={{ ...clamp(2), font: SANS(12), color: C_ERR_TEXT }}>{v.error}</span> : <Summary v={v} lines={2} />}
        </span>
        <span style={{ paddingTop: 4 }}><Caret open={open} show={expandable} /></span>
      </button>
    );
  }

  if (look === 'rail') {
    const dot = v.state === 'running'
      ? <span className="tool-rail-live" style={{ width: 10, height: 10, borderRadius: 'var(--radius-pill)', background: ACCENT, boxShadow: '0 0 0 4px color-mix(in srgb, var(--color-accent) 22%, transparent)' }} />
      : v.state === 'error'
        ? <WarningCircle size={14} weight="fill" color={C_WARN} />
        : <span style={{ width: 8, height: 8, borderRadius: 'var(--radius-pill)', background: 'var(--color-pane)', border: '1.5px solid var(--color-text-tertiary)' }} />;
    return (
      <button type="button" data-testid="tool-row" data-share-toggle="" aria-expanded={expandable ? open : undefined} data-look={look} onClick={click} {...hover(true)} style={{ ...rowBtn, cursor, padding: '6px 20px', gap: 12, alignItems: 'flex-start' }}>
        {/* The dot sits on the rail MachineryBlock draws at x = 26px. */}
        <span style={{ width: 14, height: 18, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative', zIndex: 1 }}>{dot}</span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, minHeight: 18 }}>
            <KindIcon v={{ ...v, state: v.state === 'running' ? 'ok' : v.state }} size={13} color="var(--color-text-tertiary)" />
            <Title v={v} size={13} weight={v.state === 'running' ? 600 : 500} />
            <span style={{ flex: 1 }} />
            <Chips chips={v.chips} plain />
            {runningMeta}
          </span>
          {v.error ? <span style={{ ...ellipsis, font: SANS(12), color: C_ERR_TEXT }}>{v.error}</span> : <Summary v={v} lines={1} />}
        </span>
      </button>
    );
  }

  if (look === 'cards') {
    const tint = v.state === 'error' ? C_WARN : v.kind === 'mcp' ? 'var(--color-status-blue)' : v.kind === 'edit' ? 'var(--color-status-green)' : v.kind === 'run' ? 'var(--color-status-amber)' : 'var(--color-text-tertiary)';
    return (
      <button type="button" data-testid="tool-row" data-share-toggle="" aria-expanded={expandable ? open : undefined} data-look={look} onClick={click} style={{ ...rowBtn, cursor, padding: '10px 12px', gap: 11, alignItems: 'flex-start' }}>
        <span style={{ width: 30, height: 30, borderRadius: 'var(--radius-md)', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: `color-mix(in srgb, ${tint} 16%, transparent)` }}>
          <KindIcon v={v} size={16} color={`color-mix(in srgb, ${tint} 80%, var(--color-text-primary))`} />
        </span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ ...ellipsis, font: SANS(13.5, 600), color: 'var(--color-text-primary)' }}>{v.title}</span>
            <span style={{ flex: 1 }} />
            {runningMeta}
            <Caret open={open} show={expandable} />
          </span>
          {v.server && <span style={{ font: SANS(11.5), color: 'var(--color-text-tertiary)' }}>{v.server}</span>}
          {v.error ? <span style={{ ...clamp(2), font: SANS(12), color: C_ERR_TEXT }}>{v.error}</span> : <Summary v={v} lines={2} />}
          {v.chips.length > 0 && <span style={{ marginTop: 3 }}><Chips chips={v.chips} /></span>}
        </span>
      </button>
    );
  }

  if (look === 'spotlight' && v.state !== 'ok') {
    // The running call and a failed call are lit: a card with the whole command or args.
    const lit = v.state === 'running' ? ACCENT : C_WARN;
    return (
      <button type="button" data-testid="tool-row" data-share-toggle="" aria-expanded={expandable ? open : undefined} data-look={look} onClick={click} style={{ ...rowBtn, cursor, padding: '10px 12px', gap: 10, alignItems: 'flex-start' }}>
        <span style={{ paddingTop: 1 }}><KindIcon v={v} size={16} color={lit} /></span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <Title v={v} size={13.5} weight={600} />
            <span style={{ flex: 1 }} />
            {v.state === 'running' ? <span style={{ flexShrink: 0, font: MONO(11, 500), color: ACCENT, fontVariantNumeric: 'tabular-nums' }}>{seen ? `running ${fmtSecs(seen)}` : 'running'}</span> : <Chips chips={v.chips} />}
            <Caret open={open} show={expandable} />
          </span>
          {v.summary && (
            <span style={{ display: 'block', padding: '6px 9px', borderRadius: 'var(--radius-sm)', background: 'var(--color-code-bg, var(--color-pane))', font: v.summary.mono ? MONO(11.5) : SANS(12), color: 'var(--color-text-secondary)', ...clamp(3) }}>{v.summary.text}</span>
          )}
          {v.error && <span style={{ ...clamp(3), font: MONO(11.5), color: C_ERR_TEXT }}>{v.error}</span>}
          {v.state === 'running' && <span aria-hidden className="tool-spot-bar" style={{ height: 2, borderRadius: 'var(--radius-xs)', background: `color-mix(in srgb, ${ACCENT} 20%, transparent)`, overflow: 'hidden', position: 'relative' }} />}
        </span>
      </button>
    );
  }

  // compact (and a settled spotlight row): one dense line.
  return (
    <button type="button" data-testid="tool-row" data-share-toggle="" aria-expanded={expandable ? open : undefined} data-look={look} onClick={click} {...hover(true)} style={{ ...rowBtn, cursor, padding: '0 20px', height: 28, gap: 8 }}>
      <RailIcon on={look === 'G'}><KindIcon v={v} size={13} color="var(--color-text-tertiary)" /></RailIcon>
      <span style={{ ...ellipsis, flexShrink: 0, maxWidth: '60%', font: SANS(12.5, 500), color: 'var(--color-text-secondary)' }}>
        {v.server && <span style={{ fontWeight: 400, color: 'var(--color-text-tertiary)' }}>{v.server} · </span>}{v.title}
      </span>
      {v.error ? <span style={{ ...ellipsis, flex: '1 1 auto', font: SANS(12), color: C_ERR_TEXT }}>{v.error}</span> : v.summary ? <span style={{ flex: '1 1 auto', minWidth: 0, display: 'flex' }}><Summary v={v} lines={1} size={11.5} /></span> : <span style={{ flex: 1 }} />}
      <Chips chips={v.chips} plain />
      {runningMeta}
    </button>
  );
}

// ---- A run of same-tool calls -----------------------------------------------------------------

export function LookGroupHeader({ look, pairs, open, running, onClick }: { look: ToolLook; pairs: ToolPair[]; open: boolean; running: boolean; onClick: () => void }) {
  const first = describeCall(pairs[0].tool, pairs[0].result);
  const kind = first.kind;
  const n = pairs.length;
  const noun: Record<StepKind, string> = { read: 'Read', edit: 'Edited', run: 'Ran', search: 'Ran', web: 'Fetched', agent: 'Ran', mcp: '', other: '' };
  const unit: Record<StepKind, string> = { read: 'files', edit: 'files', run: 'commands', search: 'searches', web: 'pages', agent: 'helper agents', mcp: 'calls', other: 'calls' };
  const title = kind === 'mcp' ? `${first.title} ×${n}` : noun[kind] ? `${noun[kind]} ${n} ${unit[kind]}` : `${first.title} ×${n}`;
  const failed = pairs.filter((p) => stepFailed(p.tool, p.result)).length;
  const lines = pairs.reduce((s, p) => s + (p.result?.text?.split('\n').length ?? 0), 0);
  const chips: Chip[] = [];
  if (failed) chips.push({ text: `${failed} failed`, tone: 'warn' });
  if (!running) chips.push({ text: kind === 'read' ? `${lines.toLocaleString()} lines` : `${n} done`, tone: 'muted' });
  const v: CallView = { ...first, title, state: running ? 'running' : 'ok', chips, summary: undefined, error: undefined };
  const names = pairs.slice(0, 4).map((p) => describeCall(p.tool, p.result).title.replace(/^(Read|Edited|Wrote|Reading|Editing) /, '')).join(', ');
  const preview = n > 4 ? `${names} +${n - 4}` : names;
  const rail = look === 'rail';
  const card = look === 'cards';
  const dense = look === 'compact' || look === 'spotlight' || look === 'G';
  return (
    <button type="button" aria-expanded={open} data-testid="tool-group-row" data-look={look} onClick={onClick} {...hover(!card)} style={{ ...rowBtn, cursor: 'pointer', gap: rail ? 12 : look === 'G' ? 8 : 10, padding: card ? '10px 12px' : dense ? '0 20px' : '7px 20px', minHeight: dense ? 28 : undefined }}>
      {rail
        ? <span style={{ width: 14, display: 'flex', justifyContent: 'center', position: 'relative', zIndex: 1 }}><span style={{ width: 8, height: 8, borderRadius: 'var(--radius-xs)', background: 'var(--color-pane)', border: '1.5px solid var(--color-text-tertiary)' }} /></span>
        : <RailIcon on={look === 'G'}><KindIcon v={v} size={dense ? 13 : 15} color="var(--color-text-tertiary)" /></RailIcon>}
      <span style={{ ...ellipsis, flexShrink: 0, font: SANS(dense ? 12.5 : 13, 500), color: 'var(--color-text-secondary)' }}>{v.server && <span style={{ fontWeight: 400, color: 'var(--color-text-tertiary)' }}>{v.server} · </span>}{title}</span>
      <span style={{ ...ellipsis, flex: '1 1 auto', font: SANS(11.5), color: 'var(--color-text-tertiary)' }}>{open ? '' : preview}</span>
      <Chips chips={chips} plain={look !== 'labeled' && !card} />
      {running && <Spinner size={11} />}
      <Caret open={open} show />
    </button>
  );
}

/** The frame of a run of same-tool calls (a ToolGroup of 2 or more), per look. */
export function groupFrameStyle(look: ToolLook): CSSProperties | undefined {
  if (look === 'cards') return { margin: '0 16px', borderRadius: 'var(--radius-lg)', background: 'var(--color-elevated)', border: '1px solid var(--color-border)', overflow: 'hidden' };
  return undefined;
}

// ---- The strip (MachineryBlock) ---------------------------------------------------------------

/** A strip of calls, drawn per look. `bare`: inside a fold, which draws the frame. */
export function LookStrip({ look, nodes, bare }: { look: ToolLook; nodes: ReactNode[]; bare: boolean }) {
  const outer: CSSProperties = bare ? {} : look === 'labeled'
    ? { margin: '0 -20px', borderTop: '1px solid var(--color-hover)', borderBottom: '1px solid var(--color-hover)' }
    : { margin: '0 -20px' };
  if (look === 'rail') {
    return (
      <div data-testid="tool-strip" data-look={look} style={{ ...outer, display: 'flex', flexDirection: 'column', position: 'relative', padding: '2px 0' }}>
        <span aria-hidden style={{ position: 'absolute', left: 26, top: 14, bottom: 14, width: 1.5, background: 'color-mix(in srgb, var(--color-text-tertiary) 35%, transparent)' }} />
        {nodes.map((n, i) => <div key={i} style={{ minWidth: 0 }}>{n}</div>)}
      </div>
    );
  }
  if (look === 'G') return <RailIconStrip outer={outer} nodes={nodes} />;
  const gap = look === 'cards' ? 6 : 0;
  return (
    <div data-testid="tool-strip" data-look={look} style={{ ...outer, display: 'flex', flexDirection: 'column', gap, padding: look === 'cards' ? '6px 0' : look === 'compact' || look === 'spotlight' ? '2px 0' : 0 }}>
      {nodes.map((n, i) => <div key={i} style={{ minWidth: 0, borderTop: look === 'labeled' && i > 0 ? HAIR : 'none' }}>{n}</div>)}
    </div>
  );
}

/** A row's icon that sits on the G rail: the strip finds it by this mark and joins icon to icon. */
function RailIcon({ on, children }: { on: boolean; children: ReactNode }) {
  if (!on) return <>{children}</>;
  return <span data-rail-icon style={{ width: 13, height: 13, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{children}</span>;
}

/**
 * The G strip (owner 2026-11-28): Compact rows, and a line that runs from each row's icon to the
 * next one. It is drawn as one segment per gap between two icons, measured from the icons themselves,
 * so it starts at the first icon and stops at the last, it runs through an open shelf or an open
 * group, and it never crosses an icon. A strip of one row has no line.
 */
const RAIL_GAP = 2;
function RailIconStrip({ outer, nodes }: { outer: CSSProperties; nodes: ReactNode[] }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [segs, setSegs] = useState<{ x: number; top: number; height: number }[]>([]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const box = el.getBoundingClientRect();
      // Only this strip's own icons: an icon inside a nested strip belongs to that strip.
      const icons = [...el.querySelectorAll<HTMLElement>('[data-rail-icon]')].filter((i) => i.closest('[data-testid="tool-strip"]') === el);
      const next: { x: number; top: number; height: number }[] = [];
      for (let k = 0; k + 1 < icons.length; k++) {
        const a = icons[k].getBoundingClientRect(); const b = icons[k + 1].getBoundingClientRect();
        const top = a.bottom - box.top + RAIL_GAP; const bottom = b.top - box.top - RAIL_GAP;
        if (bottom > top) next.push({ x: a.left + a.width / 2 - box.left, top, height: bottom - top });
      }
      setSegs((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(measure) : null;
    mo?.observe(el, { childList: true, subtree: true });
    return () => { ro?.disconnect(); mo?.disconnect(); };
  }, [nodes.length]);
  return (
    <div ref={ref} data-testid="tool-strip" data-look="G" style={{ ...outer, display: 'flex', flexDirection: 'column', position: 'relative', padding: '2px 0' }}>
      {segs.map((sg, i) => (
        <span key={i} aria-hidden data-rail-seg style={{ position: 'absolute', left: sg.x - 0.75, top: sg.top, height: sg.height, width: 1.5, borderRadius: 'var(--radius-pill)', background: 'color-mix(in srgb, var(--color-text-tertiary) 60%, transparent)', pointerEvents: 'none' }} />
      ))}
      {nodes.map((n, i) => <div key={i} style={{ minWidth: 0 }}>{n}</div>)}
    </div>
  );
}

// ---- The fold row -----------------------------------------------------------------------------

/** The distinct kinds of a strip, as up to 5 small icons: what the work touched, at a glance. */
function KindStack({ pairs, size = 12 }: { pairs: ToolPair[]; size?: number }) {
  const seen = new Map<string, Icon>();
  for (const p of pairs) {
    const v = describeCall(p.tool, p.result);
    const k = v.server ?? v.kind;
    if (!seen.has(k)) seen.set(k, v.icon);
    if (seen.size >= 5) break;
  }
  return (
    <span aria-hidden style={{ display: 'inline-flex', gap: 5, flexShrink: 20, minWidth: 0, overflow: 'hidden', alignItems: 'center' }}>
      {[...seen.values()].map((I, i) => <I key={i} size={size} color="var(--color-text-tertiary)" />)}
    </span>
  );
}

export interface LookFoldProps {
  look: ToolLook;
  open: boolean;
  onToggle: () => void;
  stats: FoldStats;
  secs?: number;
  /** The running step in words, or the last one. */
  live: string;
  summary: string;
  pairs: ToolPair[];
  /** The open strip (MachineryBlock, bare). */
  body: ReactNode;
  /** The running call, drawn under a closed fold (spotlight only). */
  liveCall?: ReactNode;
  /** The turn ended in error right after this strip: the one case the fold row is red. */
  turnFailed?: boolean;
}

/**
 * "1 failed" on a fold row (owner 2026-11-30): a failed step stays inside its fold and the row
 * counts it, amber. Red only when the turn itself ended in error.
 */
export function FailedBadge({ count, turnFailed, plain = false }: { count: number; turnFailed?: boolean; plain?: boolean }) {
  if (!count) return null;
  return <ChipView testId="fold-failed-badge" plain={plain} chip={{ text: `${count} failed`, tone: turnFailed ? 'err' : 'warn' }} />;
}

export function LookFold({ look, open, onToggle, stats: s, secs, live, summary, pairs, body, liveCall, turnFailed = false }: LookFoldProps) {
  // On a phone the title gets the whole first line and the rest goes to a small second line under
  // it (owner 2026-12-04: the badge and the time left the live step a third of the row).
  const phone = useIsMobile();
  const failed = s.errors.length > 0;
  const meta = [secs !== undefined ? fmtSecs(secs) : '', `${s.steps} step${s.steps !== 1 ? 's' : ''}`].filter(Boolean).join(' · ');
  const label = s.running ? `Working: ${live}, ${meta}` : summary;
  const badge = <FailedBadge count={s.errors.length} turnFailed={turnFailed} />;
  const icon = s.running
    ? <span style={{ width: 16, flexShrink: 0, display: 'flex', justifyContent: 'center' }}><Spinner size={12} /></span>
    : turnFailed
      ? <WarningCircle size={16} weight="fill" color={C_ERR} style={{ flexShrink: 0 }} />
      : <CheckCircle size={16} weight={look === 'rail' ? 'regular' : 'fill'} color="var(--color-text-tertiary)" style={{ flexShrink: 0 }} />;
  const spacer = look === 'compact' || look === 'rail' || look === 'spotlight' || look === 'G';
  // The live step and the settled line scroll to their end with a fade (Marquee), as in the shipped look (fe91b7ae).
  const title = s.running
    ? <Marquee text={live} style={{ flex: '1 1 auto', font: SANS(13.5, 500), color: 'var(--color-text-primary)' }} />
    : <Marquee text={summary} style={{ flex: !phone && spacer ? '0 1 auto' : '1 1 auto', font: SANS(13) }} />;
  const diff = !s.running && s.diff && <span style={{ flexShrink: 0, font: MONO(phone ? 10.5 : 11), color: C_ADD }}>+{s.diff.add} −{s.diff.del}</span>;
  const kinds = !s.running && look !== 'cards' && look !== 'labeled' && <KindStack pairs={pairs} size={phone ? 11 : 12} />;
  const time = s.running && <span style={{ flexShrink: 0, font: MONO(phone ? 10.5 : 11.5), color: 'var(--color-text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>{meta}</span>;
  const text = <>{title}{badge}{time}{diff}{kinds}{!s.running && spacer && <span style={{ flex: 1 }} />}</>;
  const caret = <CaretRight size={11} weight="bold" style={{ flexShrink: 0, color: 'var(--color-text-tertiary)', transition: 'transform .12s ease', transform: open ? 'rotate(90deg)' : 'none' }} />;
  const row = (style: CSSProperties, extra?: ReactNode) => (
    <button type="button" aria-expanded={open} aria-label={label} onClick={onToggle} data-share-toggle="" data-testid="activity-fold-row" data-look={look} data-layout={phone ? 'stacked' : undefined} {...hover(look !== 'cards')} style={{ ...rowBtn, cursor: 'pointer', gap: 10, color: 'var(--color-text-secondary)', ...style, ...(phone ? { paddingTop: 6, paddingBottom: 6 } : null) }}>
      {phone
        ? <>
            {icon}
            <span style={{ flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
              {title}
              <span data-testid="fold-row-meta" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, color: 'var(--color-text-tertiary)' }}>{badge}{time}{diff}{kinds}{extra}</span>
            </span>
          </>
        : <>{icon}{text}{extra}</>}
      {caret}
    </button>
  );
  const shell = (style: CSSProperties, head: ReactNode) => (
    <div data-testid="activity-fold" data-look={look} data-open={open || undefined} data-running={s.running || undefined} style={{ display: 'flex', flexDirection: 'column', ...style }}>
      {head}
      {/* A failed step is not drawn under a closed fold (owner 2026-11-30): the row counts it. */}
      {open ? body : look === 'spotlight' && s.running && liveCall}
    </div>
  );

  if (look === 'labeled') {
    // The shipped band, with the kinds of work it holds: one icon per tool server or kind.
    return shell({ margin: '0 -20px', borderTop: '1px solid var(--color-hover)', borderBottom: '1px solid var(--color-hover)' },
      row({ minHeight: 44, padding: '0 20px' }, !s.running && <KindStack pairs={pairs} size={13} />));
  }
  if (look === 'cards') {
    return shell({ margin: '0 -4px', borderRadius: 'var(--radius-xl)', border: '1px solid var(--color-border)', background: 'color-mix(in srgb, var(--color-elevated) 55%, transparent)', overflow: 'hidden', paddingBottom: open ? 4 : 0 },
      row({ minHeight: 42, padding: '0 14px' }, !s.running && <KindStack pairs={pairs} size={13} />));
  }
  // rail, compact, spotlight: no band. The fold row is a quiet line on the text column.
  return shell({ margin: '0 -20px' }, row({ minHeight: 32, padding: '0 20px' }));
}

/** The running call of a strip (spotlight: drawn under the closed fold). */
export function liveCallOf(pairs: ToolPair[]): ToolPair | undefined {
  const pending = pairs.filter((p) => !p.result);
  return pending[pending.length - 1];
}

export { toolLook };
