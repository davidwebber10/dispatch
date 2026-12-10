// 4.18: a thread that the owner talks to by voice. The voice plumbing stays out of sight in the Pretty
// view: the suffix of a voice message, the agent's "Spoken:" line. The talk itself shows as small
// muted rows (system/voice events from the daemon), not as chat bubbles.
import { render, screen } from '@testing-library/react';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { describe, expect, it } from 'vitest';
import type { ConvItem } from '../../../../api/types';
import { renderTimeline } from './renderTimeline';
import { itemsFromEvent, daemonSystemItems } from '../convItems';

const SUFFIX = '\n\n(Sent by voice. A word can be mis-heard. Ask when a name does not fit. End your reply with one line that starts with "Spoken:": one or two plain sentences for the ear, no path and no code.)';

function show(items: ConvItem[]) {
  return render(
    <MessageScroller.Provider>
      <MessageScroller.Root><MessageScroller.Viewport><MessageScroller.Content>
        {renderTimeline(items, () => {}, new Set())}
      </MessageScroller.Content></MessageScroller.Viewport></MessageScroller.Root>
    </MessageScroller.Provider>,
  );
}

describe('voice in the Pretty thread view', () => {
  it('a message sent by voice shows without its suffix, with a small Voice mark', () => {
    show([{ kind: 'user', text: `add a retry to the upload${SUFFIX}`, source: 'user' }]);
    expect(screen.getByTestId('user-bubble').textContent).toBe('add a retry to the upload');
    expect(screen.getByTestId('thread-voice-mark')).toHaveTextContent('Voice');
    expect(screen.queryByText(/Sent by voice/)).toBeNull();
  });

  it('a typed message has no Voice mark', () => {
    show([{ kind: 'user', text: 'typed words', source: 'user' }]);
    expect(screen.queryByTestId('thread-voice-mark')).toBeNull();
  });

  it("the agent's Spoken: line is hidden", () => {
    show([{ kind: 'assistant', text: 'I added the retry in the upload client.\n\nSpoken: I added the retry. The tests pass.' }]);
    expect(screen.getByText('I added the retry in the upload client.')).toBeInTheDocument();
    expect(screen.queryByText(/Spoken:/)).toBeNull();
  });

  it('the lines of the talk are small rows with words for each speaker', () => {
    const items = [
      ...itemsFromEvent({ type: 'system', subtype: 'voice', who: 'owner', text: 'what is it doing' }, undefined),
      ...itemsFromEvent({ type: 'system', subtype: 'voice', who: 'voice', text: 'It runs the tests.' }, undefined),
      ...itemsFromEvent({ type: 'system', subtype: 'voice', who: 'tool', text: 'jira_search', ok: true }, undefined),
    ];
    expect(items).toHaveLength(3);
    show(items);
    const rows = screen.getAllByTestId('voice-line');
    expect(rows.map((r) => r.textContent)).toEqual(['You (voice): what is it doing', 'Voice: It runs the tests.', 'Voice looked up jira_search']);
    expect(screen.queryByTestId('user-bubble')).toBeNull();
  });

  it('the socket fold and the journal fold give the same item; a broken voice row and an unknown subtype give none', () => {
    const e = { type: 'system', subtype: 'voice', who: 'voice', text: 'Done.' };
    expect(daemonSystemItems(e)).toEqual(itemsFromEvent(e, undefined));
    expect(itemsFromEvent({ type: 'system', subtype: 'voice', who: 'someone', text: 'x' }, undefined)).toEqual([]);
    expect(itemsFromEvent({ type: 'system', subtype: 'voice', who: 'owner' }, undefined)).toEqual([]);
    expect(itemsFromEvent({ type: 'system', subtype: 'something_new', text: 'x' }, undefined)).toEqual([]);
  });
});
