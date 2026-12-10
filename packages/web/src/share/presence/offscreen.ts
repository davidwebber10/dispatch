// Off-screen pointers (owner 2026-12-01: "if someones cursor is not in the scroll view that you are in,
// it should show like a circle around their cursor at the top or the bottom and then an arrow
// pointing. if you click it, it scrolls you up to what they see"). Pure helpers; the layer draws.

export type Edge = 'above' | 'below';

/** Is a container-local y above, below or inside the visible band of a scroller (null = in view). */
export function edgeOf(y: number, scrollTop: number, viewHeight: number): Edge | null {
  if (y < scrollTop) return 'above';
  if (y > scrollTop + viewHeight) return 'below';
  return null;
}

/** The scrollTop that puts a container-local y in the middle of the view, within the scroll range. */
export function centeredScrollTop(y: number, viewHeight: number, scrollHeight: number): number {
  const max = Math.max(0, scrollHeight - viewHeight);
  return Math.round(Math.min(max, Math.max(0, y - viewHeight / 2)));
}

/** One or two letters for a person's circle: "Jeff Hill" → "JH", "ana" → "A". */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = (w: string) => Array.from(w)[0] ?? '';
  const out = words.length > 1 ? first(words[0]) + first(words[words.length - 1]) : first(words[0] ?? '');
  return out.toUpperCase() || '?';
}

/** The x of each of `n` markers of `size` px, `gap` px apart, centred on `center` (side by side). */
export function rowSlots(n: number, center: number, size: number, gap: number): number[] {
  const width = n * size + Math.max(0, n - 1) * gap;
  const left = center - width / 2;
  return Array.from({ length: n }, (_, i) => left + i * (size + gap));
}
