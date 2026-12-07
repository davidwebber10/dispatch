import { describe, expect, test } from 'vitest';
import { IMAGE_INLINE_MAX_BYTES, SNAPSHOT_MAX_ITEMS, capItems, mainThread, shareItem, transcriptItems, viewerShown } from './content.js';

const noImages = () => null;
const b64 = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64');
const userWith = (source: unknown) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'see' }, { type: 'image', source }] } });

describe('shareItem', () => {
  test('wraps a journal item with id = String(seq)', () => {
    const it = shareItem({ seq: 7, kind: 'assistant', at: 'T', payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } } }, () => null);
    expect(it).toEqual({ id: '7', seq: 7, kind: 'assistant', at: 'T', payload: { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } } });
  });

  test('a small inline image stays as base64 (the viewer shows it as a data: URL)', () => {
    const src = { type: 'base64', media_type: 'image/png', data: b64(1000) };
    const it = shareItem({ seq: 1, kind: 'user', at: 'T', payload: userWith(src) }, () => null) as { payload: any };
    expect(it.payload.message.content[1]).toEqual({ type: 'image', source: src });
  });

  test('an inline image over 300 KB becomes a text notice', () => {
    const it = shareItem({ seq: 1, kind: 'user', at: 'T', payload: userWith({ type: 'base64', media_type: 'image/png', data: b64(IMAGE_INLINE_MAX_BYTES + 10) }) }, () => null) as { payload: any };
    expect(it.payload.message.content[1].type).toBe('text');
    expect(it.payload.message.content[1].text).toMatch(/image/i);
  });

  test('a journal_image reference is inlined when small, a notice when big or missing', () => {
    const ref = { type: 'journal_image', id: 'img1', media_type: 'image/png', thread: 't1' };
    const small = shareItem({ seq: 1, kind: 'user', at: 'T', payload: userWith(ref) }, () => ({ mediaType: 'image/png', data: Buffer.alloc(100, 1) })) as { payload: any };
    expect(small.payload.message.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.alloc(100, 1).toString('base64') } });
    const big = shareItem({ seq: 1, kind: 'user', at: 'T', payload: userWith(ref) }, () => ({ mediaType: 'image/png', data: Buffer.alloc(IMAGE_INLINE_MAX_BYTES + 1) })) as { payload: any };
    expect(big.payload.message.content[1].type).toBe('text');
    const gone = shareItem({ seq: 1, kind: 'user', at: 'T', payload: userWith(ref) }, () => null) as { payload: any };
    expect(gone.payload.message.content[1].type).toBe('text');
  });

  test('an image inside a tool result is handled too; a remote URL image is not passed on', () => {
    const payload = { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'image', source: { type: 'url', url: 'https://evil.example/x.png' } }] }] } };
    const it = shareItem({ seq: 2, kind: 'tool', at: 'T', payload }, () => null) as { payload: any };
    expect(it.payload.message.content[0].content[0].type).toBe('text');
  });

  test('the input item is not changed', () => {
    const payload = userWith({ type: 'base64', media_type: 'image/png', data: b64(IMAGE_INLINE_MAX_BYTES + 10) });
    const before = JSON.stringify(payload);
    shareItem({ seq: 1, kind: 'user', at: 'T', payload }, () => null);
    expect(JSON.stringify(payload)).toBe(before);
  });
});

describe('capItems', () => {
  test('keeps the newest 400 items', () => {
    const items = Array.from({ length: 450 }, (_, i) => ({ id: String(i) }));
    const out = capItems(items);
    expect(out).toHaveLength(SNAPSHOT_MAX_ITEMS);
    expect((out[0] as { id: string }).id).toBe('50');
  });
  test('drops the oldest until the JSON fits under the cap', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: String(i), big: 'x'.repeat(100) }));
    const out = capItems(items, 400, 350);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(350);
    expect((out.at(-1) as { id: string }).id).toBe('9');
  });
});

describe('transcriptItems', () => {
  test('turns transcript events into items with stable ids', () => {
    const out = transcriptItems([
      { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', message: { content: 'hi' } },
      { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'yo' }] } },
    ], () => null);
    expect(out.map((i) => (i as { id: string }).id)).toEqual(['tx-u1', 'tx-a1']);
    expect((out[0] as { kind: string }).kind).toBe('user');
    expect((out[0] as { at: string }).at).toBe('2026-01-01T00:00:00Z');
  });
});

describe("a helper agent's steps go to viewers, its prose does not (owner parity 2026-12-02)", () => {
  const P = { parent_tool_use_id: 'toolu_1' };
  test("the owner's main timeline holds a helper's tool calls and results; its prose-only frames and its turn end are not sent", () => {
    expect(mainThread({ type: 'assistant', ...P, message: { content: [{ type: 'tool_use', id: 's1', name: 'Bash', input: {} }] } })).toBe(true);
    expect(mainThread({ type: 'user', ...P, message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: 'x' }] } })).toBe(true);
    expect(mainThread({ type: 'assistant', ...P, message: { content: [{ type: 'text', text: 'helper prose' }] } })).toBe(false);
    expect(mainThread({ type: 'assistant', ...P, message: { content: [{ type: 'thinking', thinking: 'hm' }] } })).toBe(false);
    expect(mainThread({ type: 'result', subtype: 'success', ...P })).toBe(false);
    expect(mainThread({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'main' }] } })).toBe(true);
    expect(mainThread({ type: 'assistant', message: { content: [] } })).toBe(true);
    expect(mainThread({ type: 'system', subtype: 'subagent', id: 'toolu_1', state: 'running' })).toBe(true);
    expect(mainThread(null)).toBe(true);
  });

  test("shareItem: a helper frame keeps only its tool calls (its prose never leaves the computer)", () => {
    const it = shareItem({ seq: 4, kind: 'assistant', at: 'x', payload: { type: 'assistant', ...P, message: { content: [
      { type: 'text', text: 'secret helper prose' }, { type: 'thinking', thinking: 'hm' }, { type: 'tool_use', id: 's1', name: 'Bash', input: { command: 'ls' } },
    ] } } }, noImages);
    expect(JSON.stringify(it)).not.toContain('secret helper prose');
    expect((it.payload as { message: { content: { type: string }[] } }).message.content.map((b) => b.type)).toEqual(['tool_use']);
  });
});

describe('cost and tokens never go to viewers (lead 2026-12-02)', () => {
  test("a turn end keeps its time and turn count; its cost and usage go", () => {
    const it = shareItem({ seq: 9, kind: 'result', at: 'x', payload: { type: 'result', subtype: 'success', is_error: false, duration_ms: 5900, num_turns: 1, total_cost_usd: 1515.68, usage: { input_tokens: 500, output_tokens: 101 }, modelUsage: { m: { costUSD: 1 } } } }, noImages);
    expect(it.payload).toEqual({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5900, num_turns: 1 });
  });

  test("an assistant frame loses its usage; a history read from the transcript too", () => {
    const a = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 9 } } };
    expect(JSON.stringify(shareItem({ seq: 1, kind: 'assistant', at: 'x', payload: a }, noImages))).not.toContain('input_tokens');
    const r = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 3, duration_ms: 1 };
    const tx = transcriptItems([a, r], noImages);
    expect(JSON.stringify(tx)).not.toMatch(/input_tokens|total_cost_usd/);
    expect((tx[1].payload as { duration_ms: number }).duration_ms).toBe(1);
  });
});

describe('harness context and other fields never go to viewers (Fable review M1, 2026-12-02)', () => {
  const ctx = { type: 'user', isMeta: true, dispatch_context: true, message: { content: [{ type: 'text', text: '<environment_context>/Users/owner</environment_context>' }] } };
  test('a `context` row, an isMeta payload and a dispatch_context payload are not shown', () => {
    expect(viewerShown({ kind: 'context', payload: { type: 'user', message: { content: 'AGENTS.md' } } })).toBe(false);
    expect(viewerShown({ kind: 'user', payload: ctx })).toBe(false);
    expect(viewerShown({ kind: 'user', payload: { type: 'user', isMeta: true, message: { content: 'x' } } })).toBe(false);
    expect(viewerShown({ kind: 'user', payload: { type: 'user', dispatch_context: true, message: { content: 'x' } } })).toBe(false);
    expect(viewerShown({ kind: 'user', payload: { type: 'user', message: { content: 'hello' } } })).toBe(true);
    expect(mainThread(ctx)).toBe(false);
  });

  test('a transcript history drops isMeta events', () => {
    const tx = transcriptItems([ctx, { type: 'user', uuid: 'u2', message: { content: 'hi' } }], noImages);
    expect(tx.map((i) => i.id)).toEqual(['tx-u2']);
  });

  test('a turn end keeps only the fields the viewer footer draws (allow-list): no Grok telemetry, no session id', () => {
    const it = shareItem({ seq: 9, kind: 'result', at: 'x', payload: {
      type: 'result', subtype: 'success', is_error: false, duration_ms: 5, num_turns: 2, telemetry: { costTotalUsd: 4.2 },
      session_id: 'sess-1', uuid: 'u', result: 'the final answer', permission_denials: [{ tool_name: 'Bash' }], usage: { input_tokens: 1 },
    } }, noImages);
    expect(it.payload).toEqual({ type: 'result', subtype: 'success', is_error: false, duration_ms: 5, num_turns: 2 });
  });

  test('an error turn end keeps its error text (the footer shows it)', () => {
    const it = shareItem({ seq: 9, kind: 'result', at: 'x', payload: { type: 'result', subtype: 'error', is_error: true, result: 'boom', errors: ['e1'], duration_ms: 1, telemetry: { costTotalUsd: 1 } } }, noImages);
    expect(it.payload).toEqual({ type: 'result', subtype: 'error', is_error: true, result: 'boom', errors: ['e1'], duration_ms: 1 });
  });
});
