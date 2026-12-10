import { describe, expect, test } from 'vitest';
import { PENDING_TTL_MS, TurnSources, turnSourceOfMessage } from './turn-source.js';

describe('TurnSources: who started the turn a thread runs now', () => {
  test('no recorded turn is system; a send is the turn it starts; the turn ends with the settle', () => {
    const t = new TurnSources();
    expect(t.get('a')).toBe('system');
    t.mark('a', 'user');
    expect(t.get('a')).toBe('user'); // the moment before the status says working
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('user');
    t.onStatus('a', 'idle');
    expect(t.get('a')).toBe('system');
  });

  test("review case (turn.mjs): a second message of the person, folded into the open turn, does not make the harness's own next turn the person's", () => {
    const t = new TurnSources();
    t.mark('A', 'user'); t.onStatus('A', 'working');
    t.mark('A', 'user'); // a second message, or an Enter in a CLI thread, mid-turn
    t.onStatus('A', 'idle');
    expect(t.get('A')).toBe('system');
    t.onStatus('A', 'working'); // the harness starts a turn by itself: no mark
    expect(t.get('A')).toBe('system');
  });

  test('a turn the harness starts by itself after any history is system', () => {
    const t = new TurnSources();
    for (const s of ['user', 'thread:b', 'user'] as const) { t.mark('a', s); t.onStatus('a', 'working'); t.onStatus('a', 'idle'); }
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('system');
  });

  test('a question or an approval mid-turn is not a settle; a message from another thread lowers the open turn', () => {
    const t = new TurnSources();
    t.mark('a', 'user');
    t.onStatus('a', 'working');
    t.onStatus('a', 'needs_input');
    t.mark('a', 'thread:b');
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('thread:b');
    t.onStatus('a', 'idle');
    // The peer's message may also run as the next turn: it stays pending for it.
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('thread:b');
  });

  test('several sends before a turn starts: the least trusted; user only when every one is user', () => {
    const t = new TurnSources();
    t.mark('a', 'user'); t.mark('a', 'chat'); t.mark('a', 'user');
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('chat');
    t.onStatus('a', 'done');
    t.mark('a', 'user'); t.mark('a', 'user');
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('user');
  });

  test('a pending entry that no turn took expires', () => {
    let now = 1_000;
    const t = new TurnSources(undefined, () => now);
    t.mark('a', 'user'); // an Enter on an empty prompt: no turn follows
    now += PENDING_TTL_MS + 1;
    t.onStatus('a', 'working'); // much later, the harness starts a turn by itself
    expect(t.get('a')).toBe('system');
  });

  test('an exit clears everything', () => {
    const t = new TurnSources();
    t.mark('a', 'chat');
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

  test('the pending list is bounded and keeps the least trusted entry it folds', () => {
    const t = new TurnSources();
    t.mark('a', 'viewer');
    for (let i = 0; i < 100; i++) t.mark('a', 'user');
    expect(t.get('a')).toBe('viewer');
  });
});

describe('mcp: a message the host relays from an MCP client', () => {
  test('is its own turn, never the person; it lowers an open user turn and is never raised by one', () => {
    const t = new TurnSources();
    t.mark('a', 'mcp');
    expect(t.get('a')).toBe('mcp');
    t.onStatus('a', 'working');
    expect(t.get('a')).toBe('mcp');
    t.mark('a', 'user');
    expect(t.get('a')).toBe('mcp');
    t.onStatus('a', 'idle');
    t.mark('b', 'user');
    t.onStatus('b', 'working');
    t.mark('b', 'mcp');
    expect(t.get('b')).toBe('mcp');
  });

  test('an automation thread stays automation only for user and system; mcp keeps its own name', () => {
    const t = new TurnSources({ isAutomation: () => true });
    t.mark('a', 'mcp');
    expect(t.get('a')).toBe('mcp');
  });
});

describe('turnSourceOfMessage: from the principal, never from the body alone', () => {
  test.each([
    [{ kind: 'owner' }, 'user', 'user'],
    [{ kind: 'owner' }, undefined, 'system'],
    [{ kind: 'owner' }, 'coordinator', 'system'],
    [{ kind: 'owner' }, 'viewer', 'viewer'],
    [{ kind: 'owner' }, 'mcp', 'mcp'],
    [{ kind: 'thread', terminalId: 't1' }, 'mcp', 'thread:t1'],
    [{ kind: 'chat' }, 'mcp', 'chat'],
    [{ kind: 'thread', terminalId: 't1' }, 'user', 'thread:t1'],
    [{ kind: 'thread', terminalId: 't1' }, undefined, 'thread:t1'],
    [{ kind: 'chat' }, 'user', 'chat'],
    [{ kind: 'plugin' }, 'user', 'system'],
    [null, 'user', 'system'],
  ])('%j with source %s -> %s', (principal, source, want) => {
    expect(turnSourceOfMessage(principal as any, source)).toBe(want);
  });

  test('keyless (`none`): the owner\'s page on a desktop install; on a separated box it is never the person', () => {
    expect(turnSourceOfMessage({ kind: 'none' }, 'user')).toBe('user');
    expect(turnSourceOfMessage({ kind: 'none' }, 'user', true)).toBe('system');
    expect(turnSourceOfMessage({ kind: 'none' }, 'viewer', true)).toBe('system');
    expect(turnSourceOfMessage({ kind: 'none' }, 'mcp', true)).toBe('system');
    expect(turnSourceOfMessage({ kind: 'owner' }, 'user', true)).toBe('user');
  });

  test('a thread whose key is not bound (Codex): `user` goes out as `user-unbound`; other sources unchanged', () => {
    const t = new TurnSources({ isAutomation: (id) => id === 'auto', isKeyBound: (id) => id !== 'cdx' && id !== 'auto' });
    t.mark('cdx', 'user');
    expect(t.get('cdx')).toBe('user-unbound');
    t.onStatus('cdx', 'working');
    expect(t.get('cdx')).toBe('user-unbound');
    t.onStatus('cdx', 'idle');
    expect(t.get('cdx')).toBe('system');
    t.mark('cdx', 'thread:peer');
    expect(t.get('cdx')).toBe('thread:peer');
    // A bound thread keeps `user`; an automation thread stays `automation`.
    t.mark('claude', 'user');
    expect(t.get('claude')).toBe('user');
    t.mark('auto', 'user');
    expect(t.get('auto')).toBe('automation');
  });
});
