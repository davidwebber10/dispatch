import { describe, it, expect } from 'vitest';
import { SentenceSplitter, forSpeech } from './splitter.js';

describe('SentenceSplitter: text deltas into chunks for speech', () => {
  it('gives each sentence as soon as it ends', () => {
    const s = new SentenceSplitter();
    expect(s.push('Let me ')).toEqual([]);
    expect(s.push('check. The tests')).toEqual(['Let me check.']);
    expect(s.push(' pass now! And')).toEqual(['The tests pass now!']);
    expect(s.end()).toEqual(['And']);
  });
  it('the first chunk can end at a comma after a few words, so the voice starts sooner', () => {
    const s = new SentenceSplitter();
    expect(s.push('I added the retry to the upload helper, and')).toEqual(['I added the retry to the upload helper,']);
    // A stop at the very end waits for the next delta (a decimal point?); the end of the reply flushes it.
    expect(s.push(' the tests pass.')).toEqual([]);
    expect(s.end()).toEqual(['and the tests pass.']);
  });
  it('does not split a number or a short abbreviation', () => {
    const s = new SentenceSplitter();
    expect(s.push('Version 4.18 is out, e.g. today. Next')).toEqual(['Version 4.18 is out, e.g. today.']);
  });
  it('a long text with no stop is cut at a word', () => {
    const s = new SentenceSplitter({ maxChars: 40 });
    const out = s.push('one two three four five six seven eight nine ten eleven twelve ');
    expect(out.length).toBe(1);
    expect(out[0].length).toBeLessThanOrEqual(40);
  });
});

describe('forSpeech: what may go to a speech engine', () => {
  it('drops markdown, code and links', () => {
    expect(forSpeech('**Done.** See `foo()` at https://x.y/z and [the PR](https://g.com/1).')).toBe('Done. See at and the PR.');
  });
  it('gives empty for only symbols', () => { expect(forSpeech('```\n---\n```')).toBe(''); });
});
