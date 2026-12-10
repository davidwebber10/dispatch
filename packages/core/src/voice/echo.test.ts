import { describe, it, expect } from 'vitest';
import { EchoGuard, isFiller } from './echo.js';

describe('EchoGuard: the voice heard back through the microphone', () => {
  it('words of the voice, heard while it speaks, are its echo', () => {
    const g = new EchoGuard();
    g.voice(true, 1000);
    g.heardVoice('Adding the retry to the upload step.', 1100);
    g.owner(true, 1500);
    expect(g.isEcho('the retry to the upload', 2600)).toBe(true);
  });

  it('a "yes" in the voice\'s own question is never the owner\'s yes', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('Push the branch now? Say yes to go.', 50);
    g.owner(true, 900);
    expect(g.isEcho('yes', 1800)).toBe(true);
    expect(g.isEcho('Say yes.', 1800)).toBe(true);
  });

  it('speech that starts just after the voice stops can still be its echo (room and audio buffers)', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('The tests pass.', 10);
    g.voice(false, 2000);
    g.owner(true, 2400);
    expect(g.isEcho('the tests pass', 3000)).toBe(true);
  });

  it("the owner's own words while the voice speaks are not an echo", () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('I will read the readme now.', 10);
    g.owner(true, 300);
    expect(g.isEcho('add a retry to the upload instead', 1200)).toBe(false);
  });

  it('words like the voice\'s, but said when the voice was silent, are the owner\'s', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('Say yes to go.', 10);
    g.voice(false, 1000);
    g.owner(true, 5000);
    expect(g.isEcho('yes', 5600)).toBe(false);
  });

  it('a no, a wait or a stop is never dropped as an echo: losing it would let a held message go', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('Say no to cancel, or wait. Stop me any time.', 10);
    g.owner(true, 400);
    expect(g.isEcho('no', 900)).toBe(false);
    expect(g.isEcho('wait', 900)).toBe(false);
    expect(g.isEcho('stop', 900)).toBe(false);
  });

  it('only the voice\'s recent words count', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('The upload has a retry.', 10);
    g.voice(false, 1000);
    g.voice(true, 30_000);
    g.heardVoice('Something else entirely.', 30_010);
    g.owner(true, 30_200);
    expect(g.isEcho('the upload has a retry', 31_000)).toBe(false);
  });

  it('a longer utterance that is mostly the voice\'s words, in its order, is an echo', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice('It is in the middle of a turn. Send it now?', 10);
    g.owner(true, 200);
    // The speech-to-text model mis-hears one word.
    expect(g.isEcho('in the middle of a term send it now', 1500)).toBe(true);
  });

  it('Realtime deltas join as written: a word split across two deltas is one word', () => {
    const g = new EchoGuard();
    g.voice(true, 0);
    g.heardVoice(' Push the bran', 10);
    g.heardVoice('ch now?', 60);
    g.owner(true, 300);
    expect(g.isEcho('push the branch now', 1200)).toBe(true);
  });

  it('nothing to compare: no echo', () => {
    const g = new EchoGuard();
    g.owner(true, 0);
    expect(g.isEcho('hello there', 500)).toBe(false);
    expect(g.isEcho('', 500)).toBe(false);
  });
});

describe('isFiller: a small sound while the voice speaks', () => {
  it.each(['okay', 'Uh-huh.', 'mm-hmm', 'got it', 'right', 'hmm', 'ok ok'])('%s is a filler', (t) => {
    expect(isFiller(t)).toBe(true);
  });
  it.each(['no', 'stop', 'wait', 'okay push it', 'what is it doing', 'yes', ''])('%s is not', (t) => {
    expect(isFiller(t)).toBe(false);
  });
});
