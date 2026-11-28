import { describe, it, expect } from 'vitest';
import { ConfirmGate, exactWords, isYes, isNo, type Utterance } from './gate.js';

const u = (at: number, text: string): Utterance => ({ at, text });

describe('exactWords: the text for Chat is what the owner said, never what the voice model wrote', () => {
  it('returns the one utterance the request is about, word for word', () => {
    const heard = [u(1, 'Hey, how is it going?'), u(2, 'Please fix the flaky login test in the dispatch project.')];
    expect(exactWords('Fix the flaky login test in dispatch', heard)).toBe('Please fix the flaky login test in the dispatch project.');
  });

  it('adds nothing the owner did not say (the model added scope)', () => {
    const heard = [u(1, 'Fix the login test.')];
    const out = exactWords('Fix the login test, add retries, and refactor the whole auth module with full coverage', heard);
    expect(out).toBe('Fix the login test.');
    expect(out).not.toMatch(/retries|refactor|coverage/);
  });

  it('joins the utterances of a request said in parts, in order', () => {
    const heard = [u(1, 'What is the weather like?'), u(2, 'Start a thread to fix the login test.'), u(3, 'Use the dispatch project.')];
    expect(exactWords('Start a thread in the dispatch project to fix the login test', heard))
      .toBe('Start a thread to fix the login test. Use the dispatch project.');
  });

  it('falls back to the last utterance when the model paraphrased every word', () => {
    const heard = [u(1, 'Tell me a joke.'), u(2, 'Kick off the nightly thing.')];
    expect(exactWords('Run scheduled job', heard)).toBe('Kick off the nightly thing.');
  });

  it('is empty when nothing was heard', () => {
    expect(exactWords('Fix the login test', [])).toBe('');
  });

  it('looks only at the newest utterances', () => {
    const heard = Array.from({ length: 12 }, (_, k) => u(k, k === 0 ? 'Delete the login test database.' : `Small talk ${k}.`));
    heard.push(u(20, 'Fix the login test.'));
    expect(exactWords('Fix the login test', heard)).toBe('Fix the login test.');
  });
});

describe('isYes / isNo', () => {
  it.each(['yes', 'Yes.', 'yeah', 'yep', 'yes please', 'go ahead', 'do it', 'send it', 'OK', 'okay, send it', 'sure', 'correct', "that's right", 'confirm', 'Yes, go ahead.'])('"%s" is a yes', (t) => {
    expect(isYes(t)).toBe(true);
    expect(isNo(t)).toBe(false);
  });
  it.each(['no', 'No.', 'nope', 'cancel', 'cancel that', "don't", 'do not send it', 'stop', 'wait', 'never mind', 'not yet', "no, don't send it"])('"%s" is a no', (t) => {
    expect(isNo(t)).toBe(true);
    expect(isYes(t)).toBe(false);
  });
  it.each(['', 'what time is it', 'yesterday was fine', 'the okapi is an animal', 'maybe', 'yes and also delete the whole database and push to production right now'])('"%s" is not a plain yes', (t) => {
    expect(isYes(t)).toBe(false);
  });
});

describe('ConfirmGate: a work request goes to Chat only after the owner says yes', () => {
  const make = (confirm = true) => {
    let t = 1000;
    const gate = new ConfirmGate({ confirm: () => confirm, now: () => t });
    // tick(): time passes, and the voice asks its question at the start of it.
    return { gate, tick: (ms: number) => { t += 100; gate.asked(); t += ms - 100; }, at: () => t };
  };

  it('the first call sends nothing: it asks for the confirmation', () => {
    const { gate } = make();
    const r = gate.request('Fix the login test', [u(900, 'Fix the login test.')]);
    expect(r).toEqual({ action: 'confirm', text: 'Fix the login test.' });
    expect(gate.pending?.text).toBe('Fix the login test.');
  });

  it('a second call with no new words from the owner sends nothing', () => {
    const { gate, tick } = make();
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    tick(500);
    const r = gate.request('Fix the login test', heard);
    expect(r.action).toBe('refused');
    expect(r).toMatchObject({ reason: 'not_confirmed' });
  });

  it('a yes after the question sends the exact words that were confirmed', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test and everything else', heard);
    tick(2000);
    heard.push(u(at(), 'Yes.'));
    const r = gate.request('Fix the login test and everything else', heard);
    expect(r).toEqual({ action: 'send', text: 'Fix the login test.' });
    expect(gate.pending).toBeNull();
  });

  it('a yes that was said BEFORE the question does not count', () => {
    const { gate, tick } = make();
    const heard = [u(800, 'Yes.'), u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    tick(500);
    expect(gate.request('Fix the login test', heard).action).toBe('refused');
  });

  it('a no clears the request and sends nothing', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Delete the old branches.')];
    gate.request('Delete the old branches', heard);
    tick(1500);
    heard.push(u(at(), "No, don't."));
    const r = gate.request('Delete the old branches', heard);
    expect(r).toMatchObject({ action: 'refused', reason: 'declined' });
    expect(gate.pending).toBeNull();
    // A later yes with nothing pending starts a new question; it never sends the old request.
    tick(1000);
    heard.push(u(at(), 'Yes.'));
    expect(gate.request('Delete the old branches', heard).action).not.toBe('send');
  });

  it('new words that are not a yes change the request and ask again', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    tick(1500);
    heard.push(u(at(), 'Actually fix the signup test.'));
    const r = gate.request('Fix the signup test', heard);
    // Both utterances are the owner's words, in order: nothing is lost and nothing is added.
    expect(r).toEqual({ action: 'confirm', text: 'Fix the login test. Actually fix the signup test.' });
    tick(1500);
    heard.push(u(at(), 'yes'));
    expect(gate.request('Fix the signup test', heard)).toEqual({ action: 'send', text: 'Fix the login test. Actually fix the signup test.' });
  });

  it('a confirmation that is too old does not send', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    tick(5 * 60_000);
    heard.push(u(at(), 'Yes.'));
    const r = gate.request('Fix the login test', heard);
    expect(r.action).not.toBe('send');
  });

  it('nothing heard: it refuses and does not use the words of the model', () => {
    const { gate } = make();
    expect(gate.request('Fix the login test', [])).toMatchObject({ action: 'refused', reason: 'not_heard' });
    const off = make(false);
    expect(off.gate.request('Fix the login test', [])).toMatchObject({ action: 'refused', reason: 'not_heard' });
  });

  it('with the confirmation turned off, the exact words go at once', () => {
    const { gate } = make(false);
    expect(gate.request('Fix the login test with extras', [u(900, 'Fix the login test.')])).toEqual({ action: 'send', text: 'Fix the login test.' });
  });

  it('a yes that was said before the voice asked its question does not count', () => {
    let t = 1000;
    const gate = new ConfirmGate({ confirm: () => true, now: () => t });
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    t += 500; heard.push(u(t, 'Yes.')); // the owner spoke before the question
    expect(gate.request('Fix the login test', heard)).toMatchObject({ action: 'refused', reason: 'not_confirmed' });
    expect(gate.resolve(heard)).toBeNull();
    t += 500; gate.asked();
    t += 1500; heard.push(u(t, 'Yes.'));
    expect(gate.resolve(heard)).toEqual({ action: 'send', text: 'Fix the login test.' });
  });

  it('a no counts at any time, also before the question', () => {
    let t = 1000;
    const gate = new ConfirmGate({ confirm: () => true, now: () => t });
    const heard = [u(900, 'Delete the branches.')];
    gate.request('Delete the branches', heard);
    t += 300; heard.push(u(t, 'No, cancel.'));
    expect(gate.resolve(heard)).toMatchObject({ action: 'refused', reason: 'declined' });
    expect(gate.pending).toBeNull();
  });

  it('resolve(): the owner\'s yes sends with no second call of the model; other words leave the request waiting', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Fix the login test.')];
    expect(gate.resolve(heard)).toBeNull(); // nothing waits
    gate.request('Fix the login test', heard);
    expect(gate.resolve(heard)).toBeNull(); // no answer yet
    tick(1500);
    heard.push(u(at(), 'In the dispatch project.'));
    expect(gate.resolve(heard)).toBeNull(); // a changed request: the model asks again
    expect(gate.pending).not.toBeNull();
    expect(gate.request('Fix the login test in dispatch', heard)).toEqual({ action: 'confirm', text: 'Fix the login test. In the dispatch project.' });
    tick(1500);
    heard.push(u(at(), 'Yes, go ahead.'));
    expect(gate.resolve(heard)).toEqual({ action: 'send', text: 'Fix the login test. In the dispatch project.' });
    expect(gate.resolve(heard)).toBeNull(); // once
    expect(gate.request('Fix the login test in dispatch', heard)).toMatchObject({ action: 'refused', reason: 'not_heard' }); // and never twice
  });

  it('cancel() drops a pending request', () => {
    const { gate, tick, at } = make();
    const heard = [u(900, 'Fix the login test.')];
    gate.request('Fix the login test', heard);
    gate.cancel();
    tick(1000);
    heard.push(u(at(), 'Yes.'));
    expect(gate.request('Fix the login test', heard).action).toBe('confirm');
  });
});
