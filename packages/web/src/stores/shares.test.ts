import { beforeEach, expect, test, vi } from 'vitest';
import { shareApi } from '../api/share';
import { shareFixture } from '../test/shareFixture';
import { useShares } from './shares';

beforeEach(() => {
  vi.restoreAllMocks();
  useShares.setState({ live: {}, started: false });
});

test('loadList keys the live shares by thread', async () => {
  vi.spyOn(shareApi, 'listShares').mockResolvedValue({ shares: [shareFixture({ terminalId: 't1' }), shareFixture({ id: 'x', terminalId: 't2' })] });
  await useShares.getState().loadList();
  expect(Object.keys(useShares.getState().live).sort()).toEqual(['t1', 't2']);
});

test('an older daemon (404) leaves the list empty, with no throw', async () => {
  vi.spyOn(shareApi, 'listShares').mockRejectedValue(new Error('404'));
  await expect(useShares.getState().loadList()).resolves.toBeUndefined();
  expect(useShares.getState().live).toEqual({});
});

test('share:changed reads that thread again, and the list when a view loaded it', async () => {
  const one = vi.spyOn(shareApi, 'getThreadShare').mockResolvedValue({ share: shareFixture({ viewers: [{ vid: 'v', name: 'Ann' }] }) });
  const list = vi.spyOn(shareApi, 'listShares').mockResolvedValue({ shares: [] });
  useShares.getState().applyEvent({ type: 'share:changed', terminalId: 't1' });
  await vi.waitFor(() => expect(useShares.getState().live.t1?.viewers).toHaveLength(1));
  expect(one).toHaveBeenCalledWith('t1');
  expect(list).not.toHaveBeenCalled();
  useShares.setState({ started: true });
  useShares.getState().applyEvent({ type: 'share:changed', terminalId: 't1' });
  expect(list).toHaveBeenCalled();
});

test('a share that ended (null) leaves the list', async () => {
  useShares.setState({ live: { t1: shareFixture() } });
  vi.spyOn(shareApi, 'getThreadShare').mockResolvedValue({ share: null });
  await useShares.getState().loadThread('t1');
  expect(useShares.getState().live.t1).toBeUndefined();
});

test('other events do nothing', () => {
  const one = vi.spyOn(shareApi, 'getThreadShare');
  useShares.getState().applyEvent({ type: 'terminal:status', terminalId: 't1', status: 'idle' } as never);
  expect(one).not.toHaveBeenCalled();
});
