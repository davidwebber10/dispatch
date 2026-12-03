// A voice work request in Chat's log (a user row with `ref === 'voice'`), split into its parts.
// Pure: no React, no store.
//
// The daemon builds the text (packages/core/src/voice/brief.ts):
//
//   Voice request. The owner talked this through with the voice assistant and said yes to start.
//
//   Brief (written by the voice assistant):
//   <the brief, one or more lines>
//
//   What was said (the transcript of the talk. ...):
//   Owner: <words>
//   Voice: <words>
//
// Chat shows the brief as the bubble and folds the talk under it. A voice row from before the
// brief existed is one plain sentence: it has no marker, so it is shown whole.

/** The line before the brief. */
const BRIEF_MARK = 'Brief (written by the voice assistant):';
/** The start of the line before the talk. The rest of that line is a note for Chat, in parentheses. */
const TALK_MARK = 'What was said (';

export interface VoiceRequest {
  /** What the voice assistant wrote for Chat. */
  brief: string;
  /** The lines of the talk, in order. Empty when the daemon sent none. */
  talk: string[];
}

/**
 * The parts of a voice work request. Null when the text does not have both markers or has no
 * brief: the caller then shows the whole text.
 *
 * The daemon puts the talk after the brief, and a model wrote the brief. So the talk starts at the
 * LAST marker line: a brief that holds a marker line of its own stays in the brief, where the
 * owner reads it as the brief, and cannot pass as the owner's words.
 */
export function parseVoiceRequest(text: string): VoiceRequest | null {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const briefAt = lines.findIndex((l) => l.trim() === BRIEF_MARK);
  if (briefAt < 0) return null;
  let talkAt = -1;
  // The marker line has an empty line before it.
  for (let k = lines.length - 1; k > briefAt + 1; k--) {
    if (lines[k].startsWith(TALK_MARK) && lines[k - 1].trim() === '') { talkAt = k; break; }
  }
  if (talkAt < 0) return null;
  const brief = lines.slice(briefAt + 1, talkAt).join('\n').trim();
  if (!brief) return null;
  const talk = lines.slice(talkAt + 1).map((l) => l.trim()).filter((l) => l !== '');
  return { brief, talk };
}

/** One line of the talk: who spoke (`Owner` or `Voice`) and the words. `who` is null for a line with no speaker. */
export function talkLine(line: string): { who: string | null; words: string } {
  const hit = /^(Owner|Voice):\s*(.*)$/.exec(line);
  return hit ? { who: hit[1], words: hit[2] } : { who: null, words: line };
}
