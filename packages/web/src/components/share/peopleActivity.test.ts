import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareFrame, ShareFrameListener, ShareSocket } from '../../api/share-socket';
import { MAX_LEFT, activityLabel, ago, usePeopleActivity, useRoster, type RosterInput } from './peopleActivity';

const T0 = 1_700_000_000_000;
function fakeSocket() {
  const listeners = new Set<ShareFrameListener>();
  const socket: ShareSocket = { send: () => true, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } };
  return { socket, emit: (f: ShareFrame) => act(() => { listeners.forEach((fn) => fn(f)); }) };
}
const who = (id: string) => ({ id, name: id, color: 'var(--term-cyan)' });

beforeEach(() => { vi.useFakeTimers({ now: T0 }); });
afterEach(() => { vi.useRealTimers(); });

describe('usePeopleActivity', () => {
  it('an activity frame sets visible; a hidden report dates lastActiveAt by its age', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => usePeopleActivity(s.socket));
    s.emit({ t: 'activity', who: who('a'), visible: true, ago: 0 });
    expect(result.current.a).toEqual({ visible: true, lastActiveAt: T0 });
    s.emit({ t: 'activity', who: who('b'), visible: false, ago: 120_000 });
    expect(result.current.b).toEqual({ visible: false, lastActiveAt: T0 - 120_000 });
    s.emit({ t: 'activity', who: who('owner'), visible: true });
    s.emit({ t: 'activity', who: who('c'), visible: 'yes' });
    expect(Object.keys(result.current)).toEqual(['a', 'b']);
  });

  it('a pointer move or a draft counts as activity; a clear does not', () => {
    const s = fakeSocket();
    const { result } = renderHook(() => usePeopleActivity(s.socket));
    s.emit({ t: 'activity', who: who('a'), visible: false, ago: 0 });
    vi.advanceTimersByTime(60_000);
    s.emit({ t: 'presence', who: who('a'), cursor: null, sel: null });
    expect(result.current.a.lastActiveAt).toBe(T0);
    s.emit({ t: 'draft', who: who('a'), text: 'hi' });
    expect(result.current.a).toEqual({ visible: false, lastActiveAt: T0 + 60_000 });
    s.emit({ t: 'presence', who: who('z'), cursor: { col: 1, row: 1 }, sel: null });
    expect(result.current.z).toEqual({ visible: null, lastActiveAt: T0 + 60_000 });
  });
});

describe('useRoster', () => {
  const p = (id: string): RosterInput => ({ id, name: id, color: 'c', mode: 'view' });
  it('join order; a person who leaves stays with leftAt; a return clears it; a new share starts over', () => {
    const { result, rerender } = renderHook(({ cur, key }) => useRoster(cur, key), { initialProps: { cur: [p('a'), p('b')], key: 's1' } });
    vi.advanceTimersByTime(1000);
    rerender({ cur: [p('c'), p('a')], key: 's1' });
    expect(result.current.map((e) => [e.id, e.leftAt])).toEqual([['a', null], ['b', T0 + 1000], ['c', null]]);
    rerender({ cur: [p('c'), p('a'), p('b')], key: 's1' });
    expect(result.current.find((e) => e.id === 'b')!.leftAt).toBeNull();
    rerender({ cur: [], key: 's2' });
    expect(result.current).toEqual([]);
  });

  it(`keeps at most ${MAX_LEFT} people who left, the latest`, () => {
    const all = Array.from({ length: 10 }, (_, i) => p(`v${i}`));
    const { result, rerender } = renderHook(({ cur }) => useRoster(cur, 'k'), { initialProps: { cur: all } });
    for (let i = 0; i < 10; i++) { vi.advanceTimersByTime(1000); rerender({ cur: all.slice(i + 1) }); }
    expect(result.current).toHaveLength(MAX_LEFT);
    expect(result.current[0].id).toBe('v2');
  });
});

describe('ago / activityLabel', () => {
  it('reads plainly', () => {
    expect(ago(10_000)).toBe('just now');
    expect(ago(4 * 60_000)).toBe('4 min ago');
    expect(ago(3 * 3600_000)).toBe('3 h ago');
    expect(activityLabel({ visible: true, lastActiveAt: 0, leftAt: null }, 1e6)).toBe('Viewing now');
    expect(activityLabel({ visible: false, lastActiveAt: 0, leftAt: 0 }, 600_000)).toBe('Left 10 min ago');
  });
});
