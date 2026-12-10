/**
 * Voice mode: the kickoff gate (2026-11-28, the conversation design).
 *
 * The voice talks a plan through with the owner, then writes a brief for Chat. The brief is text
 * that a model wrote, so one rule holds it, and the daemon enforces the rule, not the prompt:
 *
 *   A BRIEF GOES TO CHAT ONLY AFTER THE OWNER'S SPOKEN YES.
 *
 *  - The first call of a brief sends nothing. The voice says the plan and asks.
 *  - The brief goes when a NEW utterance of the owner, heard after the voice started to ask, is a
 *    plain yes. The gate reads the daemon's transcript: a model that claims "the owner said yes"
 *    changes nothing. A no at any time drops the brief.
 *  - A brief that replaces the waiting one starts again: the earlier question does not count for
 *    it. The owner must hear a question again and say yes again.
 *  - A brief needs a talk: with no words of the owner since the last kickoff, nothing can wait.
 *
 * No setting turns this off. A side effect that matters for safety: a thread report cannot start
 * work through the voice. It can at most shape a brief, and that brief still waits for the yes.
 */

export interface Utterance { at: number; text: string }

export type GateResult =
  | { action: 'send'; brief: string }
  | { action: 'confirm'; brief: string }
  | { action: 'refused'; reason: 'empty' | 'not_heard' | 'not_confirmed' | 'declined' };

/** A question that got no answer for this long is dropped: a late yes then confirms nothing. */
export const CONFIRM_TTL_MS = 2 * 60_000;
/** The most characters of one brief. A plan for Chat is some paragraphs, not a document. */
export const MAX_BRIEF = 4000;

const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);

const YES = /^(?:yes|yeah|yep|yup|sure|ok|okay|correct|right|confirm|confirmed|affirmative|absolutely|definitely|please do|go ahead|go for it|do it|send it|send that|start it|start|go|that's right|that is right|sounds good|let's do it|let's go)\b/;
const YES_ANY = /\b(?:yes|yeah|yep|yup|go ahead|do it|send it|start it|confirm|correct|sounds good|sounds right|let's do it|let's go)\b/;
const NO = /\b(?:no|nope|nah|cancel|don't|dont|do not|stop|wait|never mind|nevermind|not yet|hold on|negative|scrap that|forget it)\b/;
const STOP = /\b(?:stop|cancel|halt|abort|kill|enough|quit)\b/;

const norm = (s: string): string => words(s).join(' ');

/** A short utterance that declines: "no", "cancel that", "don't start it". A longer one is a changed plan. */
export function isNo(text: string): boolean {
  const t = norm(text);
  if (!t) return false;
  return t.split(' ').length <= 5 && NO.test(t);
}

/** Words that agree and add nothing: an utterance made only of these brings no new task. */
const AGREE_WORDS = new Set(("yes yeah yep yup ok okay sure correct right confirm confirmed absolutely definitely please do go ahead for it send start that that's this is the plan "
  + "sounds looks good great fine perfect let's lets and then now thanks thank you so just with all of").split(' '));

/**
 * An utterance that agrees and nothing more. A short one ("yes", "go ahead"), or a longer one whose
 * every word is a word of agreement ("that plan sounds right, go ahead and start it"). One that
 * carries any other word ("yes, and also delete the database") is not a plain yes: it changes the plan.
 */
export function isYes(text: string): boolean {
  const t = norm(text);
  if (!t || isNo(text) || NO.test(t)) return false;
  const w = t.split(' ');
  if (!(YES.test(t) || YES_ANY.test(t))) return false;
  if (w.length <= 6) return true;
  return w.length <= 14 && w.every((x) => AGREE_WORDS.has(x));
}

/** The owner asked to stop something: one of the newest utterances has a stop word. */
export function saidStop(heard: readonly Utterance[], last = 2): boolean {
  return heard.slice(-last).some((x) => STOP.test(norm(x.text)));
}

const isAnswer = (text: string): boolean => isYes(text) || isNo(text);
const same = (a: string, b: string): boolean => norm(a) === norm(b);

interface Waiting { brief: string; at: number; askedAt: number | null }

export class KickoffGate {
  private wait: Waiting | null = null;
  /** Answers at or before this time belong to a brief that is over (sent or declined). */
  private floor = -Infinity;
  /** The time of the last kickoff: a new brief needs words of the owner after it. */
  private sentAt = -Infinity;
  private readonly now: () => number;
  private readonly ttlMs: number;

  constructor(o: { now?: () => number; ttlMs?: number } = {}) {
    this.now = o.now ?? Date.now;
    this.ttlMs = o.ttlMs ?? CONFIRM_TTL_MS;
  }

  /** The brief that waits for a yes, or null. */
  get pending(): Waiting | null {
    if (this.wait && this.now() - this.wait.at > this.ttlMs) this.wait = null;
    return this.wait;
  }

  cancel(): void { this.wait = null; }

  /**
   * The voice started or stopped to speak while a brief waits: that is the question. A yes counts
   * only from now on, so a yes that was said before the owner could hear the plan confirms nothing.
   */
  asked(): void {
    const w = this.pending;
    if (w && w.askedAt == null) w.askedAt = this.now();
  }

  /** What the owner's words since the brief began to wait mean for it. */
  private answer(heard: readonly Utterance[], waiting: Waiting): 'none' | 'yes' | 'no' | 'changed' {
    const after = heard.filter((x) => x.at > this.floor && x.at > waiting.at);
    if (after.some((x) => isNo(x.text))) return 'no';
    // A yes from before the question is not an answer to it: it is left out.
    const counted = after.filter((x) => !isYes(x.text) || (waiting.askedAt != null && x.at > waiting.askedAt));
    if (!counted.length) return 'none';
    return counted.every((x) => isYes(x.text)) ? 'yes' : 'changed';
  }

  /**
   * A new utterance came while a brief waits. A plain yes sends the brief and a no drops it, with
   * no second call of the voice model: the owner's own answer is enough. Other words (a changed
   * plan) and no answer give null: the brief keeps waiting.
   */
  resolve(heard: readonly Utterance[]): GateResult | null {
    const waiting = this.pending;
    if (!waiting) return null;
    const a = this.answer(heard, waiting);
    if (a !== 'yes' && a !== 'no') return null;
    this.wait = null;
    this.floor = this.now();
    if (a === 'no') return { action: 'refused', reason: 'declined' };
    this.sentAt = this.floor;
    return { action: 'send', brief: waiting.brief };
  }

  /** One `start_work` call of the voice model. `heard` is every utterance of the owner so far, oldest first. This never sends without a yes. */
  propose(brief: string, heard: readonly Utterance[], o: { needTalk?: boolean } = {}): GateResult {
    const text = String(brief ?? '').trim().slice(0, MAX_BRIEF);
    if (!text) return { action: 'refused', reason: 'empty' };
    // A brief comes from a talk: the owner must have said something (more than a yes or a no) since the last kickoff.
    // 4.18.0: an action made of the owner's own words ("stop the thread", a pick) needs only words of the owner.
    const talked = o.needTalk === false
      ? heard.some((x) => x.at > this.sentAt && x.text.trim() && !isYes(x.text))
      : heard.some((x) => x.at > this.sentAt && x.text.trim() && !isAnswer(x.text));
    if (!talked) return { action: 'refused', reason: 'not_heard' };
    const waiting = this.pending;
    if (waiting && same(waiting.brief, text)) {
      const a = this.answer(heard, waiting);
      if (a === 'none') return { action: 'refused', reason: 'not_confirmed' };
      if (a === 'yes' || a === 'no') return this.resolve(heard)!;
      // The owner said something that is not an answer, and the brief did not change: ask again.
    }
    // A new brief, or a changed one: it needs its own question and its own yes.
    this.wait = { brief: text, at: this.now(), askedAt: null };
    return { action: 'confirm', brief: text };
  }
}

/** DV-1, echo then go: the window after the echo. It starts when the voice stops speaking. */
export const ECHO_WINDOW_MS = 1500;
/** With no speech of the voice this long after the hold, the window starts anyway. */
export const ECHO_FALLBACK_MS = 4000;

/**
 * The second form of the gate (4.18.0, plan section 3.4): the owner's own words go after a short
 * echo, unless the owner says no. One held action at a time. "No", "wait", "stop", "scratch that"
 * drop it as declined; any other new words drop it too (they make one new instruction with it).
 * Silence to the end of the window sends it. The owner speaking pauses the window.
 */
export class EchoHold<T> {
  private held: { payload: T; at: number; start: number | null; ownerSpeaking: boolean; voiceSpeaking: boolean } | null = null;

  get waiting(): T | null { return this.held?.payload ?? null; }

  hold(payload: T, now: number): void { this.held = { payload, at: now, start: null, ownerSpeaking: false, voiceSpeaking: false }; }
  cancel(): void { this.held = null; }

  /** The voice started or stopped speaking. The stop edge starts the window. */
  voice(speaking: boolean, now: number): void {
    const h = this.held;
    if (!h) return;
    h.voiceSpeaking = speaking;
    h.start = speaking ? null : now;
  }

  owner(speaking: boolean, now: number): void {
    const h = this.held;
    if (!h) return;
    h.ownerSpeaking = speaking;
    if (!speaking) h.start = now;
  }

  /** A new utterance came in the window. */
  heard(text: string): 'declined' | 'dropped' | null {
    if (!this.held) return null;
    this.held = null;
    const t = norm(text);
    return isNo(text) || /\bscratch that\b/.test(t) ? 'declined' : 'dropped';
  }

  /** The held payload when its window is over, else null. A payload is given once. */
  due(now: number): T | null {
    const h = this.held;
    if (!h || h.ownerSpeaking || h.voiceSpeaking) return null;
    const start = h.start ?? h.at + ECHO_FALLBACK_MS;
    if (now < start + ECHO_WINDOW_MS) return null;
    this.held = null;
    return h.payload;
  }

  /** When `due` can next give the payload (for a timer). Null: nothing held, or the owner speaks. */
  dueAt(): number | null {
    const h = this.held;
    if (!h || h.ownerSpeaking || h.voiceSpeaking) return null;
    return (h.start ?? h.at + ECHO_FALLBACK_MS) + ECHO_WINDOW_MS;
  }
}
