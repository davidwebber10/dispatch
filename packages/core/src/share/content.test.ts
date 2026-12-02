import { describe, expect, test } from 'vitest';
import { IMAGE_INLINE_MAX_BYTES, SNAPSHOT_MAX_ITEMS, capItems, mainThread, shareItem, transcriptItems } from './content.js';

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

describe('a helper agent stays in its card (owner parity 2026-12-02)', () => {
  test("a frame of a subagent (parent_tool_use_id) is not the thread's; its lifecycle frame and the main agent's are", () => {
    expect(mainThread({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [] } })).toBe(false);
    expect(mainThread({ type: 'user', parent_tool_use_id: 'toolu_1', message: { content: [] } })).toBe(false);
    expect(mainThread({ type: 'assistant', parent_tool_use_id: null, message: { content: [] } })).toBe(true);
    expect(mainThread({ type: 'assistant', message: { content: [] } })).toBe(true);
    expect(mainThread({ type: 'system', subtype: 'subagent', id: 'toolu_1', state: 'running' })).toBe(true);
    expect(mainThread(null)).toBe(true);
  });
});
