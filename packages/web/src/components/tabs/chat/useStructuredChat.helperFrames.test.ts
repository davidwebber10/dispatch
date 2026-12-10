// packages/web/src/components/tabs/chat/useStructuredChat.helperFrames.test.ts
//
// Owner 2026-12-02 ("this has gotta be a dispatch bug??"): the owner's live chat showed only "The"
// of a long answer, while the viewer and a reload showed it all. The thread had background helper
// agents (subagents-v1) running. Their whole `assistant` frames (`parent_tool_use_id`) arrived WHILE the
// main message's text block streamed. The frame sequence below is the real one of thread 5beffd99
// (journal seq 19631..19645), with the ids shortened and the text replaced.
import { renderHook, act } from '@testing-library/react';
import { test, expect, vi, beforeEach } from 'vitest';
import { useStructuredChat } from './useStructuredChat';
import * as sock from '../../../api/structured-socket';

vi.mock('@shadcn/react/message-scroller', () => ({ useMessageScrollerScrollable: () => ({ start: false, end: false }) }));

let cbs: { onEvent: (e: any) => void };
let rafCbs: FrameRequestCallback[] = [];
function drainRaf(maxFrames = 200) {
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

const MAIN = 'msg_main';
const se = (event: any) => ({ type: 'stream_event', event, parent_tool_use_id: null });
const helperTool = (parent: string, msg: string, uuid: string, id: string) => ({
  type: 'assistant', parent_tool_use_id: parent, uuid,
  message: { id: msg, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: `step ${id}` } }] },
});
const helperResult = (parent: string, uuid: string, id: string) => ({
  type: 'user', parent_tool_use_id: parent, uuid,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
});
const HELPER_THINKING = (parent: string, msg: string, uuid: string) => ({
  type: 'assistant', parent_tool_use_id: parent, uuid,
  message: { id: msg, role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'x' }] },
});

const FULL = 'The next deploy is about an hour away. The free hosted relay is the larger remaining job.\n\n**The next deploy**\n\n- one chat view\n- the share link';

/** The real order: main thinking (whole), main text streams "The", helper frames interleave, the rest of the text, the whole text frame, the result. */
function replay(on: (e: any) => void, tail: string[]) {
  on({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'how close are we' }] }, dispatch_sent: true, meta: { source: 'user' } });
  on(se({ type: 'message_start', message: { id: MAIN } }));
  on(se({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }));
  on(se({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }));
  on({ type: 'assistant', uuid: 'u-think', message: { id: MAIN, role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 's' }] } }); // seq 19632
  on(se({ type: 'content_block_stop', index: 0 }));
  on(se({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }));
  on(se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The' } }));
  // seq 19633..19643: four helper steps (two helpers), their results, and two helper thinking frames.
  on(helperTool('toolu_A', 'msg_h1', 'h1', 'tA1'));
  on(helperResult('toolu_A', 'h1r', 'tA1'));
  on(helperResult('toolu_B', 'h0r', 'tB0'));
  on(helperTool('toolu_C', 'msg_h2', 'h2', 'tC1'));
  for (const t of tail.slice(0, 2)) on(se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } }));
  on(helperResult('toolu_C', 'h2r', 'tC1'));
  on(helperTool('toolu_A', 'msg_h3', 'h3', 'tA2'));
  on(helperResult('toolu_A', 'h3r', 'tA2'));
  on(helperTool('toolu_B', 'msg_h4', 'h4', 'tB1'));
  on(helperResult('toolu_B', 'h4r', 'tB1'));
  on(HELPER_THINKING('toolu_C', 'msg_h5', 'h5'));
  on(HELPER_THINKING('toolu_B', 'msg_h6', 'h6'));
  for (const t of tail.slice(2)) on(se({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: t } }));
  on({ type: 'assistant', uuid: 'u-text', message: { id: MAIN, role: 'assistant', content: [{ type: 'text', text: FULL }] } }); // seq 19644
  on(se({ type: 'content_block_stop', index: 1 }));
  on(se({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }));
  on(se({ type: 'message_stop' }));
  on({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: 1, num_turns: 1, duration_ms: 7600, usage: { input_tokens: 4, output_tokens: 678 } }); // seq 19645
}

const rest = FULL.slice('The'.length);
const TAIL = [rest.slice(0, 20), rest.slice(20, 50), rest.slice(50, 90), rest.slice(90)];

test("helper frames that arrive while the main text streams do not freeze the main answer at its first delta", () => {
  const { result } = renderHook(() => useStructuredChat('t-owner'));
  // One act per frame: in the browser each frame is its own task, so React applies each update before the next frame.
  replay((e) => act(() => cbs.onEvent(e)), TAIL);
  drainRaf();
  const texts = result.current.items.filter((i) => i.kind === 'assistant');
  expect(texts.map((i) => i.text)).toEqual([FULL]);
  // The main text item keeps the main message's identity, never a helper's.
  expect(texts[0].uuid).toBe('u-text');
  // The four helper steps are drawn once each, under their own identity.
  const tools = result.current.items.filter((i) => i.kind === 'tool');
  expect(tools.map((t) => t.toolId)).toEqual(['tA1', 'tC1', 'tA2', 'tB1']);
  expect(tools.map((t) => t.uuid)).toEqual(['h1', 'h2', 'h3', 'h4']);
  // The main thinking block keeps its own identity too.
  expect(result.current.items.filter((i) => i.kind === 'thinking').map((i) => i.uuid)).toEqual(['u-think']);
});

test("the main text renders while it streams, between helper frames (not only at the whole frame)", () => {
  const { result } = renderHook(() => useStructuredChat('t-owner'));
  const on = (e: any) => act(() => cbs.onEvent(e));
  on(se({ type: 'message_start', message: { id: MAIN } }));
  on(se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
  on(se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The' } }));
  on(helperTool('toolu_A', 'msg_h1', 'h1', 'tA1'));
  on(se({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' rest' } }));
  drainRaf();
  expect(result.current.items.filter((i) => i.kind === 'assistant').map((i) => i.text)).toEqual(['The rest']);
});

test("a helper's prose and thinking never show as the thread's own, streaming or not", () => {
  const { result } = renderHook(() => useStructuredChat('t-owner'));
  const on = (e: any) => act(() => cbs.onEvent(e));
  {
    on({ type: 'assistant', parent_tool_use_id: 'toolu_A', uuid: 'hx', message: { id: 'msg_hx', content: [{ type: 'text', text: 'helper words' }, { type: 'tool_use', id: 'tX', name: 'Bash', input: {} }] } });
    on(se({ type: 'message_start', message: { id: MAIN } }));
    on(se({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    on({ type: 'assistant', parent_tool_use_id: 'toolu_A', uuid: 'hy', message: { id: 'msg_hy', content: [{ type: 'text', text: 'more helper words' }] } });
  }
  drainRaf();
  expect(JSON.stringify(result.current.items)).not.toContain('helper words');
  expect(result.current.items.filter((i) => i.kind === 'tool').map((t) => t.toolId)).toEqual(['tX']);
});
