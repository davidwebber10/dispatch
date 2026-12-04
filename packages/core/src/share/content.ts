// What a viewer of a Pretty thread gets (spec "Pretty thread content on the wire"): journal items,
// each wrapped as `{ id: String(seq), ...item }`, with images made safe for the viewer page:
// an image of 300 KB or less is inline base64 (the page shows it as a `data:` URL), a bigger one, a
// remote one, or one the journal no longer has becomes a short text notice.
import { LIMITS } from './protocol.js';

/** journal/recorder.ts CONTEXT_MARK (not imported: the recorder's module graph stays out of the share's). */
const CONTEXT_MARK = 'dispatch_context';

export const IMAGE_INLINE_MAX_BYTES = 300 * 1024;
export const SNAPSHOT_MAX_ITEMS = 400;
/** Under the relay's 2 MB snapshot cap, with room for the frame around the items. */
export const SNAPSHOT_ITEMS_MAX_CHARS = LIMITS.snapshotMaxBytes - 64 * 1024;

/** A journal item as the journal page gives it (journal/replay.ts PublicJournalItem). */
export interface ItemIn { seq: number; kind: string; at: string; payload: unknown; truncated?: true }
export interface ShareItem extends ItemIn { id: string }

/** Reads an image the journal keeps outside a payload (`journal_image` source). */
export type ImageReader = (id: string) => { mediaType: string; data: Buffer } | null;

const notice = (text: string) => ({ type: 'text', text });
const kb = (n: number) => Math.max(1, Math.round(n / 1024));

function safeImage(block: Record<string, unknown>, images: ImageReader): unknown {
  const src = (block.source ?? {}) as Record<string, unknown>;
  if (src.type === 'base64' && typeof src.data === 'string') {
    const bytes = Math.floor((src.data.length * 3) / 4);
    return bytes <= IMAGE_INLINE_MAX_BYTES ? block : notice(`[An image of ${kb(bytes)} KB is not shown to viewers.]`);
  }
  if (src.type === 'journal_image' && typeof src.id === 'string') {
    const img = images(src.id);
    if (!img) return notice('[An image is not available.]');
    if (img.data.length > IMAGE_INLINE_MAX_BYTES) return notice(`[An image of ${kb(img.data.length)} KB is not shown to viewers.]`);
    return { ...block, source: { type: 'base64', media_type: img.mediaType, data: img.data.toString('base64') } };
  }
  if (src.type === 'url' && typeof src.url === 'string' && src.url.startsWith('data:') && src.url.length <= IMAGE_INLINE_MAX_BYTES * 1.4) return block;
  return notice('[An image is not shown to viewers.]');
}

/** A copy of `v` with every image block made safe. Objects without images are returned as they are. */
function walk(v: unknown, images: ImageReader): unknown {
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((x) => { const y = walk(x, images); if (y !== x) changed = true; return y; });
    return changed ? out : v;
  }
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  if (o.type === 'image' && o.source && typeof o.source === 'object') return safeImage(o, images);
  let out: Record<string, unknown> | null = null;
  for (const [k, x] of Object.entries(o)) {
    const y = walk(x, images);
    if (y !== x) { out ??= { ...o }; out[k] = y; }
  }
  return out ?? o;
}

/** A helper agent's frame (subagents-v1): it carries the id of the Agent call that started the helper. */
function helperFrame(o: Record<string, unknown>): boolean {
  return o.parent_tool_use_id != null;
}

/** The blocks of a helper's assistant frame that the owner's timeline draws: its tool calls (lib/convFold.ts). */
function helperSteps(content: unknown): unknown[] {
  return Array.isArray(content) ? content.filter((b) => (b as { type?: unknown } | null)?.type === 'tool_use') : [];
}

/**
 * A frame of the thread's main timeline as the owner's page draws it (owner parity, 2026-12-02): the thread's
 * own frames, and a helper agent's STEPS (its tool calls and their results), which fold into the owner's step
 * group. A helper's prose and thinking, and its turn end, are not in the owner's timeline (the web's
 * itemsFromEvent drops them), so a frame with nothing else never goes to viewers.
 */
export function mainThread(payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return true;
  const o = payload as Record<string, unknown>;
  // Harness context (Fable review M1): a system reminder, AGENTS.md, <user_instructions>, <environment_context>.
  // The owner's page skips it (`isMeta`); a viewer never gets it.
  if (o.isMeta === true || o[CONTEXT_MARK] === true) return false;
  if (!helperFrame(o)) return true;
  if (o.type === 'result') return false;
  if (o.type === 'assistant') return helperSteps((o.message as { content?: unknown } | undefined)?.content).length > 0;
  return true;
}

/** A journal item a viewer may get: not a `context` row (harness context), and a frame of the main timeline. */
export function viewerShown(item: { kind?: unknown; payload: unknown }): boolean {
  return item.kind !== 'context' && mainThread(item.payload);
}

/**
 * The fields of a turn end that a viewer gets (Fable review M1: an ALLOW-list, so a new field, such as Grok's
 * `telemetry.costTotalUsd`, never leaks): what the viewer's footer draws (web lib/convFold.ts: the error flag, the
 * time, the turn count, and an error's text). `parent_tool_use_id` marks a helper's turn end, which the fold skips.
 */
const RESULT_FIELDS = ['type', 'subtype', 'is_error', 'duration_ms', 'num_turns', 'parent_tool_use_id'] as const;

function resultForViewer(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of RESULT_FIELDS) if (k in o) out[k] = o[k];
  // The final text of a turn that went well is in its assistant item; only an error shows `result` (errorText).
  if (o.is_error === true) {
    if (typeof o.result === 'string') out.result = o.result;
    if (Array.isArray(o.errors)) out.errors = o.errors.filter((e) => typeof e === 'string');
  }
  return out;
}

/**
 * What a viewer never gets in a frame (lead 2026-12-02): the cost and the token counts (a turn end keeps only the
 * allow-listed fields; an assistant message loses its `usage`), and a helper's prose and thinking.
 * A turn end keeps its time and turn count: the viewer's footer shows them.
 */
function forViewer(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const o = payload as Record<string, unknown>;
  let out = o;
  if (o.type === 'result') out = resultForViewer(o);
  const msg = o.message;
  if (o.type === 'assistant' && msg && typeof msg === 'object' && !Array.isArray(msg)) {
    const m = msg as Record<string, unknown>;
    const helper = helperFrame(o);
    if ('usage' in m || helper) {
      const { usage: _u, ...rest } = m;
      out = { ...o, message: helper ? { ...rest, content: helperSteps(m.content) } : rest };
    }
  }
  return out;
}

/** One journal item as the viewer gets it. */
export function shareItem(item: ItemIn, images: ImageReader): ShareItem {
  return { id: String(item.seq), ...item, payload: walk(forViewer(item.payload), images) };
}

/** The newest items that fit: at most `maxItems`, and JSON under `maxChars`. */
export function capItems<T>(items: T[], maxItems = SNAPSHOT_MAX_ITEMS, maxChars = SNAPSHOT_ITEMS_MAX_CHARS): T[] {
  let out = items.length > maxItems ? items.slice(items.length - maxItems) : items.slice();
  let size = JSON.stringify(out).length;
  let drop = 0;
  while (size > maxChars && drop < out.length - 1) {
    size -= JSON.stringify(out[drop]).length + 1;
    drop++;
  }
  if (drop) out = out.slice(drop);
  return out;
}

/** Items for a thread with no journal: the Claude transcript events, with ids from their uuids. */
export function transcriptItems(events: unknown[], images: ImageReader): ShareItem[] {
  const out: ShareItem[] = [];
  events.forEach((e, i) => {
    const o = (e && typeof e === 'object' ? e : {}) as Record<string, unknown>;
    const kind = typeof o.type === 'string' ? o.type : 'notice';
    const id = typeof o.uuid === 'string' ? `tx-${o.uuid}` : `tx-${i}`;
    const at = typeof o.timestamp === 'string' ? o.timestamp : new Date(0).toISOString();
    if (!mainThread(e)) return;
    out.push({ id, seq: -(events.length - i), kind, at, payload: walk(forViewer(e), images) });
  });
  return out;
}
