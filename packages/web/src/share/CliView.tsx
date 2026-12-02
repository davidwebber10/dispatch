import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Terminal as XTerm } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Theme } from '../themes/types';
import type { CliFeed } from './cliFeed';

/** The largest and smallest font the viewer draws the terminal at (px). */
export const MAX_FONT = 13;
export const MIN_FONT = 4;

/**
 * The font size that makes a terminal of `naturalWidth` px (drawn at `font` px) fit `avail` px,
 * never above MAX_FONT. The viewer never changes the terminal's columns: it scales the text.
 */
export function fitFont(font: number, naturalWidth: number, avail: number): number {
  if (naturalWidth <= 0 || avail <= 0) return font;
  const next = Math.floor(font * (avail / naturalWidth) * 4) / 4;
  return Math.max(MIN_FONT, Math.min(MAX_FONT, next));
}

export interface CliViewProps {
  feed: CliFeed;
  /** The host's terminal size. The viewer uses it exactly and never asks for another. */
  size: { cols: number; rows: number } | null;
  theme: Theme;
  /** Called with the presence container and the terminal. */
  onReady?: (container: HTMLDivElement | null, term: XTerm | null) => void;
  overlay?: ReactNode;
}

/**
 * A read-only xterm fed by the host's bytes, at the host's columns and rows. It scales to the
 * available width by font size (so selection and pointer cells stay exact). It has no input and
 * sends nothing: a viewer can never resize the owner's PTY.
 */
export function CliView({ feed, size, theme, onReady, overlay }: CliViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const outer = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const [font, setFont] = useState(MAX_FONT);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  // A layout effect, declared first: the terminal exists before the fit effect below runs.
  useLayoutEffect(() => {
    if (!host.current) return;
    const term = new XTerm({
      fontFamily: 'JetBrains Mono, monospace', fontSize: MAX_FONT, theme: { ...theme.terminal }, scrollback: 5000,
      convertEol: false, cursorBlink: false, disableStdin: true, cursorInactiveStyle: 'none', allowProposedApi: false,
      cols: size?.cols ?? 80, rows: size?.rows ?? 24,
    });
    term.open(host.current);
    termRef.current = term;
    const off = feed.subscribe((e) => {
      if (e.type === 'reset') { term.reset(); if (e.data.length) term.write(e.data); }
      else term.write(e.data);
    });
    onReadyRef.current?.(outer.current, term);
    return () => { off(); onReadyRef.current?.(null, null); term.dispose(); termRef.current = null; };
  }, [feed]); // eslint-disable-line react-hooks/exhaustive-deps

  // The host's size, exactly.
  useEffect(() => {
    const term = termRef.current;
    if (term && size && (term.cols !== size.cols || term.rows !== size.rows)) term.resize(size.cols, size.rows);
  }, [size]);

  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = { ...theme.terminal };
  }, [theme]);

  // Scale to the width: measure the drawn screen and pick the font that fits.
  useLayoutEffect(() => {
    const el = outer.current;
    const term = termRef.current;
    if (!el || !term) return;
    const fit = () => {
      const screen = el.querySelector<HTMLElement>('.xterm-screen');
      if (!screen) return;
      const frame = screen.closest<HTMLElement>('.share-cli__frame');
      const px = (n: HTMLElement | null, k: 'paddingLeft' | 'paddingRight' | 'borderLeftWidth' | 'borderRightWidth') => (n ? parseFloat(getComputedStyle(n)[k]) || 0 : 0);
      const avail = el.clientWidth - px(el, 'paddingLeft') - px(el, 'paddingRight')
        - px(frame, 'paddingLeft') - px(frame, 'paddingRight') - px(frame, 'borderLeftWidth') - px(frame, 'borderRightWidth') - 2;
      const current = term.options.fontSize ?? MAX_FONT;
      const next = fitFont(current, screen.offsetWidth, avail);
      if (Math.abs(next - current) >= 0.25) { term.options.fontSize = next; setFont(next); }
    };
    fit();
    const again = requestAnimationFrame(fit); // the first measure can be before the font loads
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    ro?.observe(el);
    return () => { cancelAnimationFrame(again); ro?.disconnect(); };
  }, [size, font]);

  return (
    <div className="share-cli" ref={outer}>
      <div className="share-cli__frame">
        <div ref={host} className="share-cli__term" />
      </div>
      {overlay}
    </div>
  );
}
