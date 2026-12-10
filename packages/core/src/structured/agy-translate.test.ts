import { describe, it, expect } from 'vitest';
import { AgyTranslator, type AgyAction } from './agy-translate.js';

const events = (a: AgyAction[]) => a.flatMap((x) => (x.kind === 'event' ? [x.event as any] : []));
const step = (o: Record<string, unknown>) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 2, ...o } });
const result = (o: Record<string, unknown>) => ({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '', num_turns: 1, ...o } });
const usage = (input: number, output: number, cache: number) => ({ input_tokens: input, output_tokens: output, thinking_tokens: 0, cache_read_tokens: cache, total_tokens: input + output });

describe('AgyTranslator', () => {
  it('takes the conversation id and the model from init', () => {
    const out = new AgyTranslator().translate({ event: 'init', conversation_id: 'c1', init: { cwd: '/p', tools: [], permission_mode: 'request-review', model: 'gemini-4-neon-high' } });
    expect(out[0]).toEqual({ kind: 'session', sessionId: 'c1' });
    expect(events(out)).toEqual([{ type: 'system', subtype: 'init', model: 'gemini-4-neon-high' }]);
  });

  it('streams every text fragment, the DONE one included', () => {
    const t = new AgyTranslator();
    const out = [
      ...t.translate(step({ state: 'ACTIVE', step_type: 'agent_response', text_delta: 'app' })),
      ...t.translate(step({ state: 'DONE', step_type: 'agent_response', text_delta: 'le' })),
      ...t.translate(result({ response: 'apple' })),
    ];
    const deltas = events(out).filter((e) => e.event?.type === 'content_block_delta').map((e) => e.event.delta.text);
    expect(deltas).toEqual(['app', 'le']);
    expect(t.lastTurnTexts()).toEqual(['apple']);
  });

  it('shows the response of a result when no text was streamed', () => {
    const out = new AgyTranslator().translate(result({ response: 'Done.' }));
    expect(events(out).find((e) => e.event?.type === 'content_block_delta').event.delta.text).toBe('Done.');
  });

  it('makes one tool_use and one tool_result with the same id', () => {
    const t = new AgyTranslator();
    const info = { name: 'run_command', parameters: { CommandLine: 'ls' } };
    const out = events([
      ...t.translate(step({ state: 'ACTIVE', step_type: 'tool', tool_info: info })),
      ...t.translate(step({ state: 'DONE', step_type: 'tool', tool_info: { ...info, output: 'a\n' } })),
    ]);
    expect(out).toHaveLength(2);
    expect(out[0].message.content[0]).toMatchObject({ type: 'tool_use', name: 'run_command', input: { CommandLine: 'ls' } });
    expect(out[1].message.content[0]).toMatchObject({ type: 'tool_result', content: 'a\n', is_error: false, tool_use_id: out[0].message.content[0].id });
  });

  it('marks a failed tool', () => {
    const out = events(new AgyTranslator().translate(step({ state: 'DONE', step_type: 'tool', tool_info: { name: 'run_command', error: { type: 'denied', message: 'Permission denied' } } })));
    expect(out[1].message.content[0]).toMatchObject({ content: 'Permission denied', is_error: true });
  });

  it('bills the difference of the cumulative usage, cache tokens taken out of the input', () => {
    const t = new AgyTranslator();
    const bill = (a: AgyAction[]) => events(a).find((e) => e.type === 'assistant' && !e.subtype && e.message.usage)?.message.usage;
    expect(bill(t.translate(result({ num_turns: 1, usage: usage(1000, 50, 600) })))).toEqual({ input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 50 });
    expect(bill(t.translate(result({ num_turns: 2, usage: usage(2500, 80, 1600) })))).toEqual({ input_tokens: 500, cache_read_input_tokens: 1000, output_tokens: 30 });
  });

  it('bills nothing when the first result of a resumed process includes earlier turns', () => {
    const t = new AgyTranslator(undefined, true);
    const first = events(t.translate(result({ num_turns: 7, usage: usage(90000, 900, 0) })));
    expect(first.some((e) => e.type === 'assistant' && e.message.usage && !e.subtype)).toBe(false);
    expect(first.find((e) => e.type === 'result').usage).toBeUndefined();
    const next = events(t.translate(result({ num_turns: 8, usage: usage(91000, 910, 0) })));
    expect(next.find((e) => e.type === 'result').usage).toEqual({ input_tokens: 1000, output_tokens: 10 });
  });

  it('keeps the context bar on the last model call, tagged so it is not billed', () => {
    const t = new AgyTranslator();
    t.translate(step({ state: 'DONE', step_type: 'agent_response', text_delta: 'x', usage: usage(1200, 40, 800) }));
    const out = events(t.translate(result({ usage: usage(3000, 90, 1600) })));
    const fill = out.find((e) => e.subtype === 'context_fill');
    expect(fill.message.usage).toEqual({ input_tokens: 1200, output_tokens: 0 });
  });

  it('turns an ERROR result into an error footer and a failed turn', () => {
    const out = new AgyTranslator().translate(result({ status: 'ERROR', error: 'invalid model selection' }));
    expect(events(out).find((e) => e.type === 'result')).toMatchObject({ is_error: true, result: 'invalid model selection' });
    expect(out.at(-1)).toEqual({ kind: 'turn-end', settle: { kind: 'failed' } });
  });

  it('ignores unknown lines', () => {
    const t = new AgyTranslator();
    expect(t.translate({ event: 'future_thing' })).toEqual([]);
    expect(t.translate(null)).toEqual([]);
  });
});
