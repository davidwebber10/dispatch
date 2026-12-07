import { beforeEach, expect, test, vi } from 'vitest';
import { shareApi } from '../api/share';
import { shareFixture, sharesFixture } from '../test/shareFixture';
import { queuedPrompts, shareTotals, useShares } from './shares';

beforeEach(() => {
  vi.restoreAllMocks();
  useShares.setState({ live: {}, started: false });
});

test('loadList keys the live shares by thread, then by mode (a thread can be there twice)', async () => {
  vi.spyOn(shareApi, 'listShares').mockResolvedValue({ shares: [
    shareFixture({ terminalId: 't1', mode: 'view' }),
    shareFixture({ id: 'y', terminalId: 't1', mode: 'interact' }),
    shareFixture({ id: 'x', terminalId: 't2', mode: 'view' }),
  ] });
  await useShares.getState().loadList();
  const live = useShares.getState().live;
  expect(Object.keys(live).sort()).toEqual(['t1', 't2']);
  expect(live.t1.view?.id).toBe('abcdefghjkmn');
  expect(live.t1.interact?.id).toBe('y');
  expect(live.t2.interact).toBeNull();
});

test('an older daemon (404) leaves the list empty, with no throw', async () => {
  vi.spyOn(shareApi, 'listShares').mockRejectedValue(new Error('404'));
  await expect(useShares.getState().loadList()).resolves.toBeUndefined();
  expect(useShares.getState().live).toEqual({});
});

test('share:changed reads that thread again, and the list when a view loaded it', async () => {
  const one = vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ view: { viewers: [{ vid: 'v', name: 'Ann' }] } }));
  const list = vi.spyOn(shareApi, 'listShares').mockResolvedValue({ shares: [] });
  useShares.getState().applyEvent({ type: 'share:changed', terminalId: 't1', mode: 'view' } as never);
  await vi.waitFor(() => expect(useShares.getState().live.t1?.view?.viewers).toHaveLength(1));
  expect(one).toHaveBeenCalledWith('t1');
  expect(list).not.toHaveBeenCalled();
  useShares.setState({ started: true });
  useShares.getState().applyEvent({ type: 'share:changed', terminalId: 't1', mode: 'interact' } as never);
  expect(list).toHaveBeenCalled();
});

test('a thread with no live link leaves the list', async () => {
  useShares.setState({ live: { t1: sharesFixture({ view: {} }) } });
  vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue({ view: null, interact: null });
  await useShares.getState().loadThread('t1');
  expect(useShares.getState().live.t1).toBeUndefined();
});

test('put for one mode keeps the other link', () => {
  useShares.setState({ live: { t1: sharesFixture({ view: {}, interact: {} }) } });
  useShares.getState().put('t1', 'view', null);
  expect(useShares.getState().live.t1.view).toBeNull();
  expect(useShares.getState().live.t1.interact?.id).toBe('pqrstvwxyz23');
  useShares.getState().put('t1', 'interact', null);
  expect(useShares.getState().live.t1).toBeUndefined();
});

test('shareTotals sums the viewers of both links; only Interact prompts wait; any offline link dims', () => {
  const t = sharesFixture({
    view: { viewers: [{ vid: 'a', name: 'Ann' }, { vid: 'b', name: 'Bo' }] },
    interact: { viewers: [{ vid: 'c', name: 'Cy' }], hostOnline: false, pending: [{ pid: 'p', vid: 'c', name: 'Cy', text: 'x', reason: '', at: 0, rev: 1 }] },
  });
  expect(shareTotals(t)).toEqual({ viewers: 3, live: false, waiting: true });
  expect(shareTotals({ view: null, interact: null })).toBeNull();
});

test('queuedPrompts: the Interact link\'s queue, oldest first; an older daemon without `queued` is empty', () => {
  const q = { pid: 'p', vid: 'c', name: 'Cy', text: 'x', at: 1, by: 'owner' as const, edited: true };
  expect(queuedPrompts(sharesFixture({ interact: { queued: [q] } }))).toEqual([q]);
  expect(queuedPrompts(sharesFixture({ interact: {} }))).toEqual([]);
  expect(queuedPrompts({ view: null, interact: null })).toEqual([]);
});

test('other events do nothing', () => {
  const one = vi.spyOn(shareApi, 'getThreadShares');
  useShares.getState().applyEvent({ type: 'terminal:status', terminalId: 't1', status: 'idle' } as never);
  expect(one).not.toHaveBeenCalled();
});
