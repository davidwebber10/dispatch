import { useContributions, type ComposerCtx } from '../../plugins/registry';
import { Slot } from '../../plugins/PluginView';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type TextareaHTMLAttributes } from 'react';
import { ArrowUp, ArrowsOutSimple, Microphone, Stop } from '@phosphor-icons/react';
import { FullComposer } from './FullComposer';
import type { Dictation } from '../../hooks/useDictation';
import { DictationControl } from '../dictation/DictationControl';
import { InputActionsMenu } from '../dictation/InputActionsMenu';
import { RecordingsSheet } from '../dictation/RecordingsSheet';
import { useUI } from '../../stores/ui';
import { useSettings } from '../../stores/settings';
import { useIsMobile } from '../../hooks/useIsMobile';
import { fontVar, fontVarInput } from '../../lib/fontSize';

/**
 * The one message composer (2026-11-05, modeled on ChatGPT's): a rounded box holding
 *   [+]  text that wraps and grows  [mic] [↑]
 * Every composer in the app renders this: a thread's CLI input on a phone, the Pretty thread
 * view, Control Plane and Chat. Each keeps its own sending, attachments and stop logic; this
 * owns only the look and the shared controls, so the four cannot drift apart again.
 *
 * - The + opens Add file, plus any host rows (Chat's Project).
 * - The text box grows one wrapped line at a time up to half the window, then scrolls.
 * - The mic starts dictation; the box shows the recording controls until it ends.
 * - The round ↑ sends. While a turn runs over an empty box it is a Stop.
 * - Return sends, Shift+Return is a new line, and Return during IME composition does nothing.
 */
export interface PillComposerProps {
  value: string;
  onChange: (value: string) => void;
  /**
   * Sends the message. Return false, or a promise of false or a rejected one, when the send failed:
   * on a phone the keyboard then stays open for a retry. Anything else counts as sent.
   */
  onSend: () => void | boolean | Promise<unknown>;
  /** False greys the ↑ out. Hosts count attachments as well as text. */
  canSend: boolean;
  stopMode?: boolean;
  onStop?: () => void;
  placeholder: string;
  /** A shorter placeholder for when `placeholder` does not fit on one line (a phone with many keys in the row). */
  placeholderShort?: string;
  /** The + menu's Add file. Absent (with no menuExtra): no + menu (a box that sends text only). */
  onAddFile?: () => void;
  /** Extra rows at the top of the + menu (Chat's project choice). */
  menuExtra?: (close: () => void) => ReactNode;
  /** A control right of the + (the CLI composer's keyboard button, 2026-11-07). */
  afterPlus?: ReactNode;
  /** A key left of the mic, in the mic's own shape (Chat's Talk key). Not shown while a dictation runs. */
  beforeMic?: ReactNode;
  /** Which composer this is, for plugin composer actions (docs/superpowers/specs/2026-11-07-plugins-design.md). */
  pluginContext?: { surface: ComposerCtx['surface']; terminalId?: string; sessionId?: string };
  dictation: Dictation;
  /** False shows the mic greyed out, pointing at Settings → Dictation. */
  sttConfigured: boolean;
  textareaRef?: Ref<HTMLTextAreaElement>;
  /** Passed through to the text box: aria-label, onPaste, spell-check and capitalisation. */
  textareaProps?: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'placeholder' | 'rows' | 'style'>;
  /** Accent outline while a file is dragged over the host. */
  dragActive?: boolean;
  /** Mobile sizing: bigger touch targets. */
  mobile?: boolean;
  /** The ↑'s accessible name and tooltip (Control Plane: "Send directive"). */
  sendLabel?: string;
  /** Cap the box at this many lines; the text scrolls inside (the CLI view's minimized box, 2026-11-07). */
  maxLines?: number;
  /** Caps the text box at this many pixels (the CLI view's drag handle, 2026-11-07). */
  maxHeight?: number;
  /** A control drawn inside the box at its top centre (the CLI view's drag handle, 2026-11-07). */
  handle?: ReactNode;
  /** The box floats over other content (the CLI view's terminal): it takes a soft shadow. */
  floating?: boolean;
  /** Called with true while the text is taller than two lines, false otherwise (the CLI view's handle). */
  onTallChange?: (tall: boolean) => void;
  /** Drawn just above the box: the "/" menu's list, its notice and its sheet (composer/slash/useSlashMenu). */
  slash?: ReactNode;
  /** 'os': the Pretty thread view on a hosted box or in the business preview (tabs/chat/askLook.tsx). Same
   *  controls and layout; the box is drawn like an OS input (the --input border, rounded-lg, 14px text, a focus
   *  ring) and the keys like OS buttons (size-9, rounded-md, the primary fill for Send). */
  look?: 'os';
  /**
   * A number that goes up when this thread's tab becomes the open one (useActivationSignal; owner,
   * 2026-11-16). A new value above 0 focuses the text box and gives the ring one pulse. 0: nothing.
   */
  focusSignal?: number;
}

const MAX_FRACTION = 0.5;

/** The ring of the pulse when a tab opens (2026-11-16): stronger than the focus ring, then it fades. */
const FLASH_RING = '0 0 0 3px color-mix(in srgb, var(--color-accent) 45%, transparent)';

export function PillComposer({
  value, onChange, onSend, canSend, stopMode = false, onStop, placeholder, placeholderShort, onAddFile, menuExtra, afterPlus, beforeMic, pluginContext,
  dictation, sttConfigured, textareaRef, textareaProps, dragActive = false, mobile = false, sendLabel = 'Send',
  maxLines, maxHeight, onTallChange, handle, floating, slash, look, focusSignal = 0,
}: PillComposerProps) {
  const own = useRef<HTMLTextAreaElement | null>(null);
  // On a phone a send that succeeds closes the keyboard (owner, 2026-12-04; Settings → Appearance →
  // Close keyboard after sending, on by default). A failed send keeps it open. The desktop keeps its focus.
  const closeKeyboard = useSettings((s) => s.closeKeyboardOnSend);
  const send = () => {
    const r = onSend();
    if (!mobile || !closeKeyboard || r === false) return;
    const blur = () => { const el = own.current; if (el && document.activeElement === el) el.blur(); };
    if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then((v) => { if (v !== false) blur(); }, () => {});
    else blur();
  };
  // The open tab's composer takes the focus and pulses once (2026-11-16). Two frames late: a CLI view
  // gives its terminal the focus one frame after it opens, and the composer must be the last to take it.
  const [flash, setFlash] = useState(false);
  useEffect(() => {
    if (!focusSignal) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => { raf2 = requestAnimationFrame(() => { own.current?.focus({ preventScroll: true }); setFlash(true); }); });
    const t = setTimeout(() => setFlash(false), 700);
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); clearTimeout(t); };
  }, [focusSignal]);
  const ask = look === 'os';
  // The OS focus ring: focus-within cannot be written inline, so the box follows focus itself.
  const [focused, setFocused] = useState(false);
  // 60 px tall on a phone (2026-11-06, was 48): 42 px keys inside 8 px padding and a 1 px border.
  // OS look: size-9 (36 px) keys and text-sm (20 px lines) on a desktop.
  const key = mobile ? 42 : ask ? 36 : 32;
  // The line height follows the text scale; the box grows if a scaled line no longer fits in it.
  // On a phone the text does not go under 16px (fontVarInput), so its line height does not shrink either.
  const textScale = useSettings((s) => s.textScale);
  const lineH = Math.round(mobile ? 22 * Math.max(1, textScale) : (ask ? 20 : 21) * textScale);
  const minH = Math.max(key, lineH + 2);

  // Grow with the text, then scroll past half the window. Runs on every change, so a paste, a
  // draft restore, dictation and the clear after a send all resize it.
  const fit = () => {
    const el = own.current;
    if (!el) return;
    // Empty: one line, whatever the placeholder does (a long one wrapped and grew the box, 2026-11-06).
    // N lines: the first fills the key height, each further line adds a line height.
    const linesH = (n: number) => minH + (n - 1) * lineH;
    if (!el.value) { el.style.height = `${minH}px`; tallRef.current(false); setLong(false); return; }
    el.style.height = 'auto';
    const natural = el.scrollHeight;
    const cap = Math.min(Math.round(window.innerHeight * MAX_FRACTION), maxLines ? linesH(maxLines) : Infinity, maxHeight ?? Infinity);
    el.style.height = `${Math.max(minH, Math.min(natural, cap))}px`;
    tallRef.current(natural > linesH(2));
    setLong(natural > linesH(2));
  };
  // Three lines or more on a phone: an expand button opens the full-screen editor (2026-11-07).
  const [long, setLong] = useState(false);
  const [full, setFull] = useState(false);
  const tallRef = useRef<(t: boolean) => void>(() => {});
  tallRef.current = (t) => onTallChange?.(t);
  // lineH is here for the text scale: on a phone a larger scale changes the line height while minH stays the key height.
  useLayoutEffect(fit, [value, minH, lineH, maxLines, maxHeight]);
  // A resize (rotation, the keyboard, a window drag) re-wraps the text and moves the cap.
  useEffect(() => {
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  });

  const setRef = (el: HTMLTextAreaElement | null) => {
    own.current = el;
    if (typeof textareaRef === 'function') textareaRef(el);
    else if (textareaRef) (textareaRef as { current: HTMLTextAreaElement | null }).current = el;
  };

  // Recording and transcribing take the text box's place. An error does not: it is a line above
  // the box (a long message squeezed in beside the keys wrapped into a column, 2026-11-05).
  const recording = dictation.state === 'recording' || dictation.state === 'uploading' || dictation.state === 'transcribing';
  const expandable = mobile && long && !recording;
  const failed = dictation.state === 'error';

  // The placeholder stays on one line (owner, 2026-12-09: "Message or /command" broke to a second line that the
  // one-line box cut). A hidden copy of it in the box's own font gives its width; when the text box is narrower,
  // the short placeholder shows. The empty box also does not wrap, so no placeholder can break a line.
  const placeholderRuler = useRef<HTMLSpanElement | null>(null);
  const [placeholderFits, setPlaceholderFits] = useState(true);
  useLayoutEffect(() => {
    if (!placeholderShort) return;
    const measure = () => {
      const el = own.current, ruler = placeholderRuler.current;
      if (!el || !ruler) return;
      // No layout (a hidden composer): the long placeholder stays.
      if (el.clientWidth === 0) { setPlaceholderFits(true); return; }
      const cs = getComputedStyle(el);
      const room = el.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      setPlaceholderFits(ruler.offsetWidth <= room);
    };
    measure();
    const el = own.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  // `recording`: the text box is a new element after a dictation. `textScale`: the font of the ruler changed.
  }, [placeholder, placeholderShort, mobile, recording, textScale]);
  const shownPlaceholder = placeholderShort && !placeholderFits ? placeholderShort : placeholder;
  // When a dictation ends, the text box comes back as a new element with no focus, so the focus was lost
  // (owner, 2026-11-23: "I have to click again into the box"). Give it back, with the caret at the end of
  // the returned text, ready to type on. Desktop only: a focus on a phone opens the keyboard. A failure
  // leaves the focus alone: its line above the box has the Retry. The way back from a failure (a Retry
  // that works, a transcript inserted from Recordings, Dismiss) gives it back too. Never taken from a
  // field the user moved to while the text was on its way (the command palette, another thread's box).
  const isPhone = useIsMobile();
  const busy = recording || failed;
  const wasBusy = useRef(busy);
  useEffect(() => {
    const was = wasBusy.current;
    wasBusy.current = busy;
    if (!was || busy || mobile || isPhone) return;
    const el = own.current;
    if (!el) return;
    const active = document.activeElement;
    if (active && active !== document.body && !boxRef.current?.contains(active)) return;
    el.focus({ preventScroll: true });
    const end = el.value.length;
    el.setSelectionRange(end, end);
    el.scrollTop = el.scrollHeight;
  }, [busy, mobile, isPhone]);
  const [recordingsOpen, setRecordingsOpen] = useState(false);
  const circle = { flex: 'none', width: key, height: key, padding: 0, borderRadius: ask ? 'var(--radius-md)' : '50%', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' } as const;
  // Once there is text, it gets its own full-width line above the + / mic / send row (2026-11-05:
  // inline, a wrapped message sat between the keys with an odd uneven margin). One grid with
  // named areas, so the text box stays the same element when the layout switches (no lost focus).
  // Typing moves the text onto its own full-width line; dictation stays on one row (2026-11-06):
  // the recording bar takes the text and mic slots between + and send.
  const stacked = value.length > 0 && !recording;

  // Going to two lines (or back) glides instead of jumping (2026-11-06). A grid's layout can't be
  // transitioned in CSS, so each piece is measured every render; when the layout switches, the
  // pieces start where they were and slide to their new places, and the box grows to its new height.
  const boxRef = useRef<HTMLDivElement | null>(null);
  const was = useRef<{ stacked: boolean; height: number; rects: Map<Element, DOMRect> } | null>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const rects = new Map<Element, DOMRect>();
    for (const el of Array.from(box.children)) rects.set(el, el.getBoundingClientRect());
    const height = box.getBoundingClientRect().height;
    const prev = was.current;
    was.current = { stacked, height, rects };
    if (!prev || prev.stacked === stacked || typeof box.animate !== 'function') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    const timing = { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' };
    for (const [el, now] of rects) {
      const then = prev.rects.get(el);
      if (!then) continue;
      const dx = then.left - now.left, dy = then.top - now.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      (el as HTMLElement).animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], timing);
    }
    if (Math.abs(prev.height - height) >= 0.5) box.animate([{ height: `${prev.height}px` }, { height: `${height}px` }], timing);
  });
  // A mic with dictation not set up says so, with a link to the setting, instead of doing nothing.
  const [micHint, setMicHint] = useState(false);
  // Plugin buttons above the pill (the composer-favorites example): each gets the composer's context.
  const pluginActions = useContributions('composerActions');
  // A button can send (v4.15.0). The host owns the text, so the text goes to the host first and the
  // send waits for the render that hands it back as `value`: the host then sends what the button
  // meant. A wait that is not answered within a second is dropped, so no later edit sends by itself.
  const pendingSend = useRef<{ text: string; at: number } | null>(null);
  useEffect(() => {
    const p = pendingSend.current;
    if (!p) return;
    if (value !== p.text) { if (Date.now() - p.at > 1000) pendingSend.current = null; return; }
    pendingSend.current = null;
    if (canSend) send();
  });
  const composerCtx: ComposerCtx = {
    surface: pluginContext?.surface ?? 'unknown', terminalId: pluginContext?.terminalId, sessionId: pluginContext?.sessionId, value,
    insert: (t) => onChange(value ? `${value}${/\s$/.test(value) ? '' : ' '}${t}` : t),
    set: (t) => onChange(t),
    send: (t) => {
      if (t === undefined || t === value) { if (canSend) send(); return; }
      pendingSend.current = { text: t, at: Date.now() };
      onChange(t);
    },
  };
  const shownActions = pluginActions.filter((a) => !a.when || a.when(composerCtx));
  // The row slides (v4.15.0): a fade on the side that has more buttons, and a mouse wheel moves it.
  const actionsRow = useRef<HTMLDivElement | null>(null);
  const [actionsFade, setActionsFade] = useState({ left: false, right: false });
  const measureActions = () => {
    const el = actionsRow.current;
    if (!el) return;
    const left = el.scrollLeft > 1, right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setActionsFade((f) => (f.left === left && f.right === right ? f : { left, right }));
  };
  const actionsKey = shownActions.map((a) => `${a.plugin}:${a.id}:${a.label}`).join('|');
  useEffect(() => {
    measureActions();
    const el = actionsRow.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measureActions);
    ro.observe(el);
    return () => ro.disconnect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actionsKey]);
  const actionsMask = actionsFade.left || actionsFade.right
    ? `linear-gradient(to right, ${actionsFade.left ? 'transparent, currentColor 28px' : 'currentColor'}, ${actionsFade.right ? 'currentColor calc(100% - 28px), transparent' : 'currentColor'})`
    : undefined;

  const mic = (
    <button type="button" aria-label="Dictate"
      title={sttConfigured ? 'Dictate' : 'Dictation: set up in Settings → Dictation'}
      onMouseDown={(e) => e.preventDefault() /* keep the keyboard up */}
      onClick={() => { if (sttConfigured) void dictation.start(); else setMicHint((v) => !v); }}
      style={{ ...circle, gridArea: 'mic', background: 'transparent', color: sttConfigured ? 'var(--color-text-secondary)' : 'var(--color-text-tertiary)', cursor: 'pointer', opacity: sttConfigured ? 1 : 0.5 }}>
      <Microphone size={mobile ? 21 : ask ? 16 : 18} />
    </button>
  );

  return (
    <>
    {/* The one slot this slice mounts: a form or a note above the composer (a template picker). */}
    <Slot name="composer.before" {...composerCtx} />
    {shownActions.length > 0 && (
      <div ref={actionsRow} data-testid="composer-plugin-actions" onScroll={measureActions}
        onWheel={(e) => { const el = e.currentTarget; if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY; }}
        style={{ display: 'flex', gap: 6, padding: '0 2px 6px', overflowX: 'auto', scrollbarWidth: 'none', overscrollBehaviorX: 'contain', WebkitOverflowScrolling: 'touch', touchAction: 'pan-x', maskImage: actionsMask, WebkitMaskImage: actionsMask }}>
        {shownActions.map((a) => (
          <button key={`${a.plugin}:${a.id}`} type="button" onClick={() => a.onClick(composerCtx)}
            style={{ flexShrink: 0, height: 28, padding: '0 11px', borderRadius: 'var(--radius-pill)', border: '1px solid var(--color-border)', background: 'var(--color-elevated)', color: 'var(--color-text-secondary)', fontSize: fontVar(12.5), cursor: 'pointer', whiteSpace: 'nowrap' }}>{a.label}</button>
        ))}
      </div>
    )}
    {micHint && !sttConfigured && (
      <div role="note" style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '0 6px 8px', fontSize: fontVar(13) }}>
        <span style={{ flex: 1, minWidth: 0, color: 'var(--color-text-secondary)' }}>Dictation isn't set up yet.</span>
        <button type="button" onClick={() => { setMicHint(false); useUI.getState().requestSettings('dictation'); }} style={{ flex: 'none', padding: 0, background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', fontSize: fontVar(13) }}>Set up</button>
        <button type="button" onClick={() => setMicHint(false)} style={{ flex: 'none', padding: 0, background: 'none', border: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: fontVar(13) }}>Dismiss</button>
      </div>
    )}
    {failed && (
      <div role="alert" style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '0 6px 8px', fontSize: fontVar(13), lineHeight: 1.4 }}>
        <span style={{ flex: 1, minWidth: 0, color: 'var(--color-status-red)' }}>{dictation.error}</span>
        {/* Retry sends the SAME saved recording when there is one (2026-11-07); it records anew only when there is none. */}
        <button type="button" onClick={() => void dictation.retry()} style={{ flex: 'none', padding: 0, background: 'none', border: 'none', color: 'var(--color-accent)', cursor: 'pointer', fontSize: fontVar(13) }}>Retry</button>
        {dictation.recordingId && <button type="button" onClick={() => setRecordingsOpen(true)} style={{ flex: 'none', padding: 0, background: 'none', border: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: fontVar(13) }}>Recordings</button>}
        <button type="button" onClick={dictation.reset} style={{ flex: 'none', padding: 0, background: 'none', border: 'none', color: 'var(--color-text-secondary)', cursor: 'pointer', fontSize: fontVar(13) }}>Dismiss</button>
      </div>
    )}
    <RecordingsSheet open={recordingsOpen} onClose={() => setRecordingsOpen(false)} onInsert={(t) => { dictation.insert(t); dictation.reset(); }} />
    <div style={{ position: 'relative' }}>
    {slash}
    <div ref={boxRef} data-testid="pill-composer" data-stacked={stacked || undefined} data-look={look} data-flash={flash || undefined}
      onFocusCapture={ask ? () => setFocused(true) : undefined}
      onBlurCapture={ask ? (e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocused(false); } : undefined}
      style={ask ? {
      position: 'relative', paddingTop: handle ? 14 : undefined,
      display: 'grid', gridTemplateColumns: 'auto 1fr auto auto', alignItems: 'end', columnGap: 4, rowGap: 2,
      gridTemplateAreas: stacked ? '"text text text text" "plus . mic send"' : recording ? '"plus text text send"' : '"plus text mic send"',
      // OS input: the card fill, the --input border (border-hover), rounded-lg; focus: the ring color and a 3px ring.
      padding: mobile ? 8 : 5, borderRadius: 'var(--radius-lg)',
      background: dragActive ? 'color-mix(in srgb, var(--color-accent) 10%, var(--color-pane))' : 'var(--color-pane)',
      border: `1px solid ${dragActive || focused || flash ? 'var(--color-accent)' : 'var(--color-border-hover)'}`,
      boxShadow: [flash ? FLASH_RING : focused ? '0 0 0 3px color-mix(in srgb, var(--color-accent) 20%, transparent)' : '', floating ? '0 10px 30px -12px var(--color-shadow)' : ''].filter(Boolean).join(', ') || undefined,
      transition: flash ? 'none' : 'border-color .12s, background .12s, box-shadow .5s ease-out',
    } : {
      position: 'relative', boxShadow: [flash ? FLASH_RING : '', floating ? '0 10px 30px -12px var(--color-shadow)' : ''].filter(Boolean).join(', ') || undefined,
      paddingTop: handle ? 14 : undefined,
      display: 'grid', gridTemplateColumns: 'auto 1fr auto auto', alignItems: 'end', columnGap: 4, rowGap: 2,
      gridTemplateAreas: stacked ? '"text text text text" "plus . mic send"' : recording ? '"plus text text send"' : '"plus text mic send"',
      padding: mobile ? 8 : 5, borderRadius: 'var(--radius-xl)', // the terminal card's radius, so the two line up
      background: dragActive ? 'color-mix(in srgb, var(--color-accent) 10%, var(--color-elevated))' : 'var(--color-elevated)',
      border: `1px solid ${dragActive || flash ? 'var(--color-accent)' : 'var(--color-border)'}`, transition: flash ? 'none' : 'border-color .5s ease-out, background .12s, box-shadow .5s ease-out',
    }}>
      <div style={{ gridArea: 'plus', display: 'flex', alignItems: 'center', gap: 2 }}>
        {(onAddFile || menuExtra) && (
          <InputActionsMenu
            onAddFile={onAddFile ?? (() => {})}
            extra={menuExtra}
            triggerStyle={{ ...circle, background: 'transparent', color: ask ? 'var(--color-text-secondary)' : 'var(--color-text-primary)', cursor: 'pointer' }}
          />
        )}
        {afterPlus}
      </div>
      {recording ? (
        <div style={{ gridArea: 'text', minWidth: 0, display: 'flex', alignItems: 'center', minHeight: key, padding: '0 4px' }}><DictationControl dictation={dictation} /></div>
      ) : (
        <textarea
          {...textareaProps}
          ref={setRef}
          rows={1}
          value={value}
          placeholder={shownPlaceholder}
          enterKeyHint={textareaProps?.enterKeyHint ?? 'send'}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            textareaProps?.onKeyDown?.(e);
            if (e.defaultPrevented || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (stopMode && !canSend) return; if (canSend) send(); }
          }}
          /* 16px on a phone: anything smaller makes iOS zoom the page on focus. */
          style={{
            gridArea: 'text', width: '100%', minWidth: 0, minHeight: minH, height: minH, margin: 0, resize: 'none', overflowY: 'auto',
            // Empty: the placeholder takes the box's white-space, so it cannot wrap; it is cut at the edge.
            ...(value ? {} : { whiteSpace: 'nowrap' as const, overflowX: 'hidden' as const }),
            border: 'none', outline: 'none', background: 'transparent', color: 'var(--color-text-primary)',
            font: `400 ${mobile ? fontVarInput(16) : fontVar(ask ? 14 : 14.5)} var(--font-sans)`, lineHeight: `${lineH}px`,
            padding: stacked ? `${(minH - lineH) / 2}px ${expandable ? 34 : 8}px 2px 8px` : `${(minH - lineH) / 2}px ${expandable ? 34 : 4}px ${(minH - lineH) / 2}px 4px`, boxSizing: 'border-box',
          }}
        />
      )}
      {placeholderShort && !recording && (
        <span ref={placeholderRuler} aria-hidden data-testid="placeholder-ruler"
          style={{ position: 'absolute', visibility: 'hidden', pointerEvents: 'none', whiteSpace: 'nowrap', left: 0, top: 0,
            font: `400 ${mobile ? fontVarInput(16) : fontVar(ask ? 14 : 14.5)} var(--font-sans)` }}>{placeholder}</span>
      )}
      {handle && <div style={{ position: 'absolute', top: 0, left: '50%', transform: 'translateX(-50%)', zIndex: 1 }}>{handle}</div>}
      {expandable && (
        <button type="button" aria-label="Expand the message" title="Expand"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { own.current?.blur(); setFull(true); }}
          style={{ position: 'absolute', top: 6, right: 6, width: 32, height: 32, padding: 0, border: 'none', borderRadius: 'var(--radius-md)', background: 'transparent', color: 'var(--color-text-tertiary)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', zIndex: 1 }}>
          <ArrowsOutSimple size={18} />
        </button>
      )}
      {full && mobile && (
        <FullComposer value={value} onChange={onChange} onSend={send} canSend={canSend} onClose={() => setFull(false)}
          placeholder={placeholder} sendLabel={sendLabel} textareaProps={{ autoCapitalize: textareaProps?.autoCapitalize, autoCorrect: textareaProps?.autoCorrect, spellCheck: textareaProps?.spellCheck }} />
      )}
      {/* A host key shares the mic's place. With none, the mic is the grid item itself, as before. */}
      {!recording && (beforeMic ? <div style={{ gridArea: 'mic', display: 'flex', gap: 4 }}>{beforeMic}{mic}</div> : mic)}
      {stopMode ? (
        <button type="button" aria-label="Stop" title="Stop" onClick={onStop}
          style={{ ...circle, gridArea: 'send', background: 'var(--color-text-primary)', color: 'var(--color-base)', cursor: 'pointer' }}>
          <Stop size={mobile ? 15 : 13} weight="fill" />
        </button>
      ) : (
        <button type="button" aria-label={sendLabel} title={sendLabel} disabled={!canSend}
          onMouseDown={(e) => e.preventDefault()}
          onClick={send}
          style={ask
            /* OS: the primary Button, at half opacity while disabled. */
            ? { ...circle, gridArea: 'send', background: 'var(--color-accent)', color: 'var(--color-on-accent)', opacity: canSend ? 1 : 0.5, cursor: canSend ? 'pointer' : 'default', transition: 'opacity .15s' }
            : { ...circle, gridArea: 'send', background: canSend ? 'var(--color-accent)' : 'var(--color-hover)', color: canSend ? 'var(--color-on-accent)' : 'var(--color-text-tertiary)', cursor: canSend ? 'pointer' : 'default', transition: 'background .15s' }}>
          <ArrowUp size={mobile ? 20 : ask ? 16 : 17} weight={ask ? 'regular' : 'bold'} />
        </button>
      )}
    </div>
    </div>
    </>
  );
}
