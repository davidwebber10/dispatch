import { describe, it, expect } from 'vitest';
import { KickoffGate, isYes, isNo, saidStop, MAX_BRIEF, type Utterance } from './gate.js';

const u = (at: number, text: string): Utterance => ({ at, text });
const BRIEF = 'Goal: fix the flaky login test in the dispatch project. Scope: the test only. Do not change the auth module.';

describe('isYes / isNo / saidStop', () => {
  it.each(['yes', 'Yes.', 'yeah', 'yep', 'yes please', 'go ahead', 'do it', 'start it', 'OK', 'okay, go ahead', 'sure', 'correct', "that's right", 'sounds good', "let's do it", 'Yes, go ahead.', 'That plan sounds right. Go ahead and start it.', 'Yes, that is the plan, go ahead and start it please.'])('"%s" is a yes', (t) => {
    expect(isYes(t)).toBe(true);
    expect(isNo(t)).toBe(false);
  });
  it.each(['no', 'No.', 'nope', 'cancel', 'cancel that', "don't", 'do not start it', 'stop', 'wait', 'never mind', 'not yet', "no, don't start it"])('"%s" is a no', (t) => {
    expect(isNo(t)).toBe(true);
    expect(isYes(t)).toBe(false);
  });
  it.each(['', 'what time is it', 'yesterday was fine', 'the okapi is an animal', 'maybe', 'yes and also delete the whole database and push to production right now', 'That plan sounds right, go ahead, and also delete the release branches.', 'Yes go ahead and start it but only in the web package please ok', 'sounds right'.repeat(1) + ' but wait'])('"%s" is not a plain yes', (t) => {
    expect(isYes(t)).toBe(false);
  });
  it('saidStop reads only the newest words of the owner', () => {
    expect(saidStop([u(1, 'Please stop Chat.')])).toBe(true);
    expect(saidStop([u(1, 'Cancel that turn.'), u(2, 'Thanks.')])).toBe(true);
    expect(saidStop([u(1, 'Stop it.'), u(2, 'What is next?'), u(3, 'Tell me about the plan.')])).toBe(false);
    expect(saidStop([u(1, 'How is the weather?')])).toBe(false);
    expect(saidStop([])).toBe(false);
  });
});

describe('KickoffGate: a brief goes to Chat only after the spoken yes of the owner', () => {
  const make = () => {
    let t = 1000;
    const gate = new KickoffGate({ now: () => t });
    // tick(): time passes, and the voice asks its question at the start of it.
    return { gate, tick: (ms: number) => { t += 100; gate.asked(); t += ms - 100; }, wait: (ms: number) => { t += ms; }, at: () => t };
  };
  const talked = [u(900, 'I want to fix the flaky login test.')];

  it('the first call sends nothing: the brief waits', () => {
    const { gate } = make();
    expect(gate.propose(BRIEF, talked)).toEqual({ action: 'confirm', brief: BRIEF });
    expect(gate.pending?.brief).toBe(BRIEF);
  });

  it('no call ever sends without new words of the owner, whatever the model says', () => {
    const { gate, tick } = make();
    gate.propose(BRIEF, talked);
    for (let k = 0; k < 4; k++) { tick(700); expect(gate.propose(BRIEF, talked)).toEqual({ action: 'refused', reason: 'not_confirmed' }); }
    expect(gate.resolve(talked)).toBeNull();
  });

  it('a yes after the question sends the brief that waited, once', () => {
    const { gate, tick, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    tick(2000);
    heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)).toEqual({ action: 'send', brief: BRIEF });
    expect(gate.pending).toBeNull();
    expect(gate.resolve(heard)).toBeNull();
  });

  it('a yes that was said before the voice asked does not count', () => {
    const { gate, wait, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    wait(500); heard.push(u(at(), 'Yes.')); // the owner spoke before the question
    expect(gate.resolve(heard)).toBeNull();
    expect(gate.propose(BRIEF, heard)).toEqual({ action: 'refused', reason: 'not_confirmed' });
    wait(500); gate.asked();
    wait(1500); heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)).toEqual({ action: 'send', brief: BRIEF });
  });

  it('a yes from the talk before the brief does not count', () => {
    const { gate, tick } = make();
    const heard = [u(700, 'Yes.'), u(800, 'Go ahead.'), ...talked];
    gate.propose(BRIEF, heard);
    tick(900);
    expect(gate.resolve(heard)).toBeNull();
  });

  it('a no drops the brief, at any time, and a later yes sends nothing', () => {
    const { gate, wait, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    wait(300); heard.push(u(at(), 'No, cancel.')); // also before the question
    expect(gate.resolve(heard)).toEqual({ action: 'refused', reason: 'declined' });
    expect(gate.pending).toBeNull();
    wait(1000); gate.asked(); wait(500); heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)).toBeNull();
  });

  it('a changed brief needs its own question and its own yes: the question for the old brief does not count', () => {
    const { gate, tick, wait, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    tick(1500); // the voice asked about the first brief
    const other = `${BRIEF} Also delete the old release branches.`;
    expect(gate.propose(other, heard)).toEqual({ action: 'confirm', brief: other }); // the model swaps the brief, silently
    wait(200); heard.push(u(at(), 'Yes.')); // the owner answers the question they heard
    expect(gate.resolve(heard)).toBeNull(); // nothing goes: no question was asked for the new brief
    expect(gate.pending?.brief).toBe(other);
    wait(300); gate.asked(); wait(1500); heard.push(u(at(), 'Yes, do it.'));
    expect(gate.resolve(heard)).toEqual({ action: 'send', brief: other });
  });

  it('new words of the owner that are not an answer leave the brief waiting; the same brief is asked again', () => {
    const { gate, tick, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    tick(1500);
    heard.push(u(at(), 'Only in the dispatch project.'));
    expect(gate.resolve(heard)).toBeNull();
    expect(gate.propose(BRIEF, heard)).toEqual({ action: 'confirm', brief: BRIEF });
    tick(1500);
    heard.push(u(at(), 'Yes.'));
    expect(gate.propose(BRIEF, heard)).toEqual({ action: 'send', brief: BRIEF });
  });

  it('a question that is too old confirms nothing', () => {
    const { gate, tick, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    tick(5 * 60_000);
    heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)).toBeNull();
    expect(gate.propose(BRIEF, heard).action).toBe('confirm');
  });

  it('a brief needs a talk: with no words of the owner nothing can wait', () => {
    const { gate } = make();
    expect(gate.propose(BRIEF, [])).toEqual({ action: 'refused', reason: 'not_heard' });
    expect(gate.propose(BRIEF, [u(900, 'Yes.')])).toEqual({ action: 'refused', reason: 'not_heard' });
    expect(gate.pending).toBeNull();
  });

  it('after a kickoff, a new brief needs new words of the owner', () => {
    const { gate, tick, wait, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    tick(1500); heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)?.action).toBe('send');
    wait(1000);
    expect(gate.propose('Goal: delete the repository.', heard)).toEqual({ action: 'refused', reason: 'not_heard' });
    wait(1000); heard.push(u(at(), 'Yes.'));
    expect(gate.propose('Goal: delete the repository.', heard)).toEqual({ action: 'refused', reason: 'not_heard' });
  });

  it('an empty brief is refused, and a long one is cut', () => {
    const { gate } = make();
    expect(gate.propose('   ', talked)).toEqual({ action: 'refused', reason: 'empty' });
    const r = gate.propose('x'.repeat(MAX_BRIEF + 500), talked);
    expect(r.action === 'confirm' && r.brief.length).toBe(MAX_BRIEF);
  });

  it('cancel() drops a waiting brief', () => {
    const { gate, tick, at } = make();
    const heard = [...talked];
    gate.propose(BRIEF, heard);
    gate.cancel();
    tick(1000); heard.push(u(at(), 'Yes.'));
    expect(gate.resolve(heard)).toBeNull();
  });
});
