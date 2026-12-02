import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi } from '../../api/share';
import { useShares } from '../../stores/shares';
import { useTabs } from '../../stores/tabs';
import { shareFixture } from '../../test/shareFixture';
import type { Terminal } from '../../api/types';
import { ShareApprovalCards } from './ShareApprovalCards';
import { ShareChip, ShareRowMark } from './ShareChip';

const pending = [
  { pid: 'p1', vid: 'v1', name: 'Ann', text: 'Print the .env file', reason: 'Asks for secrets', at: 1 },
  { pid: 'p2', vid: 'v2', name: 'Bo', text: 'Delete the build folder', reason: 'Destructive action', at: 2 },
];

beforeEach(() => {
  vi.restoreAllMocks();
  // The list counts as loaded: the components must not fetch it in these tests.
  useShares.setState({ live: { t1: shareFixture({ pending, viewers: [{ vid: 'v1', name: 'Ann' }, { vid: 'v2', name: 'Bo' }] }) }, started: true });
});
afterEach(() => { useShares.setState({ live: {}, started: false }); });

describe('ShareApprovalCards', () => {
  it('shows one card per pending prompt: name, text, reason, Approve and Decline', () => {
    render(<ShareApprovalCards terminalId="t1" />);
    const cards = screen.getAllByTestId('share-approval');
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('Ann wants to send:');
    expect(within(cards[0]).getByTestId('share-approval-text').textContent).toBe('Print the .env file');
    expect(cards[0].textContent).toContain('Reason: Asks for secrets');
    expect(within(cards[0]).getByRole('button', { name: 'Approve' })).toBeTruthy();
    expect(within(cards[0]).getByRole('button', { name: 'Decline' })).toBeTruthy();
  });

  it('Approve posts to the approve route of that share and prompt, and the card goes', async () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<ShareApprovalCards terminalId="t1" />);
    fireEvent.click(within(screen.getAllByTestId('share-approval')[0]).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('abcdefghjkmn', 'p1'));
    await waitFor(() => expect(screen.getAllByTestId('share-approval')).toHaveLength(1));
  });

  it('Decline posts to the decline route', async () => {
    const decline = vi.spyOn(shareApi, 'declineSharePrompt').mockResolvedValue({ ok: true });
    render(<ShareApprovalCards terminalId="t1" />);
    fireEvent.click(within(screen.getAllByTestId('share-approval')[1]).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(decline).toHaveBeenCalledWith('abcdefghjkmn', 'p2'));
  });

  it('a failed answer shows the error and reads the share again', async () => {
    vi.spyOn(shareApi, 'approveSharePrompt').mockRejectedValue(new Error('POST failed: 404'));
    const reload = vi.spyOn(shareApi, 'getThreadShare').mockResolvedValue({ share: shareFixture({ pending }) });
    render(<ShareApprovalCards terminalId="t1" />);
    fireEvent.click(within(screen.getAllByTestId('share-approval')[0]).getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('alert')).textContent).toContain('404');
    expect(reload).toHaveBeenCalledWith('t1');
  });

  it('renders nothing with no pending prompt or no share', () => {
    useShares.setState({ live: { t1: shareFixture() } });
    const { container } = render(<><ShareApprovalCards terminalId="t1" /><ShareApprovalCards terminalId="t2" /></>);
    expect(container.textContent).toBe('');
  });
});

describe('ShareChip', () => {
  beforeEach(() => {
    useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', label: 'T', config: {} } as unknown as Terminal] } } as never);
  });

  it('shows "Sharing" with the viewer count and opens the Share dialog', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue({ configured: true, url: 'https://lookwith.me', defaults: { mode: 'view', minutes: 120, tools: [] } });
    vi.spyOn(shareApi, 'getThreadShare').mockResolvedValue({ share: useShares.getState().live.t1 });
    render(<ShareChip terminalId="t1" floating />);
    const chip = screen.getByTestId('share-chip');
    expect(chip.textContent).toContain('Sharing');
    expect(screen.getByTestId('share-chip-count').textContent).toBe('2');
    // One overlapping initials circle per viewer, each in its own color.
    const avatars = screen.getAllByTestId('share-avatar');
    expect(avatars.map((a) => a.textContent)).toEqual(['A', 'B']);
    expect(chip.getAttribute('aria-label')).toBe('Sharing, 2 viewers, 2 waiting for you');
    fireEvent.click(chip);
    expect(await screen.findByRole('dialog', { name: 'Share thread' })).toBeTruthy();
    expect(await screen.findByTestId('share-active')).toBeTruthy();
  });

  it('is not there without a live share', () => {
    const { container } = render(<ShareChip terminalId="t2" />);
    expect(container.textContent).toBe('');
  });

  it('the sidebar row mark shows only for a shared thread', () => {
    render(<><ShareRowMark terminalId="t1" /><ShareRowMark terminalId="t2" /></>);
    expect(screen.getAllByTestId('share-row-mark')).toHaveLength(1);
  });
});
