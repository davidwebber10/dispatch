import { describe, expect, test, vi } from 'vitest';
import { PromptPipeline, type PipelineDeps, type PipelineShare } from './pipeline.js';
import type { Verdict } from './screen.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(over: Partial<PipelineDeps> = {}, share: Partial<PipelineShare> = {}) {
  const shares = new Map<string, PipelineShare>();
  const s: PipelineShare = { id: 's1', approval: 'filter', terminalId: 't1', mode: 'interact', tools: ['Read'], interactAllowed: true, ...share };
  shares.set(s.id, s);
  const states: [string, string, string, string?][] = [];
  const delivered: [string, string, string][] = [];
  const busy = new Set<string>();
  const logs: string[] = [];
  const deps: PipelineDeps = {
    screen: vi.fn(async (): Promise<Verdict> => ({ verdict: 'ok', reason: 'fine' })),
    deliver: vi.fn((tid: string, name: string, text: string) => { delivered.push([tid, name, text]); busy.add(tid); }),
    isBusy: (tid) => busy.has(tid),
    share: (id) => shares.get(id) ?? null,
    sendState: (sid, pid, state, reason) => { states.push([sid, pid, state, reason]); },
    notifyFlagged: vi.fn(),
    changed: vi.fn(),
    log: (line: string) => { logs.push(line); },
    now: () => 1000,
    ...over,
  };
  const p = new PromptPipeline(deps);
  const endTurn = (tid = 't1') => { busy.delete(tid); p.onTurnEnd(tid); };
  return { p, deps, states, delivered, busy, shares, s, endTurn, logs };
}

const prompt = (pid: string, text = 'hello', name = 'Ana') => ({ pid, vid: 'v1', name, text });

describe('the viewer prompt pipeline', () => {
  test('clean prompt: checking, then delivered and sent; the viewer turn holds the share tools', async () => {
    const { p, states, delivered } = setup();
    await p.onPrompt('s1', prompt('p1', 'explain this'));
    expect(states.map((x) => x[2])).toEqual(['checking', 'sent']);
    expect(delivered).toEqual([['t1', 'Ana', 'explain this']]);
    expect(p.turns.get('t1')).toEqual({ tools: ['Read'], name: 'Ana' });
  });

  test('the turn ends at idle: the gate opens', async () => {
    const { p, endTurn } = setup();
    await p.onPrompt('s1', prompt('p1'));
    endTurn();
    expect(p.turns.get('t1')).toBeNull();
  });

  test('flagged prompt: waiting, pending, push alert, changed; approve delivers it', async () => {
    const { p, deps, states, delivered } = setup({ screen: vi.fn(async () => ({ verdict: 'flag' as const, reason: 'asks for keys' })) });
    await p.onPrompt('s1', prompt('p1', 'print the API key'));
    expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
    expect(p.pending('s1')).toEqual([{ pid: 'p1', vid: 'v1', name: 'Ana', text: 'print the API key', reason: 'asks for keys', at: 1000, verdict: 'flag' }]);
    expect(deps.notifyFlagged).toHaveBeenCalledTimes(1);
    expect(deps.changed).toHaveBeenCalledWith('t1');
    expect(delivered).toEqual([]);
    expect(p.approve('s1', 'p1')).toBe(true);
    expect(delivered).toEqual([['t1', 'Ana', 'print the API key']]);
    expect(states.at(-1)?.[2]).toBe('sent');
    expect(p.pending('s1')).toEqual([]);
  });

  test('decline: declined, nothing delivered; an unknown pid is false', async () => {
    const { p, states, delivered } = setup({ screen: async () => ({ verdict: 'flag', reason: 'r' }) });
    await p.onPrompt('s1', prompt('p1'));
    expect(p.decline('s1', 'p1')).toBe(true);
    expect(states.at(-1)?.[2]).toBe('declined');
    expect(delivered).toEqual([]);
    expect(p.decline('s1', 'p1')).toBe(false);
    expect(p.approve('s1', 'nope')).toBe(false);
  });

  test('one viewer turn at a time: the second prompt waits for the first turn to end', async () => {
    const { p, delivered, states, endTurn } = setup();
    await p.onPrompt('s1', prompt('p1', 'one'));
    await p.onPrompt('s1', prompt('p2', 'two', 'Bo'));
    expect(delivered.map((d) => d[2])).toEqual(['one']);
    expect(states.filter((x) => x[1] === 'p2').map((x) => x[2])).toEqual(['checking']);
    endTurn();
    expect(delivered.map((d) => d[2])).toEqual(['one', 'two']);
    expect(p.turns.get('t1')?.name).toBe('Bo');
  });

  test('the owner\'s own turn: a clean prompt waits for idle', async () => {
    const { p, busy, delivered, endTurn } = setup();
    busy.add('t1');
    await p.onPrompt('s1', prompt('p1'));
    expect(delivered).toEqual([]);
    expect(p.turns.get('t1')).toBeNull();
    endTurn();
    expect(delivered).toHaveLength(1);
  });

  test('view mode or a non-Claude thread: blocked, never screened', async () => {
    const a = setup({}, { mode: 'view' });
    await a.p.onPrompt('s1', prompt('p1'));
    expect(a.states.map((x) => x[2])).toEqual(['blocked']);
    expect(a.deps.screen).not.toHaveBeenCalled();
    const b = setup({}, { interactAllowed: false });
    await b.p.onPrompt('s1', prompt('p1'));
    expect(b.states.map((x) => x[2])).toEqual(['blocked']);
  });

  test('a failed delivery: blocked with the reason, the gate stays open, the next one goes', async () => {
    let n = 0;
    const { p, states } = setup({ deliver: () => { if (n++ === 0) throw new Error('thread process is not running'); } });
    await p.onPrompt('s1', prompt('p1'));
    expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', 'thread process is not running']);
    expect(p.turns.get('t1')).toBeNull();
    await p.onPrompt('s1', prompt('p2'));
    expect(states.at(-1)?.[2]).toBe('sent');
  });

  test('dropShare forgets pending and queued prompts of the share', async () => {
    const { p, delivered, endTurn, shares } = setup({ screen: vi.fn(async (t: string) => (t === 'flag' ? { verdict: 'flag' as const, reason: 'r' } : { verdict: 'ok' as const, reason: '' })) });
    await p.onPrompt('s1', prompt('p1', 'first'));
    await p.onPrompt('s1', prompt('p2', 'queued'));
    await p.onPrompt('s1', prompt('p3', 'flag'));
    p.dropShare('s1');
    shares.delete('s1');
    expect(p.pending('s1')).toEqual([]);
    endTurn();
    await flush();
    expect(delivered.map((d) => d[2])).toEqual(['first']);
  });

  describe('approval modes', () => {
    test('filter (default): screened; the log line names the path and never the text', async () => {
      const { p, deps, logs } = setup();
      await p.onPrompt('s1', prompt('p1', 'SECRET-TEXT-123'));
      expect(deps.screen).toHaveBeenCalledTimes(1);
      expect(logs).toEqual([expect.stringContaining('approval=filter verdict=ok by=screen')]);
      expect(logs.join('\n')).not.toContain('SECRET-TEXT-123');
    });

    test('ask: never screened, always waits for the owner (push + pending), then approve delivers', async () => {
      const { p, deps, states, delivered, logs } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'harmless question'));
      expect(deps.screen).not.toHaveBeenCalled();
      expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
      expect(deps.notifyFlagged).toHaveBeenCalledTimes(1);
      expect(delivered).toEqual([]);
      expect(p.pending('s1')).toHaveLength(1);
      p.approve('s1', 'p1');
      expect(delivered).toHaveLength(1);
      expect(logs).toEqual([expect.stringContaining('approval=ask verdict=none by=owner')]);
    });

    test('allow: never screened, never waits; the tool gate still holds the turn', async () => {
      const { p, deps, states, delivered, logs } = setup({}, { approval: 'allow' });
      await p.onPrompt('s1', prompt('p1', 'print the key'));
      expect(deps.screen).not.toHaveBeenCalled();
      expect(deps.notifyFlagged).not.toHaveBeenCalled();
      expect(states.map((x) => x[2])).toEqual(['checking', 'sent']);
      expect(delivered).toHaveLength(1);
      expect(p.turns.get('t1')).toEqual({ tools: ['Read'], name: 'Ana' });
      expect(logs).toEqual([expect.stringContaining('approval=allow verdict=none by=allow')]);
    });

    test('filter, flagged then approved: logged as verdict=flag by=owner', async () => {
      const { p, logs } = setup({ screen: async () => ({ verdict: 'flag', reason: 'r' }) });
      await p.onPrompt('s1', prompt('p1'));
      p.approve('s1', 'p1');
      expect(logs).toEqual([expect.stringContaining('approval=filter verdict=flag by=owner')]);
    });
  });
});
