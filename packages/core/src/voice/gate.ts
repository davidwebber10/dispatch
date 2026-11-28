/**
 * Voice mode: the confirmation gate and the exact-words rule (owner decisions V-1 and V-3, 2026-11-28).
 *
 * Two rules live here, both enforced by the daemon and not by the prompt:
 *
 *  1. EXACT WORDS. The text that goes to Chat is what the owner said, word for word, from the
 *     daemon's own transcript. The voice model names the request in its tool call, but its text is
 *     only a pointer: it selects which of the newest utterances make the request. A word the model
 *     added (more scope) can therefore never reach Chat.
 *
 *  2. CONFIRM. With the setting on, the first call of a request sends nothing. The voice asks one
 *     sentence. The request goes only when a NEW utterance of the owner, heard after the voice
 *     started to ask, is a plain yes. The gate reads the transcript itself: a model that claims
 *     "the user said yes" changes nothing. A no at any time drops the request.
 *
 * A side effect that matters for safety: a thread report cannot start work through the voice. Its
 * text is never an utterance, so it can never be the text that is sent.
 */

export interface Utterance { at: number; text: string }

export type GateResult =
  | { action: 'send'; text: string }
  | { action: 'confirm'; text: string }
  | { action: 'refused'; reason: 'not_heard' | 'not_confirmed' | 'declined' };

/** How many of the newest utterances a request can be made of. */
const WINDOW = 6;
/** A question that got no answer for this long is dropped: a late yes then confirms nothing. */
export const CONFIRM_TTL_MS = 2 * 60_000;
/** The most characters of one request (the owner's words). Chat splits longer text by itself, this is a guard. */
const MAX_REQUEST = 4000;

const STOP = new Set(('a an and are as at be but by can could do does for from had has have he her his i if in into is it its me my of on or our '
  + 'please she so that the their them then there these they this to up us was we were what when where which who will with would you your '
  + 'how just some any also now ok okay yes no not').split(' '));

const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);
const content = (s: string): string[] => words(s).filter((w) => !STOP.has(w) && w.length > 1);

const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|correct|right|confirm|confirmed|affirmative|absolutely|definitely|please do|go ahead|go for it|do it|send it|send that|that's right|that is right|sounds good)\b/;
const YES_ANY = /\b(?:yes|yeah|yep|yup|go ahead|do it|send it|confirm|correct)\b/;
const NO = /\b(?:no|nope|nah|cancel|don't|dont|do not|stop|wait|never mind|nevermind|not yet|hold on|negative|scrap that|forget it)\b/;

const norm = (s: string): string => words(s).join(' ').replace(/\bdo n't\b/g, "don't");

/** A short utterance that declines: "no", "cancel that", "don't send it". A longer one is a changed request. */
export function isNo(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return t.split(' ').length <= 5 && NO.test(t);
}

/** A short utterance that agrees and nothing more. A long one that starts with yes carries new words: it is not a plain yes. */
export function isYes(text: string): boolean {
  const t = norm(text);
  if (!t || isNo(text)) return false;
  if (t.split(' ').length > 6 || NO.test(t)) return false;
  return YES.test(t) || YES_ANY.test(t);
}

const isAnswer = (text: string): boolean => isYes(text) || isNo(text);

/**
 * The owner's own words for a request. `request` is the voice model's text: it only selects.
 * From the newest utterances, take the span from the first to the last one that shares a content
 * word with the request, and join them as they were said. No shared word at all (the model
 * paraphrased everything): the newest utterance.
 */
export function exactWords(request: string, heard: readonly Utterance[]): string {
  const recent = heard.filter((x) => x.text.trim()).slice(-WINDOW);
  if (!recent.length) return '';
  const wanted = new Set(content(request));
  const hit = recent.map((x) => content(x.text).some((w) => wanted.has(w)));
  let first = hit.indexOf(true);
  let last = hit.lastIndexOf(true);
  if (first < 0) { first = recent.length - 1; last = first; }
  return recent.slice(first, last + 1).map((x) => x.text.trim()).join(' ').slice(0, MAX_REQUEST);
}

export class ConfirmGate {
  private wait: { text: string; at: number; askedAt: number | null } | null = null;
  /** Utterances at or before this time belong to a request that is over (sent or declined). */
  private floor = -Infinity;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(private readonly o: { confirm: () => boolean; now?: () => number; ttlMs?: number }) {
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? CONFIRM_TTL_MS;
  }

  /** The request that waits for a yes, or null. */
  get pending(): { text: string; at: number; askedAt: number | null } | null {
    if (this.wait && this.now() - this.wait.at > this.ttlMs) this.wait = null;
    return this.wait;
  }

  cancel(): void { this.wait = null; }

  /**
   * The voice started to speak while a request waits: that is the question. A yes counts only from
   * now on, so a yes that was said before the owner could hear what will be sent confirms nothing.
   */
  asked(): void {
    const w = this.pending;
    if (w && w.askedAt == null) w.askedAt = this.now();
  }

  /** What the owner's words since the request began to wait mean for it. */
  private answer(open: readonly Utterance[], waiting: { at: number; askedAt: number | null }): 'none' | 'yes' | 'no' | 'changed' {
    const after = open.filter((x) => x.at > waiting.at);
    if (after.some((x) => isNo(x.text))) return 'no';
    // A yes from before the question is not an answer to it: it is left out.
    const counted = after.filter((x) => !isYes(x.text) || (waiting.askedAt != null && x.at > waiting.askedAt));
    if (!counted.length) return 'none';
    return counted.every((x) => isYes(x.text)) ? 'yes' : 'changed';
  }

  /**
   * A new utterance came while a request waits. A plain yes sends the request and a no drops it,
   * with no second call of the voice model: the owner's own answer is enough. Other words (a
   * changed request) and no answer give null: the request keeps waiting.
   */
  resolve(heard: readonly Utterance[]): GateResult | null {
    const waiting = this.pending;
    if (!waiting) return null;
    const open = heard.filter((x) => x.at > this.floor);
    const a = this.answer(open, waiting);
    if (a !== 'yes' && a !== 'no') return null;
    this.wait = null;
    this.floor = Math.max(this.floor, ...open.map((x) => x.at));
    return a === 'yes' ? { action: 'send', text: waiting.text } : { action: 'refused', reason: 'declined' };
  }

  /** One `send_to_chat` call of the voice model. `heard` is every utterance of the owner so far, oldest first. */
  request(request: string, heard: readonly Utterance[]): GateResult {
    const now = this.now();
    const open = heard.filter((x) => x.at > this.floor);
    const waiting = this.pending;
    if (waiting) {
      const a = this.answer(open, waiting);
      if (a === 'none') return { action: 'refused', reason: 'not_confirmed' };
      if (a === 'yes' || a === 'no') return this.resolve(heard)!;
      // New words that are not an answer: the request changed. Ask again, about all of it.
    }
    const said = open.filter((x) => !isAnswer(x.text));
    const text = exactWords(request, said);
    if (!text) return { action: 'refused', reason: 'not_heard' };
    if (!this.o.confirm()) {
      this.wait = null;
      this.floor = Math.max(this.floor, ...open.map((x) => x.at));
      return { action: 'send', text };
    }
    this.wait = { text, at: now, askedAt: null };
    return { action: 'confirm', text };
  }
}
