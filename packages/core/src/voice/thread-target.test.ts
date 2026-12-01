import { describe, it, expect, vi } from 'vitest';
import { createThreadTarget, narrate, testOutcome, type ThreadTargetDeps } from './thread-target.js';

function deps(over: Partial<ThreadTargetDeps> = {}): ThreadTargetDeps {
  return {
    terminal: () => ({ id: 't1', label: 'Fix the tax rounding', projectName: 'shop', type: 'claude', structured: true, mission: 'Fix tax rounding in the cart' }),
    status: () => ({ status: 'working', activity: 'Running tests' }),
    tail: () => [
      { kind: 'user', text: 'Please fix the tax rounding bug in /Users/david/shop/src/tax.ts' },
      { kind: 'assistant', text: 'I will look at the rounding.' },
      { kind: 'tool', toolName: 'Bash', toolTitle: 'npm test', toolDetail: 'npm test -- tax' },
      { kind: 'tool-result', text: ' Tests  2 failed | 40 passed (42)', isError: true },
      { kind: 'thinking', text: 'secret plan' },
      { kind: 'assistant', text: 'Two tests fail. Fixing now.\n```ts\nconst x = 1;\n```' },
    ],
    pending: () => null,
    answer: vi.fn(() => true),
    send: vi.fn(() => ({ transport: 'structured' as const })),
    interrupt: vi.fn(() => true),
    ...over,
  };
}

describe('createThreadTarget: a Pretty thread as a voice target', () => {
  it('describes the thread: name, project, status, task', () => {
    const t = createThreadTarget('t1', deps());
    expect(t.info()).toMatchObject({ label: 'Fix the tax rounding', project: 'shop', status: 'working', task: 'Fix tax rounding in the cart.', harness: 'claude' });
  });

  it('uses the first owner message as the task when the thread has no mission', () => {
    const t = createThreadTarget('t1', deps({ terminal: () => ({ id: 't1', label: 'x', projectName: 'p', type: 'claude', structured: true }) }));
    expect(t.info()!.task).toMatch(/^Please fix the tax rounding bug in/);
    expect(t.info()!.task).not.toMatch(/\/Users|tax\.ts/);
  });

  it('gives null for a thread that is gone', () => {
    expect(createThreadTarget('t1', deps({ terminal: () => null })).info()).toBeNull();
  });

  it('gives the recent activity as short scrubbed lines, with no thinking, code or tool details', () => {
    const lines = createThreadTarget('t1', deps()).activity();
    const all = lines.join('\n');
    expect(all).toContain('owner: Please fix the tax rounding bug');
    expect(all).toContain('thread: Two tests fail. Fixing now.');
    expect(all).toMatch(/ran a command/);
    expect(all).toMatch(/tests: 40 passed, 2 failed/);
    expect(all).not.toMatch(/secret plan|const x|\/Users|npm test -- tax/);
  });

  it('reads an open question card and answers it as the owner', () => {
    const d = deps({ pending: () => ({ requestId: 'r9', toolName: 'AskUserQuestion', input: {}, questions: [{ question: 'Which fix?', options: [{ label: 'Round half up' }, { label: 'Bankers rounding' }] }] }) });
    const t = createThreadTarget('t1', d);
    const q = t.question();
    expect(q?.requestId).toBe('r9');
    expect(q?.questions[0].options.map((o) => o.label)).toEqual(['Round half up', 'Bankers rounding']);
    expect(t.answer('r9', { 'Which fix?': 'Round half up' })).toBe(true);
    expect(d.answer).toHaveBeenCalledWith('t1', 'r9', { 'Which fix?': 'Round half up' });
  });

  it('has no question for a held tool call', () => {
    const t = createThreadTarget('t1', deps({ pending: () => ({ requestId: 'r', toolName: 'Bash', input: {} }) }));
    expect(t.question()).toBeNull();
  });

  it('sends an instruction as the owner, and stops the turn', () => {
    const d = deps();
    const t = createThreadTarget('t1', d);
    t.send('Run the tests again.');
    expect(d.send).toHaveBeenCalledWith('t1', 'Run the tests again.');
    expect(t.stop()).toBe(true);
    expect(d.interrupt).toHaveBeenCalledWith('t1');
  });

  it('refuses an empty instruction', () => {
    const d = deps();
    expect(() => createThreadTarget('t1', d).send('  ')).toThrow();
    expect(d.send).not.toHaveBeenCalled();
  });
});

describe('testOutcome: a test run in a tool result', () => {
  it('reads vitest and jest summaries', () => {
    expect(testOutcome(' Tests  14 passed (14)')).toEqual({ passed: 14, failed: 0 });
    expect(testOutcome(' Tests  2 failed | 40 passed (42)')).toEqual({ passed: 40, failed: 2 });
    expect(testOutcome('Tests:       1 failed, 9 passed, 10 total')).toEqual({ passed: 9, failed: 1 });
  });

  it('reads pytest and go summaries', () => {
    expect(testOutcome('===== 3 failed, 12 passed in 1.2s =====')).toEqual({ passed: 12, failed: 3 });
    expect(testOutcome('ok  \tgithub.com/x/y\t0.2s')).toEqual({ passed: 1, failed: 0 });
    expect(testOutcome('--- FAIL: TestX (0.00s)\nFAIL\tgithub.com/x/y')).toEqual({ passed: 0, failed: 1 });
  });

  it('gives null for output that is not a test run', () => {
    expect(testOutcome('total 8\ndrwxr-xr-x  2 david staff')).toBeNull();
    expect(testOutcome('')).toBeNull();
  });
});

describe('narrate: the one short line for a notable thread event', () => {
  it('names a start, a question, the end and an error', () => {
    expect(narrate('idle', 'working')).toBe('The thread started working.');
    expect(narrate('working', 'needs_input')).toBe('The thread waits on you.');
    expect(narrate('working', 'idle')).toBe('The thread finished its turn.');
    expect(narrate('working', 'done')).toBe('The thread is done.');
    expect(narrate('working', 'error')).toBe('The thread stopped with an error.');
  });

  it('says nothing for an edge that is not news', () => {
    expect(narrate('working', 'working')).toBeNull();
    expect(narrate('idle', 'idle')).toBeNull();
    expect(narrate('working', 'starting')).toBeNull();
  });
});
