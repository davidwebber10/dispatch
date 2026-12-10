// Voice plumbing in a thread's text (4.18), hidden in the Pretty view. Pure: no React, no store.
//
// The daemon sends a message that the owner said to a thread with one paragraph at the end
// ("(Sent by voice. A word can be mis-heard. ... starts with "Spoken:": ...)"), and the agent ends
// its reply with one line that starts with "Spoken:", which the voice says. Both are for the
// machines: the view shows the owner's words with a Voice mark, and the reply without its line.

/** Where the daemon's voice paragraph starts. It runs to the end of the message. */
export const VOICE_SUFFIX_START = '\n\n(Sent by voice.';

/** The text without the voice paragraph at its end, and whether it had one. */
export function stripVoiceSuffix(text: string): { text: string; voice: boolean } {
  const t = text.replace(/\r\n?/g, '\n');
  const at = t.lastIndexOf(VOICE_SUFFIX_START);
  // Only the last paragraph counts: a blank line after the mark means it is quoted, not added.
  if (at < 0 || t.slice(at + 2).trimEnd().includes('\n\n')) return { text, voice: false };
  return { text: t.slice(0, at).trimEnd(), voice: true };
}

/** The reply without its last line, when that line starts with "Spoken:". */
export function stripSpokenLine(text: string): string {
  const t = text.trimEnd();
  const nl = t.lastIndexOf('\n');
  return /^\s*Spoken:/.test(t.slice(nl + 1)) ? t.slice(0, Math.max(0, nl)).trimEnd() : text;
}

/** The words of one line of the talk in a thread (a `system`/`voice` event). */
export function voiceLineText(who: 'owner' | 'voice' | 'tool', text: string): string {
  return who === 'owner' ? `You (voice): ${text}` : who === 'voice' ? `Voice: ${text}` : `Voice looked up ${text}`;
}
