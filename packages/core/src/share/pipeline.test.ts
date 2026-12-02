import { describe, expect, test, vi } from 'vitest';
import { PromptEditError, PromptPipeline, PromptStaleError, QUEUE_MAX_PER_SHARE, VIEWER_REASONS, editedPromptText, type PipelineDeps, type PipelineShare, type TurnsLike } from './pipeline.js';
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
  /** Owner-approved prompts: delivered at once, with no viewer turn and no gate. */
  const approved: [string, string, string][] = [];
  const nonces: string[] = [];
  const busy = new Set<string>();
  const logs: string[] = [];
  const order: string[] = [];
  const released: string[] = [];
  const deps: PipelineDeps = {
    turns: fakeTurns(order),
    screen: vi.fn(async (): Promise<Verdict> => ({ verdict: 'ok', reason: 'fine' })),
    deliver: vi.fn((tid: string, name: string, nonce: string, text: string) => { order.push(`deliver ${tid}`); delivered.push([tid, name, text]); nonces.push(nonce); busy.add(tid); }),
    deliverApproved: vi.fn((tid: string, name: string, nonce: string, text: string) => { order.push(`approved ${tid}`); approved.push([tid, name, text]); nonces.push(nonce); busy.add(tid); }),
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
  return { p, deps, states, delivered, approved, nonces, busy, shares, s, endTurn, logs, order, released };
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
    const { p, deps, states, delivered, approved } = setup({ screen: vi.fn(async () => ({ verdict: 'flag' as const, reason: 'asks for keys' })) });
    await p.onPrompt('s1', prompt('p1', 'print the API key'));
    expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
    // The viewer gets a generic reason; the owner's card has the screen's own words and the full text.
    expect(states[1][3]).toBe(VIEWER_REASONS.waiting);
    expect(p.pending('s1')).toEqual([{ pid: 'p1', vid: 'v1', name: 'Ana', text: 'print the API key', reason: 'asks for keys', at: 1000, verdict: 'flag', length: 17, rev: 1 }]);
    expect(deps.notifyFlagged).toHaveBeenCalledTimes(1);
    expect(deps.changed).toHaveBeenCalledWith('t1');
    expect(delivered).toEqual([]);
    expect(p.approve('s1', 'p1', 1)).toBe(true);
    // The owner's approval: it goes in like the owner's own message (no gated viewer turn).
    expect(approved).toEqual([['t1', 'Ana', 'print the API key']]);
    expect(delivered).toEqual([]);
    expect(p.turns.get('t1')).toBeNull();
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
    expect(p.approve('s1', 'nope', 1)).toBe(false);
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

  describe('the owner\'s approval goes in at once (owner 2026-12-01: "if i approve someones message it should go in just like mine do")', () => {
    test('an approved prompt on a busy thread (the owner\'s turn runs) goes in at once: no queue, no viewer turn, sent', async () => {
      const { p, deps, states, delivered, approved, busy, logs } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'do the thing'));
      busy.add('t1'); // the owner's own turn runs
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      expect(p.approve('s1', 'p1', 1)).toBe(true);
      expect(approved).toEqual([['t1', 'Ana', 'do the thing']]);
      expect(delivered).toEqual([]);
      expect(p.queued('s1')).toEqual([]);
      expect(p.turns.get('t1')).toBeNull(); // no gate: the thread's own tools
      expect(states.map((x) => x[2])).toEqual(['checking', 'waiting', 'sent']);
      expect(deps.changed).toHaveBeenCalledWith('t1');
      const all = logs.join('\n');
      expect(all).toContain('by=owner');
      expect(all).toContain('gate=none');
      expect(all).not.toContain('do the thing');
    });

    test('an approved prompt on an idle thread goes in the same way: no viewer turn', async () => {
      const { p, approved, delivered, order } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'hi'));
      p.approve('s1', 'p1', 1);
      expect(approved).toEqual([['t1', 'Ana', 'hi']]);
      expect(delivered).toEqual([]);
      expect(order).toEqual(['approved t1']);
    });

    test('each approved message gets its own fresh nonce for the guest tag', async () => {
      const { p, nonces, busy } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'a'));
      await p.onPrompt('s1', prompt('p2', 'b', 'Bo', 'v2'));
      busy.add('t1');
      p.approve('s1', 'p1', 1);
      p.approve('s1', 'p2', 1);
      expect(nonces).toHaveLength(2);
      expect(nonces[0]).not.toBe(nonces[1]);
    });

    test('a gated viewer turn runs: the approved prompt waits, ahead of the queue, and goes in at once when that turn ends', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      const { p, deps, states, delivered, approved, endTurn } = setup({ screen });
      await p.onPrompt('s1', prompt('p1', 'one')); // screened: runs in a gated turn
      expect(p.turns.get('t1')?.phase).toBe('open');
      await p.onPrompt('s1', prompt('p2', 'two', 'Bo', 'v2')); // screened: queued behind it
      await p.onPrompt('s1', prompt('p3', 'the key', 'Cy', 'v3')); // flagged: waits for the owner
      (deps.changed as ReturnType<typeof vi.fn>).mockClear();
      expect(p.approve('s1', 'p3', 1)).toBe(true);
      // Never into the gated turn: it would get the share's tools and break the gate's accounting.
      expect(approved).toEqual([]);
      expect(p.queued('s1').map((q) => [q.pid, q.by])).toEqual([['p3', 'owner'], ['p2', 'filter']]);
      expect(states.at(-1)).toEqual(['s1', 'p3', 'queued', VIEWER_REASONS.afterViewerTurn]);
      expect(deps.changed).toHaveBeenCalledWith('t1');
      endTurn(); // the gated turn ends: the approved one goes, with no gate, before the screened one
      expect(approved).toEqual([['t1', 'Cy', 'the key']]);
      expect(delivered.map((d) => d[2])).toEqual(['one']);
      expect(p.turns.get('t1')).toBeNull(); // the done turn ended before the send (Pretty: as the owner's own message)
      expect(states.filter((x) => x[1] === 'p3').at(-1)?.[2]).toBe('sent');
      endTurn(); // the approved message's turn ends: the screened one goes in its gated turn
      expect(delivered.map((d) => d[2])).toEqual(['one', 'two']);
      expect(p.turns.get('t1')).toMatchObject({ name: 'Bo', phase: 'open' });
    });

    test('two approvals during a gated turn keep their order, both ahead of a screened one', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      const { p, approved, endTurn } = setup({ screen });
      await p.onPrompt('s1', prompt('p1', 'one'));
      await p.onPrompt('s1', prompt('p2', 'two', 'Bo', 'v2'));
      await p.onPrompt('s1', prompt('p3', 'key a', 'Cy', 'v3'));
      await p.onPrompt('s1', prompt('p4', 'key b', 'Di', 'v4'));
      p.approve('s1', 'p3', 1);
      p.approve('s1', 'p4', 1);
      expect(p.queued('s1').map((q) => q.pid)).toEqual(['p3', 'p4', 'p2']);
      endTurn();
      // An approved message is the owner's: the second goes in too, as the owner's own messages do.
      expect(approved.map((a) => a[2])).toEqual(['key a', 'key b']);
      expect(p.queued('s1').map((q) => q.pid)).toEqual(['p2']);
    });

    test('CLI: a pending gated turn holds the approved prompt too; after it, a gated prompt never goes in the same pump', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      // A CLI thread is busy only at its UserPromptSubmit hook, so the fake leaves it idle after the send.
      const k = setup({ screen }, {}, 'pending');
      k.deps.deliverApproved = vi.fn((tid: string, name: string, _n: string, text: string) => { k.approved.push([tid, name, text]); });
      const p = new PromptPipeline(k.deps);
      await p.onPrompt('s1', prompt('p1', 'one'));
      expect(p.holding('t1')).toBe(true);
      await p.onPrompt('s1', prompt('p2', 'two', 'Bo', 'v2'));
      await p.onPrompt('s1', prompt('p3', 'the key', 'Cy', 'v3'));
      p.approve('s1', 'p3', 1);
      expect(k.approved).toEqual([]);
      p.onPromptSubmit('t1', `<shared-viewer name="Ana" nonce="${k.nonces.at(-1)}">one</shared-viewer>`);
      k.busy.delete('t1');
      p.onTurnEnd('t1', 'stop');
      expect(k.approved.map((a) => a[2])).toEqual(['the key']);
      expect(k.delivered.map((d) => d[2])).toEqual(['one']); // 'two' waits for the approved message's own turn
      // CLI: the done turn stays until the approved message's own UserPromptSubmit ends it (as the owner's typing does).
      expect(p.turns.get('t1')?.phase).toBe('done');
    });

    test('Pretty: a closed turn (the owner stopped a viewer) ends at the approved message, as at the owner\'s own', async () => {
      const { p, approved } = setup({ screen: vi.fn(async (t: string) => (t.includes('key') ? { verdict: 'flag' as const, reason: 'r' } : { verdict: 'ok' as const, reason: '' })) });
      await p.onPrompt('s1', prompt('p1', 'one'));
      await p.onPrompt('s1', prompt('p2', 'the key', 'Bo', 'v2'));
      p.stopTurn('t1');
      expect(p.turns.get('t1')?.phase).toBe('closed');
      p.approve('s1', 'p2', 1);
      expect(approved.map((a) => a[2])).toEqual(['the key']);
      expect(p.turns.get('t1')).toBeNull();
    });

    test('CLI: a closed turn stays closed until the approved message\'s own prompt submit ends it', async () => {
      const k = setup({ screen: vi.fn(async (t: string) => (t.includes('key') ? { verdict: 'flag' as const, reason: 'r' } : { verdict: 'ok' as const, reason: '' })) }, {}, 'pending');
      await k.p.onPrompt('s1', prompt('p1', 'one'));
      await k.p.onPrompt('s1', prompt('p2', 'the key', 'Bo', 'v2'));
      k.p.stopTurn('t1');
      k.p.approve('s1', 'p2', 1);
      expect(k.approved.map((a) => a[2])).toEqual(['the key']);
      expect(k.p.turns.get('t1')?.phase).toBe('closed');
      k.p.onPromptSubmit('t1', `<shared-viewer name="Bo" nonce="${k.nonces.at(-1)}">the key</shared-viewer>`);
      expect(k.p.turns.get('t1')).toBeNull();
    });

    test('a failed approved delivery: blocked with the reason, nothing queued', async () => {
      const { p, deps, states } = setup({}, { approval: 'ask' });
      deps.deliverApproved = () => { throw new Error('thread process is not running'); };
      await p.onPrompt('s1', prompt('p1'));
      expect(p.approve('s1', 'p1', 1)).toBe(true);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', VIEWER_REASONS.failed]);
      expect(p.queued('s1')).toEqual([]);
    });

    test('a thread that lost its gate (or a view share) refuses the approved prompt', async () => {
      const { p, s, states, approved } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1'));
      s.interactAllowed = false;
      expect(p.approve('s1', 'p1', 1)).toBe(true);
      expect(approved).toEqual([]);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', VIEWER_REASONS.failed]);
    });
  });

  describe('queued prompts are visible (owner report 2026-12-01: "i approved it and it didn\'t go anywhere")', () => {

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
      p.approve('s1', 'p1', 1);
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

    test('the edited text is what the thread gets, still as the viewer\'s message, at once; the log says edited', async () => {
      const { p, approved, delivered, busy, logs } = await askSetup();
      busy.add('t1');
      expect(p.approve('s1', 'p1', 1, 'list the files')).toBe(true);
      expect(approved).toEqual([['t1', 'Ana', 'list the files']]);
      expect(delivered).toEqual([]);
      expect(p.queued('s1')).toEqual([]);
      const all = logs.join('\n');
      expect(all).toContain('edited=yes');
      expect(all).toContain('by=owner');
      expect(all).not.toContain('list the files');
      expect(all).not.toContain('delete everything');
    });

    test('during a gated viewer turn the queued item says edited', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('delete') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      const { p } = setup({ screen });
      await p.onPrompt('s1', prompt('p0', 'one', 'Bo', 'v0'));
      await p.onPrompt('s1', prompt('p1', 'delete everything'));
      p.approve('s1', 'p1', 1, 'list the files');
      expect(p.queued('s1')).toMatchObject([{ pid: 'p1', name: 'Ana', text: 'list the files', by: 'owner', edited: true }]);
    });

    test('the edit is cleaned the same way as a viewer prompt: hidden characters out, long blank runs cut', async () => {
      const { p, approved } = await askSetup();
      p.approve('s1', 'p1', 1, 'a​b‮c\n\n\n\n\n\nd');
      expect(approved[0][2]).toBe('abc\n\n\nd');
    });

    test('an empty edit (or only hidden characters) is refused and the prompt still waits', async () => {
      const { p, delivered, approved } = await askSetup();
      expect(() => p.approve('s1', 'p1', 1, '   \n​ ')).toThrow(PromptEditError);
      expect(() => p.approve('s1', 'p1', 1, 42 as unknown as string)).toThrow(PromptEditError);
      expect(p.pending('s1').map((x) => x.pid)).toEqual(['p1']);
      expect(delivered).toEqual([]);
      expect(approved).toEqual([]);
    });

    test('an edit over the prompt size limit is refused', async () => {
      const { p } = await askSetup();
      expect(() => p.approve('s1', 'p1', 1, 'x'.repeat(8 * 1024 + 1))).toThrow(PromptEditError);
      expect(p.pending('s1')).toHaveLength(1);
    });

    test('editedPromptText: the same rules as a function', () => {
      expect(editedPromptText(' ok ')).toEqual({ text: ' ok ' });
      expect(editedPromptText('')).toHaveProperty('error');
      expect(editedPromptText(null)).toHaveProperty('error');
    });

    test('approve with no edit keeps the viewer\'s text and edited=false', async () => {
      const { p, approved, logs } = await askSetup();
      p.approve('s1', 'p1', 1);
      expect(approved[0][2]).toBe('delete everything');
      expect(logs.join('\n')).not.toContain('edited=yes');
    });
  });

  describe('Fable L3: a second prompt with a pid the pipeline already holds is refused', () => {
    test('waiting: the copy is dropped (no state, no screen); the first keeps its text', async () => {
      const { p, deps, states, logs } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'first'));
      const n = states.length;
      await p.onPrompt('s1', prompt('p1', 'swapped', 'Bo', 'v2'));
      expect(states.length).toBe(n);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', vid: 'v1', text: 'first' }]);
      expect(deps.notifyFlagged).toHaveBeenCalledTimes(1);
      expect(logs.join('\n')).toContain('duplicate pid refused: share=s1');
      expect(logs.join('\n')).not.toContain('swapped');
    });

    test('queued, and in the screen: refused too', async () => {
      const q = setup();
      q.busy.add('t1');
      await q.p.onPrompt('s1', prompt('p1', 'first'));
      await q.p.onPrompt('s1', prompt('p1', 'again', 'Bo', 'v2'));
      expect(q.p.queued('s1').map((x) => x.text)).toEqual(['first']);
      let release!: (v: Verdict) => void;
      const c = setup({ screen: vi.fn(() => new Promise<Verdict>((r) => { release = r; })) });
      const first = c.p.onPrompt('s1', prompt('p1', 'first'));
      await flush();
      await c.p.onPrompt('s1', prompt('p1', 'again', 'Bo', 'v2'));
      expect(c.deps.screen).toHaveBeenCalledTimes(1);
      release({ verdict: 'flag', reason: 'r' });
      await first;
      expect(c.p.pending('s1').map((x) => x.text)).toEqual(['first']);
    });

    test('the same pid in another share is not the same prompt', async () => {
      const { p, shares, s } = setup({}, { approval: 'ask' });
      shares.set('s2', { ...s, id: 's2' });
      await p.onPrompt('s1', prompt('p1', 'a'));
      await p.onPrompt('s2', prompt('p1', 'b'));
      expect(p.pending('s2')).toHaveLength(1);
    });
  });

  describe('Fable M1: a CLI dialog (permission or plan) never gets an approved message as its answer', () => {
    test('while the dialog is open the approved prompt waits ("after the question"); it goes when the dialog closes', async () => {
      const dialogs = new Set<string>(['t1']);
      const { p, approved, states, busy } = setup({ dialogOpen: (tid) => dialogs.has(tid) }, { approval: 'ask' }, 'pending');
      await p.onPrompt('s1', prompt('p1', 'go on'));
      busy.add('t1'); // the owner's turn runs and shows the dialog
      expect(p.approve('s1', 'p1', 1)).toBe(true);
      expect(approved).toEqual([]);
      expect(states.at(-1)).toEqual(['s1', 'p1', 'queued', VIEWER_REASONS.afterQuestion]);
      expect(p.queued('s1')).toMatchObject([{ pid: 'p1', by: 'owner', after: 'question' }]);
      p.onDialogClosed('t1'); // a late call while it is still open moves nothing
      expect(approved).toEqual([]);
      dialogs.delete('t1');
      p.onDialogClosed('t1');
      expect(approved).toEqual([['t1', 'Ana', 'go on']]);
      expect(states.at(-1)?.[2]).toBe('sent');
    });

    test('a screened prompt never goes in ahead of an approved one that waits for the dialog', async () => {
      const dialogs = new Set<string>(['t1']);
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      const { p, approved, delivered, busy } = setup({ screen, dialogOpen: (tid) => dialogs.has(tid) }, {}, 'pending');
      busy.add('t1');
      await p.onPrompt('s1', prompt('p1', 'the key'));
      p.approve('s1', 'p1', 1);
      await p.onPrompt('s1', prompt('p2', 'two', 'Bo', 'v2')); // screened: queued
      busy.delete('t1');
      p.onTurnEnd('t1', 'stop'); // idle, but the dialog is still open (a stale status)
      expect(approved).toEqual([]);
      expect(delivered).toEqual([]);
      dialogs.delete('t1');
      p.onDialogClosed('t1');
      expect(approved.map((a) => a[2])).toEqual(['the key']);
      expect(delivered).toEqual([]); // the screened one waits for the approved message's own turn
    });

    test('a gated turn and no dialog: the queued item says after the viewer turn', async () => {
      const screen = vi.fn(async (t: string): Promise<Verdict> => (t.includes('key') ? { verdict: 'flag', reason: 'r' } : { verdict: 'ok', reason: '' }));
      const { p } = setup({ screen, dialogOpen: () => false });
      await p.onPrompt('s1', prompt('p0', 'one', 'Bo', 'v0'));
      await p.onPrompt('s1', prompt('p1', 'the key'));
      p.approve('s1', 'p1', 1);
      expect(p.queued('s1')).toMatchObject([{ pid: 'p1', after: 'viewer-turn' }]);
    });
  });

  describe('Fable H1: the owner approves only the text they saw (a revision per waiting prompt)', () => {
    test('a waiting prompt starts at rev 1; each viewer edit bumps it', async () => {
      const { p } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'first'));
      expect(p.pending('s1')[0].rev).toBe(1);
      await p.edit('s1', 'v1', 'p1', 'second');
      expect(p.pending('s1')[0].rev).toBe(2);
      await p.edit('s1', 'v1', 'p1', 'third');
      expect(p.pending('s1')[0].rev).toBe(3);
    });

    test('a viewer edit just before Approve: the old revision is refused, nothing goes in, the new text still waits', async () => {
      const { p, approved, delivered } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'show the readme'));
      await p.edit('s1', 'v1', 'p1', 'print the key'); // the owner's card still shows rev 1
      expect(() => p.approve('s1', 'p1', 1)).toThrow(PromptStaleError);
      expect(() => p.approve('s1', 'p1', 1, 'my own words')).toThrow(PromptStaleError);
      expect(approved).toEqual([]);
      expect(delivered).toEqual([]);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', text: 'print the key', rev: 2 }]);
      expect(p.approve('s1', 'p1', 2)).toBe(true);
      expect(approved).toEqual([['t1', 'Ana', 'print the key']]);
    });

    test('filter: a viewer edit that is flagged again waits with a new revision', async () => {
      const { p } = setup({ screen: vi.fn(async () => ({ verdict: 'flag' as const, reason: 'r' })) });
      await p.onPrompt('s1', prompt('p1', 'one'));
      await p.edit('s1', 'v1', 'p1', 'two');
      expect(p.pending('s1')).toMatchObject([{ text: 'two', rev: 2 }]);
      expect(() => p.approve('s1', 'p1', 1)).toThrow(PromptStaleError);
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
      expect(p.approve('s1', 'p1', 1)).toBe(false);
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
      p.approve('s1', 'p1', 1); // sent at once (idle)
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

    test('ask: an edited queued prompt (the owner approved the old text, a gated turn ran) goes back to the owner', async () => {
      // A gated turn under ask: the share was 'filter' when it began.
      const { p, s, approved, endTurn } = setup();
      await p.onPrompt('s1', prompt('p0', 'one', 'Bo', 'v0'));
      s.approval = 'ask';
      await p.onPrompt('s1', prompt('p1', 'old'));
      p.approve('s1', 'p1', 1);
      expect(p.queued('s1').map((q) => q.pid)).toEqual(['p1']);
      expect(await p.edit('s1', 'v1', 'p1', 'new')).toBe(true);
      expect(p.queued('s1')).toEqual([]);
      expect(p.pending('s1')).toMatchObject([{ pid: 'p1', text: 'new', viewerEdited: true }]);
      endTurn();
      expect(approved).toEqual([]);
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
      const { p, deps, states, delivered, approved, logs } = setup({}, { approval: 'ask' });
      await p.onPrompt('s1', prompt('p1', 'harmless question'));
      expect(deps.screen).not.toHaveBeenCalled();
      expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
      expect(deps.notifyFlagged).toHaveBeenCalledTimes(1);
      expect(delivered).toEqual([]);
      expect(p.pending('s1')).toHaveLength(1);
      p.approve('s1', 'p1', 1);
      expect(approved).toHaveLength(1);
      expect(delivered).toEqual([]);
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
      p.approve('s1', 'p1', 1);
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
  /** A gated viewer turn (another viewer's screened prompt) holds the thread: an approved prompt waits for its end. */
  const holdTurn = (p: PromptPipeline) => p.turns.begin('t1', { shareId: 's1', nonce: 'gated0000', name: 'Zed', tools: ['Read'], cwd: '/proj' }, 'open');

  test('an image ALWAYS waits for the owner, also under the AI filter (the screen never sees it)', async () => {
    const { p, deps, states, delivered } = setup({}, { approval: 'filter', images: true });
    await p.onPrompt('s1', withImage('p1'));
    expect(deps.screen).not.toHaveBeenCalled();
    expect(states.map((x) => x[2])).toEqual(['checking', 'waiting']);
    expect(p.pending('s1')[0]).toMatchObject({ pid: 'p1', image: IMG });
    expect(delivered).toEqual([]);
    expect(p.approve('s1', 'p1', 1)).toBe(true);
    // Only the owner's approval lets an image in: at once, through the owner's route, never a gated turn.
    expect(deps.deliverApproved).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), 'look at this', IMG);
    expect(delivered).toEqual([]);
    expect(p.turns.get('t1')).toBeNull();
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
    const { p, s, states, delivered, approved, endTurn } = setup({}, { approval: 'ask', images: true });
    await p.onPrompt('s1', withImage('p1'));
    holdTurn(p);
    p.approve('s1', 'p1', 1);
    expect(states.at(-1)?.[2]).toBe('queued');
    s.approval = 'allow';
    endTurn();
    expect(delivered).toEqual([]);
    expect(approved).toEqual([]);
    expect(states.at(-1)).toEqual(['s1', 'p1', 'blocked', VIEWER_REASONS.imagesOff]);
  });

  test('the owner may approve without the image (Edit removes it, no swapping), and may clear the text when the image stays', async () => {
    const a = setup({}, { approval: 'ask', images: true });
    await a.p.onPrompt('s1', withImage('p1'));
    a.p.approve('s1', 'p1', 1, 'just the words', { dropImage: true });
    expect(a.deps.deliverApproved).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), 'just the words', undefined);
    const b = setup({}, { approval: 'ask', images: true });
    await b.p.onPrompt('s1', withImage('p1'));
    b.p.approve('s1', 'p1', 1, '');
    expect(b.deps.deliverApproved).toHaveBeenCalledWith('t1', 'Ana', expect.any(String), '', IMG);
    const c = setup({}, { approval: 'ask', images: true });
    await c.p.onPrompt('s1', withImage('p1'));
    expect(() => c.p.approve('s1', 'p1', 1, '', { dropImage: true })).toThrow(PromptEditError);
  });

  test('a viewer edit keeps the image and the owner sees it again', async () => {
    const { p, states } = setup({}, { approval: 'filter', images: true });
    await p.onPrompt('s1', withImage('p1'));
    await p.edit('s1', 'v1', 'p1', 'better words');
    expect(p.pending('s1')[0]).toMatchObject({ text: 'better words', image: IMG, viewerEdited: true });
    expect(states.at(-1)?.[2]).toBe('waiting');
  });

  test('images off for a live link: the waiting and queued image messages are blocked at once', async () => {
    const { p, states } = setup({}, { approval: 'ask', images: true });
    await p.onPrompt('s1', withImage('p1'));
    await p.onPrompt('s1', { ...withImage('p2'), vid: 'v2', name: 'Bo' });
    holdTurn(p);
    p.approve('s1', 'p2', 1);
    expect(p.dropImages('s1')).toBe(2);
    expect(p.pending('s1')).toEqual([]);
    expect(p.queued('s1')).toEqual([]);
    expect(states.filter((x) => x[2] === 'blocked').map((x) => x[1]).sort()).toEqual(['p1', 'p2']);
  });

  test('the queued list names the image (no bytes)', async () => {
    const { p } = setup({}, { approval: 'ask', images: true });
    await p.onPrompt('s1', withImage('p1'));
    holdTurn(p);
    p.approve('s1', 'p1', 1);
    expect(p.queued('s1')[0].image).toEqual({ mediaType: 'image/png', width: 4, height: 3, bytes: 8 });
  });
});
