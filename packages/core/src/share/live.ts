// Live text for a share's viewers (2026-12-02): the text of the main agent's blocks that still stream, so a
// viewer sees a paragraph grow word by word, as the owner does, not all at once when the block ends.
//
// The journal (recorder.ts liveBlocks) has each open block's raw text. Before any of it leaves:
//  1. settledText keeps the text up to its last white space: the word that is not finished waits. A secret,
//     a thread key, a path of this computer has no white space, so no part of one is ever sent before the
//     whole of it, and the whole of it is masked. A known secret WITH white space, and a viewer tag that is
//     not closed, are held back as well.
//  2. liveText masks and scrubs that WHOLE text (mask.ts maskText, viewer-scrub.ts unwrapViewerTags), never
//     a part alone: a secret split across two deltas is masked like any other.
//  3. LiveStream compares the masked text with what the viewers have and sends only the change (protocol.ts
//     LiveFrame: replace from `at`). The frame then goes through the share's frame path like every frame
//     (ViewerFrames, maskFrame).
import { LIVE_LIMITS, type LiveBlock, type LiveFrame, type LiveKind } from './protocol.js';
import { maskText } from './mask.js';
import { unwrapViewerTags, type ScrubContext } from './viewer-scrub.js';

/** An open block before masking (from the journal recorder), or after it (into LiveStream). */
export interface LiveSource { key: string; kind: LiveKind; text: string; name?: string; id?: string }

const WS = /\s/;
/** The start of a viewer tag in any case, with spaces after `<` (Fable review L8). */
const OPEN_TAG = /<\s*shared-viewer/gi;

/** Where the last viewer tag before `end` starts, or -1. */
function lastOpenTag(raw: string, end: number): number {
  let last = -1;
  OPEN_TAG.lastIndex = 0;
  for (let m = OPEN_TAG.exec(raw); m && m.index < end; m = OPEN_TAG.exec(raw)) last = m.index;
  return last;
}
/** A full frame at least this often: a page that missed a part (a new viewer, a dropped frame) mends. */
const FULL_EVERY_MS = 2000;

/** The length up to the last white space (0 when there is none). */
function toLastSpace(text: string, end: number): number {
  let i = end - 1;
  while (i >= 0 && !WS.test(text[i])) i--;
  return i + 1;
}

/** The part of a streaming text that may be shown now (see the header). `held`: values that must never show in part. */
export function settledText(raw: string, held: readonly string[]): string {
  let end = toLastSpace(raw, raw.length);
  for (let guard = 0; guard < 8; guard++) {
    const before = end;
    // A value with white space whose head ends here (a pass phrase, a home folder with a space).
    for (const s of held) {
      if (!s || !WS.test(s)) continue;
      for (let k = Math.min(s.length - 1, end); k > 0; k--) {
        if (raw.startsWith(s.slice(0, k), end - k)) { end -= k; break; }
      }
    }
    // A viewer tag that is open: its nonce must never go.
    const tag = lastOpenTag(raw, end);
    if (tag >= 0 && tag < end && !raw.slice(tag, end).includes('>')) end = tag;
    if (end !== before) end = toLastSpace(raw, end);
    if (end === before) break;
  }
  return raw.slice(0, end);
}

/**
 * JSON text (a tool's input as it streams) in one canonical form, the same JSON (Fable review L3): `\/` becomes
 * `/`, and each `\uXXXX` becomes what JSON.stringify writes for that character (the character itself, or `\"`,
 * `\\`, `\n`, `\u001b`, …). So a path written `\/Users\/me`, or a secret written with `\u0031`, is in the form
 * the scrub and the mask know. A `\` escape that is cut at the end stays as it is.
 */
export function canonicalJsonText(text: string): string {
  if (!text.includes('\\')) return text;
  return text.replace(/\\(?:u([0-9a-fA-F]{4})|([\s\S]))/g, (m, hex: string | undefined, c: string | undefined) => {
    if (hex !== undefined) return JSON.stringify(String.fromCharCode(parseInt(hex, 16))).slice(1, -1);
    return c === '/' ? '/' : m;
  });
}

/** The text a viewer may get: settled, then masked and scrubbed as a whole. A tool's input is JSON text: a secret's JSON form is masked too. */
export function liveText(raw: string, kind: LiveKind, secrets: readonly string[], scrub: ScrubContext): string {
  const all = kind === 'tool' ? [...secrets, ...secrets.map((s) => JSON.stringify(s).slice(1, -1)).filter((j) => !secrets.includes(j))].sort((a, b) => b.length - a.length) : secrets;
  const held = [...all, ...(scrub.home ? [scrub.home] : []), ...(scrub.dirs ?? [])];
  const settled = settledText(raw, held);
  return maskText(unwrapViewerTags(kind === 'tool' ? canonicalJsonText(settled) : settled), all, scrub);
}

/** The first offset where two texts differ. */
function common(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** Never start a part in the middle of a surrogate pair. */
function charStart(text: string, at: number): number {
  const c = text.charCodeAt(at);
  return at > 0 && c >= 0xdc00 && c <= 0xdfff ? at - 1 : at;
}

/** The live frames of one share: what its viewers have, and the change to send. */
export class LiveStream {
  private sent = new Map<string, string>();
  private seq = -1;
  private lastFull = -Infinity;

  /** True while the viewers may show a live block. */
  get open(): boolean { return this.sent.size > 0; }

  /** The next frame sends every block whole (to its cap): a reconnect, a new viewer. */
  reset(): void { this.lastFull = -Infinity; }

  /** The frame for the blocks now (masked text), or null when the viewers have it all. */
  frame(blocks: readonly LiveSource[], seq: number, now: number): LiveFrame | null {
    const list = blocks.slice(-LIVE_LIMITS.blocksMax);
    const full = now - this.lastFull >= FULL_EVERY_MS;
    const cap = LIVE_LIMITS.blockMaxChars;
    let changed = seq !== this.seq || list.length !== this.sent.size;
    const out: LiveBlock[] = [];
    const next = new Map<string, string>();
    for (const b of list) {
      const text = b.text;
      const had = this.sent.get(b.key);
      const meta = { ...(b.name !== undefined ? { name: b.name.slice(0, LIVE_LIMITS.nameMaxChars) } : {}), ...(b.id !== undefined ? { id: b.id.slice(0, LIVE_LIMITS.nameMaxChars) } : {}) };
      let part: LiveBlock;
      if (full || had === undefined) {
        const at = charStart(text, Math.max(0, text.length - cap));
        part = { key: b.key, kind: b.kind, at, text: text.slice(at), full: true, ...meta };
        changed = true;
      } else {
        let at = common(had, text);
        if (at === had.length && at === text.length) {
          part = { key: b.key, kind: b.kind, at, text: '', ...meta };
        } else {
          changed = true;
          let whole = false;
          if (text.length - at > cap) { at = text.length - cap; whole = true; }
          at = charStart(text, at);
          part = { key: b.key, kind: b.kind, at, text: text.slice(at), ...(whole ? { full: true as const } : {}), ...meta };
        }
      }
      out.push(part);
      next.set(b.key, text);
    }
    if (!changed) for (const k of next.keys()) if (!this.sent.has(k)) changed = true;
    if (!changed) return null;
    this.sent = next;
    this.seq = seq;
    if (full) this.lastFull = now;
    return { t: 'live', seq, blocks: out };
  }
}
