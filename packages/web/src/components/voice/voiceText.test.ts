import { describe, it, expect } from 'vitest';
import { stripVoiceSuffix, stripSpokenLine, voiceLineText, VOICE_SUFFIX_START } from './voiceText';

// The exact suffix that the daemon adds to a message sent by voice (4.18 contract).
const SUFFIX = '\n\n(Sent by voice. A word can be mis-heard. Ask when a name does not fit. End your reply with one line that starts with "Spoken:": one or two plain sentences for the ear, no path and no code.)';

describe('stripVoiceSuffix', () => {
  it('takes the voice paragraph off the end, and says that the message came by voice', () => {
    expect(stripVoiceSuffix(`add a retry to the upload${SUFFIX}`)).toEqual({ text: 'add a retry to the upload', voice: true });
    expect(VOICE_SUFFIX_START).toBe('\n\n(Sent by voice.');
  });

  it('keeps a message with no suffix as it is', () => {
    expect(stripVoiceSuffix('plain words')).toEqual({ text: 'plain words', voice: false });
    expect(stripVoiceSuffix('')).toEqual({ text: '', voice: false });
  });

  it('only a suffix at the end counts: the same words in the middle stay', () => {
    const mid = `first${SUFFIX}\n\nthen more words`;
    expect(stripVoiceSuffix(mid)).toEqual({ text: mid, voice: false });
  });

  it('a message with several paragraphs keeps all but the last', () => {
    expect(stripVoiceSuffix(`one\n\ntwo${SUFFIX}`)).toEqual({ text: 'one\n\ntwo', voice: true });
  });

  it('a CRLF text works too', () => {
    expect(stripVoiceSuffix(`words${SUFFIX}`.replace(/\n/g, '\r\n'))).toEqual({ text: 'words', voice: true });
  });
});

describe('stripSpokenLine', () => {
  it('hides a last line that starts with "Spoken:"', () => {
    expect(stripSpokenLine('Done. Three files changed.\n\nSpoken: I added the retry. The tests pass.')).toBe('Done. Three files changed.');
    expect(stripSpokenLine('Body\nSpoken: short.\n')).toBe('Body');
  });

  it('keeps a reply with no such line, and a "Spoken:" line that is not the last', () => {
    expect(stripSpokenLine('Just text.')).toBe('Just text.');
    expect(stripSpokenLine('Spoken: early\nthen more')).toBe('Spoken: early\nthen more');
  });

  it('a reply that is only the line becomes empty', () => {
    expect(stripSpokenLine('Spoken: all done.')).toBe('');
  });
});

describe('voiceLineText', () => {
  it('words for each speaker of the talk', () => {
    expect(voiceLineText('owner', 'what is it doing')).toBe('You (voice): what is it doing');
    expect(voiceLineText('voice', 'It runs the tests.')).toBe('Voice: It runs the tests.');
    expect(voiceLineText('tool', 'jira_search')).toBe('Voice looked up jira_search');
  });
});
