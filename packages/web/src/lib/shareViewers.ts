import type { ShareViewer } from '../api/share';
import { viewerColorOf } from '../share/colors';

/**
 * A viewer's color, for the avatars of the Sharing chip and the share bar (share a thread live,
 * 2026-12-01): the one viewer colour of share/colors.ts, so the circle, the name, the pointer and the
 * sender label of a viewer are the same colour. The protocol palette is the one place colours are
 * literal (share/protocol.ts, allowed by colorLiterals).
 */
export function viewerColor(v: ShareViewer): string {
  return viewerColorOf(v.vid, (v as { color?: unknown }).color);
}

/** One or two letters: "Ann Lee" -> "AL", "bo" -> "B". */
export function viewerInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const letters = words.length === 1 ? [...words[0]].slice(0, 1) : [[...words[0]][0], [...words[words.length - 1]][0]];
  return letters.join('').toUpperCase();
}
