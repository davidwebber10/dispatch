// Share pointer stops (owner 2026-12-01): "when a bunch of text gets added to the dispatch view, and
// the lookwith.me autoscrolls, but dispatch doesn't ... if i scroll back down to the bottom in
// Dispatch, and then move mouse around in lookwith.me, the mouse is not showing anymore in dispatch."
//
// The chain, end to end in jsdom: new text streams into the owner's chat (useStructuredChat), the
// owner's timeline draws it (renderTimeline), and a viewer's pointer anchored on that text (the
// viewer page knows it by its journal seq) must resolve on the owner's page.
import { renderHook, act, render } from '@testing-library/react';
import { test, expect, vi, beforeEach } from 'vitest';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { useStructuredChat } from './useStructuredChat';
import { renderTimeline } from './timeline';
import * as sock from '../../../api/structured-socket';
import { threadViewCache } from '../../../lib/threadViewCache';
import { locateAnchor } from '../../../share/presence/anchors';

let cbs: { onEvent: (e: unknown) => void; onEventSeen?: (e: unknown) => void };
beforeEach(() => {
  vi.restoreAllMocks();
  vi.stubGlobal('requestAnimationFrame', () => 1);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  threadViewCache.clear();
  vi.spyOn(sock, 'openStructuredSocket').mockImplementation(((opts: typeof cbs) => { cbs = opts; return { close: () => {} }; }) as never);
});
const live = (e: unknown) => act(() => { cbs.onEventSeen?.(e); cbs.onEvent(e); });

test("a viewer's pointer on text that streamed into the owner's chat is drawn there (no reload)", () => {
  const { result } = renderHook(() => useStructuredChat('t1'));
  live({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'question' }] }, seq: 41 });
  live({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } });
  live({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  live({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'A lot of new text.' } } });
  live({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
  live({ type: 'assistant', uuid: 'u-a', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'A lot of new text.' }] }, seq: 42 });

  const view = render(
    <MessageScroller.Provider>
      <MessageScroller.Root>
        <MessageScroller.Viewport data-testid="owner-chat">
          <MessageScroller.Content>{renderTimeline(result.current.items, () => {}, new Set())}</MessageScroller.Content>
        </MessageScroller.Viewport>
      </MessageScroller.Root>
    </MessageScroller.Provider>,
  );
  const container = view.getByTestId('owner-chat');
  const el = container.querySelector<HTMLElement>('[data-share-item="42"]');
  expect(el).not.toBeNull();
  el!.getBoundingClientRect = () => ({ left: 0, top: 100, width: 600, height: 40, right: 600, bottom: 140, x: 0, y: 100, toJSON() { return {}; } }) as DOMRect;
  // The viewer's pointer, anchored on the new text by its journal seq.
  expect(locateAnchor(container, { item: '42', fx: 0.5, fy: 0.5 })?.point).toEqual({ x: 300, y: 120 });
});
