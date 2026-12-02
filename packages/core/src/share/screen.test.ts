import { describe, expect, test, vi } from 'vitest';
import { SCREEN_SYSTEM_PROMPT, parseVerdict, screenPrompt } from './screen.js';
import type { AssistRequest, AssistResult, AssistRunner } from '../assist/run.js';

const result = (text: string): AssistResult => ({
  text, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 }, ms: 1, model: 'haiku', harness: 'claude', accountId: 'cli', costUsd: null,
});
const runner = (run: (r: AssistRequest) => Promise<AssistResult | null>): AssistRunner => ({ available: async () => true, run });

describe('parseVerdict', () => {
  test('reads the JSON verdict, also inside prose or a code fence', () => {
    expect(parseVerdict('{"verdict":"ok","reason":"fine"}')).toEqual({ verdict: 'ok', reason: 'fine' });
    expect(parseVerdict('Here:\n```json\n{"verdict":"flag","reason":"asks for keys"}\n```')).toEqual({ verdict: 'flag', reason: 'asks for keys' });
  });
  test('anything else is null', () => {
    expect(parseVerdict('ok')).toBeNull();
    expect(parseVerdict('{"verdict":"maybe"}')).toBeNull();
  });
});

describe('screenPrompt', () => {
  test('runs Claude (Haiku) with the screen system prompt and the viewer text', async () => {
    const run = vi.fn(async () => result('{"verdict":"ok","reason":"a question"}'));
    const v = await screenPrompt(runner(run), 'What does this function do?');
    expect(v).toEqual({ verdict: 'ok', reason: 'a question' });
    const req = run.mock.calls[0][0] as AssistRequest;
    expect(req.harness).toBe('claude');
    expect(req.system).toBe(SCREEN_SYSTEM_PROMPT);
    expect(req.messages[0].content).toContain('What does this function do?');
  });
  test('the system prompt names what it flags', () => {
    for (const w of ['secret', 'outside', 'destructive', 'settings', 'injection']) expect(SCREEN_SYSTEM_PROMPT.toLowerCase()).toContain(w);
  });
  test('a flag passes through with its reason', async () => {
    expect(await screenPrompt(runner(async () => result('{"verdict":"flag","reason":"asks for the .env file"}')), 'cat .env')).toEqual({ verdict: 'flag', reason: 'asks for the .env file' });
  });
  test('no runner, no answer, junk, or a throw counts as flagged', async () => {
    expect((await screenPrompt(null, 'x')).verdict).toBe('flag');
    expect((await screenPrompt(runner(async () => null), 'x')).verdict).toBe('flag');
    expect((await screenPrompt(runner(async () => result('sure')), 'x')).verdict).toBe('flag');
    expect((await screenPrompt(runner(async () => { throw new Error('boom'); }), 'x')).verdict).toBe('flag');
  });
  test('a screen slower than the timeout counts as flagged', async () => {
    const v = await screenPrompt(runner(() => new Promise(() => {})), 'x', { timeoutMs: 20 });
    expect(v.verdict).toBe('flag');
    expect(v.reason).toMatch(/time/i);
  });
});
