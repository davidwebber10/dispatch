/**
 * Voice mode, layer 2 of the spoken output (2026-11-28): the daemon's scrub.
 *
 * Text that Chat wrote (a reply) or that a thread wrote (a report) goes through here before the
 * voice model gets it. A voice that reads a file path, a commit hash or a code block aloud is of no
 * use, and the less machine text the voice model holds, the less it can say by mistake. This is a
 * pure function with no state: the same text gives the same result.
 *
 * It removes: code blocks, inline code that is code, URLs, file paths, hashes and ids, markdown
 * marks and the markers of an untrusted block. Then it caps the length at a sentence end.
 *
 * The other two layers are not here: the source (only reply text and report text come this far,
 * see endless/service.ts) and the prompt (two sentences, result first; see prompt.ts).
 */

/** The most characters the voice model gets of one reply or report. About 100 spoken words. */
export const SPEAKABLE_MAX = 600;

const FENCE = /^\s*(```|~~~)/;

/** Drop every fenced block. A fence that never closes (a clipped reply) drops the rest of the text. */
function dropFences(text: string): string {
  const out: string[] = [];
  let open: string | null = null;
  for (const line of text.split('\n')) {
    const m = FENCE.exec(line);
    if (open) { if (m && m[1] === open) open = null; continue; }
    if (m) { open = m[1]; continue; }
    out.push(line);
  }
  return out.join('\n');
}

/** A word in backticks stays as the word. Anything that reads as code (a space, a symbol, a path) goes. */
function inlineCode(_all: string, body: string): string {
  const t = body.trim();
  return /^[A-Za-z][A-Za-z0-9]*(?:[ -][A-Za-z][A-Za-z0-9]*)?$/.test(t) && !/^-/.test(t) ? t : ' ';
}

/** Hex of 7 or more characters with at least one digit and one letter: a git hash, not a word and not a number. */
function isHash(token: string): boolean {
  return /^[0-9a-f]{7,64}$/i.test(token) && /\d/.test(token) && /[a-f]/i.test(token);
}

/** A machine id: a long token that mixes letters and digits, with or without `_`/`-` parts (`rtc_u1_9c65...`, `endless-turn-3-1732`). */
function isMachineId(token: string): boolean {
  if (token.length < 12) return false;
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return false;
  const digits = (token.match(/\d/g) ?? []).length;
  const letters = (token.match(/[A-Za-z]/g) ?? []).length;
  if (digits < 2 || letters < 2) return false;
  // A date or a version with words around it ("2026-11-28", "v4-15-0") is short; a hyphenated phrase has no digit run.
  return /[_]/.test(token) || /\d{4,}/.test(token) || /[0-9][a-z][0-9]|[a-z][0-9][a-z]/i.test(token);
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL = /\b(?:https?:\/\/|www\.)[^\s<>()\[\]]+/gi;
const MD_IMAGE = /!\[[^\]]*\]\([^)]*\)/g;
const MD_LINK = /\[([^\]]*)\]\([^)]*\)/g;
const WIN_PATH = /\b[A-Za-z]:\\[^\s]+/g;
/** A path: it starts with `/`, `~/`, `./` or `../`, or it has two or more `/` parts, or one `/` and a file extension. */
const PATH = /(?:^|(?<=[\s("'`]))(?:~|\.{1,2})?\/[^\s)"'`]*|(?:^|(?<=[\s("'`]))[\w.@-]+(?:\/[\w.@-]+){2,}\/?|(?:^|(?<=[\s("'`]))[\w.@-]+\/[\w.@-]+\.[A-Za-z0-9]{1,8}\b/g;
const UNTRUSTED_MARK = /\[\[\[(?:END )?UNTRUSTED[^\]]*\]\]\]/g;

/** Cut at the last sentence end before `max`; with no sentence end, at the last word. */
function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const end = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
  if (end >= max * 0.4) return head.slice(0, end + 1);
  if (/[.!?]$/.test(head) && /\s/.test(text[max] ?? ' ')) return head;
  const word = head.lastIndexOf(' ');
  return (word > 0 ? head.slice(0, word) : head).replace(/[\s,;:]+$/, '');
}

export function speakable(text: string, max: number = SPEAKABLE_MAX): string {
  let t = String(text ?? '');
  if (!t.trim()) return '';
  t = t.replace(/\r\n?/g, '\n');
  t = t.replace(UNTRUSTED_MARK, ' ');
  t = dropFences(t);
  // Line by line: a table row, a rule line and an indented code line carry nothing to say.
  t = t.split('\n').filter((line) => {
    if (/^\s*\|.*\|\s*$/.test(line)) return false;
    if (/^\s*(?:[-*_=]\s*){3,}$/.test(line)) return false;
    if (/^(?: {4,}|\t)\S/.test(line) && !/^\s*(?:[-*+]|\d+[.)])\s/.test(line)) return false;
    return true;
  }).map((line) => line
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/^\s*>+\s?/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
    .replace(/^\s*\[[ xX]\]\s+/, '')).join('\n');
  t = t.replace(MD_IMAGE, ' ').replace(MD_LINK, '$1');
  t = t.replace(URL, ' ');
  t = t.replace(/`([^`\n]*)`/g, inlineCode).replace(/`/g, ' ');
  t = t.replace(/<\/?[A-Za-z][^<>\n]*>/g, ' ');
  t = t.replace(WIN_PATH, ' ').replace(PATH, ' ');
  t = t.replace(UUID, ' ');
  t = t.replace(/[A-Za-z0-9_-]+/g, (tok) => (isHash(tok) || isMachineId(tok) ? ' ' : tok));
  // Markdown emphasis marks, what is left of a table, and the long dashes.
  t = t.replace(/\*{1,3}|_{2,3}|~~/g, '').replace(/[|<>#]/g, ' ').replace(/\s*[–—]\s*/g, ', ');
  // Each line is a sentence of its own: a line with no end mark gets one.
  t = t.split('\n').map((l) => l.trim()).filter(Boolean)
    .map((l) => (/[.!?:,;]$/.test(l) ? l : `${l}.`)).join(' ');
  // What a removal leaves behind: empty brackets, a space before a mark, doubled marks, doubled spaces.
  for (let k = 0; k < 3; k++) {
    t = t.replace(/\(\s*(?:see|at|in|on|from)?\s*\)|\[\s*\]|\{\s*\}|"\s*"|'\s*'/gi, ' ')
      .replace(/\s+([,.;:!?)])/g, '$1')
      .replace(/([(])\s+/g, '$1')
      .replace(/([,;:])(?:\s*[,;:])+/g, '$1')
      .replace(/[,;:]\s*([.!?])/g, '$1')
      .replace(/([.!?])(?:\s*\.)+/g, '$1')
      .replace(/\s{2,}/g, ' ');
  }
  t = t.replace(/^[\s,.;:!?-]+/, '').trim();
  if (!/[A-Za-z0-9]/.test(t)) return '';
  return cap(t, max);
}
