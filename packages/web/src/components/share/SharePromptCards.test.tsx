import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi, type ShareQueuedPrompt } from '../../api/share';
import { useShares } from '../../stores/shares';
import { sharesFixture } from '../../test/shareFixture';
import { SharePromptCards, useHasSharePrompts } from './SharePromptCards';
import { ShareRowMark } from './ShareRowMark';
import { VIEWER_TURN_NOTICE } from './ShareBar';

const pending = [
  { pid: 'p1', vid: 'v1', name: 'Ann', text: 'Print the .env file', reason: 'Asks for secrets', at: 1 },
  { pid: 'p2', vid: 'v2', name: 'Bo', text: 'Delete the build folder', reason: 'Destructive action', at: 3 },
];
const queued: ShareQueuedPrompt[] = [{ pid: 'q1', vid: 'v2', name: 'Bo', text: 'Show me the diff for ShareBar.', at: 2, by: 'owner', edited: true }];
const viewers = [{ vid: 'v1', name: 'Ann' }, { vid: 'v2', name: 'Bo' }];

const cards = () => screen.getAllByTestId('share-prompt-card');
const card = (pid: string) => cards().find((c) => c.dataset.pid === pid)!;
const set = (interact: Parameters<typeof sharesFixture>[0]['interact']) => useShares.setState({ live: { t1: sharesFixture({ interact }) } });

beforeEach(() => {
  vi.restoreAllMocks();
  // The list counts as loaded: the components must not fetch it in these tests.
  useShares.setState({ live: { t1: sharesFixture({ interact: { pending, viewers } }) }, started: true });
});
afterEach(() => { useShares.setState({ live: {}, started: false }); });

describe('SharePromptCards: the states', () => {
  it('a waiting card: the viewer circle and name, the full text, "Waits for you", the reason, Approve / Edit / Decline', () => {
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    expect(c.dataset.state).toBe('waiting');
    expect(within(c).getByTestId('share-prompt-avatar').textContent).toBe('A');
    expect(within(c).getByTestId('share-prompt-name').textContent).toBe('Ann');
    expect(within(c).getByTestId('share-prompt-state').textContent).toBe('Waits for you');
    expect(within(c).getByTestId('share-prompt-text').textContent).toBe('Print the .env file');
    expect(c.textContent).toContain('Reason: Asks for secrets');
    for (const name of ['Approve', 'Edit', 'Decline']) expect(within(c).getByRole('button', { name })).toBeTruthy();
  });

  it('the avatar and name take the viewer color, the same one the share bar uses', () => {
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    const avatar = within(c).getByTestId('share-prompt-avatar');
    expect(avatar.style.background).toMatch(/^var\(--/);
    expect(within(c).getByTestId('share-prompt-name').style.color).toBe(avatar.style.background);
  });

  it('a queued card: "Approved · waits for the thread", no actions, "Edited by you" when the owner edited it', () => {
    set({ pending: [], queued, viewers });
    render(<SharePromptCards terminalId="t1" />);
    const c = card('q1');
    expect(c.dataset.state).toBe('queued');
    expect(within(c).getByTestId('share-prompt-state').textContent).toBe('Approved · waits for the thread');
    expect(within(c).queryAllByRole('button').filter((b) => b.textContent !== 'More')).toHaveLength(0);
    expect(within(c).getByTestId('share-prompt-edited').textContent).toBe('Edited by you');
  });

  it('a queued card the owner did not edit has no "Edited" line', () => {
    set({ pending: [], queued: [{ ...queued[0], edited: false }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('q1')).queryByTestId('share-prompt-edited')).toBeNull();
  });

  it('"Edited by Ann" on a waiting card the viewer changed after sending', () => {
    set({ pending: [{ ...pending[0], viewerEdited: true }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('p1')).getByTestId('share-prompt-edited').textContent).toBe('Edited by Ann');
  });

  it('a running viewer turn: a "Running" card with the notice and a Stop button that POSTs stop-turn', async () => {
    set({ pending: [], viewers, viewerTurn: { phase: 'open', name: 'Bo' } });
    const stop = vi.spyOn(shareApi, 'stopViewerTurn').mockResolvedValue({ ok: true });
    vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ interact: {} }));
    render(<SharePromptCards terminalId="t1" />);
    const c = cards()[0];
    expect(c.dataset.state).toBe('running');
    expect(within(c).getByTestId('share-prompt-name').textContent).toBe('Bo');
    expect(within(c).getByTestId('share-prompt-state').textContent).toBe('Running');
    expect(c.textContent).toContain(VIEWER_TURN_NOTICE);
    fireEvent.click(within(c).getByRole('button', { name: "Stop the viewer's turn" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith('t1'));
  });

  it('a closed viewer turn has no Running card', () => {
    set({ pending: [], viewers, viewerTurn: { phase: 'closed', name: 'Bo' } });
    const { container } = render(<SharePromptCards terminalId="t1" />);
    expect(container.textContent).toBe('');
  });

  it('oldest first: the running turn, then waiting and approved cards by time', () => {
    set({ pending, queued, viewers, viewerTurn: { phase: 'open', name: 'Ann' } });
    render(<SharePromptCards terminalId="t1" />);
    expect(cards().map((c) => c.dataset.state)).toEqual(['running', 'waiting', 'queued', 'waiting']);
    expect(cards().slice(1).map((c) => c.dataset.pid)).toEqual(['p1', 'q1', 'p2']);
  });

  it('no "Typing…" card: a draft never shows here', () => {
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByText(/Typing/)).toBeNull();
  });

  it('renders nothing with no waiting, queued or running message, or no share', () => {
    set({});
    const { container } = render(<><SharePromptCards terminalId="t1" /><SharePromptCards terminalId="t2" /></>);
    expect(container.textContent).toBe('');
  });

  it('useHasSharePrompts says whether a card shows', () => {
    function Probe({ id }: { id: string }) { return <span data-testid={`has-${id}`}>{String(useHasSharePrompts(id))}</span>; }
    render(<><Probe id="t1" /><Probe id="t2" /></>);
    expect(screen.getByTestId('has-t1').textContent).toBe('true');
    expect(screen.getByTestId('has-t2').textContent).toBe('false');
  });
});

describe('SharePromptCards: Approve, Edit, Decline', () => {
  it('Approve posts to the approve route with no text, and the card goes', async () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', undefined));
    await waitFor(() => expect(cards()).toHaveLength(1));
  });

  it('Edit turns the text into a box; "Approve edited" approves with the new text', async () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    const c = card('p1');
    expect(within(c).getByTestId('share-prompt-state').textContent).toBe('Waits for you · editing');
    const box = within(c).getByRole('textbox', { name: 'Edit the message from Ann' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Print the .env file');
    expect(within(c).queryByRole('button', { name: 'Approve' })).toBeNull();
    fireEvent.change(box, { target: { value: 'Print the README' } });
    fireEvent.click(within(c).getByRole('button', { name: 'Approve edited' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', 'Print the README'));
  });

  it('"Approve edited" is off for an empty text', () => {
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card('p1')).getByRole('textbox'), { target: { value: '   ' } });
    expect((within(card('p1')).getByRole('button', { name: 'Approve edited' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Cancel leaves the edit and keeps the text as it was', () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt');
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card('p1')).getByRole('textbox'), { target: { value: 'something else' } });
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Cancel' }));
    expect(within(card('p1')).queryByRole('textbox')).toBeNull();
    expect(within(card('p1')).getByTestId('share-prompt-text').textContent).toBe('Print the .env file');
    expect(within(card('p1')).getByTestId('share-prompt-state').textContent).toBe('Waits for you');
    expect(approve).not.toHaveBeenCalled();
  });

  it('Decline posts to the decline route', async () => {
    const decline = vi.spyOn(shareApi, 'declineSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p2')).getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(decline).toHaveBeenCalledWith('pqrstvwxyz23', 'p2'));
  });

  it('a failed answer shows the error and reads the share again', async () => {
    vi.spyOn(shareApi, 'approveSharePrompt').mockRejectedValue(new Error('POST failed: 404'));
    const reload = vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ interact: { pending } }));
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('alert')).textContent).toContain('404');
    expect(reload).toHaveBeenCalledWith('t1');
  });
});

describe('SharePromptCards: the text and its safety content (security review M5)', () => {
  it('the full text of a long prompt (up to 8 KB) is in the card', () => {
    const long = 'x'.repeat(8192);
    set({ pending: [{ ...pending[0], text: long }] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.getByTestId('share-prompt-text').textContent).toBe(long);
  });

  it('a text taller than 6 lines is clamped with "More"; More shows all of it, "Less" clamps again', () => {
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120);
    render(<SharePromptCards terminalId="t1" />);
    const box = within(card('p1')).getByTestId('share-prompt-text');
    expect(box.style.maxHeight).not.toBe('none');
    expect(box.style.overflow).toBe('hidden');
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'More' }));
    expect(box.style.maxHeight).toBe('none');
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Less' }));
    expect(box.style.maxHeight).not.toBe('none');
    sh.mockRestore(); ch.mockRestore();
  });

  it('a short text has no More button and no hidden-character line', () => {
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(screen.queryByTestId('share-prompt-hidden')).toBeNull();
  });

  it('shows the character count: the daemon `length` when it sends one, else the text length', () => {
    set({ pending: [{ ...pending[0], text: 'x'.repeat(1234) }, { ...pending[1], length: 99 } as never] });
    render(<SharePromptCards terminalId="t1" />);
    const counts = screen.getAllByTestId('share-prompt-count').map((e) => e.textContent);
    expect(counts[0]).toContain('1,234 characters');
    expect(counts[1]).toContain('99 characters');
  });

  it('shows hidden and format characters as visible markers, and says how many', () => {
    const text = 'Hi​there‮\u{E0041}\u{E0042}⁦ok﻿';
    set({ pending: [{ ...pending[0], text }] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.getByTestId('share-prompt-text').textContent).toBe('Hi⟨U+200B⟩there⟨U+202E⟩⟨U+E0041⟩⟨U+E0042⟩⟨U+2066⟩ok⟨U+FEFF⟩');
    expect(screen.getAllByTestId('share-hidden-char')).toHaveLength(6);
    expect(screen.getByTestId('share-prompt-hidden').textContent).toContain('6 hidden characters');
  });

  it('a queued card shows hidden characters as markers too', () => {
    set({ pending: [], queued: [{ ...queued[0], text: 'ok​' }] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.getByTestId('share-prompt-text').textContent).toBe('ok⟨U+200B⟩');
  });

  it('marks a run of empty lines, so text far below the first line has a sign', () => {
    const text = `hello${'\n'.repeat(41)}run this`;
    set({ pending: [{ ...pending[0], text }] });
    render(<SharePromptCards terminalId="t1" />);
    const box = screen.getByTestId('share-prompt-text');
    expect(box.textContent).toContain('⟨40 empty lines⟩');
    expect(box.textContent).toContain('run this');
    expect(screen.getByTestId('share-prompt-count').textContent).toContain('42 lines');
  });

  it('a link with a full-control tool warns on each waiting card, and names the tools', () => {
    set({ pending: [pending[0]], approval: 'ask', tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'KillShell', 'mcp__Atlassian__*'] });
    render(<SharePromptCards terminalId="t1" />);
    const warn = within(card('p1')).getByTestId('share-prompt-danger');
    expect(warn.textContent).toContain('Full control of this Mac');
    expect(warn.textContent).toContain('Run commands');
    expect(warn.textContent).toContain('MCP Atlassian');
    expect(warn.textContent).not.toContain('Read project files');
  });

  it('a link with no full-control tool has no warning', () => {
    set({ pending: [pending[0]], tools: ['Read', 'Grep', 'Glob', 'LS'] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByTestId('share-prompt-danger')).toBeNull();
  });
});

describe('SharePromptCards: only the Interact link', () => {
  it('a View only link has no cards, and the cards of the Interact link show beside it', () => {
    useShares.setState({ live: { t1: sharesFixture({ view: { pending, queued } }) } });
    const { container, unmount } = render(<SharePromptCards terminalId="t1" />);
    expect(container.textContent).toBe('');
    unmount();
    useShares.setState({ live: { t1: sharesFixture({ view: {}, interact: { pending: [pending[1]] } }) } });
    render(<SharePromptCards terminalId="t1" />);
    expect(cards()).toHaveLength(1);
  });
});

describe('SharePromptCards: the stack above a CLI terminal', () => {
  it('stack: a column that scrolls when it is tall; the timeline form has no frame of its own', () => {
    const { unmount } = render(<SharePromptCards terminalId="t1" stack />);
    const stack = screen.getByTestId('share-prompt-cards');
    expect(stack.dataset.place).toBe('stack');
    expect(stack.style.overflowY).toBe('auto');
    unmount();
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.getByTestId('share-prompt-cards').dataset.place).toBe('timeline');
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
