/**
 * The echo guard (4.18.0): the voice's own speech, heard back through the owner's microphone.
 *
 * The browser asks for echo cancellation, but it is not sure: a laptop speaker at full volume, a
 * phone on the table, or (for a pipeline provider) audio played through WebAudio, which some
 * browsers do not cancel. Then the speech-to-text model writes the voice's own words as the owner's.
 * Two harms follow: the voice cuts itself off, and its own "yes" or instruction counts as the owner's.
 *
 * The rule, in code for every provider: an utterance that started while the voice spoke (or just
 * after) and is made of the voice's recent words is an echo. It is never the owner's words, never a
 * yes, never an instruction. A decline ("no", "wait", "stop") is never an echo: to lose a real one
 * would let a held message go, while an echoed one only drops a message the owner can say again.
 */
import { isNo } from './gate.js';

/** Speech that starts this long after the voice stopped can still be its echo (room sound, audio buffers). */
export const ECHO_TAIL_MS = 1200;
/** The voice's words of this long ago and newer are compared. */
export const ECHO_WINDOW_MS = 15_000;

export const echoWords = (text: string): string[] =>
  text.toLowerCase().replace(/['’]/g, '').split(/[^a-z0-9]+/).filter(Boolean);

/** Backchannel: sounds that say "I hear you" and ask for nothing. */
const FILLERS = new Set(['ok', 'okay', 'uh', 'huh', 'uhhuh', 'um', 'umm', 'hm', 'hmm', 'mm', 'mmm', 'mhm', 'mmhm', 'right', 'got', 'it', 'gotcha', 'alright', 'oh', 'ah', 'aha', 'i', 'see', 'cool', 'nice']);

/** One to three filler words ("uh-huh", "okay", "got it"): while the voice speaks, it starts no new reply. */
export function isFiller(text: string): boolean {
  const w = echoWords(text);
  return w.length > 0 && w.length <= 3 && w.every((x) => FILLERS.has(x));
}

const bigrams = (w: readonly string[]): string[] => w.slice(1).map((x, i) => `${w[i]} ${x}`);

export class EchoGuard {
  private voiceOn = false;
  private voiceOffAt = -Infinity;
  private said: { at: number; text: string; words: string[] }[] = [];
  /** The owner's newest utterance started while the voice spoke, or within the tail after it. */
  private ownerOverVoice = false;

  /** The voice started or stopped speaking. */
  voice(on: boolean, at: number): void {
    if (this.voiceOn && !on) this.voiceOffAt = at;
    this.voiceOn = on;
  }

  /**
   * Text the voice speaks. A delta joins the text of the moment before it as written (a Realtime delta
   * can end in the middle of a word); `fresh` starts a new piece (a sentence, a whole transcript).
   * Repeats do no harm.
   */
  heardVoice(text: string, at: number, fresh = false): void {
    if (!text) return;
    const last = this.said[this.said.length - 1];
    if (!fresh && last && at - last.at <= 3000) {
      last.text += text;
      last.at = at;
      last.words = echoWords(last.text);
    } else {
      this.said.push({ at, text, words: echoWords(text) });
    }
    this.said = this.said.filter((s) => at - s.at <= ECHO_WINDOW_MS);
  }

  /** The owner started or stopped speaking. Call it BEFORE the voice's own edge of the same moment. */
  owner(on: boolean, at: number): void {
    if (on) this.ownerOverVoice = this.voiceOn || at - this.voiceOffAt <= ECHO_TAIL_MS;
  }

  /** The newest utterance began over the voice: a pipeline ducks the voice instead of stopping it. */
  get overVoice(): boolean { return this.ownerOverVoice || this.voiceOn; }

  /** Is this finished utterance the voice's own echo? */
  isEcho(text: string, at: number): boolean {
    if (!this.overVoice) return false;
    const u = echoWords(text);
    if (!u.length || isNo(text)) return false;
    const recent = this.said.filter((s) => at - s.at <= ECHO_WINDOW_MS);
    if (!recent.length) return false;
    const vw = recent.flatMap((s) => s.words);
    const vocab = new Set(vw);
    const hit = u.filter((x) => vocab.has(x)).length / u.length;
    if (u.length <= 2) return hit === 1;
    if (hit >= 0.8) return true;
    if (u.length < 4) return false;
    const vb = new Set(recent.flatMap((s) => bigrams(s.words)));
    const ub = bigrams(u);
    return ub.filter((x) => vb.has(x)).length / ub.length >= 0.6;
  }
}
