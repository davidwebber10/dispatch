import { describe, expect, test } from 'vitest';
import { HeldApprovals } from './held-approvals.js';

describe('HeldApprovals: a run waits for the person', () => {
  test('a request waits until the person answers it, and the answer is the hook output', async () => {
    const h = new HeldApprovals();
    const seen: (string | null)[] = [];
    h.onChange = (id, front) => seen.push(front ? `${id}:${front.toolName}` : null);
    const { output } = h.hold('t1', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } });
    let settled = false; void output.then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);
    const front = h.front('t1')!;
    expect(front).toMatchObject({ toolName: 'Bash', input: { command: 'rm -rf build' } });
    expect(h.answer('t1', '', true)).toBe(false); // the request must be named
    expect(h.answer('t2', front.requestId, true)).toBe(false);
    expect(h.answer('t1', front.requestId, true)).toBe(true);
    expect(await output).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
    expect(h.answer('t1', front.requestId, true)).toBe(false); // one time
    expect(seen).toEqual(['t1:Bash', null]);
  });
  test('two requests: one card at a time, and an answer reaches the one it names only', async () => {
    const h = new HeldApprovals();
    const a = h.hold('t1', { tool_name: 'Bash' });
    const b = h.hold('t1', { tool_name: 'Write' });
    const first = h.front('t1')!;
    expect(h.answer('t1', first.requestId, false, 'no')).toBe(true);
    expect(await a.output).toMatchObject({ hookSpecificOutput: { decision: { behavior: 'deny', message: 'no' } } });
    expect(h.front('t1')!.toolName).toBe('Write');
    expect(h.answer('t1', first.requestId, true)).toBe(false); // a late click on the first card does not allow the second
    const lost: string[] = []; h.onLost = (id, p) => lost.push(`${id}:${p.toolName}`);
    a.drop(); // answered before: nothing is lost
    b.drop();
    expect(lost).toEqual(['t1:Write']);
    expect(await b.output).toBeNull(); // the run ended: no answer
    expect(h.front('t1')).toBeNull();
  });
});
