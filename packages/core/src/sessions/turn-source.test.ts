import { describe, expect, test } from 'vitest';
import { TurnSources, turnSourceOfMessage } from './turn-source.js';

describe('TurnSources: who started the turn a thread runs now', () => {
  test('no recorded turn is system; a mark is the turn until it settles', () => {
    const t = new TurnSources();
    expect(t.get('a')).toBe('system');
    t.mark('a', 'user');
    expect(t.get('a')).toBe('user');
    t.onStatus('a', 'working');
    t.onStatus('a', 'idle');
    expect(t.get('a')).toBe('system');
  });

  test('a question or an approval mid-turn is not a settle', () => {
    const t = new TurnSources();
    t.mark('a', 'thread:b');
    t.onStatus('a', 'working');
    t.onStatus('a', 'needs_input');
    t.mark('a', 'user'); // the person answers by writing: it joins the open turn
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('thread:b');
    t.onStatus('a', 'idle');
    expect(t.get('a')).toBe('user'); // the person's message is the next turn
  });

  test('while messages queue, the least trusted one counts; user only when every one is user', () => {
    const t = new TurnSources();
    t.mark('a', 'user');
    t.onStatus('a', 'working');
    t.mark('a', 'thread:b');
    expect(t.get('a')).toBe('thread:b');
    t.mark('a', 'user');
    expect(t.get('a')).toBe('thread:b');
    t.onStatus('a', 'idle');
    expect(t.get('a')).toBe('thread:b');
    t.onStatus('a', 'working');
    t.onStatus('a', 'done');
    expect(t.get('a')).toBe('user');
  });

  test('a settle without an open turn removes nothing; an exit clears the queue', () => {
    const t = new TurnSources();
    t.mark('a', 'chat');
    t.onStatus('a', 'idle');
    expect(t.get('a')).toBe('chat');
    t.onExit('a');
    expect(t.get('a')).toBe('system');
  });

  test("an automation run's thread is automation, whoever wrote", () => {
    const t = new TurnSources({ isAutomation: (id) => id === 'auto' });
    expect(t.get('auto')).toBe('automation');
    t.mark('auto', 'user');
    expect(t.get('auto')).toBe('automation');
    t.mark('auto', 'thread:x');
    expect(t.get('auto')).toBe('thread:x');
  });

  test('the queue is bounded and keeps the least trusted entry it folds', () => {
    const t = new TurnSources();
    t.mark('a', 'viewer');
    for (let i = 0; i < 100; i++) t.mark('a', 'user');
    expect(t.get('a')).toBe('viewer');
  });
});

describe('turnSourceOfMessage: from the principal, never from the body alone', () => {
  test.each([
    [{ kind: 'owner' }, 'user', 'user'],
    [{ kind: 'owner' }, undefined, 'system'],
    [{ kind: 'owner' }, 'coordinator', 'system'],
    [{ kind: 'owner' }, 'viewer', 'viewer'],
    [{ kind: 'thread', terminalId: 't1' }, 'user', 'thread:t1'],
    [{ kind: 'thread', terminalId: 't1' }, undefined, 'thread:t1'],
    [{ kind: 'chat' }, 'user', 'chat'],
    [{ kind: 'plugin' }, 'user', 'system'],
    [null, 'user', 'system'],
  ])('%j with source %s -> %s', (principal, source, want) => {
    expect(turnSourceOfMessage(principal as any, source)).toBe(want);
  });
});
