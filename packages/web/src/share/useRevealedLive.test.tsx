// Smooth reveal of live text on the viewer page (owner 2026-12-02): the viewer reveals the main agent's streaming
// prose with the SAME pacing as the owner's chat (components/tabs/chat/reveal.ts, used by useChatSocket's flush).
import { renderHook, act, cleanup } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ConvItem } from '../api/types';
import { nextRevealed, REVEAL_CATCHUP } from '../components/tabs/chat/reveal';
import { useRevealedLive } from './useRevealedLive';

let queued = new Map<number, FrameRequestCallback>();
let nextId = 0;
const frames = { get length() { return queued.size; } };
beforeEach(() => {
  queued = new Map();
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queued.set(++nextId, cb); return nextId; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { queued.delete(id); });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** Run the frames queued now (one animation frame). */
function frame() { const run = [...queued.values()]; queued = new Map(); act(() => { for (const f of run) f(0); }); }

const text = (n: number) => 'x'.repeat(n);
const live = (t: string, extra: Partial<ConvItem> = {}): ConvItem[] => [{ kind: 'assistant', text: t, uuid: 'live-b0', ...extra }];

describe('the shared reveal pacing', () => {
  it('each frame closes 30% of the gap, at least one character, never past the target', () => {
    expect(REVEAL_CATCHUP).toBe(0.3);
    expect(nextRevealed(0, 100)).toBe(30);
    expect(nextRevealed(30, 100)).toBe(51);
    expect(nextRevealed(99, 100)).toBe(100);
    expect(nextRevealed(100, 100)).toBe(100);
    expect(nextRevealed(120, 100)).toBe(100);
  });
});

describe('useRevealedLive', () => {
  it("a burst of text reveals frame by frame with the owner's pacing, then stops asking for frames", () => {
    const { result, rerender } = renderHook(({ items }) => useRevealedLive(items), { initialProps: { items: live('') } });
    rerender({ items: live(text(100)) });
    const want: number[] = [];
    for (let r = 0; r < 100;) { r = nextRevealed(r, 100); want.push(r); }
    const got: number[] = [];
    for (let i = 0; i < want.length; i++) { frame(); got.push(result.current![0].text!.length); }
    expect(got).toEqual(want);
    expect(result.current![0].text).toBe(text(100));
    expect(frames.length).toBe(0);
  });

  it('text the page has when it opens shows at once (it is not new to this reader)', () => {
    const { result } = renderHook(() => useRevealedLive(live(text(100))));
    expect(result.current![0].text).toHaveLength(100);
    expect(frames.length).toBe(0);
  });

  it('more text while it reveals: the reveal goes on from where it is, toward the new end', () => {
    const { result, rerender } = renderHook(({ items }) => useRevealedLive(items), { initialProps: { items: live('') } });
    rerender({ items: live(text(100)) });
    frame();
    expect(result.current![0].text).toHaveLength(30);
    rerender({ items: live(text(200)) });
    expect(result.current![0].text).toHaveLength(30); // no jump
    frame();
    expect(result.current![0].text).toHaveLength(nextRevealed(30, 200));
  });

  it('tool calls are not animated (as on the owner page); other fields stay as they are', () => {
    const tool: ConvItem = { kind: 'tool', toolName: 'Read', toolId: 't1', toolInput: '{"file_path":"/a"}', uuid: 'live-b1' };
    const { result } = renderHook(() => useRevealedLive([tool]));
    expect(result.current).toEqual([tool]);
    expect(frames.length).toBe(0);
  });

  it('a block the page has shown in full stays the same object (no re-render of its row)', () => {
    const items = live(text(3));
    const { result, rerender } = renderHook(({ items: i }) => useRevealedLive(i), { initialProps: { items } });
    for (let k = 0; k < 5; k++) frame();
    expect(result.current![0]).toBe(items[0]);
    const before = result.current;
    rerender({ items });
    expect(result.current).toBe(before);
  });

  it('no live items: none (the journal item replaced the row); a new block starts its own reveal', () => {
    const { result, rerender } = renderHook(({ items }) => useRevealedLive(items), { initialProps: { items: live(text(50)) as ConvItem[] | undefined } });
    for (let k = 0; k < 20; k++) frame();
    rerender({ items: [] });
    expect(result.current).toEqual([]);
    rerender({ items: undefined });
    expect(result.current).toBeUndefined();
    rerender({ items: live(text(10), { uuid: 'live-b2' }) });
    expect(result.current![0].text).toBe('');
    frame();
    expect(result.current![0].text).toHaveLength(nextRevealed(0, 10));
  });
});
