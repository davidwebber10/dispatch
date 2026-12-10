import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CaretDown, Check, FunnelSimple, MagnifyingGlass, X } from '@phosphor-icons/react';
import { Modal } from './Modal';
import { focusableIn, isTopLayer, pushLayer, useLayerOrder } from '../ui/layers';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar, fontVarInput } from '../../lib/fontSize';

export interface FilterOption {
  value: string;
  label: string;
  /** A quiet second word on the row (the harness of a model, the provider of an account). */
  note?: string;
  /** How many items this choice leaves. Omitted, no count shows. */
  count?: number;
}

export interface FilterFacet {
  id: string;
  /** The section's heading and the pill's prefix: "Project". */
  title: string;
  /** The current pick; null is "no filter" (the All row). A multi-select facet passes null here and uses `values`. */
  value: string | null;
  /**
   * Multi-select (the Automations list's projects, 2026-11-28): the picked values. With it, a row
   * click calls `onChange(value)` and the caller toggles that value; the All row and Clear call
   * `onChange(null)`, which empties the set.
   */
  values?: string[];
  options: FilterOption[];
  onChange(value: string | null): void;
  /** The All row's label. Default "All". */
  allLabel?: string;
  allCount?: number;
  /** `segmented`: a row of radio buttons, All last (for two or three choices). Default `list`. */
  display?: 'list' | 'segmented';
  /** A search box inside the section. Default: on past 8 options. */
  searchable?: boolean;
  /** Whether the section starts unfolded. Default: when it has a pick, or when there are 2 facets or fewer. */
  defaultOpen?: boolean;
}

export interface FilterBarProps {
  facets: FilterFacet[];
  /** The search field. Without `onQueryChange` there is none. */
  query?: string;
  onQueryChange?(query: string): void;
  placeholder?: string;
  /** Takes the search's place left of the button (the phone's ACTIVE / ARCHIVED tabs). */
  leading?: ReactNode;
  /**
   * A control INSIDE the search field, at its left end (the Memory tab's Search | Ask segment,
   * 2026-12-10). The field then draws the border around both, and has no magnifier glass.
   */
  inputLeading?: ReactNode;
  /** With `inputLeading`: the field's border takes the accent (the Memory tab in Ask). */
  inputAccent?: boolean;
  /** Keys in the search field (the Memory tab: Enter asks, the arrows move between passages). */
  onInputKeyDown?(e: React.KeyboardEvent<HTMLInputElement>): void;
  /** Right of the Filters button (the Threads list's green + for a new thread, 2026-11-20). */
  trailing?: ReactNode;
  /** Called by Clear after every facet is reset (to reset state the facets don't hold). */
  onClear?(): void;
  /** The panel footer's close button. Default "Done"; "Show 12 threads" says what a pick leaves. */
  doneLabel?: string;
  /** `popover` under the button (desktop) or a bottom `sheet` (phone). Default by screen width. */
  variant?: 'popover' | 'sheet';
  /** `lg` is the phone size (36px row, 16px search text so iOS does not zoom). Default by screen width. */
  size?: 'md' | 'lg';
  style?: React.CSSProperties;
  rowStyle?: React.CSSProperties;
  pillsStyle?: React.CSSProperties;
  rowTestId?: string;
  /** One dense row: a 44px search and an icon-only Filters button (the Inbox). */
  compact?: boolean;
  /** The search field takes the focus as it appears (a search opened by a button). */
  autoFocus?: boolean;
  /**
   * The Filters button and `trailing` render into this element instead of the row (the phone's
   * Threads list puts them in the app header, beside the search, as Projects does: owner, 2026-11-27).
   * Null while the host is not mounted: they show nowhere until it is.
   */
  buttonHost?: HTMLElement | null;
  /**
   * The Filters button shows the icon alone, a square of the row's height, with no change to the
   * search (the desktop's Threads list: owner, 2026-11-27). The name stays for a screen reader and as a tooltip.
   */
  iconOnly?: boolean;
  /** The Filters button's height, when it must match other buttons (the phone header's 36 px). It also takes their round corners. */
  buttonHeight?: number;
}

/**
 * The app's one filter control (2026-11-07): a search field with a Filters button to its right;
 * the button opens a panel (a popover on the desktop, a bottom sheet on the phone) with one
 * section per facet, each a single-select list. While the panel is closed, the active filters
 * show as pills under the row, each with ×, and Clear. Derived from the Threads list's filters;
 * the Threads list (desktop and phone) and the Previews plugin (`d.ui.FilterBar`) use it.
 */
export function FilterBar({ facets, query = '', onQueryChange, placeholder = 'Search', leading, inputLeading, inputAccent, onInputKeyDown, trailing, onClear, doneLabel = 'Done', variant, size, style, rowStyle, pillsStyle, rowTestId, compact, iconOnly, autoFocus, buttonHost, buttonHeight }: FilterBarProps) {
  const isMobile = useIsMobile();
  const sheet = (variant ?? (isMobile ? 'sheet' : 'popover')) === 'sheet';
  const lg = (size ?? (isMobile ? 'lg' : 'md')) === 'lg';
  const [open, setOpen] = useState(false);
  const on = facets.filter(isPicked);
  const n = on.length;
  const clear = () => { for (const f of facets) if (isPicked(f)) f.onChange(null); onClear?.(); };

  // The popover is drawn at the end of document.body, so Tab from the row no longer reaches it: focus
  // moves into it when it opens, and back to the Filters button when it closes from inside.
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const close = () => {
    const inside = !!panelRef.current?.contains(document.activeElement);
    setOpen(false);
    if (inside) buttonRef.current?.focus({ preventScroll: true });
  };
  const closeRef = useRef(close);
  closeRef.current = close;

  // A layer of the app's keyboard stack (ui/layers) while open: a dialog that holds the bar (a plugin
  // page in a Modal) then leaves Tab and Escape to the panel, which is outside its DOM, instead of
  // pulling focus back into itself (which would close the panel) or closing on Escape.
  const order = useLayerOrder(open && !sheet);
  useEffect(() => {
    if (!open || sheet) return;
    const id = Symbol('filters');
    const pop = pushLayer(id, order.current ?? undefined);
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !isTopLayer(id)) return;
      if (e.key === 'Escape') { e.preventDefault(); closeRef.current(); return; }
      // Tab cycles inside the panel: past its last control, native Tab would leave the body for
      // the browser, or for the page behind a Modal whose own trap now skips this layer.
      const panel = panelRef.current;
      const active = document.activeElement as HTMLElement | null;
      if (e.key !== 'Tab' || !panel || !active || !panel.contains(active)) return;
      const items = focusableIn(panel);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey ? active === first || active === panel : active === last) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    // Focus that lands outside the panel and its button closes it: a dialog opened from the row
    // (the + opens New thread) takes focus, and the panel, on the dropdown layer, would cover it.
    const onFocusIn = (e: FocusEvent) => {
      const t = e.target as Node | null;
      if (!t || panelRef.current?.contains(t) || buttonRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('focusin', onFocusIn); pop(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sheet]);

  const h = compact ? 44 : lg ? 36 : 32;
  // Where the popover goes, in window coordinates: h + 6 px under the row's top, flush with its
  // right edge, 300 px wide or the row's width if less. Measured before paint, again on a resize or a scroll.
  // Known limit: a row that moves for another reason while the panel is open (a banner appears above
  // it) leaves the panel where it was until the next resize or scroll.
  const rowRef = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    if (!open || sheet) { setAt(null); return; }
    const place = () => {
      const r = rowRef.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(300, r.width);
      const next = { top: r.top + h + 6, left: r.right - width, width };
      setAt((p) => (p && p.top === next.top && p.left === next.left && p.width === next.width ? p : next));
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open, sheet, h]);
  const placed = at !== null;
  useEffect(() => {
    const el = panelRef.current;
    if (open && !sheet && placed && el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
  }, [open, sheet, placed]);
  const bh = buttonHeight ?? h;
  // Icon alone: the dense row (`compact`) or the caller's choice (`iconOnly`).
  const bare = compact || iconOnly;
  const button = (
    <button ref={buttonRef} type="button" aria-expanded={open} aria-haspopup="dialog" aria-label={n ? `Filters, ${n} on` : 'Filters'} title={iconOnly ? 'Filters' : undefined} onClick={() => setOpen((v) => !v)}
      style={{
        height: bh, padding: compact ? 0 : iconOnly ? (n ? '0 6px' : 0) : '0 10px', width: bare && !n ? bh : undefined, minWidth: bare ? bh : undefined, justifyContent: 'center', flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: bare ? 3 : 6, cursor: 'pointer',
        fontSize: fontVar(lg ? 14 : 13), borderRadius: lg || buttonHeight ? 'var(--radius-md)' : 'var(--radius-sm)',
        border: `1px solid ${n ? 'color-mix(in srgb, var(--color-accent) 55%, transparent)' : 'var(--color-border-strong)'}`,
        background: n || open ? 'color-mix(in srgb, var(--color-accent) 10%, var(--color-elevated))' : 'var(--color-elevated)',
        color: n ? 'var(--color-accent)' : 'var(--color-text-secondary)',
      }}>
      <FunnelSimple size={compact ? 18 : lg || iconOnly ? 16 : 15} weight="bold" />{bare ? null : 'Filters'}
      {n > 0 && <span aria-hidden style={{ minWidth: 18, height: 18, padding: '0 5px', borderRadius: 'var(--radius-pill)', background: 'var(--color-accent)', color: 'var(--color-on-accent)', font: `600 ${fontVar(11)} var(--font-sans)`, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{n}</span>}
    </button>
  );

  const actions = <>
    <span style={{ display: 'flex', flexShrink: 0, marginLeft: onQueryChange || leading ? undefined : 'auto' }}>{button}</span>
    {trailing}
  </>;

  const body = (
    <div data-testid="filters-panel" style={{ display: 'flex', flexDirection: 'column', margin: sheet ? '0 -4px' : 0 }}>
      {facets.map((f) => <Section key={f.id} facet={f} few={facets.length <= 2} lg={lg} />)}
      <div style={{ position: 'sticky', bottom: 0, display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 14px', borderTop: '1px solid var(--color-border)', background: 'var(--color-elevated)' }}>
        <button type="button" onClick={clear} disabled={!n} style={{ background: 'none', border: 'none', padding: 0, fontSize: fontVar(13), color: 'var(--color-text-secondary)', cursor: n ? 'pointer' : 'default', opacity: n ? 1 : 0.5 }}>Clear</button>
        <button type="button" onClick={close} style={{ background: 'none', border: 'none', padding: 0, fontSize: fontVar(13.5), fontWeight: 500, color: 'var(--color-accent)', cursor: 'pointer' }}>{doneLabel}</button>
      </div>
    </div>
  );

  const pill: React.CSSProperties = {
    display: 'inline-flex', alignItems: 'center', gap: 6, height: 28, padding: '0 4px 0 10px', flexShrink: 0, maxWidth: 240,
    borderRadius: 'var(--radius-pill)', fontSize: fontVar(13), color: 'var(--color-text-primary)',
    background: 'color-mix(in srgb, var(--color-accent) 12%, var(--color-elevated))', border: '1px solid color-mix(in srgb, var(--color-accent) 35%, transparent)',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flexShrink: 0, ...style }}>
      <div ref={rowRef} data-filterbar-row="" data-testid={rowTestId} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 8, ...rowStyle }}>
        {onQueryChange && inputLeading !== undefined && (
          <span data-testid="filterbar-field" className="filterbar-field" style={{
            flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, height: h, padding: '0 10px 0 3px', boxSizing: 'border-box',
            background: 'var(--color-elevated)', borderRadius: lg ? 'var(--radius-md)' : 'var(--radius-sm)',
            border: `1px solid ${inputAccent ? 'color-mix(in srgb, var(--color-accent) 60%, transparent)' : 'var(--color-border-strong)'}`,
          }}>
            {inputLeading}
            <input type="search" role="searchbox" autoFocus={autoFocus} aria-label={placeholder} placeholder={placeholder} value={query} onChange={(e) => onQueryChange(e.target.value)} onKeyDown={onInputKeyDown}
              style={{ flex: 1, minWidth: 0, height: '100%', padding: 0, background: 'transparent', border: 'none', outline: 'none', color: 'var(--color-text-primary)', fontSize: lg ? fontVarInput(16) : fontVar(13) }} />
          </span>
        )}
        {onQueryChange && inputLeading === undefined && (
          <span style={{ position: 'relative', flex: 1, minWidth: 0, display: 'flex' }}>
            <MagnifyingGlass aria-hidden size={lg ? 16 : 14} style={{ position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)', color: 'var(--color-text-tertiary)', pointerEvents: 'none' }} />
            <input type="search" role="searchbox" autoFocus={autoFocus} aria-label={placeholder} placeholder={placeholder} value={query} onChange={(e) => onQueryChange(e.target.value)}
              style={{ flex: 1, minWidth: 0, height: h, padding: `0 10px 0 ${lg ? 32 : 30}px`, background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: lg ? 'var(--radius-md)' : 'var(--radius-sm)', color: 'var(--color-text-primary)', fontSize: lg ? fontVarInput(16) : fontVar(13), boxSizing: 'border-box' }} />
          </span>
        )}
        {!onQueryChange && leading}
        {buttonHost === undefined ? actions : buttonHost ? createPortal(actions, buttonHost) : null}
        {/* Anchored to the row, not the button, so a narrow row (the desktop's left panel) keeps the
            whole panel inside it: right-aligned, never wider than the row. Drawn in document.body: the
            desktop callers blur the bar's backdrop, and backdrop-filter makes a stacking context and
            a containing block for fixed boxes. Inside it, the list's positioned row icons painted
            over the panel, and the backdrop covered only the bar, so a press on the list did not
            close it. On the dropdown layer, as a dropdown opens above the dialog that holds it (a
            plugin page with a FilterBar in a Modal); a dialog opened from the row takes focus, and
            focus outside the panel closes it. */}
        {open && !sheet && at && createPortal(<>
          <div data-testid="filters-backdrop" onMouseDown={(e) => e.preventDefault()} onClick={close} style={{ position: 'fixed', inset: 0, zIndex: 'var(--z-dropdown)' }} />
          <div ref={panelRef} role="dialog" aria-label="Filters" data-variant="popover" tabIndex={-1} style={{ position: 'fixed', top: at.top, left: at.left, zIndex: 'var(--z-dropdown)', outline: 'none', width: at.width, boxSizing: 'border-box', maxHeight: '65vh', overflowY: 'auto', background: 'var(--color-elevated)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-lg)', boxShadow: '0 20px 50px -20px var(--color-shadow-strong)' }}>
            {body}
          </div>
        </>, document.body)}
      </div>
      {n > 0 && !open && (
        <div data-testid="applied-filters" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', ...pillsStyle }}>
          {on.map((f) => (
            <span key={f.id} style={pill}>
              <span style={{ color: 'var(--color-text-secondary)', flexShrink: 0 }}>{f.title}</span>
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{labelOf(f)}</span>
              <button type="button" aria-label={`Remove ${f.title} filter`} onClick={() => f.onChange(null)} style={{ display: 'inline-flex', width: 20, height: 20, flexShrink: 0, alignItems: 'center', justifyContent: 'center', background: 'none', border: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', padding: 0 }}>
                <X size={12} weight="bold" />
              </button>
            </span>
          ))}
          <button type="button" onClick={clear} style={{ background: 'none', border: 'none', color: 'var(--color-text-secondary)', fontSize: fontVar(12.5), cursor: 'pointer', padding: '0 4px' }}>Clear</button>
        </div>
      )}
      {sheet && <Modal open={open} sheet title="Filters" onClose={() => setOpen(false)}>{body}</Modal>}
    </div>
  );
}

/** Whether a facet filters now: a single pick, or at least one value of a multi-select. */
const isPicked = (f: FilterFacet) => (f.values ? f.values.length > 0 : f.value !== null);
/** Whether one choice is pressed; null is the All row. */
const isPressed = (f: FilterFacet, value: string | null) => (f.values ? (value === null ? !f.values.length : f.values.includes(value)) : f.value === value);
/** The current pick in words: the All label, one label, or the labels joined ("Alpha, Beta"). */
function labelOf(f: FilterFacet): string {
  const name = (v: string) => f.options.find((o) => o.value === v)?.label ?? v;
  if (f.values) return f.values.length ? f.values.map(name).join(', ') : f.allLabel ?? 'All';
  return f.value === null ? f.allLabel ?? 'All' : name(f.value);
}

/** One facet in the panel: a header that names the current pick, and the choices under it when unfolded. */
function Section({ facet: f, few, lg }: { facet: FilterFacet; few: boolean; lg: boolean }) {
  const [open, setOpen] = useState(() => f.defaultOpen ?? (few || isPicked(f)));
  const [q, setQ] = useState('');
  const allLabel = f.allLabel ?? 'All';
  const summary = labelOf(f);
  const searchable = f.display !== 'segmented' && (f.searchable ?? f.options.length > 8);
  const needle = q.trim().toLowerCase();
  // The picked options always stay, even when the search would hide them.
  const shown = needle ? f.options.filter((o) => isPressed(f, o.value) || `${o.label} ${o.note ?? ''}`.toLowerCase().includes(needle)) : f.options;
  const row = (value: string | null, label: string, note?: string, count?: number) => {
    const pressed = isPressed(f, value);
    return (
      <button key={value ?? '__all__'} type="button" aria-pressed={pressed} aria-label={label} onClick={() => f.onChange(value)}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, width: '100%', minHeight: lg ? 44 : 36, padding: '0 12px 0 14px', border: 'none', cursor: 'pointer', textAlign: 'left', fontSize: fontVar(lg ? 14 : 13),
          background: pressed ? 'color-mix(in srgb, var(--color-accent) 10%, transparent)' : 'transparent', color: pressed ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
        }}>
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        {note && <span aria-hidden style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)', flexShrink: 0 }}>{note}</span>}
        {count !== undefined && <span aria-hidden style={{ font: `400 ${fontVar(12)} var(--font-mono)`, color: 'var(--color-text-tertiary)', fontVariantNumeric: 'tabular-nums', minWidth: 22, textAlign: 'right' }}>{count}</span>}
        <span aria-hidden style={{ width: 16, display: 'inline-flex', justifyContent: 'center', color: 'var(--color-accent)' }}>{pressed && <Check size={14} weight="bold" />}</span>
      </button>
    );
  };
  return (
    <section style={{ borderBottom: '1px solid var(--color-border)' }}>
      <button type="button" aria-expanded={open} aria-label={`${f.title}: ${summary}`} onClick={() => setOpen((v) => !v)}
        style={{ display: 'flex', alignItems: 'center', gap: 10, width: '100%', minHeight: lg ? 46 : 40, padding: '0 12px 0 14px', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left' }}>
        <span style={{ fontSize: fontVar(lg ? 14.5 : 13.5), fontWeight: 600, color: 'var(--color-text-primary)', flexShrink: 0 }}>{f.title}</span>
        <span style={{ flex: 1, minWidth: 0, textAlign: 'right', fontSize: fontVar(lg ? 13.5 : 12.5), color: isPicked(f) ? 'var(--color-accent)' : 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary}</span>
        <CaretDown size={14} weight="bold" style={{ color: 'var(--color-text-tertiary)', flexShrink: 0, transform: open ? 'rotate(180deg)' : 'none', transition: 'transform 120ms' }} />
      </button>
      {open && f.display === 'segmented' && (
        <div role="radiogroup" aria-label={f.title} style={{ display: 'flex', gap: 2, padding: 2, margin: '2px 12px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-base)' }}>
          {[...f.options, { value: null as string | null, label: allLabel, count: f.allCount }].map((o) => {
            const checked = f.value === o.value;
            return (
              <button key={o.value ?? '__all__'} type="button" role="radio" aria-checked={checked} onClick={() => f.onChange(o.value)}
                style={{ flex: '1 1 auto', height: 30, padding: '0 4px', whiteSpace: 'nowrap', border: 'none', cursor: 'pointer', borderRadius: 'var(--radius-sm)', fontSize: fontVar(13.5), background: checked ? 'var(--color-hover)' : 'transparent', color: checked ? 'var(--color-text-primary)' : 'var(--color-text-secondary)' }}>
                {o.label}{o.count !== undefined && <> <span style={{ color: 'var(--color-text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>{o.count}</span></>}
              </button>
            );
          })}
        </div>
      )}
      {open && f.display !== 'segmented' && (
        <div role="group" aria-label={`${f.title} filter`} style={{ display: 'flex', flexDirection: 'column', paddingBottom: 6 }}>
          {searchable && (
            <input type="search" role="searchbox" aria-label={`Search ${f.title.toLowerCase()}`} placeholder={`Search ${f.title.toLowerCase()}`} value={q} onChange={(e) => setQ(e.target.value)}
              style={{ margin: '0 12px 6px 14px', height: lg ? 36 : 30, padding: '0 10px', background: 'var(--color-base)', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-primary)', fontSize: lg ? fontVarInput(16) : fontVar(13), boxSizing: 'border-box' }} />
          )}
          {row(null, allLabel, undefined, f.allCount)}
          {shown.map((o) => row(o.value, o.label, o.note, o.count))}
          {needle && !shown.length && <div style={{ padding: '8px 14px', fontSize: fontVar(13), color: 'var(--color-text-tertiary)' }}>No matches</div>}
        </div>
      )}
    </section>
  );
}
