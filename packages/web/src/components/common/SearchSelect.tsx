import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fontVar, fontVarInput } from '../../lib/fontSize';

export interface SearchSelectOption {
  value: string;
  label: string;
  /** Muted second line — a model id, a context size. Searched too. */
  hint?: string;
  /** Shown, muted, and not pickable (a provider that is coming soon). */
  disabled?: boolean;
  /** A short text at the right of the label (a usage figure). Not searched. */
  meta?: string;
  /** The colour of `meta`. */
  metaTone?: 'normal' | 'warn' | 'danger';
  /**
   * A short form of `meta` for the closed control (a usage figure that must not be cut). It shows
   * whole and the label truncates; `meta` is then the control's tooltip and its description.
   */
  triggerMeta?: string;
}

/** Text for screen readers only (the main app has no sr-only class). */
const srOnly: React.CSSProperties = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 };

export const META_COLOR = {
  normal: 'var(--color-text-secondary)',
  warn: 'var(--color-status-yellow)',
  danger: 'var(--color-status-red)',
} as const;

/**
 * A select with a search box: the trigger reads like a native `<select>`, the popover
 * lists the options under a filter input. Built for model lists that outgrow a plain
 * dropdown (OpenCode's OpenRouter list) but used for every model picker so they all
 * behave the same.
 *
 * Accessibility: the trigger is a `combobox` named by `ariaLabel`; the popover holds a
 * search `textbox` and a `listbox` of `option`s. Arrow keys move, Enter picks, Escape
 * closes (and does NOT bubble — the enclosing modal also closes on Escape).
 *
 * The popover is portaled and fixed-positioned from the trigger's rect, flipping above
 * when there is no room below, so it escapes any clipping ancestor (the modal card, the
 * phone sheet). It tracks viewport changes, including the mobile keyboard, and closes
 * only on outside interaction, selection, or keyboard dismissal.
 */
export function SearchSelect({ value, options, onChange, ariaLabel, id, searchable = true, placeholder = 'Choose…', size = 'md', style, disabled, emptyText = 'No matches', searchPlaceholder = 'Search…' }: {
  value: string;
  options: SearchSelectOption[];
  onChange: (value: string) => void;
  /** The accessible name. Without it, give the trigger an `id` and name it with a `<label htmlFor>`. */
  ariaLabel?: string;
  id?: string;
  /** The search box over the list. Off, the list itself takes focus (arrows, Enter, a letter jumps). */
  searchable?: boolean;
  /** The trigger's text while no option matches `value`. */
  placeholder?: string;
  /** `lg` is the phone size: 40px trigger, 44px rows. */
  size?: 'md' | 'lg';
  style?: React.CSSProperties;
  disabled?: boolean;
  emptyText?: string;
  searchPlaceholder?: string;
}) {
  const lg = size === 'lg';
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const focusSearchRef = useRef(true);
  const typed = useRef({ text: '', at: 0 });
  const listId = useId();
  const descId = useId();

  const current = options.find((o) => o.value === value);
  // Final review W1 (4.22.0): the closed control shows the short form whole; the full text is the tooltip.
  const short = current?.meta && current.triggerMeta ? current.triggerMeta : null;
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => `${o.label} ${o.value} ${o.hint ?? ''}`.toLowerCase().includes(q));
  }, [options, query]);

  // Every open starts fresh: empty filter, cursor on the current value.
  function show(focusSearch = true) {
    if (disabled) return;
    focusSearchRef.current = focusSearch;
    setQuery('');
    const idx = options.findIndex((o) => o.value === value);
    setActive(idx < 0 ? 0 : idx);
    setOpen(true);
  }
  function hide() { setOpen(false); triggerRef.current?.focus({ preventScroll: true }); }
  function pick(v: string) {
    if (options.find((o) => o.value === v)?.disabled) return;
    onChange(v); setOpen(false); triggerRef.current?.focus({ preventScroll: true });
  }

  // The keyboard can resize/pan the visual viewport or scroll the modal when search
  // gets focus. Follow those changes instead of treating them as dismissals.
  useLayoutEffect(() => {
    if (!open) return;
    const viewport = window.visualViewport;
    const place = (event?: Event) => {
      if (event?.target instanceof Node && popRef.current?.contains(event.target)) return;
      const r = triggerRef.current?.getBoundingClientRect();
      if (!r) return;
      const x = (viewport?.offsetLeft ?? 0) + 8;
      const y = (viewport?.offsetTop ?? 0) + 8;
      const viewWidth = Math.max(0, (viewport?.width ?? window.innerWidth) - 16);
      const viewHeight = Math.max(0, (viewport?.height ?? window.innerHeight) - 16);
      const width = Math.min(Math.max(r.width, 260), viewWidth);
      const maxHeight = Math.min(lg ? 318 : 286, viewHeight);
      const left = Math.max(x, Math.min(r.right - width, x + viewWidth - width));
      const below = y + viewHeight - r.bottom - 4;
      if (below < maxHeight && r.top - y > below) {
        const edge = Math.max(y + maxHeight, Math.min(r.top - 4, y + viewHeight));
        setPos({ bottom: window.innerHeight - edge, left, width, maxHeight });
      } else {
        const top = Math.max(y, Math.min(r.bottom + 4, y + viewHeight - maxHeight));
        setPos({ top, left, width, maxHeight });
      }
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    if (!searchable) listRef.current?.focus({ preventScroll: true });
    else if (focusSearchRef.current) inputRef.current?.focus({ preventScroll: true });
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
  }, [open, lg, searchable]);

  // Pointer events cover touch as well as mouse. Ignore interaction in either portal
  // or trigger, so tapping search and choosing an option keep their normal behavior.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  // Keep the cursor inside the filtered list as the query changes.
  useEffect(() => { setActive((a) => Math.min(a, Math.max(0, filtered.length - 1))); }, [filtered.length]);

  // Scroll the active row into view as the keyboard moves it.
  useEffect(() => {
    if (!open) return;
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    if (!list || !row) return;
    // Only scroll the list; scrollIntoView can also pan the page on a phone.
    const delta = row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (delta < 0) list.scrollTop += delta;
    else if (delta + row.offsetHeight > list.clientHeight) list.scrollTop += delta + row.offsetHeight - list.clientHeight;
  }, [open, active]);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); hide(); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(a + 1, filtered.length - 1)); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(a - 1, 0)); return; }
    if (e.key === 'Enter') { e.preventDefault(); const o = filtered[active]; if (o) pick(o.value); return; }
    if (e.key === 'Tab') { setOpen(false); return; }
    // Without a search box, typing jumps the way a native select does: to the next label that starts with the letters.
    if (!searchable && e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const now = Date.now();
      const text = (now - typed.current.at < 700 ? typed.current.text : '') + e.key.toLowerCase();
      typed.current = { text, at: now };
      const from = text.length === 1 ? active + 1 : active;
      for (let k = 0; k < filtered.length; k++) {
        const i = (from + k) % filtered.length;
        if (filtered[i].label.toLowerCase().startsWith(text)) { setActive(i); break; }
      }
    }
  }
  const name = ariaLabel ?? '';

  const field: React.CSSProperties = {
    background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: lg ? 'var(--radius-md)' : 'var(--radius-sm)',
    color: 'var(--color-text-primary)', boxSizing: 'border-box',
  };

  return (
    <>
      <button ref={triggerRef} id={id} type="button" role="combobox" aria-haspopup="listbox" aria-expanded={open} aria-controls={listId} aria-label={ariaLabel}
        title={short ? current?.meta : undefined} aria-describedby={short ? descId : undefined}
        disabled={disabled} onClick={() => (open ? setOpen(false) : show(!lg && !window.matchMedia?.('(pointer: coarse)').matches))}
        onKeyDown={(e) => { if (!open && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); show(); } }}
        style={{
          ...field, height: lg ? 40 : 32, width: '100%', padding: lg ? '0 30px 0 12px' : '0 26px 0 10px',
          fontSize: fontVar(lg ? 14 : 12.5), fontWeight: 500, cursor: disabled ? 'default' : 'pointer', textAlign: 'left',
          position: 'relative', display: 'flex', alignItems: 'center', opacity: disabled ? 0.5 : 1, ...style,
        }}>
        {/* The name keeps at least 8 characters; a long meta shrinks first (review A9). A short form
            never shrinks: the name truncates instead (final review W1). */}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: short ? 0 : '8ch', color: current ? 'var(--color-text-primary)' : 'var(--color-text-tertiary)' }}>
          {current?.label ?? (options.length ? placeholder : '—')}
        </span>
        {current?.meta && (short
          ? <span data-testid="trigger-meta" style={{ flexShrink: 0, marginLeft: 8, whiteSpace: 'nowrap', font: `400 ${fontVar(lg ? 11 : 10.5)} var(--font-mono)`, color: META_COLOR[current.metaTone ?? 'normal'] }}>{short}</span>
          : <span data-testid="trigger-meta" style={{ flexShrink: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', marginLeft: 8, whiteSpace: 'nowrap', font: `400 ${fontVar(lg ? 11 : 10.5)} var(--font-mono)`, color: META_COLOR[current.metaTone ?? 'normal'] }}>{current.meta}</span>
        )}
        {short && <span id={descId} style={srOnly}>{`${current?.label}, ${current?.meta}`}</span>}
        <span aria-hidden="true" style={{ position: 'absolute', right: lg ? 13 : 10, top: lg ? 14 : 11, width: 7, height: 7, borderRight: '1.5px solid var(--color-text-secondary)', borderBottom: '1.5px solid var(--color-text-secondary)', transform: 'rotate(45deg)', pointerEvents: 'none' }} />
      </button>

      {open && createPortal(
        <div ref={popRef} onKeyDown={onKey} style={{
          position: 'fixed', zIndex: 1000, ...(pos ?? { top: 0, left: 0, width: 260 }),
          background: 'var(--color-modal)', border: '1px solid var(--color-border-hover)', borderRadius: 'var(--radius-md)', boxShadow: '0 20px 50px -12px var(--color-shadow-strong)',
          display: 'flex', flexDirection: 'column', overflow: 'hidden',
        }}>
          {searchable && <input ref={inputRef} value={query} onChange={(e) => { setQuery(e.target.value); setActive(0); }} placeholder={searchPlaceholder}
            aria-label={`Search ${name.toLowerCase()}`.trim()} aria-controls={listId} aria-activedescendant={filtered[active] ? `${listId}-${active}` : undefined}
            autoComplete="off" spellCheck={false}
            style={{ ...field, border: 'none', borderBottom: '1px solid var(--color-hover)', borderRadius: 'var(--radius-xs)', height: lg ? 44 : 36, flexShrink: 0, padding: '0 12px', fontSize: lg ? fontVarInput(16) : fontVar(13), background: 'transparent', outline: 'none' }} />}
          <ul ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} tabIndex={searchable ? undefined : -1}
            aria-labelledby={!ariaLabel && id ? id : undefined} aria-activedescendant={!searchable && filtered[active] ? `${listId}-${active}` : undefined} style={{ outline: 'none', listStyle: 'none', margin: 0, padding: 4, maxHeight: lg ? 264 : 240, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
            {filtered.length === 0 && (
              <li aria-disabled="true" style={{ padding: '10px 12px', fontSize: fontVar(lg ? 14 : 12.5), color: 'var(--color-text-tertiary)' }}>{emptyText}</li>
            )}
            {filtered.map((o, i) => {
              const selected = o.value === value;
              const hot = i === active;
              return (
                <li key={o.value} id={`${listId}-${i}`} data-index={i} role="option" aria-selected={selected} aria-disabled={o.disabled || undefined}
                  onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(o.value)}
                  style={{
                    display: 'flex', flexDirection: 'column', gap: 1, justifyContent: 'center', minHeight: lg ? 44 : 32, padding: lg ? '6px 12px' : '5px 10px',
                    borderRadius: 'var(--radius-sm)', cursor: o.disabled ? 'default' : 'pointer', opacity: o.disabled ? 0.5 : 1,
                    background: hot && !o.disabled ? 'color-mix(in srgb, var(--color-accent) 12%, var(--color-elevated))' : 'transparent',
                    color: selected ? 'var(--color-accent)' : 'var(--color-text-primary)',
                  }}>
                  <span style={{ display: 'flex', flexWrap: 'wrap', columnGap: 8, alignItems: 'baseline', minWidth: 0 }}>
                    <span style={{ flex: '1 1 8ch', minWidth: '8ch', fontSize: fontVar(lg ? 14 : 12.5), fontWeight: selected ? 600 : 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.label}</span>
                    {o.meta && <span data-testid="option-meta" style={{ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', marginLeft: 'auto', whiteSpace: 'nowrap', font: `400 ${fontVar(lg ? 11 : 10.5)} var(--font-mono)`, color: META_COLOR[o.metaTone ?? 'normal'] }}>{o.meta}</span>}
                  </span>
                  {o.hint && <span style={{ font: `400 ${fontVar(lg ? 11 : 10.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{o.hint}</span>}
                </li>
              );
            })}
          </ul>
        </div>,
        document.body,
      )}
    </>
  );
}
