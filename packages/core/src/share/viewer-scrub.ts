// What a viewer never gets, whatever the share's Hide secrets switch says (the leaks an end-to-end test found,
// 2026-12-01). Every frame to the relay goes through here (service.ts goLive), before the secret mask:
//
//  - Paths and URLs of this computer (scrubText, applied by mask.ts to every string and to the PTY bytes): the
//    owner's home becomes ~, the daemon's own loopback URL (its ports only) and Dispatch's folders (the data dir,
//    the gate's marker folder, the hooks folder) become [dispatch]. A denied tool showed the gate hook's command
//    line, with all three. A path the CLI split across two PTY batches, or across a line wrap, is not caught.
//  - System notices (viewerItems): every `type: 'system'` item goes, except a model switch. A daemon notice
//    named the owner's tool servers ("intelligems (needs sign-in), uidotsh, …"); the others (a refused setting,
//    a spawn error, a CLI init) are about the owner's setup, not the conversation.
//  - The viewer tag (viewer-prefix.ts): the nonce of a viewer turn stays on this computer. Pretty: a message that
//    is one whole tag becomes the viewer's own text (the item's meta names the viewer); a tag inside other text
//    becomes "[Name] ". PTY: the opening tag becomes "[Name] " and the closing tag goes; a tag split across two
//    batches is held (at most 256 bytes) until the next batch or for 50 ms.
import type { HostFrame } from './protocol.js';
import { VIEWER_IMAGE_NOTE } from './viewer-prefix.js';

export const DISPATCH_TOKEN = '[dispatch]';

export interface ScrubContext {
  /** The owner's home directory: becomes ~. */
  home?: string | null;
  /** Dispatch's folders: a path in one becomes [dispatch]. */
  dirs?: readonly string[];
  /** The daemon's own ports: http(s)://127.0.0.1|localhost|[::1]:<port>… becomes [dispatch]. */
  ports?: readonly number[];
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The rest of a path or URL: up to white space, a quote or a bracket. */
const REST = `[^\\s'"\`<>()\\[\\]]*`;
/** The folder name ends here: nothing more, or a separator (a `\\` too: a JSON escape such as `\\n` or `\\"`, Fable review L3). */
const END = `(?=$|[/\\s'"\`<>():\\]\\[,;\\\\])`;

const compiled = new WeakMap<ScrubContext, { re: RegExp; to: string }[]>();

function rules(ctx: ScrubContext): { re: RegExp; to: string }[] {
  let r = compiled.get(ctx);
  if (r) return r;
  r = [];
  const dirs = [...new Set((ctx.dirs ?? []).map((d) => d.replace(/\/+$/, '')).filter((d) => d.length > 1))].sort((a, b) => b.length - a.length);
  for (const d of dirs) r.push({ re: new RegExp(`${esc(d)}${END}(?:/${REST})?`, 'g'), to: DISPATCH_TOKEN });
  const ports = [...new Set((ctx.ports ?? []).filter((p) => Number.isInteger(p) && p > 0))];
  if (ports.length) r.push({ re: new RegExp(`https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):(?:${ports.join('|')})(?![0-9])${REST}`, 'gi'), to: DISPATCH_TOKEN });
  const home = ctx.home?.replace(/\/+$/, '');
  if (home && home.length > 1) {
    r.push({ re: new RegExp(`${esc(home)}${END}`, 'g'), to: '~' });
    // Claude Code's project folder names the folder with every character that is not a letter or a digit as a
    // dash: ~/.claude/projects/-Users-owner-Sites-app (Fable review L5). That form ends at a dash or a separator.
    const dashed = home.replace(/[^A-Za-z0-9]/g, '-');
    r.push({ re: new RegExp(`${esc(dashed)}(?=$|-|[/\\s'"\`<>():\\]\\[,;\\\\])`, 'g'), to: '~' });
  }
  compiled.set(ctx, r);
  return r;
}

/** The text with this computer's paths and the daemon's URL replaced. */
export function scrubText(text: string, ctx: ScrubContext): string {
  let out = text;
  for (const { re, to } of rules(ctx)) { re.lastIndex = 0; out = out.replace(re, to); }
  return out;
}

// ── the viewer tag ────────────────────────────────────────────────────────────

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
/**
 * The opening tag in any form the model may repeat it (Fable review L8): attributes in any order, with spaces
 * around `=`, double, single or no quotes, any case. Only a tag that carries a nonce is rewritten (a tag with no
 * nonce has nothing to hide).
 */
const ATTRS = `(?:\\s+[A-Za-z_:-]+\\s*=\\s*(?:"[^"<>\\n]*"|'[^'<>\\n]*'|[^\\s"'<>]+))*`;
const OPEN_SRC = `<\\s*shared-viewer${ATTRS}\\s*\\/?>`;
const CLOSE_SRC = `<\\s*\\/\\s*shared-viewer\\s*>`;
const OPEN_TAG = new RegExp(OPEN_SRC, 'gi');
const CLOSE_TAG = new RegExp(CLOSE_SRC, 'gi');
const WHOLE_TAG = new RegExp(`^\\s*(${OPEN_SRC})([\\s\\S]*?)${CLOSE_SRC}\\s*$`, 'i');
/** The first block of a viewer message with an image (viewer-prefix.ts viewerMessageBlocks): the tag opens, no close. */
const OPEN_IMAGE_BLOCK = new RegExp(`^\\s*(${OPEN_SRC})([\\s\\S]*?)\\n?<dispatch-note>A guest image follows[^<]*<\\/dispatch-note>\\s*$`, 'i');
const NONCE_ATTR = /\snonce\s*=\s*["']?[a-z0-9]{8,64}/i;
const NAME_ATTR = /\sname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+))/i;

/** The name a tag gives (at most 80 characters, on one line), or "Viewer". */
function tagName(tag: string): string {
  const m = NAME_ATTR.exec(tag);
  const name = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return name || 'Viewer';
}

/** A Pretty string as a viewer gets it: no viewer tag, no nonce, no daemon line. */
export function unwrapViewerTags(text: string): string {
  if (/^\s*<\s*\/\s*shared-viewer\s*>\s*$/i.test(text)) return ''; // the closing block of a message with an image
  if (!/shared-viewer/i.test(text)) return text;
  const whole = WHOLE_TAG.exec(text);
  if (whole && NONCE_ATTR.test(whole[1])) return unescape(whole[2]);
  const open = OPEN_IMAGE_BLOCK.exec(text);
  if (open && NONCE_ATTR.test(open[1]) && text.includes(VIEWER_IMAGE_NOTE)) return unescape(open[2]);
  let found = false;
  const out = text.replace(OPEN_TAG, (m: string) => {
    if (!NONCE_ATTR.test(m)) return m;
    found = true;
    return `[${tagName(m)}] `;
  });
  return found ? out.replace(CLOSE_TAG, '') : text;
}

function walk(v: unknown): unknown {
  if (typeof v === 'string') return unwrapViewerTags(v);
  if (Array.isArray(v)) {
    let changed = false;
    const out = v.map((x) => { const y = walk(x); if (y !== x) changed = true; return y; });
    return changed ? out : v;
  }
  if (!v || typeof v !== 'object') return v;
  let out: Record<string, unknown> | null = null;
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    const y = walk(x);
    if (y !== x) { out ??= { ...(v as Record<string, unknown>) }; out[k] = y; }
  }
  return out ?? v;
}

function systemNotice(item: unknown): boolean {
  const p = (item as { payload?: unknown } | null)?.payload as { type?: unknown; subtype?: unknown } | null | undefined;
  return !!p && typeof p === 'object' && p.type === 'system' && p.subtype !== 'model';
}

/** Harness context (Fable review M1): a `context` row, or a payload marked `isMeta` / `dispatch_context`. Also caught here, on the frame path. */
function harnessContext(item: unknown): boolean {
  const i = item as { kind?: unknown; payload?: unknown } | null;
  if (!i || typeof i !== 'object') return false;
  if (i.kind === 'context') return true;
  const p = i.payload as Record<string, unknown> | null | undefined;
  return !!p && typeof p === 'object' && (p.isMeta === true || p.dispatch_context === true);
}

/** Pretty items as a viewer gets them: no system notice, no harness context, no viewer tag. Unchanged items stay the same objects. */
export function viewerItems<T>(items: readonly T[]): T[] {
  return items.filter((i) => !systemNotice(i) && !harnessContext(i)).map((i) => walk(i) as T);
}

// ── the viewer tag in PTY bytes ───────────────────────────────────────────────

/** A space as the CLI draws it: a space, a line end, or a cursor move (CSI). */
const CSI = '\\x1b\\[[0-9;?]*[ -/]*[@-~]';
const SEP = `(?:[ \\t\\r\\n]|${CSI})+`;
const VAL_D = `(?:[^"<>\\n\\x1b]|${CSI}){0,200}`;
const VAL_S = `(?:[^'<>\\n\\x1b]|${CSI}){0,200}`;
/** One attribute, in any order (Fable review L8): `name="Cara"`, `nonce='…'`, spaces or cursor moves around `=`. */
const PTY_ATTR = `${SEP}[A-Za-z_:-]+(?:${SEP})?=(?:${SEP})?(?:"${VAL_D}"|'${VAL_S}'|[a-zA-Z0-9]{1,64})`;
const PTY_OPEN = new RegExp(`<shared-viewer(?:${PTY_ATTR})*(?:${SEP})?>`, 'gi');
const PTY_NONCE = /\snonce\s*=\s*["']?[a-z0-9]{1,64}/i;
const CSI_RE = new RegExp(CSI, 'g');

/** PTY text with every whole viewer tag rewritten: the opening tag becomes "[Name] ", the closing tag goes. */
export function rewritePtyViewerTags(text: string): string {
  if (!/shared-viewer/i.test(text)) return text;
  return text
    .replace(PTY_OPEN, (m: string) => {
      const plain = m.replace(CSI_RE, ' ');
      return PTY_NONCE.test(plain) ? `[${tagName(plain)}] ` : m;
    })
    .replace(CLOSE_TAG, '');
}

export const PTY_HOLD_MAX = 256;
const OPEN_HEAD = '<shared-viewer';
const CLOSE_WHOLE = '</shared-viewer>';

/** A tail that may still become a tag: a start of either tag, or an opening tag with no end yet. */
function partialTag(s: string): boolean {
  if (OPEN_HEAD.startsWith(s) || CLOSE_WHOLE.startsWith(s)) return true;
  return s.startsWith(OPEN_HEAD) && !s.includes('>');
}

/** The PTY stream of one share: rewrites viewer tags, holding a tag split across two batches. */
export class PtyViewerTags {
  private tail = '';

  /** True while a tail is held: flush it after a short wait if no batch comes. */
  get holding(): boolean { return this.tail.length > 0; }

  push(chunk: string): string {
    let out = rewritePtyViewerTags(this.tail + chunk);
    this.tail = '';
    const i = out.lastIndexOf('<');
    if (i >= 0 && out.length - i <= PTY_HOLD_MAX && partialTag(out.slice(i))) {
      this.tail = out.slice(i);
      out = out.slice(0, i);
    }
    return out;
  }

  /** The held tail, as it is. */
  flush(): string {
    const t = this.tail;
    this.tail = '';
    return t;
  }
}

// ── the frames ────────────────────────────────────────────────────────────────

const decode = (b64: string) => Buffer.from(b64, 'base64').toString('utf8');
const encode = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/**
 * The frames of one share on their way out: items without notices and tags, PTY bytes without tags. `out` sends
 * one frame on (the secret mask and the socket).
 */
export class ViewerFrames {
  private tags = new PtyViewerTags();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly out: (f: HostFrame) => boolean, private readonly holdMs = 50) {}

  send(frame: HostFrame): boolean {
    const f = frame as unknown as Record<string, unknown>;
    if (f.t === 'items' && Array.isArray(f.items)) {
      const items = viewerItems(f.items);
      return items.length ? this.out({ ...f, items } as unknown as HostFrame) : true;
    }
    if (f.t === 'snapshot' && f.kind === 'pretty' && Array.isArray(f.items)) return this.out({ ...f, items: viewerItems(f.items) } as unknown as HostFrame);
    // An older page: the same rule as the snapshot. Sent even when empty (the viewer waits for its answer).
    if (f.t === 'older-res') return this.out((Array.isArray(f.items) ? { ...f, items: viewerItems(f.items) } : walk(frame)) as unknown as HostFrame);
    // Share tabs: a tab's cards, a tab list and a Files answer lose the viewer tag in every string as well.
    if (f.t === 'tab' || f.t === 'tabs' || f.t === 'files-res') return this.out(walk(frame) as HostFrame);
    if (f.t === 'snapshot' && f.kind === 'cli' && typeof f.data === 'string') {
      // The snapshot is the whole screen again: a held tail is in it. A late snapshot (Fable M5) reaches only viewers
      // who join: the connected ones still need the held tail, so it goes first.
      this.stop();
      if (f.late === true) { const rest = this.tags.flush(); if (rest) this.out({ t: 'pty', data: encode(rest) }); }
      this.tags = new PtyViewerTags();
      const text = decode(f.data);
      const next = rewritePtyViewerTags(text);
      return this.out((next === text ? frame : { ...f, data: encode(next) }) as unknown as HostFrame);
    }
    if (f.t === 'pty' && typeof f.data === 'string') {
      this.stop();
      const raw = decode(f.data);
      const text = this.tags.push(raw);
      if (this.tags.holding) {
        this.timer = setTimeout(() => {
          this.timer = null;
          const rest = this.tags.flush();
          if (rest) this.out({ t: 'pty', data: encode(rest) });
        }, this.holdMs);
        this.timer.unref?.();
      }
      if (text === raw) return this.out(frame);
      return text ? this.out({ t: 'pty', data: encode(text) }) : true;
    }
    return this.out(frame);
  }

  private stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  close(): void { this.stop(); }
}
