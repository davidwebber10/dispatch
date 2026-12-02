import type { ConvItem } from '../api/types';
import { isShareItem } from './items';
import type { ShareState } from './state';

// Live text on the viewer page (2026-12-02): the main agent's blocks that still stream, as the SAME items the
// owner's chat holds for a block in progress (components/tabs/chat/useChatSocket.ts, content_block_start and
// the delta flush): `{ kind: 'assistant' | 'thinking', text, uuid }` and `{ kind: 'tool', toolName, toolId,
// toolInput, uuid }`, with no `seq` (not in the journal yet, so no presence anchor: shareAnchor.ts). Whoever
// draws the timeline appends them after the journal items.
//
// The item that ends a block replaces it: a live frame carries the last journal seq the host had sent, and the
// live items show only while the page has no item with a higher seq. So the item and its live row are never
// both drawn, and the next live frame (the host sends it right after the items) shows a block still open.

/** The newest journal seq among the items. */
function lastSeq(items: readonly unknown[]): number {
  let max = 0;
  for (const it of items) if (isShareItem(it) && typeof it.seq === 'number' && it.seq > max) max = it.seq;
  return max;
}

/** The streaming items to draw after the journal items, or none. */
export function liveItems(s: Pick<ShareState, 'live' | 'liveSeq' | 'items'>): ConvItem[] {
  if (!s.live.length || lastSeq(s.items) > s.liveSeq) return [];
  return s.live.map((b): ConvItem => {
    const uuid = `live-${b.key}`;
    if (b.kind === 'tool') return { kind: 'tool', toolName: b.name ?? 'tool', toolId: b.id ?? '', toolInput: b.text, uuid };
    // A late viewer has only the tail of a long block.
    const text = b.base > 0 ? `… ${b.text}` : b.text;
    return { kind: b.kind === 'thinking' ? 'thinking' : 'assistant', text, uuid };
  });
}
