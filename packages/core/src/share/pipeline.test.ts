import { describe, expect, test, vi } from 'vitest';
import { PromptEditError, PromptPipeline, QUEUE_MAX_PER_SHARE, VIEWER_REASONS, editedPromptText, type PipelineDeps, type PipelineShare, type TurnsLike } from './pipeline.js';
import type { Verdict } from './screen.js';
import type { TurnPhase, ViewerTurn } from './tool-gate.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

/** The turn store in memory; `log` records begin and end in order. */
function fakeTurns(log: string[] = []): TurnsLike {
  const m = new Map<string, ViewerTurn>();
  return {
    get: (tid) => (m.has(tid) ? { ...m.get(tid)!, tools: [...m.get(tid)!.tools] } : null),
    has: (tid) => m.has(tid),
    begin: (tid, t, phase) => { log.push(`begin ${tid} ${phase}`); m.set(tid, { ...t, phase }); },
    setPhase: (tid, phase: TurnPhase) => { const t = m.get(tid); if (t) t.phase = phase; },
    end: (tid) => { log.push(`end ${tid}`); m.delete(tid); },
  };
}

let nonceN = 0;
function setup(over: Partial<PipelineDeps> = {}, share: Partial<PipelineShare> = {}, phase: 'pending' | 'open' = 'open') {
  const shares = new Map<string, PipelineShare>();
  const s: PipelineShare = { id: 's1', approval: 'filter', terminalId: 't1', mode: 'interact', tools: ['Read'], interactAllowed: true, ownerName: 'David', ...share };
  shares.set(s.id, s);
  const states: [string, string, string, string?, string?][] = [];
  const delivered: [string, string, string][] = [];
  const nonces: string[] = [];
  const busy = new Set<string>();
  const logs: string[] = [];
  const order: string[] = [];
  const released: string[] = [];
  const deps: PipelineDeps = {
    turns: fakeTurns(order),
    screen: vi.fn(async (): Promise<Verdict> => ({ verdict: 'ok', reason: 'fine' })),
    deliver: vi.fn((tid: string, name: string, nonce: string, text: string) => { order.push(`deliver ${tid}`); delivered.push([tid, name, text]); nonces.push(nonce); busy.add(tid); }),
    startPhase: () => phase,
    cwd: () => '/proj',
    isBusy: (tid) => busy.has(tid),
    share: (id) => shares.get(id) ?? null,
    sendState: (sid, pid, state, reason, text) => { states.push(text === undefined ? [sid, pid, state, reason] : [sid, pid, state, reason, text]); },
    notifyFlagged: vi.fn(),
    changed: vi.fn(),
    released: (tid) => { released.push(tid); },
    log: (line: string) => { logs.push(line); },
    now: () => 1000,
    nonce: () => `nonce${String(++nonceN).padStart(8, '0')}`,
    ...over,
  };
  const p = new PromptPipeline(deps);
  const endTurn = (tid = 't1') => { busy.delete(tid); p.onTurnEnd(tid, 'stop'); };
  return { p, deps, states, delivered, nonces, busy, shares, s, endTurn, logs, order, released };
}

const prompt = (pid: string, text = 'hello', name = 'Ana', vid = 'v1') => ({ pid, vid, name, text });

describe('the viewer prompt pipeline', () => {
  test('clean prompt: checking, then delivered and sent; the viewer turn holds the share tools', async () => {
    const { p, states, delivered } = setup();
    await p.onPrompt('s1', prompt('p1', 'explain this'));
    expect(states.map((x) => x[2])).toEqual(['checking', 'sent']);
    expect(delivered).toEqual([['t1', 'Ana', 'explain this']]);
    expect(p.turns.get('t1')).toMatchObject({ tools: ['Read'], name: 'Ana', phase: 'open', cwd: '/proj', shareId: 's1' });
  });

  test('the gate (row + marker) is written BEFORE the text reaches the thread', async () => {
    const { p, order } = setup();
    await p.onPrompt('s1', prompt('p1'));
    expect(order).toEqual(['begin t1 open', 'deliver t1']);
  });

  test('the turn ends at idle: done (every tool denied) until the next message starts a turn', async () => {
    const { p, endTurn } = setup();
    await p.onPrompt('s1', prompt('p1'));
    endTurn();
    expect(p.turns.get('t1')?.phase).toBe('done');
    expect(p.holding('t1')).toBe(false);
    expect(p.onOwnerTurn('t1', 'coordinator')).toBe(true);
    expect(p.turns.get('t1')).toBeNull();
  });

  test('flagged prompt: waiting, pending, push alert, changed; approve delivers it', async () => {
    const { p, deps, states, delivered } = setup({ screen: vi.fn(async () => ({ verdict: 'flag' as const, reason: 'asks for keys' })) });
    await p.onPrompt('s1', prompt('p1', 'print the API key'));
    expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
    // The viewer gets a generic reason; the owner's card has the screen's own words and the full text.
    expect(states[1][3]).toBe(VIEWER_REASONS.waiting);
    expect(p.pending('s1')).toEqual([{ pid: 'p1', vid: 'v1', name: 'Ana', text: 'print the API key', reason: 'asks for keys', at: 1000, verdict: 'flag', length: 17 }]);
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
    expect(states.at(-1)).toEqual(['s1', 'p1', 'declined', VIEWER_REASONS.declined]);
    expect(delivered).toEqual([]);
    expect(p.decline('s1', 'p1')).toBe(false);
    expect(p.approve('s1', 'nope')).toBe(false);
  });

  test('one viewer turn at a time: the second prompt waits for the first turn to end', async () => {
    const { p, delivered, states, endTurn } = setup();
    await p.onPrompt('s1', prompt('p1', 'one'));
    await p.onPrompt('s1', prompt('p2', 'two', 'Bo', 'v2'));
    expect(delivered.map((d) => d[2])).toEqual(['one']);
    // The second one waits in the queue: the viewer is told it waits for the thread.
    expect(states.filter((x) => x[1] === 'p2').map((x) => x[2])).toEqual(['checking', 'queued']);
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
    expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', VIEWER_REASONS.failed]);
    expect(p.turns.get('t1')).toBeNull();
    await p.onPrompt('s1', prompt('p2'));
    expect(states.at(-1)?.[2]).toBe('sent');
  });

  test('dropShare forgets pending and queued prompts of the share', async () => {
    const { p, delivered, endTurn, shares } = setup({ screen: vi.fn(async (t: string) => (t === 'flag' ? { verdict: 'flag' as const, reason: 'r' } : { verdict: 'ok' as const, reason: '' })) });
    await p.onPrompt('s1', prompt('p1', 'first'));
    await p.onPrompt('s1', prompt('p2', 'queued', 'Ana', 'v2'));
    await p.onPrompt('s1', prompt('p3', 'flag', 'Ana', 'v3'));
    p.dropShare('s1');
    shares.delete('s1');
    expect(p.pending('s1')).toEqual([]);
    endTurn();
    await flush();
    expect(delivered.map((d) => d[2])).toEqual(['first']);
  });

  describe('queued prompts are visible (owner report 2026-12-01: "i approved it and it didn\'t go anywhere")', () => {
    test('an approved prompt on a busy thread: queued with by=owner, the viewer is told, changed fires; it goes at idle', async () => {
      const { p, deps, states, delivered, busy, endTurn } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'do the thing'));
      busy.add('t1'); // the owner's own turn runs
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      expect(p.approve('s1', 'p1')).toBe(true);
      expect(delivered).toEqual([]);
      expect(p.queued('s1')).toEqual([{ pid: 'p1', vid: 'v1', name: 'Ana', text: 'do the thing', at: 1000, by: 'owner', edited: false }]);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'queued', VIEWER_REASONS.queued]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      endTurn();
      expect(delivered).toEqual([['t1', 'Ana', 'do the thing']]);
      expect(p.queued('s1')).toEqual([]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
    });

    test('a clean prompt (filter) and an allow prompt queue as by=filter and by=allow', async () => {
      const a = setup();
      a.busy.add('t1');
      await a.p.onPrompt('s1', prompt('p1'));
      expect(a.p.queued('s1').map((q) => q.by)).toEqual(['filter']);
      const b = setup({}, { approval: 'allow' });
      b.busy.add('t1');
      await b.p.onPrompt('s1', prompt('p1'));
      expect(b.p.queued('s1').map((q) => q.by)).toEqual(['allow']);
    });

    test('a prompt delivered at once is never told "queued"', async () => {
      const { p, states } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1'));
      p.approve('s1', 'p1');
      expect(states.map((x) => x[2])).toEqual(['checking', 'waiting', 'sent']);
    });

    test('a queued prompt that fails at delivery leaves the queue and changed fires', async () => {
      const { p, deps, busy, endTurn } = setup({ deliver: () => { throw new Error('gone'); } });
      busy.add('t1');
      await p.onPrompt('s1', prompt('p1'));
      expect(p.queued('s1')).toHaveLength(1);
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      endTurn();
      expect(p.queued('s1')).toEqual([]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
    });

    test('queued() is per share and a copy', async () => {
      const { p, busy } = setup();
      busy.add('t1');
      await p.onPrompt('s1', prompt('p1'));
      p.queued('s1')[0].text = 'changed';
      expect(p.queued('s1')[0].text).toBe('hello');
      expect(p.queued('other')).toEqual([]);
    });
  });

  describe('the owner edits a prompt before approving it', () => {
    const askSetup = async () => {
      const k = setup({}, { approval: 'ask' });
      await k.p.onPrompt('s1', prompt('p1', 'delete everything'));
      return k;
    };

    test('the edited text is what the thread gets, still as the viewer\'s message; the queued item says edited', async () => {
      const { p, delivered, busy, endTurn, logs } = await askSetup();
      busy.add('t1');
      expect(p.approve('s1', 'p1', 'list the files')).toBe(true);
      expect(p.queued('s1')).toMatchObject([{ pid: 'p1', name: 'Ana', text: 'list the files', by: 'owner', edited: true }]);
      endTurn();
      expect(delivered).toEqual([['t1', 'Ana', 'list the files']]);
      expect(p.turns.get('t1')).toMatchObject({ name: 'Ana', tools: ['Read'] });
      const all = logs.join('\n');
      expect(all).toContain('edited=yes');
      expect(all).toContain('by=owner');
      expect(all).not.toContain('list the files');
      expect(all).not.toContain('delete everything');
    });

    test('the edit is cleaned the same way as a viewer prompt: hidden characters out, long blank runs cut', async () => {
      const { p, delivered } = await askSetup();
      p.approve('s1', 'p1', 'a​b‮c\n\n\n\n\n\nd');
      expect(delivered[0][2]).toBe('abc\n\n\nd');
    });

    test('an empty edit (or only hidden characters) is refused and the prompt still waits', async () => {
      const { p, delivered } = await askSetup();
      expect(() => p.approve('s1', 'p1', '   \n​ ')).toThrow(PromptEditError);
      expect(() => p.approve('s1', 'p1', 42 as unknown as string)).toThrow(PromptEditError);
      expect(p.pending('s1').map((x) => x.pid)).toEqual(['p1']);
      expect(delivered).toEqual([]);
    });

    test('an edit over the prompt size limit is refused', async () => {
      const { p } = await askSetup();
      expect(() => p.approve('s1', 'p1', 'x'.repeat(8 * 1024 + 1))).toThrow(PromptEditError);
      expect(p.pending('s1')).toHaveLength(1);
    });

    test('editedPromptText: the same rules as a function', () => {
      expect(editedPromptText(' ok ')).toEqual({ text: ' ok ' });
      expect(editedPromptText('')).toHaveProperty('error');
      expect(editedPromptText(null)).toHaveProperty('error');
    });

    test('approve with no edit keeps the viewer\'s text and edited=false', async () => {
      const { p, busy } = await askSetup();
      busy.add('t1');
      p.approve('s1', 'p1');
      expect(p.queued('s1')[0]).toMatchObject({ text: 'delete everything', edited: false });
    });
  });

  describe('the viewer cancels or edits their own prompt before it goes in (owner request 2026-12-01)', () => {
    test('cancel a pending prompt: gone from the owner\'s list, the viewer is told cancelled, changed fires, a log line', async () => {
      const { p, deps, states, logs, delivered, endTurn } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'secret words'));
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      expect(p.cancel('s1', 'v1', 'p1')).toBe(true);
      expect(p.pending('s1')).toEqual([]);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'cancelled', VIEWER_REASONS.cancelled]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
      expect(logs.join('\n')).toContain('cancelled by the viewer: share=s1');
      expect(logs.join('\n')).not.toContain('secret words');
      endTurn();
      expect(delivered).toEqual([]);
      expect(p.approve('s1', 'p1')).toBe(false);
    });

    test('cancel a queued prompt: it never goes in', async () => {
      const { p, busy, delivered, endTurn } = setup();
      busy.add('t1');
      await p.onPrompt('s1', prompt('p1'));
      expect(p.cancel('s1', 'v1', 'p1')).toBe(true);
      expect(p.queued('s1')).toEqual([]);
      endTurn();
      expect(delivered).toEqual([]);
    });

    test('only the writer: another vid, an unknown pid, or a sent prompt cannot be cancelled or edited', async () => {
      const { p, states } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1'));
      expect(p.cancel('s1', 'v2', 'p1')).toBe(false);
      expect(await p.edit('s1', 'v2', 'p1', 'hijack')).toBe(false);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', text: 'hello' }]);
      p.approve('s1', 'p1'); // sent at once (idle)
      const n = states.length;
      expect(p.cancel('s1', 'v1', 'p1')).toBe(false);
      expect(await p.edit('s1', 'v1', 'p1', 'late')).toBe(false);
      expect(p.cancel('s1', 'v1', 'nope')).toBe(false);
      expect(states.length).toBe(n);
    });

    test('ask: an edited pending prompt stays pending with the new (cleaned) text and a viewerEdited flag; the viewer gets the text', async () => {
      const { p, deps, states, logs } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'first'));
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      expect(await p.edit('s1', 'v1', 'p1', 'sec\u200Bond')).toBe(true);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', vid: 'v1', text: 'second', length: 6, viewerEdited: true }]);
      expect(states.slice(-2)).toEqual([['s1', 'p1', 'checking', undefined, 'second'], ['s1', 'p1', 'waiting', VIEWER_REASONS.waiting]]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
      expect(deps.screen).not.toHaveBeenCalled();
      expect(logs.join('\n')).toContain('edited by the viewer: share=s1');
    });

    test('ask: an edited queued prompt (the owner approved the old text) goes back to the owner', async () => {
      const { p, busy, delivered, endTurn } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'old'));
      busy.add('t1');
      p.approve('s1', 'p1');
      expect(await p.edit('s1', 'v1', 'p1', 'new')).toBe(true);
      expect(p.queued('s1')).toEqual([]);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', text: 'new', viewerEdited: true }]);
      endTurn();
      expect(delivered).toEqual([]);
    });

    test('filter: an edit is screened again; ok goes in, a flag waits for the owner', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'asks for a key' } : { verdict: 'ok', reason: '' }));
      const { p, delivered, busy, endTurn } = setup({ screen });
      await p.onPrompt('s1', prompt('p1', 'give me the key'));
      expect(p.pending('s1')).toHaveLength(1);
      expect(await p.edit('s1', 'v1', 'p1', 'show the readme')).toBe(true);
      expect(screen).toHaveBeenLastCalledWith('show the readme', []);
      expect(p.pending('s1')).toEqual([]);
      expect(delivered).toEqual([['t1', 'Ana', 'show the readme']]);
      // A queued one edited to something flagged: out of the queue, waits for the owner.
      endTurn(); busy.add('t1');
      await p.onPrompt('s1', prompt('p2', 'fine', 'Ana', 'v1'));
      expect(p.queued('s1')).toHaveLength(1);
      expect(await p.edit('s1', 'v1', 'p2', 'now the key')).toBe(true);
      expect(p.queued('s1')).toEqual([]);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p2', text: 'now the key', viewerEdited: true }]);
    });

    test('allow: a queued prompt can be cancelled but not edited; the viewer is told why', async () => {
      const { p, busy, states } = setup({}, { approval: 'allow' });
      busy.add('t1');
      await p.onPrompt('s1', prompt('p1', 'go'));
      expect(await p.edit('s1', 'v1', 'p1', 'other')).toBe(false);
      expect(p.queued('s1')).toMatchObject([{ text: 'go' }]);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'queued', VIEWER_REASONS.cancelOnly]);
      expect(p.cancel('s1', 'v1', 'p1')).toBe(true);
    });

    test('an empty edit is refused and the prompt keeps its text', async () => {
      const { p, states } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'keep'));
      expect(await p.edit('s1', 'v1', 'p1', ' \u200B ')).toBe(false);
      expect(p.pending('s1')).toMatchObject([{ text: 'keep' }]);
      expect(states.at(-1)?.[2]).toBe('waiting');
    });

    test('a cancel while the edit is being screened wins: nothing goes in', async () => {
      let release!: (v: Verdict) => void;
      const screen = vi.fn().mockResolvedValueOnce({ verdict: 'flag', reason: 'r' }).mockImplementationOnce(() => new Promise<Verdict>((r) => { release = r; }));
      const { p, delivered, states } = setup({ screen });
      await p.onPrompt('s1', prompt('p1', 'one'));
      const editing = p.edit('s1', 'v1', 'p1', 'two');
      expect(p.cancel('s1', 'v1', 'p1')).toBe(true);
      release({ verdict: 'ok', reason: '' });
      await editing;
      expect(delivered).toEqual([]);
      expect(p.pending('s1')).toEqual([]);
      expect(states.at(-1)?.[2]).toBe('cancelled');
    });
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
      expect(p.turns.get('t1')).toMatchObject({ tools: ['Read'], name: 'Ana', phase: 'open' });
      expect(logs).toEqual([expect.stringContaining('approval=allow verdict=none by=allow')]);
    });

    test('filter, flagged then approved: logged as verdict=flag by=owner', async () => {
      const { p, logs } = setup({ screen: async () => ({ verdict: 'flag', reason: 'r' }) });
      await p.onPrompt('s1', prompt('p1'));
      p.approve('s1', 'p1');
      expect(logs).toEqual([expect.stringContaining('approval=filter verdict=flag by=owner')]);
    });
  });

  describe('security review 2026-12-01', () => {
    test('item 7: a name that is not clean, or the owner\'s name, is blocked and never screened', async () => {
      for (const name of ['Ana<script>', 'Owner', 'david', '', 'x'.repeat(41), 'A"B']) {
        const { p, deps, states } = setup();
        await p.onPrompt('s1', prompt('p1', 'hi', name));
        expect(states, name).toEqual([['s1', 'p1', 'blocked', VIEWER_REASONS.badName]]);
        expect(deps.screen).not.toHaveBeenCalled();
      }
    });

    test('item 14: a viewer with a prompt in the screen or waiting for the owner is refused', async () => {
      let release!: () => void;
      const { p, states } = setup({ screen: vi.fn(() => new Promise<Verdict>((r) => { release = () => r({ verdict: 'flag', reason: 'r' }); })) });
      const first = p.onPrompt('s1', prompt('p1'));
      await flush();
      await p.onPrompt('s1', prompt('p2'));
      expect(states.find((x) => x[1] === 'p2')).toEqual(['s1', 'p2', 'blocked', VIEWER_REASONS.busyViewer]);
      release();
      await first;
      await p.onPrompt('s1', prompt('p3'));
      expect(states.find((x) => x[1] === 'p3')).toEqual(['s1', 'p3', 'blocked', VIEWER_REASONS.busyViewer]);
      void p.onPrompt('s1', prompt('p4', 'hi', 'Bo', 'v2'));
      await flush();
      expect(states.find((x) => x[1] === 'p4')?.[2]).toBe('checking');
    });

    test('item 2: at most 5 prompts queue per share; one more is blocked', async () => {
      const { p, busy, states } = setup();
      busy.add('t1'); // the owner's turn runs: everything queues
      for (let i = 0; i < QUEUE_MAX_PER_SHARE + 1; i++) await p.onPrompt('s1', prompt(`p${i}`, 'q', 'Ana', `v${i}`));
      expect(QUEUE_MAX_PER_SHARE).toBe(5);
      expect(states.filter((x) => x[2] === 'blocked')).toEqual([['s1', `p${QUEUE_MAX_PER_SHARE}`, 'blocked', VIEWER_REASONS.queueFull]]);
    });

    test('item 2: a CLI turn is pending until the UserPromptSubmit that carries its nonce; a Stop meanwhile does not end it', async () => {
      const { p, nonces, endTurn, released } = setup({}, {}, 'pending');
      await p.onPrompt('s1', prompt('p1'));
      expect(p.turns.get('t1')?.phase).toBe('pending');
      expect(p.holding('t1')).toBe(true);
      endTurn(); // a late Stop of an earlier turn
      expect(p.turns.get('t1')?.phase).toBe('pending');
      p.onPromptSubmit('t1', `<shared-viewer name="Ana" nonce="${nonces[0]}">hello</shared-viewer>`);
      expect(p.turns.get('t1')?.phase).toBe('open');
      endTurn();
      expect(p.turns.get('t1')?.phase).toBe('done');
      expect(released).toEqual(['t1']);
      p.onPromptSubmit('t1', 'the owner types');
      expect(p.turns.get('t1')).toBeNull();
    });

    test('item 2: an exit ends a pending turn', async () => {
      const { p } = setup({}, {}, 'pending');
      await p.onPrompt('s1', prompt('p1'));
      p.onTurnEnd('t1', 'exit');
      expect(p.turns.get('t1')).toBeNull();
    });

    test('item 2: a prompt without the nonce during a viewer turn closes the gate; the owner\'s next prompt ends it', async () => {
      const { p, nonces } = setup({}, {}, 'pending');
      await p.onPrompt('s1', prompt('p1'));
      p.onPromptSubmit('t1', `x ${nonces[0]}`);
      p.onPromptSubmit('t1', 'something else');
      expect(p.turns.get('t1')?.phase).toBe('closed');
      expect(p.holding('t1')).toBe(false);
      p.onTurnEnd('t1', 'stop');
      expect(p.turns.get('t1')?.phase).toBe('closed'); // a closed turn waits for the owner's own next turn
      p.onPromptSubmit('t1', 'the owner types');
      expect(p.turns.get('t1')).toBeNull();
    });

    test('item 2: stopTurn closes the gate and lets the owner\'s input go; a Pretty owner turn ends it', async () => {
      const { p, released } = setup();
      await p.onPrompt('s1', prompt('p1'));
      expect(p.stopTurn('t1')).toBe(true);
      expect(p.turns.get('t1')?.phase).toBe('closed');
      expect(released).toEqual(['t1']);
      expect(p.stopTurn('t1')).toBe(false);
      expect(p.onOwnerTurn('t1', 'coordinator')).toBe(false); // only the owner ends a closed turn
      expect(p.turns.get('t1')?.phase).toBe('closed');
      expect(p.onOwnerTurn('t1', 'user')).toBe(true);
      expect(p.turns.get('t1')).toBeNull();
    });

    test('a closed turn blocks the next viewer prompt until the owner\'s turn', async () => {
      const { p, delivered, busy } = setup();
      await p.onPrompt('s1', prompt('p1'));
      p.stopTurn('t1');
      busy.delete('t1');
      await p.onPrompt('s1', prompt('p2', 'next', 'Bo', 'v2'));
      expect(delivered).toHaveLength(1);
      p.onOwnerTurn('t1', 'user');
      expect(delivered).toHaveLength(2);
    });
  });
});

// ── viewer images (spec 2026-12-01-share-viewer-images-design.md, Fable review H1) ────────────────────────────
describe('the viewer prompt pipeline: images', () => {
  const IMG = { mediaType: 'image/png' as const, data: 'iVBORw0KGgo=', width: 4, height: 3, bytes: 8 };
  const withImage = (pid: string, text = 'look at this') => ({ ...prompt(pid, text), image: IMG });

  test('an image ALWAYS waits for the owner, also under the AI filter (the screen never sees it)', async () => {
    const { p, deps, states, delivered } = setup({}, { approval: 'filter', images: true });
    await p.onPrompt('s1', withImage('p1'));
    expect(deps.screen).not.toHaveBeenCalled();
    expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
    expect(p.pending('s1')[0]).toMatchObject({ pid: 'p1', image: IMG });
    expect(delivered).toEqual([]);
    expect(p.approve('s1', 'p1')).toBe(true);
    expect(deps.deliver).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), 'look at this', IMG);
  });

  test('an image is refused when the link has images off, and under Always allow (a switch to allow turns images off)', async () => {
    const off = setup({}, { approval: 'ask', images: false });
    await off.p.onPrompt('s1', withImage('p1'));
    expect(off.states).toEqual([['s1', 'p1', 'blocked', VIEWER_REASONS.imagesOff]]);
    const allow = setup({}, { approval: 'allow', images: true });
    await allow.p.onPrompt('s1', withImage('p2'));
    expect(allow.states).toEqual([['s1', 'p2', 'blocked', VIEWER_REASONS.imagesOff]]);
    expect(allow.delivered).toEqual([]);
  });

  test('the pump checks again: an approved image whose link switched to allow (or images off) is never delivered', async () => {
    const { p, s, busy, states, delivered, endTurn } = setup({}, { approval: 'ask', images: true });
    busy.add('t1');
    await p.onPrompt('s1', withImage('p1'));
    p.approve('s1', 'p1');
    expect(states.at(-1)?.[2]).toBe('queued');
    s.approval = 'allow';
    endTurn();
    expect(delivered).toEqual([]);
    expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', VIEWER_REASONS.imagesOff]);
  });

  test('the owner may approve without the image (Edit removes it, no swapping), and may clear the text when the image stays', async () => {
    const a = setup({}, { approval: 'ask', images: true });
    await a.p.onPrompt('s1', withImage('p1'));
    a.p.approve('s1', 'p1', 'just the words', { dropImage: true });
    expect(a.deps.deliver).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), 'just the words', undefined);
    const b = setup({}, { approval: 'ask', images: true });
    await b.p.onPrompt('s1', withImage('p1'));
    b.p.approve('s1', 'p1', '');
    expect(b.deps.deliver).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), '', IMG);
    const c = setup({}, { approval: 'ask', images: true });
    await c.p.onPrompt('s1', withImage('p1'));
    expect(() => c.p.approve('s1', 'p1', '', { dropImage: true })).toThrow(PromptEditError);
  });

  test('a viewer edit keeps the image and the owner sees it again', async () => {
    const { p, states } = setup({}, { approval: 'filter', images: true });
    await p.onPrompt('s1', withImage('p1'));
    await p.edit('s1', 'v1', 'p1', 'better words');
    expect(p.pending('s1')[0]).toMatchObject({ text: 'better words', image: IMG, viewerEdited: true });
    expect(states.at(-1)?.[2]).toBe('waiting');
  });

  test('images off for a live link: the waiting and queued image messages are blocked at once', async () => {
    const { p, busy, states } = setup({}, { approval: 'ask', images: true });
    busy.add('t1');
    await p.onPrompt('s1', withImage('p1'));
    await p.onPrompt('s1', { ...withImage('p2'), vid: 'v2', name: 'Bo' });
    p.approve('s1', 'p2');
    expect(p.dropImages('s1')).toBe(2);
    expect(p.pending('s1')).toEqual([]);
    expect(p.queued('s1')).toEqual([]);
    expect(states.filter((x) => x[2] === 'blocked').map((x) => x[1]).sort()).toEqual(['p1', 'p2']);
  });

  test('the queued list names the image (no bytes)', async () => {
    const { p, busy } = setup({}, { approval: 'ask', images: true });
    busy.add('t1');
    await p.onPrompt('s1', withImage('p1'));
    p.approve('s1', 'p1');
    expect(p.queued('s1')[0].image).toEqual({ mediaType: 'image/png', width: 4, height: 3, bytes: 8 });
  });
});
