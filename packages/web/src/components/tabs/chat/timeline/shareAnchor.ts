import type { ConvItem } from '../../../../api/types';

/**
 * The presence anchor of a drawn unit of the owner's timeline (share a thread live, 2026-12-01):
 * `data-share-item` lists the journal seqs the unit draws. A viewer's item id is String(seq) of the
 * same journal item (packages/core/src/share/content.ts), so a viewer's pointer and highlight find
 * the same message here, and the owner's pointer goes out with an id the viewers know
 * (share/presence/anchors.ts reads the list). An item with no seq (a bubble not in the journal yet,
 * older REST-paged history) is no anchor: the viewers do not have it either.
 */
export function shareItemAttr(items: ConvItem[]): { 'data-share-item'?: string } {
  const seqs: number[] = [];
  for (const it of items) if (typeof it.seq === 'number' && !seqs.includes(it.seq)) seqs.push(it.seq);
  return seqs.length ? { 'data-share-item': seqs.join(' ') } : {};
}
