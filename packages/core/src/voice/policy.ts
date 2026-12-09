/**
 * Voice (4.18.0): THE confirm table. One table for every target; no tool handler and no target
 * decides by itself whether the owner's yes is needed (plan section 3.4, DV-1 "echo, then go").
 *
 *   free      it runs at once (reads, lookups, find_tool, send_to_user, a deny, stopping the voice)
 *   echo      the voice says a short echo, the engine holds the message 1.5 s, silence sends it
 *   yes       read-back and a spoken yes (gate.ts KickoffGate)
 *   said      the owner's own words must ask for it (Chat's stop, as in 4.17.0)
 *   said_yes  the owner's own words, then a spoken yes (stopping a thread)
 */
import type { Utterance } from './gate.js';
import type { TargetKind } from './target.js';

export type PolicyAction = 'read' | 'words' | 'brief' | 'answer' | 'allow' | 'deny' | 'interrupt';
export type Rule = 'free' | 'echo' | 'yes' | 'said' | 'said_yes';

/** Risky words make a read-back and a yes in every mode (plan section 3.4). */
const RISKY = /\b(?:push|pushing|force|merge|merging|release|tag|deploy|deploying|publish|delete|deleting|remove|removing|drop|reset|revert|rebase|send|email|pay|production|prod|migrate|migration|secret|secrets)\b/i;

export const hasRisky = (text: string): boolean => RISKY.test(text);

export function ruleFor(a: { action: PolicyAction; target: TargetKind; text?: string; typedBusy?: boolean; matched?: boolean }): Rule {
  switch (a.action) {
    case 'read': case 'deny': return 'free';
    case 'brief': case 'allow': return 'yes';
    case 'words': return hasRisky(a.text ?? '') || a.typedBusy ? 'yes' : 'echo';
    case 'answer': return a.matched && !hasRisky(a.text ?? '') ? 'echo' : 'yes';
    case 'interrupt': return a.target === 'chat' ? 'said' : 'said_yes';
  }
}

const words = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9' ]+/g, ' ').split(/\s+/).filter(Boolean);

const VOICE_STOP = new Set(['stop', 'quiet', 'enough', 'shush', 'hush', 'silence']);
const FILL = new Set(['ok', 'okay', 'please', 'now', 'be', 'talking', 'just', 'that', 'thats', "that's", 'it', 'you', 'can', 'oh']);
const WORK = /\b(?:stop|halt|abort|cancel|kill|interrupt|end)\b.*\b(?:thread|work|working|turn|agent|task|job|run|build)\b/;

/** "Stop", "quiet", "enough", "stop talking": the voice stops. Never the work. */
export function saidStopVoice(text: string): boolean {
  const w = words(text);
  if (!w.length || w.length > 4 || WORK.test(w.join(' '))) return false;
  return w.some((x) => VOICE_STOP.has(x)) && w.every((x) => VOICE_STOP.has(x) || FILL.has(x));
}

/** "Stop the thread", "stop the work", "abort the turn" in one of the newest utterances: the owner asks to stop work. */
export function saidStopWork(heard: readonly Utterance[], last = 2): boolean {
  return heard.slice(-last).some((x) => WORK.test(words(x.text).join(' ')));
}

/** The share of the tool text's words that the owner must have said, for the text to count as the owner's own words. */
export const OWN_WORDS_SHARE = 0.8;
const SMALL = new Set(['a', 'an', 'the', 'to', 'of', 'and', 'or', 'in', 'on', 'it', 'is', 'with', 'for']);

/**
 * The owner's own words (plan section 3.2): when 80% or more of the words of the tool's text are in
 * the newest utterances after `since`, the transcript of those utterances is the text that goes,
 * never the model's. Null: the model wrote its own text (a brief).
 */
export function ownWords(text: string, heard: readonly Utterance[], since: number): string | null {
  const want = [...new Set(words(text).filter((w) => !SMALL.has(w)))];
  if (!want.length) return null;
  const recent = heard.filter((u) => u.at > since);
  const used: Utterance[] = [];
  const have = new Set<string>();
  for (let k = recent.length - 1; k >= 0 && used.length < 4; k--) {
    used.unshift(recent[k]);
    for (const w of words(recent[k].text)) have.add(w);
    if (want.filter((w) => have.has(w)).length / want.length >= OWN_WORDS_SHARE) {
      return used.map((u) => u.text.trim()).join(' ');
    }
  }
  return null;
}
