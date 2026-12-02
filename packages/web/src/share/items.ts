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

/** A helper agent's own frames (`parent_tool_use_id`) stay in its card, as on the owner's page; an older daemon still sends them. */
function mainThread(payload: unknown): boolean {
  return !payload || typeof payload !== 'object' || (payload as { parent_tool_use_id?: unknown }).parent_tool_use_id == null;
}

/** What the viewer does not show: a clean turn-end footer (cost and tokens are the owner's). Thinking shows, as on the owner's page. */
function shown(it: ConvItem): boolean {
  if (it.kind === 'result') return it.isError === true;
  return true;
}

/** A failed turn's line, without the owner's cost, tokens, time and turn count. */
function withoutCost(it: ConvItem): ConvItem {
  if (it.kind !== 'result') return it;
  const { costUsd: _c, tokensIn: _i, tokensOut: _o, durationMs: _d, turns: _t, ...rest } = it;
  return rest;
}

/** The ConvItems of one journal item, as the viewer shows them (tool results included). */
function rowsOf(it: ShareItem): ViewItem[] {
  const seq = typeof it.seq === 'number' ? it.seq : Number(it.id);
  const rows: ViewItem[] = [];
  for (const c of itemsFromEvent(it.payload, undefined, Number.isFinite(seq) ? seq : undefined)) {
    if (!shown(c)) continue;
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
    if (!isShareItem(it) || !mainThread(it.payload)) continue;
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
 * The transcript for the owner's own timeline (renderTimeline, viewer parity 2026-12-01): every
 * ConvItem in order, tool results included (the timeline pairs them), and the journal item each one
 * came from (the presence anchor, `data-share-item`).
 */
export interface Timeline { items: ViewItem[]; itemOf: Map<ConvItem, string> }

export function timelineOf(raw: unknown[]): Timeline {
  const items: ViewItem[] = [];
  const itemOf = new Map<ConvItem, string>();
  for (const it of raw) {
    if (!isShareItem(it) || !mainThread(it.payload)) continue;
    for (const c of rowsOf(it)) { items.push(c); itemOf.set(c, it.id); }
  }
  return { items, itemOf };
}
