import type { ShareViewer } from '../api/share';

/**
 * A viewer's color and initials, for the avatars of the Sharing chip (share a thread live,
 * 2026-12-01). The contract's `viewers` rows carry no color, so one is picked from the vid: the
 * same viewer gets the same color on every render and on every page that uses this function. A row
 * that does carry a `color` (a newer daemon) keeps it. The colors are theme tokens (colorLiterals).
 */
const PALETTE = [
  'var(--term-magenta)', 'var(--color-status-green)', 'var(--color-status-amber)', 'var(--term-cyan)',
  'var(--color-status-coral)', 'var(--color-status-blue)', 'var(--term-bright-magenta)', 'var(--color-status-yellow)',
];

export function viewerColor(v: ShareViewer): string {
  const own = (v as { color?: unknown }).color;
  if (typeof own === 'string' && own) return own;
  let h = 0;
  for (const ch of v.vid) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/** One or two letters: "Ann Lee" -> "AL", "bo" -> "B". */
export function viewerInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const letters = words.length === 1 ? [...words[0]].slice(0, 1) : [[...words[0]][0], [...words[words.length - 1]][0]];
  return letters.join('').toUpperCase();
}
