/**
 * Voice pipeline (4.18.0): the mind writes text in small deltas; a speech engine wants whole
 * clauses. The splitter gives a chunk at each sentence end, and the FIRST chunk of a reply already
 * at a comma after a few words, so the first sound comes sooner.
 */

const FIRST_CLAUSE_WORDS = 6;
const ABBREV = /\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|st|no)\.$/i;

export class SentenceSplitter {
  private buf = '';
  private first = true;
  private readonly maxChars: number;

  constructor(o: { maxChars?: number } = {}) { this.maxChars = o.maxChars ?? 240; }

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const chunk = this.buf.slice(0, cut).trim();
      this.buf = this.buf.slice(cut);
      if (chunk) { out.push(chunk); this.first = false; }
    }
    return out;
  }

  /** The rest, at the end of a reply. The next reply starts fresh. */
  end(): string[] {
    const rest = this.buf.trim();
    this.buf = '';
    this.first = true;
    return rest ? [rest] : [];
  }

  private findCut(): number {
    const b = this.buf;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      const next = b[i + 1];
      if (next === undefined) break; // the next delta decides (a decimal point, an abbreviation)
      if ((c === '.' || c === '!' || c === '?' || c === ':' || c === ';' || c === '\n') && /\s/.test(next)) {
        if (c === '.' && ABBREV.test(b.slice(0, i + 1))) continue;
        return i + 1;
      }
      if (c === ',' && this.first && /\s/.test(next) && b.slice(0, i).trim().split(/\s+/).length >= FIRST_CLAUSE_WORDS) return i + 1;
    }
    if (b.length > this.maxChars) {
      const sp = b.lastIndexOf(' ', this.maxChars);
      return sp > 0 ? sp + 1 : this.maxChars;
    }
    return -1;
  }
}

/** Text for a speech engine: no markdown marks, no code, no links. The words of a link stay. */
export function forSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+|www\.\S+/g, ' ')
    .replace(/[*_#>|~]+/g, '')
    .replace(/^\s*-{3,}\s*$/gm, ' ')
    .replace(/\s+([.,!?;:])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s.,;:-]+$/, '');
}
