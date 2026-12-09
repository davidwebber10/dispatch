/**
 * Voice: question cards by voice (4.18.0). Engine helpers: the input is the neutral TargetCard.
 *
 * A thread that waits on an AskUserQuestion card holds the questions in its pending permission. The
 * voice reads each question and its options aloud, the owner answers in words ("the second one",
 * "neutral gray", "unit tests and the type check"), and the voice reads the pick back. The answer
 * goes to the thread only after a spoken yes: that gate is the voice engine's (gate.ts), not this
 * module's. This module only reads cards and matches words to options, so every voice target (Chat
 * reading a thread it started, a Pretty thread, later a CLI thread) uses the same code.
 */
import type { TargetCard } from './target.js';
import { speakable } from './speakable.js';

export type VoiceQuestion = Extract<TargetCard, { kind: 'question' }>['questions'][number];

/** The questions of a card. [] for an approval card or no card. A target maps its own card shape to TargetCard. */
export function questionsOf(card: TargetCard | null | undefined): VoiceQuestion[] {
  return card?.kind === 'question' ? card.questions : [];
}

/** One card as the voice says it: the question, then the options by number. Every text is scrubbed. */
export function spokenQuestion(q: VoiceQuestion): string {
  const opts = q.options.map((o, i) => `${i + 1}: ${speakable(o.label, 80) || `option ${i + 1}`}${o.description ? ` (${speakable(o.description, 120)})` : ''}`);
  return `${speakable(q.question, 300)} Options: ${opts.join('; ')}.${q.multiSelect ? ' The owner can pick more than one.' : ''}`;
}

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10 };
const FILLER = new Set(('the a an of and or with go let us lets please i id want would like pick take choose option options number '
  + 'it that this them is use do one ones both all every each just to for me we').split(' '));

const words = (t: string): string[] => t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean);

/**
 * The option labels a spoken answer names, in the card's order. Null: nothing fits, or a card that
 * takes one pick got more than one. The voice then asks again; it never guesses.
 */
export function matchPick(q: VoiceQuestion, said: string): string[] | null {
  const w = words(said);
  if (!w.length) return null;
  const n = q.options.length;
  const picked = new Set<number>();
  if (q.multiSelect && (w.includes('all') || w.includes('every') || (n === 2 && w.includes('both')))) for (let i = 0; i < n; i++) picked.add(i);
  // "the second one": with an ordinal, "one" is a filler word, not the number one.
  const ordinal = w.some((x) => x in ORDINALS || x === 'last');
  for (const x of w) {
    const k = x in ORDINALS ? ORDINALS[x] : x === 'last' ? n : !ordinal && x in NUMBERS ? NUMBERS[x] : /^\d+$/.test(x) ? Number(x) : 0;
    if (k >= 1 && k <= n) picked.add(k - 1);
  }
  const said_ = new Set(w);
  // A word in the labels of two options names neither ("tests" in "Unit tests" and "Smoke tests").
  const own = q.options.map((o) => words(o.label).filter((x) => !FILLER.has(x) && !(x in NUMBERS)));
  const seen = new Map<string, number>();
  for (const ws of own) for (const x of new Set(ws)) seen.set(x, (seen.get(x) ?? 0) + 1);
  own.forEach((ws, i) => {
    if (ws.some((x) => seen.get(x) === 1 && said_.has(x))) picked.add(i);
  });
  if (!picked.size) return null;
  if (!q.multiSelect && picked.size > 1) return null;
  return [...picked].sort((a, b) => a - b).map((i) => q.options[i].label);
}

/** The `answers` map of the permission route: question text to label, several picks joined as the card joins them. Null: a question has no pick. */
export function answersFor(questions: readonly VoiceQuestion[], picks: readonly (readonly string[])[]): Record<string, string> | null {
  const out: Record<string, string> = {};
  for (let i = 0; i < questions.length; i++) {
    const p = picks[i];
    if (!p?.length) return null;
    out[questions[i].question] = p.join(', ');
  }
  return out;
}
