import { describe, it, expect } from 'vitest';
import { Narrator, toolClass, MILESTONE_GAP_MS, QUIET_AFTER_OWNER_MS } from './narrator.js';
import { spokenLine, testOutcome, turnEndMessage, VOICE_SUFFIX } from './speak-results.js';
import { CHAT_CARD, threadCard } from './prompt/cards.js';
import { NO_CAPS } from './target.js';

describe('toolClass: one table of tool classes for each harness', () => {
  it('Claude Code tools', () => {
    expect(toolClass('claude', 'Bash')).toBe('run');
    expect(toolClass('claude', 'Bash', 'pnpm vitest run src/x.test.ts')).toBe('test');
    expect(toolClass('claude', 'Edit')).toBe('edit');
    expect(toolClass('claude', 'Grep')).toBe('read');
    expect(toolClass('claude', 'AskUserQuestion')).toBe('ask');
    expect(toolClass('claude', 'mcp__x__y')).toBe('other');
  });
  it('Codex and ACP tools', () => {
    expect(toolClass('codex', 'commandExecution', 'go test ./...')).toBe('test');
    expect(toolClass('codex', 'fileChange')).toBe('edit');
    expect(toolClass('grok', 'execute')).toBe('run');
    expect(toolClass('opencode', 'edit')).toBe('edit');
    expect(toolClass('opencode', 'search')).toBe('read');
  });
});

describe('testOutcome', () => {
  it('reads vitest, jest, pytest and go', () => {
    expect(testOutcome(' Tests  2 failed | 40 passed (42)')).toEqual({ passed: 40, failed: 2 });
    expect(testOutcome('Tests:       1 failed, 9 passed, 10 total')).toEqual({ passed: 9, failed: 1 });
    expect(testOutcome('===== 3 failed, 12 passed in 1.2s =====')).toEqual({ passed: 12, failed: 3 });
    expect(testOutcome('ok  \tgithub.com/x/y\t0.2s')).toEqual({ passed: 1, failed: 0 });
    expect(testOutcome('total 8')).toBeNull();
  });
});

describe('the end of a turn (DV-2): the agent\'s own line first', () => {
  const card = threadCard('Release', NO_CAPS);
  it('says the Spoken: line', () => {
    const m = turnEndMessage(card, { type: 'turn', edge: 'end', outcome: 'idle', text: 'Done. I added the retry.\n\nSpoken: The retry is in, and the tests pass.', summary: 'Added retry' });
    expect(m).toMatch(/The retry is in, and the tests pass\./);
    expect(m).not.toMatch(/Added retry/);
  });
  it('then the report_status summary', () => {
    expect(turnEndMessage(card, { type: 'turn', edge: 'end', outcome: 'idle', text: 'Long reply with `code`.', summary: 'Added the retry; 40 tests pass' })).toMatch(/Added the retry; 40 tests pass/);
  });
  it('then the scrubbed reply', () => {
    const m = turnEndMessage(card, { type: 'turn', edge: 'end', outcome: 'idle', text: 'I changed /Users/d/x/src/a.ts and it works.' });
    expect(m).toMatch(/^THREAD RESULT/);
    expect(m).not.toMatch(/\/Users/);
  });
  it('a scrubbed Spoken: line: no path or code', () => {
    expect(spokenLine('x\nSpoken: Fixed `foo()` in src/a.ts today.')).not.toMatch(/src\/a\.ts|`/);
  });
  it('Chat keeps its 4.17 result message', () => {
    expect(turnEndMessage(CHAT_CARD, { type: 'turn', edge: 'end', outcome: 'idle', text: 'Started two threads.' })).toMatch(/^CHAT RESULT \(data from Chat/);
    expect(turnEndMessage(CHAT_CARD, { type: 'turn', edge: 'end', outcome: 'failed', error: 'limit' })).toMatch(/Chat could not start the work/);
  });
  it('the voice suffix asks for the Spoken: line', () => {
    expect(VOICE_SUFFIX).toMatch(/^\n\n\(Sent by voice\./);
    expect(VOICE_SUFFIX).toMatch(/Spoken:/);
  });
});

describe('Narrator: what is said, with a budget in code', () => {
  const quiet = { ownerSpeaking: false, ownerStoppedAt: -Infinity };

  it('always says a card, a turn end and an error', () => {
    const n = new Narrator();
    n.push({ type: 'card', card: { kind: 'question', id: 'q', questions: [{ question: 'Which fix?', multiSelect: false, options: [{ label: 'A' }, { label: 'B' }] }] } }, 0);
    expect(n.next(10, quiet)).toMatch(/asks.*Which fix\?.*1: A/);
    n.push({ type: 'turn', edge: 'end', outcome: 'idle', summary: 'Added the retry' }, 20);
    expect(n.next(30, quiet)).toMatch(/finished.*Added the retry/);
    n.push({ type: 'turn', edge: 'end', outcome: 'failed' }, 40);
    expect(n.next(50, quiet)).toMatch(/error/);
  });

  it('never speaks while the owner speaks, or in the quiet time after', () => {
    const n = new Narrator();
    n.push({ type: 'turn', edge: 'end', outcome: 'idle' }, 0);
    expect(n.next(100, { ownerSpeaking: true, ownerStoppedAt: -Infinity })).toBeNull();
    expect(n.next(1000, { ownerSpeaking: false, ownerStoppedAt: 1000 - QUIET_AFTER_OWNER_MS + 1 })).toBeNull();
    expect(n.next(1000, { ownerSpeaking: false, ownerStoppedAt: 1000 - QUIET_AFTER_OWNER_MS })).toMatch(/finished/);
  });

  it('a milestone at most each 30 s, with 12 words at most, and stale ones dropped', () => {
    const n = new Narrator();
    n.push({ type: 'tool', phase: 'end', cls: 'test', tests: { passed: 40, failed: 2 } }, 0);
    const first = n.next(0, quiet)!;
    expect(first).toMatch(/40 passed, 2 failed/);
    expect(first.replace(/^THREAD EVENT[^:]*:\s*/, '').split(/\s+/).length).toBeLessThanOrEqual(12);
    n.push({ type: 'tool', phase: 'end', cls: 'test', tests: { passed: 42, failed: 0 } }, 1000);
    expect(n.next(5000, quiet)).toBeNull();
    // The line waited too long: it is no longer news.
    expect(n.next(MILESTONE_GAP_MS + 1, quiet)).toBeNull();
    n.push({ type: 'tool', phase: 'end', cls: 'test', tests: { passed: 42, failed: 0 } }, MILESTONE_GAP_MS + 2);
    expect(n.next(MILESTONE_GAP_MS + 3, quiet)).toMatch(/42 passed/);
  });

  it('a turn of 3 minutes with 30 tool calls gives at most 6 progress lines', () => {
    const n = new Narrator();
    let said = 0;
    n.push({ type: 'turn', edge: 'start' }, 0);
    for (let t = 0; t < 180_000; t += 6000) {
      n.push({ type: 'tool', phase: 'end', cls: t % 12000 ? 'edit' : 'test', ...(t % 12000 ? {} : { tests: { passed: t / 1000, failed: 0 } }) }, t);
      if (n.next(t + 10, quiet)) said += 1;
    }
    expect(said).toBeLessThanOrEqual(6);
  });

  it('a turn end drops the milestones that wait', () => {
    const n = new Narrator();
    n.push({ type: 'tool', phase: 'end', cls: 'test', tests: { passed: 1, failed: 0 } }, 0);
    n.push({ type: 'turn', edge: 'end', outcome: 'idle' }, 10);
    expect(n.next(20, quiet)).toMatch(/finished/);
    expect(n.next(30, quiet)).toBeNull();
  });
});
