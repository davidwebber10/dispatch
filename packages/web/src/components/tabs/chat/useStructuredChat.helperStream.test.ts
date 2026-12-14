// packages/web/src/components/tabs/chat/useStructuredChat.helperStream.test.ts
//
// Owner 2026-12-14 ("5 duplicate sections that are responding the same way"): a Codex thread with seven
// sub-threads (spawn_agent) showed two texts five times in its live view; a reload showed each once.
// Each sub-thread streams its commentary with its own block indexes (its own translator), tagged with
// `parent_tool_use_id`. The fold keyed an open block by `s-<turn>-<index>` alone, so the sub-threads at
// the same index shared a key, and the newest text overwrote every bubble with that key. The frame order
// below is the real one of thread a0883378 (journal seq 5340..5442), with the text shortened.
import { renderHook, act } from '@testing-library/react';
import { test, expect, vi, beforeEach } from 'vitest';
import { useStructuredChat } from './useStructuredChat';
import * as sock from '../../../api/structured-socket';

vi.mock('@shadcn/react/message-scroller', () => ({ useMessageScrollerScrollable: () => ({ start: false, end: false }) }));

let cbs: any;
let rafCbs: FrameRequestCallback[] = [];
function drainRaf(maxFrames = 400) {
  let n = 0;
  while (rafCbs.length && n++ < maxFrames) { const due = rafCbs; rafCbs = []; act(() => { for (const cb of due) cb(0); }); }
}
beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rafCbs = [];
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafCbs.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(sock, 'openStructuredSocket').mockImplementation((opts: any) => { cbs = opts; return { close: () => {} }; });
});
// As structured-socket.ts `event()`: the history module sees the event (its seq), then the fold.
const on = (e: any) => { act(() => { cbs.onEventSeen?.(e); cbs.onEvent(e); }); drainRaf(); };

const sub = (parent: string, event: any, seq?: number) => ({ type: 'stream_event', event, parent_tool_use_id: parent, ...(seq !== undefined ? { seq } : {}) });
const main = (event: any, seq?: number) => ({ type: 'stream_event', event, ...(seq !== undefined ? { seq } : {}) });

/** One commentary message of a sub-thread, as the daemon sends it: start, two deltas, stop with the final text. */
function subText(parent: string, index: number, text: string, seq: number) {
  on(sub(parent, { type: 'content_block_start', index, content_block: { type: 'text', text: '' } }));
  const half = Math.floor(text.length / 2);
  on(sub(parent, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: text.slice(0, half) } }));
  on(sub(parent, { type: 'content_block_delta', index, delta: { type: 'text_delta', text: text.slice(half) } }));
  on(sub(parent, { type: 'content_block_stop', index, final_text: text }, seq));
}
let toolN = 0;
function subTool(parent: string, seq: number) {
  const id = `exec-${++toolN}`;
  on({ type: 'assistant', parent_tool_use_id: parent, seq, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Shell', input: { command: 'x' } }] } });
  on({ type: 'user', parent_tool_use_id: parent, seq: seq + 1, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }] } });
}

const A = 'I reproduced the bad labels with metric values.';
const B = 'I found product IDs in the raw input that ships with the fact pages.';

test("a sub-thread's streamed prose never shows as the thread's own text (no copies over each other)", () => {
  const { result } = renderHook(() => useStructuredChat('t-owner'));
  on({ type: 'user', seq: 5340, message: { role: 'user', content: [{ type: 'text', text: 'Open the PDF vs the video' }] }, dispatch_sent: true, meta: { source: 'user' } });
  subText('sale', 1, 'The sale lookup now uses indexed handles.', 5348);
  subTool('ui', 5350);
  subText('ui', 2, 'I have changed the card builder.', 5395);
  subText('knowledge', 2, 'All five public pages returned the expected URLs.', 5400);
  subTool('runtime', 5401);
  subText('units', 1, A, 5415);
  subTool('runtime', 5416);
  subText('shop', 2, 'The existing 90 tests passed.', 5430);
  subTool('sale', 5431);
  subText('catalog', 2, B, 5442);
  // Today: six bubbles A, B, B, A, B, B (the screenshot). A helper's steps still show, as its whole tool frames.
  expect(result.current.items.filter((i) => i.kind === 'assistant').map((i) => i.text)).toEqual([]);
  expect(result.current.items.filter((i) => i.kind === 'tool').length).toBe(4);
});

test("a sub-thread's stream does not touch the main agent's streamed text", () => {
  const { result } = renderHook(() => useStructuredChat('t-owner'));
  const full = 'I will give the video and the PDF equal space in one card.';
  on(main({ type: 'message_start', message: { id: 'm1' } }));
  on(main({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  on(main({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'I will give the video ' } }));
  // A helper starts its own message and block 0 while the main block is open.
  on(sub('helper', { type: 'message_start', message: { id: 'h1' } }));
  on(sub('helper', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  on(sub('helper', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'helper words, all of them' } }));
  on(main({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'and the PDF equal space in one card.' } }));
  on(main({ type: 'content_block_stop', index: 0, final_text: full }, 10));
  on(sub('helper', { type: 'content_block_stop', index: 0, final_text: 'helper words, all of them' }, 11));
  expect(result.current.items.filter((i) => i.kind === 'assistant').map((i) => i.text)).toEqual([full]);
});
