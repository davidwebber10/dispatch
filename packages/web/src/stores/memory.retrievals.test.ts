import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useMemory } from './memory';
import { api } from '../api/client';
import type { MemoryRetrieval } from '../api/types';

const row = (id: number, over: Partial<MemoryRetrieval> = {}): MemoryRetrieval => ({
  id, at: '2026-12-10T09:00:00Z', tool: 'memory_search', query: 'q', resultCount: 0,
  thread: { terminalId: 't1', name: 'One', projectId: 'p1', projectName: 'P' }, refs: [], ...over,
});
const send = (r: MemoryRetrieval) => useMemory.getState().applyEvent({ type: 'memory:retrieval', retrieval: r } as never);

/** `memory:retrieval` events: a new id goes on top once; a known id (the second call of one memory_search) replaces its row. */
describe('memory store: retrieval events', () => {
  beforeEach(() => {
    useMemory.setState({ retrievals: { items: [row(1, { resultCount: 2 })], week: { lookups: 1, threads: 1, empty: 0 } } });
  });

  it('a new id goes on top, once', () => {
    send(row(2));
    send(row(2));
    const s = useMemory.getState().retrievals!;
    expect(s.items.map((x) => x.id)).toEqual([2, 1]);
    expect(s.week).toEqual({ lookups: 2, threads: 1, empty: 1 });
  });

  it('a known id replaces its row in place: the second call of one memory_search turns an empty row into one with refs', () => {
    send(row(2));
    send(row(3, { resultCount: 1 }));
    const ref = { project: 'p1', projectName: 'P', thread: 'x', threadName: 'X', from: 1, to: 3 };
    send(row(2, { resultCount: 4, refs: [ref] }));
    const s = useMemory.getState().retrievals!;
    expect(s.items.map((x) => x.id)).toEqual([3, 2, 1]);
    expect(s.items[1].resultCount).toBe(4);
    expect(s.items[1].refs).toEqual([ref]);
    // Not counted twice, and no longer counted as empty.
    expect(s.week).toEqual({ lookups: 3, threads: 1, empty: 0 });
  });

  it('memory:changed (a forget) reloads the retrievals when they are on screen, and not before', async () => {
    const spy = vi.spyOn(api, 'memoryRetrievals').mockResolvedValue({ items: [], week: { lookups: 0, threads: 0, empty: 0 } });
    useMemory.getState().applyEvent({ type: 'memory:changed', scope: 'you' } as never);
    expect(spy).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(useMemory.getState().retrievals!.items).toEqual([]));
    useMemory.setState({ retrievals: null });
    useMemory.getState().applyEvent({ type: 'memory:changed', scope: 'you' } as never);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
});
