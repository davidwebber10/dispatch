import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';

// A mask uses alpha only: currentColor is opaque, transparent fades. One gradient whose two fade
// widths are registered custom properties, so a fade grows and shrinks (owner, 2026-11-07: fade in and
// out, do not just appear). A gradient itself cannot be animated; a registered <length> can.
const MASK = 'linear-gradient(to right, transparent 0, currentColor var(--mq-l), currentColor calc(100% - var(--mq-r)), transparent 100%)';
const FADE_PX = 22;
const FADE_MS = 400;
let registered = false;
function registerFadeProps() {
  if (registered || typeof document === 'undefined') return;
  registered = true;
  const el = document.createElement('style');
  el.setAttribute('data-marquee-props', '');
  el.textContent = ['--mq-l', '--mq-r'].map((n) => `@property ${n} { syntax: '<length>'; inherits: false; initial-value: 0px; }`).join('\n');
  document.head.appendChild(el);
}

/** Finger travel (px) before a touch counts as a drag or a scroll and not as a tap. */
export const DRAG_SLOP = 8;
/** What a touch is doing so far: too little movement to tell, a sideways drag, or a page scroll. */
export function dragIntent(dx: number, dy: number, slop = DRAG_SLOP): 'pending' | 'drag' | 'scroll' {
  const ax = Math.abs(dx); const ay = Math.abs(dy);
  if (ax < slop && ay < slop) return 'pending';
  return ax > ay ? 'drag' : 'scroll';
}
/** The text offset kept inside its range: 0 (the start shows) to -hidden (the end shows). */
export function clampOffset(x: number, hidden: number): number {
  return Math.min(0, Math.max(-hidden, x)) || 0;
}
/** The x offset of a computed or inline transform: matrix(), matrix3d() or translateX(Npx). */
export function readOffset(transform: string | null | undefined): number {
  if (!transform || transform === 'none') return 0;
  const m = /^matrix(3d)?\(([^)]*)\)/.exec(transform);
  if (m) { const v = m[2].split(',').map(Number); const x = v[m[1] ? 12 : 4]; return Number.isFinite(x) ? x : 0; }
  const t = /translateX\((-?[\d.]+)px\)/.exec(transform);
  return t ? Number(t[1]) : 0;
}
/**
 * Where a released text goes on from `offset`, in the direction it went before the touch: the
 * phase to show and how long the slide takes. At its target already, it goes straight to the pause.
 */
export function resumeFrom(offset: number, dir: 'out' | 'back', hidden: number, pxPerSecond: number): { phase: 'out' | 'end' | 'back' | 'rest'; ms: number } {
  const left = dir === 'out' ? hidden + offset : -offset; // px still to travel
  if (left < 1) return { phase: dir === 'out' ? 'end' : 'rest', ms: 0 };
  return { phase: dir, ms: Math.round((left / pxPerSecond) * 1000) };
}

/**
 * One line of text that fits, or, when it is too long, fades at its cut edge and every few seconds
 * scrolls slowly to its end and back (owner, 2026-11-07: long thread names in the phone header).
 * No ellipsis. Reduce Motion: the fade stays and the text never moves by itself.
 *
 * On a touch screen a finger holds the text where it is and drags it sideways (owner, 2026-12-04);
 * `resumeMs` after the finger lifts, the text goes on from there. A vertical move stays the page's
 * scroll, and a tap with no drag still reaches the row or button around the text. A mouse is not
 * affected.
 */
export function Marquee({ text, style, delayMs = 3000, pauseMs = 2000, pxPerSecond = 30, resumeMs = 1000 }: {
  text: string; style?: CSSProperties; delayMs?: number; pauseMs?: number; pxPerSecond?: number; resumeMs?: number;
}) {
  registerFadeProps();
  const boxRef = useRef<HTMLSpanElement | null>(null);
  const textRef = useRef<HTMLSpanElement | null>(null);
  const [hidden, setHidden] = useState(0); // px of text past the box
  const [phase, setPhase] = useState<'rest' | 'out' | 'end' | 'back' | 'held'>('rest');
  // Held: where the finger put the text, and whether the finger is still down.
  const [offset, setOffset] = useState(0);
  const [down, setDown] = useState(false);
  // A slide that resumes part-way takes this long; null is the full length.
  const [runMs, setRunMs] = useState<number | null>(null);
  const touch = useRef<{ id: number; x: number; y: number; from: number; intent: 'pending' | 'drag' | 'scroll'; dir: 'out' | 'back' } | null>(null);
  const dragged = useRef(false);
  const reduce = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  useLayoutEffect(() => {
    const measure = () => {
      const box = boxRef.current; const t = textRef.current;
      if (!box || !t) return;
      setHidden(Math.max(0, Math.round(t.scrollWidth - box.clientWidth)));
    };
    measure();
    setPhase('rest'); setRunMs(null); setDown(false); touch.current = null;
    if (typeof ResizeObserver === 'undefined' || !boxRef.current) return;
    const ro = new ResizeObserver(measure);
    ro.observe(boxRef.current);
    return () => ro.disconnect();
  }, [text]);

  // rest → (wait) → out → end → (pause) → back → rest …; held → (finger up, wait) → on from there.
  // `text` is a dependency so a new text waits the full delay again: the live step of a fold row
  // changes every few seconds, and an old wait must not start the scroll of the next step early.
  useEffect(() => {
    if (!hidden || reduce) return;
    if (phase === 'rest') { const id = setTimeout(() => setPhase('out'), delayMs); return () => clearTimeout(id); }
    if (phase === 'end') { const id = setTimeout(() => setPhase('back'), pauseMs); return () => clearTimeout(id); }
    if (phase === 'held' && !down) {
      const id = setTimeout(() => {
        const next = resumeFrom(offset, touch.current?.dir ?? 'out', hidden, pxPerSecond);
        touch.current = null;
        setRunMs(next.ms || null); setPhase(next.phase);
      }, resumeMs);
      return () => clearTimeout(id);
    }
  }, [phase, hidden, reduce, delayMs, pauseMs, text, down, offset, resumeMs, pxPerSecond]);

  const onPointerDown = (e: ReactPointerEvent<HTMLSpanElement>) => {
    dragged.current = false;
    if (e.pointerType !== 'touch' || !hidden || !textRef.current) return;
    // Hold the text where it is now, mid-slide too: the computed transform is the live position.
    const t = textRef.current;
    const from = clampOffset(readOffset(getComputedStyle(t).transform || t.style.transform), hidden);
    const dir: 'out' | 'back' = phase === 'back' || phase === 'end' || (phase === 'held' && touch.current?.dir === 'back') ? 'back' : 'out';
    touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from, intent: 'pending', dir };
    setOffset(from); setDown(true); setPhase('held');
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLSpanElement>) => {
    const t = touch.current;
    if (!t || t.id !== e.pointerId || !down || t.intent === 'scroll') return;
    const dx = e.clientX - t.x;
    if (t.intent === 'pending') {
      t.intent = dragIntent(dx, e.clientY - t.y);
      if (t.intent !== 'drag') return;
      dragged.current = true;
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the pointer is gone */ }
    }
    setOffset(clampOffset(t.from + dx, hidden));
  };
  const onPointerEnd = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (touch.current && touch.current.id === e.pointerId) setDown(false);
  };

  const held = phase === 'held';
  const moving = phase === 'out' || phase === 'back';
  const atEnd = phase === 'out' || phase === 'end';
  const ms = runMs ?? Math.round((hidden / pxPerSecond) * 1000);
  // At rest the right edge fades; at the end the left edge fades; while moving, both do. Held, an
  // edge fades while there is more text past it.
  const left = held ? (offset < 0 ? FADE_PX : 0) : phase === 'rest' ? 0 : FADE_PX;
  const right = held ? (offset > -hidden ? FADE_PX : 0) : phase === 'end' ? 0 : FADE_PX;
  const fade = hidden ? {
    maskImage: MASK, WebkitMaskImage: MASK, ['--mq-l' as string]: `${left}px`, ['--mq-r' as string]: `${right}px`,
    transition: `--mq-l ${FADE_MS}ms ease, --mq-r ${FADE_MS}ms ease`,
    // The browser keeps vertical pans (the page scrolls); a sideways move comes to the drag.
    touchAction: 'pan-y',
  } as CSSProperties : {};
  return (
    <span ref={boxRef} data-marquee="box" title={hidden ? text : undefined}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      // A drag is not a tap: the click that may follow it must not open or expand the row around it.
      onClickCapture={(e) => { if (dragged.current) { dragged.current = false; e.stopPropagation(); e.preventDefault(); } }}
      style={{ display: 'block', overflow: 'hidden', whiteSpace: 'nowrap', minWidth: 0, ...fade, ...style }}>
      <span ref={textRef} data-marquee="text"
        onTransitionEnd={(e) => {
          if (e.target !== e.currentTarget) return;
          setRunMs(null);
          setPhase((p) => (p === 'out' ? 'end' : p === 'back' ? 'rest' : p));
        }}
        style={{
          display: 'inline-block', whiteSpace: 'nowrap', willChange: hidden && !reduce ? 'transform' : undefined,
          transform: held ? `translateX(${offset}px)` : phase === 'rest' ? undefined : `translateX(${atEnd ? -hidden : 0}px)`,
          transition: moving ? `transform ${ms}ms linear` : undefined,
        }}>{text}</span>
    </span>
  );
}
