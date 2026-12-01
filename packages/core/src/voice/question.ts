/**
 * Voice: question cards by voice (4.18.0, "Talk to a thread", part 1). Target-neutral helpers.
 *
 * A thread that waits on an AskUserQuestion card holds the questions in its pending permission. The
 * voice reads each question and its options aloud, the owner answers in words ("the second one",
 * "neutral gray", "unit tests and the type check"), and the voice reads the pick back. The answer
 * goes to the thread only after a spoken yes: that gate is the voice engine's (gate.ts), not this
 * module's. This module only reads cards and matches words to options, so every voice target (Chat
 * reading a thread it started, a Pretty thread, later a CLI thread) uses the same code.
 */
import type { PendingPermission } from '../structured/manager.js';
import { speakable } from './speakable.js';

export interface VoiceQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** The questions of a pending card. [] for a held tool call, a card with no questions, or nothing. */
export function questionsOf(pending: PendingPermission | null | undefined): VoiceQuestion[] {
  if (!pending || pending.toolName !== 'AskUserQuestion') return [];
  const raw = Array.isArray(pending.questions) && pending.questions.length ? pending.questions
    : Array.isArray(pending.input?.questions) ? pending.input.questions : [];
  const out: VoiceQuestion[] = [];
  for (const q of raw) {
    const question = s(q?.question);
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o: any) => ({ label: s(o?.label), description: s(o?.description) }))
      .filter((o: { label: string }) => o.label)
      .map((o: { label: string; description: string }) => (o.description ? o : { label: o.label }));
    if (!question || !options.length) continue;
    out.push({ question, ...(s(q?.header) ? { header: s(q.header) } : {}), multiSelect: q?.multiSelect === true, options });
  }
  return out;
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
  q.options.forEach((o, i) => {
    const own = words(o.label).filter((x) => !FILLER.has(x) && !(x in NUMBERS));
    if (own.some((x) => said_.has(x))) picked.add(i);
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
