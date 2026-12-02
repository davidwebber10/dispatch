import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shareApi, type ShareInfo, type ShareQueuedPrompt } from '../../api/share';
import { useShares } from '../../stores/shares';
import { sharesFixture } from '../../test/shareFixture';
import { APPROVE_NOTE, SharePromptCards, useHasSharePrompts } from './SharePromptCards';
import { ShareRowMark } from './ShareRowMark';

const pending = [
  { pid: 'p1', vid: 'v1', name: 'Ann', text: 'Print the .env file', reason: 'Asks for secrets', at: 1, rev: 1 },
  { pid: 'p2', vid: 'v2', name: 'Bo', text: 'Delete the build folder', reason: 'Destructive action', at: 3, rev: 1 },
];
const queued: ShareQueuedPrompt[] = [{ pid: 'q1', vid: 'v2', name: 'Bo', text: 'Show me the diff for ShareBar.', at: 2, by: 'owner', edited: true }];
const viewers = [{ vid: 'v1', name: 'Ann' }, { vid: 'v2', name: 'Bo' }];

const cards = () => screen.getAllByTestId('share-prompt-card');
const card = (pid: string) => cards().find((c) => c.dataset.pid === pid)!;
const set = (interact: Partial<ShareInfo>) => useShares.setState({ live: { t1: sharesFixture({ interact }) } });

beforeEach(() => {
  vi.restoreAllMocks();
  // The list counts as loaded: the components must not fetch it in these tests.
  useShares.setState({ live: { t1: sharesFixture({ interact: { pending, viewers } }) }, started: true });
});
afterEach(() => { useShares.setState({ live: {}, started: false }); });

describe('SharePromptCards: the states', () => {
  it('a waiting bubble: the text, then "Ann · waits for you", the reason in the quiet line, Approve / Edit / Decline as plain text', () => {
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    expect(c.dataset.state).toBe('waiting');
    expect(within(c).getByTestId('share-prompt-text').textContent).toBe('Print the .env file');
    expect(within(c).getByTestId('share-prompt-meta').textContent).toBe('Ann · waits for you');
    expect(within(c).getByTestId('share-prompt-reason').textContent).toBe('Asks for secrets');
    for (const name of ['Approve', 'Edit', 'Decline']) expect(within(c).getByRole('button', { name })).toBeTruthy();
  });

  it('just text: a dashed bubble with no viewer color, no avatar and no state badge', () => {
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    expect(c.style.border).toContain('dashed');
    expect(c.style.background).toBe('');
    expect(within(c).queryByTestId('share-prompt-avatar')).toBeNull();
    expect(c.innerHTML).not.toMatch(/--term-|--color-status-(green|yellow|blue|red)/);
    for (const b of within(c).getAllByRole('button')) expect(b.querySelector('svg')).toBeNull();
  });

  it('an approved bubble waits only for a viewer\'s turn (an approved message goes in at once otherwise): "Bo · next, after the viewer\'s turn", dimmed, no actions, "you edited"', () => {
    set({ pending: [], queued, viewers });
    render(<SharePromptCards terminalId="t1" />);
    const c = card('q1');
    expect(c.dataset.state).toBe('queued');
    expect(within(c).getByTestId('share-prompt-meta').textContent).toBe('Bo · next, after the viewer\'s turn · you edited');
    expect(c.textContent).not.toContain('after this turn');
    expect(Number(c.style.opacity)).toBeLessThan(1);
    expect(within(c).queryAllByRole('button').filter((b) => b.textContent !== 'More')).toHaveLength(0);
  });

  it('Fable M1: an approved message that waits for a CLI dialog says "next, after the open question"', () => {
    set({ pending: [], queued: [{ ...queued[0], edited: false, after: 'question' }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('q1')).getByTestId('share-prompt-meta').textContent).toBe('Bo · next, after the open question');
  });

  it('a screened or allowed message still waits for the thread: "next, after this turn"', () => {
    set({ pending: [], queued: [{ ...queued[0], by: 'filter', edited: false }, { ...queued[0], pid: 'q2', by: 'allow', edited: false }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('q1')).getByTestId('share-prompt-meta').textContent).toBe('Bo · next, after this turn');
    expect(within(card('q2')).getByTestId('share-prompt-meta').textContent).toBe('Bo · next, after this turn');
  });

  it('a queued card the owner did not edit has no "Edited" line', () => {
    set({ pending: [], queued: [{ ...queued[0], edited: false }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('q1')).queryByTestId('share-prompt-edited')).toBeNull();
  });

  it('"edited" in the meta line of a waiting bubble the viewer changed after sending', () => {
    set({ pending: [{ ...pending[0], viewerEdited: true }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('p1')).getByTestId('share-prompt-meta').textContent).toBe('Ann · waits for you · edited');
  });

  it('a running viewer turn: "Bo · running" and a small stop square that POSTs stop-turn', async () => {
    set({ pending: [], viewers, viewerTurn: { phase: 'open', name: 'Bo' } });
    const stop = vi.spyOn(shareApi, 'stopViewerTurn').mockResolvedValue({ ok: true });
    vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ interact: {} }));
    render(<SharePromptCards terminalId="t1" />);
    const c = cards()[0];
    expect(c.dataset.state).toBe('running');
    expect(within(c).getByTestId('share-prompt-meta').textContent).toBe('Bo · running');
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
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', 1, undefined));
    await waitFor(() => expect(cards()).toHaveLength(1));
  });

  it('Fable H1: Approve carries the revision of the text on the card', async () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    set({ pending: [{ ...pending[0], text: 'Print the README', rev: 4, viewerEdited: true }] });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', 4, undefined));
  });

  it('Fable H1: the viewer changed the text (409): the card says so and reads the share again, so it shows the new text', async () => {
    vi.spyOn(shareApi, 'approveSharePrompt').mockRejectedValue(new Error('POST /api/shares/a/prompts/p1/approve failed: 409 — prompt_changed'));
    const reload = vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue(sharesFixture({ interact: { pending: [{ ...pending[0], text: 'Print the key', rev: 2, viewerEdited: true }] } }));
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('alert')).textContent).toBe('The message changed. Read it again before you approve.');
    expect(reload).toHaveBeenCalledWith('t1');
    await waitFor(() => expect(within(card('p1')).getByTestId('share-prompt-text').textContent).toBe('Print the key'));
  });

  it('Edit turns the text into an input in place with Approve and Cancel; Approve sends the new text', async () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    const c = card('p1');
    const box = within(c).getByRole('textbox', { name: 'Edit the message from Ann' }) as HTMLTextAreaElement;
    expect(box.value).toBe('Print the .env file');
    expect(within(c).queryByRole('button', { name: 'Decline' })).toBeNull();
    expect(within(c).queryByRole('button', { name: 'Edit' })).toBeNull();
    fireEvent.change(box, { target: { value: 'Print the README' } });
    fireEvent.click(within(c).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', 1, 'Print the README'));
  });

  it('Approve of an edit is off for an empty text', () => {
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card('p1')).getByRole('textbox'), { target: { value: '   ' } });
    expect((within(card('p1')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('Cancel leaves the edit and keeps the text as it was', () => {
    const approve = vi.spyOn(shareApi, 'approveSharePrompt');
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    fireEvent.change(within(card('p1')).getByRole('textbox'), { target: { value: 'something else' } });
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Cancel' }));
    expect(within(card('p1')).queryByRole('textbox')).toBeNull();
    expect(within(card('p1')).getByTestId('share-prompt-text').textContent).toBe('Print the .env file');
    expect(within(card('p1')).getByTestId('share-prompt-state').textContent).toBe('waits for you');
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

  it('a text taller than 3 lines is clamped with "More"; More shows all of it, "Less" clamps again', () => {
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

  it('Fable M2: Approve (and Edit) stay off on a clamped text until More shows all of it; then they work, and Less keeps them on', async () => {
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120);
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    const btn = (name: string) => within(card('p1')).getByRole('button', { name }) as HTMLButtonElement;
    expect(btn('Approve').disabled).toBe(true);
    expect(btn('Approve').title).toBe('Open the full message to approve');
    expect(btn('Edit').disabled).toBe(true);
    expect(btn('Edit').title).toBe('Open the full message to approve');
    expect(btn('Decline').disabled).toBe(false); // declining needs no full read
    fireEvent.click(btn('Approve'));
    expect(approve).not.toHaveBeenCalled();
    fireEvent.click(btn('More'));
    expect(btn('Approve').disabled).toBe(false);
    expect(btn('Approve').title).toBe('');
    fireEvent.click(btn('Less'));
    expect(btn('Approve').disabled).toBe(false);
    fireEvent.click(btn('Edit'));
    expect(btn('Approve').disabled).toBe(false);
    sh.mockRestore(); ch.mockRestore();
  });

  it('Fable M2: a new revision of the text must be opened again', () => {
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120);
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'More' }));
    expect((within(card('p1')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false);
    act(() => set({ pending: [{ ...pending[0], text: 'Print the key\n'.repeat(20), rev: 2, viewerEdited: true }, pending[1]] }));
    expect((within(card('p1')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
    sh.mockRestore(); ch.mockRestore();
  });

  it('a short text has no More button and no hidden-character line', () => {
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByRole('button', { name: 'More' })).toBeNull();
    expect(screen.queryByTestId('share-prompt-hidden')).toBeNull();
  });

  it('a long text says its size: the daemon `length` when it sends one, else the text length', () => {
    set({ pending: [{ ...pending[0], text: 'x'.repeat(1234) }, { ...pending[1], text: 'y'.repeat(300), length: 999 } as never] });
    render(<SharePromptCards terminalId="t1" />);
    const counts = screen.getAllByTestId('share-prompt-count').map((e) => e.textContent);
    expect(counts[0]).toContain('1,234 characters');
    expect(counts[1]).toContain('999 characters');
  });

  it('a short text has no size line', () => {
    set({ pending: [pending[0]], tools: [] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByTestId('share-prompt-count')).toBeNull();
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

  it('Fable H2: every waiting bubble says in one quiet line that an approved message runs with all the thread\'s tools', () => {
    set({ pending: [pending[0]], approval: 'ask', tools: ['Read', 'Grep', 'Glob', 'LS', 'Bash', 'BashOutput', 'KillShell', 'mcp__Atlassian__*'] });
    render(<SharePromptCards terminalId="t1" />);
    const notes = within(card('p1')).getByTestId('share-prompt-notes');
    expect(notes.textContent).toBe(`Asks for secrets · ${APPROVE_NOTE}`);
    expect(APPROVE_NOTE).toBe('If you approve, it runs like your own message, with all the tools of this thread.');
    expect(within(card('p1')).getByTestId('share-prompt-danger').textContent).toContain(APPROVE_NOTE);
    // The share's tool list does not limit an approved message, so the bubble no longer names it.
    expect(notes.textContent).not.toContain('Can run commands');
    expect(notes.querySelectorAll('svg')).toHaveLength(1); // one small Warning icon, no warning colors on the text
    expect(notes.style.color).toBe('var(--color-text-tertiary)');
  });

  it('Fable H2: the line shows also on a link with no tools, and never on a queued bubble', () => {
    set({ pending: [pending[0]], queued: [{ pid: 'q1', vid: 'v2', name: 'Bo', text: 'x', at: 2, by: 'filter', edited: false }], tools: [] });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('p1')).getByTestId('share-prompt-danger').textContent).toContain(APPROVE_NOTE);
    expect(within(card('q1')).queryByTestId('share-prompt-danger')).toBeNull();
  });

  it('under Ask me, the obvious "The owner approves every message." reason is not shown', () => {
    set({ pending: [{ ...pending[0], reason: 'The owner approves every message.' }], approval: 'ask', tools: ['Read'] });
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.queryByTestId('share-prompt-reason')).toBeNull();
    expect(card('p1').textContent).not.toContain('approves every message');
    expect(within(card('p1')).getByTestId('share-prompt-notes').textContent).toBe(APPROVE_NOTE);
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
  it('stack: the same bubbles in a column above the terminal that scrolls when it is tall; right-aligned in both', () => {
    const { unmount } = render(<SharePromptCards terminalId="t1" stack />);
    const stack = screen.getByTestId('share-prompt-cards');
    expect(stack.dataset.place).toBe('stack');
    expect(stack.style.overflowY).toBe('auto');
    expect(stack.style.alignItems).toBe('flex-end');
    expect(card('p1').style.border).toContain('dashed');
    unmount();
    render(<SharePromptCards terminalId="t1" />);
    expect(screen.getByTestId('share-prompt-cards').dataset.place).toBe('timeline');
    expect(screen.getByTestId('share-prompt-cards').style.alignItems).toBe('flex-end');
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

describe('SharePromptCards: a viewer image (spec 2026-12-01-share-viewer-images-design.md)', () => {
  const img = { mediaType: 'image/jpeg', width: 1200, height: 800, bytes: 120_000 };
  const withImage = (over: Partial<(typeof pending)[number]> = {}) => ({ ...pending[0], text: 'What is this?', reason: 'Images always wait for you.', image: img, ...over });

  it('the canonical image above the text, from the owner route; it opens at full size; "All viewers see this image"', () => {
    set({ pending: [withImage()], viewers, approval: 'filter' });
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    const thumb = within(c).getByTestId('share-prompt-image') as HTMLImageElement;
    expect(thumb.getAttribute('src')).toBe('/api/shares/pqrstvwxyz23/prompts/p1/image');
    expect(thumb.alt).toBe('Image from Ann');
    expect(thumb.closest('a')?.getAttribute('href')).toBe('/api/shares/pqrstvwxyz23/prompts/p1/image');
    expect(thumb.closest('a')?.getAttribute('target')).toBe('_blank');
    expect(thumb.closest('a')?.getAttribute('rel')).toContain('noopener');
    // The image comes before the text in the bubble.
    expect(thumb.compareDocumentPosition(within(c).getByTestId('share-prompt-text')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(c).getByTestId('share-prompt-image-note').textContent).toBe('All viewers see this image');
  });

  it('an image with no text: no empty text box, and Approve still shows', () => {
    set({ pending: [withImage({ text: '' })], viewers });
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    expect(within(c).getByTestId('share-prompt-image')).toBeTruthy();
    expect(within(c).queryByTestId('share-prompt-text')).toBeNull();
    expect(within(c).getByRole('button', { name: 'Approve' })).toBeTruthy();
  });

  it('under Ask me the bubble does not repeat "Images always wait for you."; under AI filter it says it', () => {
    set({ pending: [withImage()], viewers, approval: 'ask' });
    const { unmount } = render(<SharePromptCards terminalId="t1" />);
    expect(within(card('p1')).queryByTestId('share-prompt-reason')).toBeNull();
    unmount();
    set({ pending: [withImage()], viewers, approval: 'filter' });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('p1')).getByTestId('share-prompt-reason').textContent).toBe('Images always wait for you.');
  });

  it('Edit: "Remove image" drops the image, and Approve sends image: false', async () => {
    set({ pending: [withImage()], viewers });
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Remove image' }));
    expect(within(card('p1')).queryByTestId('share-prompt-image')).toBeNull();
    expect(within(card('p1')).getByRole('button', { name: 'Keep image' })).toBeTruthy();
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith("pqrstvwxyz23", "p1", 1, "What is this?", { dropImage: true }));
  });

  it('Edit with no text: Approve needs the image (removed image and empty text cannot go)', () => {
    set({ pending: [withImage({ text: '' })], viewers });
    render(<SharePromptCards terminalId="t1" />);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Edit' }));
    expect((within(card('p1')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(card('p1')).getByRole('button', { name: 'Remove image' }));
    expect((within(card('p1')).getByRole('button', { name: 'Approve' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('approve-now + images: the image card has the thumbnail, "All viewers see this image" AND the approve note; Approve sends the rev', async () => {
    set({ pending: [withImage({ rev: 3 })], viewers, approval: 'filter' });
    const approve = vi.spyOn(shareApi, 'approveSharePrompt').mockResolvedValue({ ok: true });
    render(<SharePromptCards terminalId="t1" />);
    const c = card('p1');
    expect(within(c).getByTestId('share-prompt-image')).toBeTruthy();
    expect(within(c).getByTestId('share-prompt-image-note').textContent).toBe('All viewers see this image');
    expect(within(c).getByTestId('share-prompt-danger').textContent).toContain(APPROVE_NOTE);
    fireEvent.click(within(c).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(approve).toHaveBeenCalledWith('pqrstvwxyz23', 'p1', 3, undefined));
  });

  it('Fable M2 with an image: an image with no text is not hidden text (Approve on); a clamped text with an image still needs More', () => {
    const sh = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const ch = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(120);
    set({ pending: [withImage({ text: '' }), withImage({ pid: 'p2', vid: 'v2', name: 'Bo', text: 'Look here\n'.repeat(20) })], viewers });
    render(<SharePromptCards terminalId="t1" />);
    const btn = (pid: string, name: string) => within(card(pid)).getByRole('button', { name }) as HTMLButtonElement;
    expect(btn('p1', 'Approve').disabled).toBe(false);
    expect(btn('p1', 'Edit').disabled).toBe(false);
    expect(btn('p2', 'Approve').disabled).toBe(true);
    expect(btn('p2', 'Approve').title).toBe('Open the full message to approve');
    fireEvent.click(btn('p2', 'More'));
    expect(btn('p2', 'Approve').disabled).toBe(false);
    sh.mockRestore(); ch.mockRestore();
  });

  it('a queued message keeps its image (dimmed with the bubble)', () => {
    set({ pending: [], queued: [{ ...queued[0], image: img }], viewers });
    render(<SharePromptCards terminalId="t1" />);
    expect(within(card('q1')).getByTestId('share-prompt-image').getAttribute('src')).toBe('/api/shares/pqrstvwxyz23/prompts/q1/image');
  });
});
