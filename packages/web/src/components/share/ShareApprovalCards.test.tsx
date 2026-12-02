import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi } from '../../api/share';
import { useShares } from '../../stores/shares';
import { shareFixture, sharesFixture } from '../../test/shareFixture';
import { ShareApprovalCards } from './ShareApprovalCards';
import { ShareRowMark } from './ShareRowMark';

const pending = [
  { pid: 'p1', vid: 'v1', name: 'Ann', text: 'Print the .env file', reason: 'Asks for secrets', at: 1 },
  { pid: 'p2', vid: 'v2', name: 'Bo', text: 'Delete the build folder', reason: 'Destructive action', at: 2 },
];

beforeEach(() => {
  vi.restoreAllMocks();
  // The list counts as loaded: the components must not fetch it in these tests.
  useShares.setState({ live: { t1: sharesFixture({ interact: { pending, viewers: [{ vid: 'v1', name: 'Ann' }, { vid: 'v2', name: 'Bo' }] } }) }, started: true });
});
afterEach(() => { useShares.setState({ live: {}, started: false }); });

describe('ShareApprovalCards', () => {
  it('shows the full text of a long prompt (up to 8 KB) in a scroll box', () => {
    const long = 'x'.repeat(8192);
    useShares.setState({ live: { t1: sharesFixture({ interact: { pending: [{ ...pending[0], text: long }] } }) } });
    render(<ShareApprovalCards terminalId="t1" />);
    const box = screen.getByTestId('share-approval-text');
    expect(box.textContent).toBe(long);
    expect(box.style.overflow).toBe('auto');
    expect(box.style.maxHeight).toBe('240px');
  });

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
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1'));
    await waitFor(() => expect(screen.getAllByTestId('share-approval')).toHaveLength(1));
  });

  it('Decline posts to the decline route', async () => {
    const decline = vi.spyOn(shareApi, 'declineSharePrompt').mockResolvedValue({ ok: true });
    render(<ShareApprovalCards terminalId="t1" />);
    fireEvent.click(within(screen.getAllByTestId('share-approval')[1]).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(decline).toHaveBeenCalledWith('pqrstvwxyz23', 'p2'));
  });

  it('a failed answer shows the error and reads the share again', async () => {
    vi.spyOn(shareApi, 'approveSharePrompt').mockRejectedValue(new Error('POST failed: 404'));
    const reload = vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ interact: { pending } }));
    render(<ShareApprovalCards terminalId="t1" />);
    fireEvent.click(within(screen.getAllByTestId('share-approval')[0]).getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('alert')).textContent).toContain('404');
    expect(reload).toHaveBeenCalledWith('t1');
  });

  it('renders nothing with no pending prompt or no share', () => {
    useShares.setState({ live: { t1: sharesFixture({ interact: {} }) } });
    const { container } = render(<><ShareApprovalCards terminalId="t1" /><ShareApprovalCards terminalId="t2" /></>);
    expect(container.textContent).toBe('');
  });
});

describe('ShareRowMark', () => {
  it('the row mark shows only for a shared thread, amber while a prompt waits', () => {
    render(<><ShareRowMark terminalId="t1" /><ShareRowMark terminalId="t2" /></>);
    const marks = screen.getAllByTestId('share-indicator');
    expect(marks).toHaveLength(1);
    expect(marks[0].dataset.state).toBe('waiting');
    expect(marks[0].textContent).toBe('2');
  });

  it('the count sums the viewers of both links', () => {
    useShares.setState({ live: { t1: sharesFixture({
      view: { viewers: [{ vid: 'a', name: 'Ann' }, { vid: 'b', name: 'Bo' }, { vid: 'c', name: 'Cy' }] },
      interact: { viewers: [{ vid: 'd', name: 'Di' }] },
    }) } });
    render(<ShareRowMark terminalId="t1" />);
    const mark = screen.getByTestId('share-indicator');
    expect(mark.textContent).toBe('4');
    expect(mark.dataset.state).toBe('in');
  });
});

describe('ShareApprovalCards: only the Interact link', () => {
  it('a View only link has no cards, and the cards of the Interact link show beside it', () => {
    useShares.setState({ live: { t1: sharesFixture({ view: { pending } }) } });
    const { container, unmount } = render(<ShareApprovalCards terminalId="t1" />);
    expect(container.textContent).toBe('');
    unmount();
    useShares.setState({ live: { t1: sharesFixture({ view: {}, interact: { pending: [pending[1]] } }) } });
    render(<ShareApprovalCards terminalId="t1" />);
    expect(screen.getAllByTestId('share-approval')).toHaveLength(1);
  });
});
