import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAnalyticsFetch } from './useAnalyticsFetch';
import { useAnalyticsFeed } from '../../stores/analytics';

/*
 * The one fetch rule of the Analytics views (review C4). The daemon bumps the revision of the
 * analytics feed each time a turn closes. A view asked again on each bump, also while its last
 * request was still in flight: on a busy day the requests piled up in the daemon, which answers
 * one at a time. The rule: while the fetch for the filters on screen is in flight, a bump starts
 * nothing; when that fetch ends, ONE more runs if a bump came meanwhile. A change of the filters
 * fetches at once, and the answer for the old filters is ignored.
 */
const bump = () => act(() => { useAnalyticsFeed.setState({ rev: useAnalyticsFeed.getState().rev + 1 }); });

describe('useAnalyticsFetch', () => {
  beforeEach(() => { vi.useFakeTimers(); useAnalyticsFeed.setState({ rev: 0 }); });
  afterEach(() => { vi.useRealTimers(); });

  /** A loader whose answer for a key comes after `delay(key)` milliseconds: "<key>#<number of the call>". */
  function setup(delay: (key: string) => number = () => 100, fails: (call: number) => boolean = () => false) {
    const calls: string[] = [];
    const done = vi.fn();
    const failed = vi.fn();
    const view = renderHook(({ k }: { k: string | null }) => useAnalyticsFetch(
      k,
      () => {
        const call = calls.push(k!);
        return new Promise<string>((resolve, reject) => {
          setTimeout(() => (fails(call) ? reject(new Error(`failed #${call}`)) : resolve(`${k}#${call}`)), delay(k!));
        });
      },
      done, failed,
    ), { initialProps: { k: 'a' as string | null } });
    return { calls, done, failed, view };
  }
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  it('fetches when it mounts, and gives the answer', async () => {
    const { calls, done, failed } = setup();
    expect(calls).toEqual(['a']);
    expect(done).not.toHaveBeenCalled();
    await pass(100);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenLastCalledWith('a#1');
    expect(failed).not.toHaveBeenCalled();
  });

  it('a bump of the revision fetches again when no fetch is in flight', async () => {
    const { calls, done } = setup();
    await pass(100);
    bump();
    expect(calls).toEqual(['a', 'a']);
    await pass(100);
    expect(done).toHaveBeenLastCalledWith('a#2');
  });

  it('while a fetch is in flight, bumps start no fetch; when it ends, ONE more fetch runs', async () => {
    const { calls, done } = setup();
    bump(); bump(); bump();
    await pass(50);
    bump();
    expect(calls).toEqual(['a']);
    await pass(50);
    // The first answer is on screen, and one fetch runs for the four bumps.
    expect(done).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['a', 'a']);
    await pass(100);
    expect(done).toHaveBeenCalledTimes(2);
    expect(done).toHaveBeenLastCalledWith('a#2');
    // No bump came during the second fetch: nothing more runs.
    await pass(1000);
    expect(calls).toEqual(['a', 'a']);
    // A bump during the second fetch of a pair is again one more fetch.
    bump();
    bump();
    expect(calls).toEqual(['a', 'a', 'a']);
    await pass(100);
    expect(calls).toEqual(['a', 'a', 'a', 'a']);
    await pass(100);
    expect(calls).toHaveLength(4);
  });

  it('a change of the filters fetches at once, also while a fetch is in flight, and the old answer is ignored', async () => {
    const { calls, done, view } = setup();
    await pass(40);
    view.rerender({ k: 'b' });
    expect(calls).toEqual(['a', 'b']);
    await pass(60);            // the answer for `a` arrives: it is not the answer for the filters on screen
    expect(done).not.toHaveBeenCalled();
    await pass(40);
    expect(done).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenLastCalledWith('b#2');
  });

  it('a slow answer for the old filters that arrives AFTER the answer for the new filters does not replace it', async () => {
    const { calls, done, view } = setup((key) => (key === 'a' ? 500 : 50));
    view.rerender({ k: 'b' });
    await pass(50);
    expect(done).toHaveBeenLastCalledWith('b#2');
    await pass(500);
    expect(done).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['a', 'b']);
    // The slow answer did not end the wait of a later fetch: a bump fetches at once.
    bump();
    expect(calls).toEqual(['a', 'b', 'b']);
  });

  it('a bump that came for the old filters does not make a second fetch for the new filters', async () => {
    const { calls, view } = setup();
    bump();
    view.rerender({ k: 'b' });
    await pass(100);
    await pass(100);
    expect(calls).toEqual(['a', 'b']);
  });

  it('a fetch that fails gives the error, and a bump that came meanwhile still fetches one time', async () => {
    const { calls, done, failed } = setup(() => 100, (call) => call === 1);
    bump();
    await pass(100);
    expect(failed).toHaveBeenCalledTimes(1);
    expect((failed.mock.lastCall![0] as Error).message).toBe('failed #1');
    expect(calls).toEqual(['a', 'a']);
    await pass(100);
    expect(done).toHaveBeenLastCalledWith('a#2');
  });

  it('with no key it fetches nothing; a key starts it', async () => {
    const { calls, done, view } = setup();
    view.rerender({ k: null });
    await pass(100);
    expect(done).not.toHaveBeenCalled();   // the answer for `a` is of no key on screen
    bump();
    expect(calls).toEqual(['a']);
    view.rerender({ k: 'c' });
    expect(calls).toEqual(['a', 'c']);
    await pass(100);
    expect(done).toHaveBeenLastCalledWith('c#2');
  });

  it('an answer that arrives after the view is gone is ignored, and starts nothing', async () => {
    const { calls, done, failed, view } = setup();
    bump();
    view.unmount();
    await pass(1000);
    expect(done).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(calls).toEqual(['a']);
  });

  it('uses the newest loader and handlers: a view that renders again keeps one fetch', async () => {
    const calls: number[] = [];
    const seen: string[] = [];
    const view = renderHook(({ n }: { n: number }) => useAnalyticsFetch(
      'same', () => { calls.push(n); return new Promise<number>((resolve) => { setTimeout(() => resolve(n), 100); }); }, (value) => { seen.push(`${n}:${value}`); }, () => {},
    ), { initialProps: { n: 1 } });
    view.rerender({ n: 2 });
    view.rerender({ n: 3 });
    expect(calls).toEqual([1]);
    await pass(100);
    // The answer goes to the handler of the newest render.
    expect(seen).toEqual(['3:1']);
  });
});
