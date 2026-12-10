import type { ConvItem } from '../api/types';
import { itemsFromEvent } from '../lib/convFold';

// Pretty thread content on the wire (spec, "Pretty thread content on the wire"): the host sends the
// daemon's journal items, each wrapped as { id: String(seq), seq, kind, at, payload, truncated? }.
// The viewer folds each one into ConvItems with the SAME fold the app uses for the structured
// socket's `journal` frame (lib/convFold.ts itemsFromEvent). The share has no image routes, so a
// journal image shows its "not kept" note (the host inlines small images as data: URLs).

export interface ShareItem { id: string; seq: number; kind?: string; at?: string; payload: unknown; truncated?: true }

/** A ConvItem in the viewer. A viewer's message names its sender. */
export type ViewItem = ConvItem & { viewerName?: string };

/** The rendered rows of one journal item (the presence anchor is the item: `data-share-item`). */
export interface ItemGroup { id: string; rows: ViewItem[] }

export interface Folded {
  groups: ItemGroup[];
  /** tool_use id → its result, so a tool row shows its own result. */
  results: Map<string, ConvItem>;
}

export function isShareItem(v: unknown): v is ShareItem {
  return typeof v === 'object' && v !== null && typeof (v as ShareItem).id === 'string' && 'payload' in (v as object);
}

/** Upsert by `id`, keeping first-seen order (the same rule as the room's mergeItems). */
export function upsertItems(base: unknown[], incoming: unknown[]): unknown[] {
  const out = base.slice();
  const index = new Map<string, number>();
  out.forEach((it, i) => { if (isShareItem(it)) index.set(it.id, i); });
  for (const it of incoming) {
    if (!isShareItem(it)) continue;
    const at = index.get(it.id);
    if (at !== undefined) out[at] = it;
    else { index.set(it.id, out.length); out.push(it); }
  }
  return out;
}

/**
 * An older page before the items the page has: its new items first, oldest first (by seq); an item the page has
 * already is replaced in place, so an anchor (`data-share-item`) is never doubled.
 */
export function prependItems(base: unknown[], older: unknown[]): unknown[] {
  const index = new Map<string, number>();
  base.forEach((it, i) => { if (isShareItem(it)) index.set(it.id, i); });
  let out: unknown[] | null = null;
  const fresh = new Map<string, ShareItem>();
  for (const it of older) {
    if (!isShareItem(it)) continue;
    const at = index.get(it.id);
    if (at !== undefined) { out ??= base.slice(); out[at] = it; } else fresh.set(it.id, it);
  }
  const head = [...fresh.values()].sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
  return [...head, ...(out ?? base)];
}

/** "[Shared viewer Ana] hello" → { name: 'Ana', text: 'hello' } (the prefix the daemon gives the model). */
const VIEWER_PREFIX = /^\[Shared viewer ([^\]\n]{1,80})\]\s?/;

export function viewerOf(payload: unknown, text: string): { name: string; text: string } | null {
  const meta = (payload as { meta?: { source?: unknown; viewerName?: unknown } } | null)?.meta;
  const m = VIEWER_PREFIX.exec(text);
  if (meta?.source === 'viewer') {
    const name = typeof meta.viewerName === 'string' && meta.viewerName ? meta.viewerName : m?.[1] ?? 'Viewer';
    return { name, text: m ? text.slice(m[0].length) : text };
  }
  if (m) return { name: m[1], text: text.slice(m[0].length) };
  return null;
}

/**
 * A turn end as the viewer sees it (lead 2026-12-02): the owner's footer row, with the time and the turn
 * count, never the cost or the tokens (the daemon does not send them; an older one did).
 */
function withoutCost(it: ConvItem): ConvItem {
  if (it.kind !== 'result') return it;
  const { costUsd: _c, tokensIn: _i, tokensOut: _o, ...rest } = it;
  return rest;
}

/** The ConvItems of one journal item, as the viewer shows them (tool results included). */
function rowsOf(it: ShareItem): ViewItem[] {
  const seq = typeof it.seq === 'number' ? it.seq : Number(it.id);
  const rows: ViewItem[] = [];
  // A helper agent's frames fold as on the owner's page (itemsFromEvent): its steps join the timeline, its prose does not.
  for (const c of itemsFromEvent(it.payload, undefined, Number.isFinite(seq) ? seq : undefined)) {
    if (c.kind === 'user') {
      const v = viewerOf(it.payload, c.text ?? '');
      if (v) { rows.push({ ...c, text: v.text, viewerName: v.name }); continue; }
    }
    rows.push(withoutCost(c));
  }
  return rows;
}

export function foldItems(raw: unknown[]): Folded {
  const groups: ItemGroup[] = [];
  const results = new Map<string, ConvItem>();
  for (const it of raw) {
    if (!isShareItem(it)) continue;
    const rows: ViewItem[] = [];
    for (const c of rowsOf(it)) {
      if (c.kind === 'tool-result') { if (c.toolId) results.set(c.toolId, c); continue; }
      rows.push(c);
    }
    if (rows.length) groups.push({ id: it.id, rows });
  }
  return { groups, results };
}

/**
 * The transcript for the one chat body (ChatBody, via useShareChatSource): every ConvItem in order, tool
 * results included (the timeline pairs them). Each carries its journal seq, the presence anchor
 * (`data-share-item`), from the owner's fold.
 */
export interface Timeline { items: ViewItem[] }

/**
 * The rows of each journal item, kept while the item object stays (an older page prepended, a live item added):
 * the same ConvItem objects keep their React keys (timeline/stableId.ts), so the rows already drawn stay mounted
 * and the scroller keeps the reader's place on them (preserveScrollOnPrepend).
 */
const rowsCache = new WeakMap<ShareItem, ViewItem[]>();
function cachedRows(it: ShareItem): ViewItem[] {
  let rows = rowsCache.get(it);
  if (!rows) { rows = rowsOf(it); rowsCache.set(it, rows); }
  return rows;
}

export function timelineOf(raw: unknown[]): Timeline {
  const items: ViewItem[] = [];
  for (const it of raw) {
    if (!isShareItem(it)) continue;
    for (const c of cachedRows(it)) items.push(c);
  }
  return { items };
}
