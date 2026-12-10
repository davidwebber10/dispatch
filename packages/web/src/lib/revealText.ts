/**
 * A viewer's message as the owner must see it before approval (security review M5, 2026-12-01).
 * Characters that show as nothing (format, tag, zero-width, bidi, control and line-separator
 * characters, blank look-alike letters, variation selectors) become a visible marker such as
 * ⟨U+200B⟩, because the agent reads them. A run of three or more empty lines becomes one marker
 * (⟨40 empty lines⟩), so text far below the first line still has a sign. The display only: the
 * text that the owner approves does not change.
 */
export type RevealPart = { kind: 'text'; text: string } | { kind: 'hidden'; code: string } | { kind: 'blank'; count: number };
export interface Revealed { parts: RevealPart[]; hidden: number; lines: number }

// \n and \t are kept; every other control character is hidden-looking.
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}͏ᅟᅠㅤﾠ⠀᠋-᠏︀-️\u{E0100}-\u{E01EF}]/u;
/** Four or more new lines = three or more empty lines. */
const BLANK_RUN = /\n{4,}/g;

export const codePointLabel = (c: string): string => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

export function revealText(raw: string): Revealed {
  const text = raw.replace(/\r\n/g, '\n');
  const parts: RevealPart[] = [];
  let hidden = 0;
  let buf = '';
  const flush = () => { if (buf) { parts.push({ kind: 'text', text: buf }); buf = ''; } };
  const scan = (piece: string) => {
    for (const c of piece) {
      if (HIDDEN.test(c)) { flush(); parts.push({ kind: 'hidden', code: codePointLabel(c) }); hidden += 1; }
      else buf += c;
    }
  };
  let at = 0;
  for (const m of text.matchAll(BLANK_RUN)) {
    scan(text.slice(at, m.index) + '\n');
    flush();
    parts.push({ kind: 'blank', count: m[0].length - 1 });
    buf = '\n';
    at = m.index! + m[0].length;
  }
  scan(text.slice(at));
  flush();
  return { parts, hidden, lines: text.split('\n').length };
}
