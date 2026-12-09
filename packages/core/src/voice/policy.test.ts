import { describe, it, expect } from 'vitest';
import { hasRisky, ownWords, ruleFor, saidStopVoice, saidStopWork } from './policy.js';
import { EchoHold, ECHO_WINDOW_MS, ECHO_FALLBACK_MS } from './gate.js';

describe('the confirm table (DV-1: echo, then go)', () => {
  it('reads, lookups and sends to the Inbox need no yes', () => {
    expect(ruleFor({ action: 'read', target: 'thread' })).toBe('free');
  });

  it("the owner's own words: echo, then go; with a risky word: a yes", () => {
    expect(ruleFor({ action: 'words', target: 'thread', text: 'add a retry to the upload' })).toBe('echo');
    expect(ruleFor({ action: 'words', target: 'thread', text: 'push it to main' })).toBe('yes');
    expect(ruleFor({ action: 'words', target: 'thread', text: 'Merge the branch now' })).toBe('yes');
  });

  it('words typed into a CLI thread that is in a turn need a yes', () => {
    expect(ruleFor({ action: 'words', target: 'thread', text: 'add a test', typedBusy: true })).toBe('yes');
  });

  it('a brief always needs a yes', () => {
    expect(ruleFor({ action: 'brief', target: 'chat', text: 'fix the test' })).toBe('yes');
    expect(ruleFor({ action: 'brief', target: 'thread', text: 'fix the test' })).toBe('yes');
  });

  it('a card answer found by the code: echo; risky option or no code match: a yes', () => {
    expect(ruleFor({ action: 'answer', target: 'thread', text: 'Round half up', matched: true })).toBe('echo');
    expect(ruleFor({ action: 'answer', target: 'thread', text: 'Delete the old table', matched: true })).toBe('yes');
    expect(ruleFor({ action: 'answer', target: 'thread', text: 'Round half up', matched: false })).toBe('yes');
  });

  it('allowing a tool call needs a yes; a deny goes at once', () => {
    expect(ruleFor({ action: 'allow', target: 'thread' })).toBe('yes');
    expect(ruleFor({ action: 'deny', target: 'thread' })).toBe('free');
  });

  it("interrupt: Chat keeps 4.17 (the owner's stop words); a thread needs the words and a yes", () => {
    expect(ruleFor({ action: 'interrupt', target: 'chat' })).toBe('said');
    expect(ruleFor({ action: 'interrupt', target: 'thread' })).toBe('said_yes');
  });

  it('risky words are whole words', () => {
    expect(hasRisky('push the branch')).toBe(true);
    expect(hasRisky('pushed earlier, now add tests')).toBe(false);
    expect(hasRisky('send the email to Jeff')).toBe(true);
    expect(hasRisky('add a retry')).toBe(false);
  });
});

describe('stop words', () => {
  it('"stop" alone, "quiet", "enough" stop the voice, not the work', () => {
    for (const s of ['Stop.', 'stop', 'Quiet please', 'enough', 'ok stop', 'stop talking']) {
      expect(saidStopVoice(s)).toBe(true);
      expect(saidStopWork([{ at: 1, text: s }])).toBe(false);
    }
  });

  it('"stop the thread", "stop the work" ask to stop work', () => {
    for (const s of ['Stop the thread.', 'please stop the work', 'abort the turn', 'cancel that run']) {
      expect(saidStopWork([{ at: 1, text: s }])).toBe(true);
      expect(saidStopVoice(s)).toBe(false);
    }
  });
});

describe("ownWords: the tool's text is the owner's own words when 80% of its words were heard", () => {
  const heard = [
    { at: 1, text: 'What are you doing?' },
    { at: 2, text: 'Okay. Add a retry to the upload, three tries.' },
  ];
  it('gives the transcript utterances, not the model text', () => {
    expect(ownWords('add a retry to the upload with three tries', heard, 0)).toBe('Okay. Add a retry to the upload, three tries.');
  });
  it('gives null when the model wrote its own words', () => {
    expect(ownWords('implement exponential backoff in the uploader module', heard, 0)).toBeNull();
  });
  it('reaches back over two utterances', () => {
    const h = [{ at: 1, text: 'Add a retry to the upload.' }, { at: 2, text: 'Three tries.' }];
    expect(ownWords('add a retry to the upload, three tries', h, 0)).toBe('Add a retry to the upload. Three tries.');
  });
  it('uses only utterances after `since`', () => {
    expect(ownWords('add a retry to the upload three tries', heard, 2)).toBeNull();
  });
});

describe('EchoHold: the window after the echo', () => {
  it('sends 1.5 s after the voice stops speaking', () => {
    const h = new EchoHold<string>();
    h.hold('msg', 1000);
    h.voice(true, 1200);
    expect(h.due(5000)).toBeNull();
    h.voice(false, 3000);
    expect(h.due(3000 + ECHO_WINDOW_MS - 1)).toBeNull();
    expect(h.due(3000 + ECHO_WINDOW_MS)).toBe('msg');
    expect(h.due(9999)).toBeNull();
  });

  it('with no speech of the voice, the window starts after the fallback', () => {
    const h = new EchoHold<string>();
    h.hold('msg', 1000);
    expect(h.due(1000 + ECHO_FALLBACK_MS + ECHO_WINDOW_MS - 1)).toBeNull();
    expect(h.due(1000 + ECHO_FALLBACK_MS + ECHO_WINDOW_MS)).toBe('msg');
  });

  it('a no in the window drops it and says so; other words drop it to carry', () => {
    const h = new EchoHold<string>();
    h.hold('msg', 1000);
    h.voice(false, 2000);
    expect(h.heard('No, wait.')).toBe('declined');
    expect(h.due(10_000)).toBeNull();
    h.hold('msg2', 11_000);
    expect(h.heard('and also add a log line')).toBe('dropped');
    expect(h.waiting).toBeNull();
  });

  it('a long echo never sends while the voice still speaks', () => {
    const h = new EchoHold<string>();
    h.hold('msg', 1000);
    h.voice(true, 1100);
    expect(h.due(1000 + ECHO_FALLBACK_MS + ECHO_WINDOW_MS + 5000)).toBeNull();
    h.voice(false, 20_000);
    expect(h.due(20_000 + ECHO_WINDOW_MS)).toBe('msg');
  });

  it('the owner speaking pauses the window', () => {
    const h = new EchoHold<string>();
    h.hold('msg', 1000);
    h.voice(false, 1500);
    h.owner(true, 2000);
    expect(h.due(10_000)).toBeNull();
    h.owner(false, 10_000);
    expect(h.due(10_000 + ECHO_WINDOW_MS)).toBe('msg');
  });
});
