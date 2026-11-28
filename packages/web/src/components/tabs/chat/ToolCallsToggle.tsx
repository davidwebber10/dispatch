import type { CSSProperties, ReactNode } from 'react';
import {
  ArrowsOutLineVertical, ArrowsInLineVertical, CaretDoubleDown, CaretDoubleUp, Rows, ListDashes, Eye, EyeSlash,
  CornersOut, CornersIn, ArrowsOutSimple, ArrowsInSimple, type Icon,
} from '@phosphor-icons/react';
import { useSettings } from '../../../stores/settings';
import { useThreadToolCallsShown } from '../../../lib/toolCallsMode';
import { MenuRow, type SIZES, type Density } from '../../sidebar/menuParts';
import { fontVar } from '../../../lib/fontSize';

/**
 * The per-thread tool-call toggle (owner 2026-11-28): one button that names what a tap does, "Expand tool
 * calls" while the thread shows the compact rows, "Hide tool calls" while it shows every call open. Loaded
 * on its own (ToolCallsToggleLazy.tsx), so its icons are not part of the first paint.
 *
 * The icon pair is a choice still open: `?toggleIcon=A` to `F` picks one in the real app, and Settings then
 * shows all six side by side. A is the default.
 */
export interface ToggleIconOption { id: string; expand: { Icon: Icon; label: string }; hide: { Icon: Icon; label: string }; note: string }
export const TOGGLE_ICON_OPTIONS: ToggleIconOption[] = [
  { id: 'A', expand: { Icon: ArrowsOutLineVertical, label: 'Expand tool calls' }, hide: { Icon: ArrowsInLineVertical, label: 'Hide tool calls' }, note: 'Arrows out and in along a line' },
  { id: 'B', expand: { Icon: CaretDoubleDown, label: 'Expand tool calls' }, hide: { Icon: CaretDoubleUp, label: 'Hide tool calls' }, note: 'Double carets, like the row caret' },
  { id: 'C', expand: { Icon: Rows, label: 'Expand tool calls' }, hide: { Icon: ListDashes, label: 'Hide tool calls' }, note: 'Open blocks and a dense list' },
  { id: 'D', expand: { Icon: Eye, label: 'Show tool calls' }, hide: { Icon: EyeSlash, label: 'Hide tool calls' }, note: 'Show and hide' },
  { id: 'E', expand: { Icon: CornersOut, label: 'Expand tool calls' }, hide: { Icon: CornersIn, label: 'Hide tool calls' }, note: 'Corners out and in' },
  { id: 'F', expand: { Icon: ArrowsOutSimple, label: 'Expand tool calls' }, hide: { Icon: ArrowsInSimple, label: 'Hide tool calls' }, note: 'Diagonal arrows' },
];
export const DEFAULT_TOGGLE_ICON = 'A';

/** The `?toggleIcon=` letter, when the page has one. */
export function toggleIconParam(): string | null {
  try {
    const v = new URLSearchParams(window.location.search).get('toggleIcon')?.trim().toUpperCase();
    return v && TOGGLE_ICON_OPTIONS.some((o) => o.id === v) ? v : null;
  } catch { return null; }
}
export function toggleIconOption(): ToggleIconOption {
  const id = toggleIconParam() ?? DEFAULT_TOGGLE_ICON;
  return TOGGLE_ICON_OPTIONS.find((o) => o.id === id)!;
}

export interface ToolCallsAction {
  shown: boolean;
  /** The thread has its own choice (it differs from the default). */
  own: boolean;
  Icon: Icon;
  label: string;
  hint: string;
  toggle: () => void;
}
const word = (shown: boolean) => (shown ? 'Shown' : 'Hidden');

/** What the toggle of one thread shows and does. */
export function useToolCallsAction(threadId: string): ToolCallsAction {
  const shown = useThreadToolCallsShown(threadId);
  const own = useSettings((s) => s.toolCallsThreads[threadId] !== undefined);
  const def = useSettings((s) => s.toolCallsDefault) === 'shown';
  const o = toggleIconOption();
  const a = shown ? o.hide : o.expand;
  return {
    shown, own, Icon: a.Icon, label: a.label,
    hint: own ? `This thread only. The default is ${word(def)}.` : `Follows the default (${word(def)}).`,
    toggle: () => useSettings.getState().setThreadToolCalls(threadId, shown ? 'hidden' : 'shown'),
  };
}

/** The row in a thread menu (the thread's ⋯, Chat's ⋯). `onDone` closes the menu. */
export function ToolCallsMenuRow({ threadId, z, onDone }: { threadId: string; z: (typeof SIZES)[Density]; onDone?: () => void }) {
  const a = useToolCallsAction(threadId);
  return <MenuRow z={z} id="thread-menu-hint-tool-calls" Glyph={a.Icon} label={a.label} hint={a.hint} onClick={() => { a.toggle(); onDone?.(); }} />;
}

/** A small header button: the icon, and the label unless `iconOnly`. */
export function ToolCallsButton({ threadId, iconOnly = false, style }: { threadId: string; iconOnly?: boolean; style?: CSSProperties }) {
  const a = useToolCallsAction(threadId);
  return (
    <button type="button" onClick={a.toggle} aria-pressed={a.shown} aria-label={a.label} title={`${a.label}. ${a.hint}`} data-testid="tool-calls-toggle"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 26, padding: iconOnly ? 0 : '0 9px', width: iconOnly ? 26 : undefined, justifyContent: 'center', borderRadius: 'var(--radius-sm)', background: 'transparent', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', font: `500 ${fontVar(11.5)} var(--font-sans)`, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0, ...style }}>
      <a.Icon size={14} weight="regular" style={{ flexShrink: 0 }} />
      {!iconOnly && a.label}
    </button>
  );
}

/** For a menu with its own row style (the Control Plane's ⋯): the parts, drawn by the caller. */
export function ToolCallsRender({ threadId, children }: { threadId: string; children: (a: ToolCallsAction) => ReactNode }) {
  return <>{children(useToolCallsAction(threadId))}</>;
}

/** The six icon options, both states each, for the owner to compare. Settings shows it under `?toggleIcon=`. */
export function ToolCallsIconGallery() {
  const picked = toggleIconParam() ?? DEFAULT_TOGGLE_ICON;
  const chip = (I: Icon, label: string): ReactNode => (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 28, padding: '0 10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--color-border)', color: 'var(--color-text-secondary)', font: `500 ${fontVar(12)} var(--font-sans)`, whiteSpace: 'nowrap' }}>
      <I size={15} />{label}
    </span>
  );
  return (
    <div data-testid="tool-calls-icon-gallery" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '4px 0' }}>
      {TOGGLE_ICON_OPTIONS.map((o) => (
        <div key={o.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', padding: '6px 8px', borderRadius: 'var(--radius-md)', background: o.id === picked ? 'color-mix(in srgb, var(--color-accent) 10%, transparent)' : 'none', border: `1px solid ${o.id === picked ? 'color-mix(in srgb, var(--color-accent) 45%, transparent)' : 'transparent'}` }}>
          <span style={{ width: 18, font: `600 ${fontVar(13)} var(--font-mono)`, color: o.id === picked ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}>{o.id}</span>
          {chip(o.expand.Icon, o.expand.label)}
          {chip(o.hide.Icon, o.hide.label)}
          <span style={{ font: `400 ${fontVar(11.5)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>{o.note}{o.id === DEFAULT_TOGGLE_ICON ? ' (default)' : ''}</span>
        </div>
      ))}
    </div>
  );
}
