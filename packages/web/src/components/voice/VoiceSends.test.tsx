import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { VoiceSendToast, useVoiceSends, openInboxItem, type VoiceSendItem } from './VoiceSends';
import { dispatchServerEvent, events } from '../../plugins/sdk';
import { useUI } from '../../stores/ui';
import { INBOX_VIEW } from '../../lib/profile';

// Voice sends, option C (owner pick 2026-11-30): what the voice sends goes to the Inbox only. During
// Talk a short pop-up says "Voice sent to your Inbox" with the title and Open; Open goes to the item.

const NOW = 1_800_000_000_000;
const items: Record<VoiceSendItem['kind'], VoiceSendItem> = {
  url: { id: 'd-url', kind: 'url', title: 'PW-4182 tax rounding', url: 'https://polywood.atlassian.net/browse/PW-4182?x=1', at: NOW },
  image: { id: 'd-img', kind: 'image', title: 'PDP screenshot', url: 'https://img.example.com/pdp.png', at: NOW },
  markdown: { id: 'd-md', kind: 'markdown', title: 'Meetings this week', body: '| Day | Meeting |\n|---|---|\n| Mon | Review |', at: NOW },
  card: { id: 'd-card', kind: 'card', title: 'Jeff freight email', body: 'Up 6%', fields: [{ label: 'From', value: 'Jeff' }], at: NOW },
};
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('the voice send pop-up', () => {
  it.each(Object.values(items))('shows a $kind send: the voice mark, the words, the title, its kind and Open; never the address or the table', (item) => {
    const onOpen = vi.fn();
    render(<VoiceSendToast item={item} onOpen={onOpen} onDismiss={() => {}} />);
    const t = screen.getByTestId('voice-toast');
    expect(t).toHaveAttribute('data-kind', item.kind);
    expect(t).toHaveTextContent('Voice sent to your Inbox');
    expect(t).toHaveTextContent(item.title);
    expect(screen.getByTestId('voice-toast-mark')).toBeInTheDocument();
    expect(t).not.toHaveTextContent('https://');
    expect(t).not.toHaveTextContent('|---|');
    fireEvent.click(screen.getByRole('button', { name: `Open ${item.title} in the Inbox` }));
    expect(onOpen).toHaveBeenCalledWith(item);
  });

  it('names the kind for a screen reader', () => {
    render(<VoiceSendToast item={items.markdown} onOpen={() => {}} onDismiss={() => {}} />);
    expect(screen.getByTestId('voice-toast')).toHaveTextContent('Table');
  });

  it('goes after a few seconds, and Dismiss closes it at once', () => {
    vi.useFakeTimers();
    const onDismiss = vi.fn();
    render(<VoiceSendToast item={items.url} onOpen={() => {}} onDismiss={onDismiss} holdMs={5000} />);
    act(() => { vi.advanceTimersByTime(4999); });
    expect(onDismiss).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(2); });
    expect(onDismiss).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it('draws nothing with no item', () => {
    const { container } = render(<VoiceSendToast item={null} onOpen={() => {}} onDismiss={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe('useVoiceSends: the newest send of the live session', () => {
  function Probe({ live }: { live: boolean }) {
    const { item, count } = useVoiceSends(live);
    return <span data-testid="probe">{item ? `${item.id}:${count}` : 'none'}</span>;
  }
  const send = (item: Partial<VoiceSendItem>) => act(() => { dispatchServerEvent({ type: 'voice:send', sessionId: 's1', item } as never); });

  it('takes a send while Talk is live, the newest wins, and counts them', () => {
    render(<Probe live />);
    expect(screen.getByTestId('probe')).toHaveTextContent('none');
    send(items.url);
    expect(screen.getByTestId('probe')).toHaveTextContent('d-url:1');
    send(items.card);
    expect(screen.getByTestId('probe')).toHaveTextContent('d-card:2');
  });

  it('ignores a send when Talk is not live, and a malformed one', () => {
    render(<Probe live={false} />);
    send(items.url);
    expect(screen.getByTestId('probe')).toHaveTextContent('none');
    cleanup();
    render(<Probe live />);
    send({ id: 'x', kind: 'video' as never, title: 't' });
    send({ kind: 'url', title: 'no id' });
    expect(screen.getByTestId('probe')).toHaveTextContent('none');
  });
});

describe('openInboxItem: Open goes to the item', () => {
  it('opens the Inbox view and asks it to open that item', () => {
    const seen: unknown[] = [];
    const off = events.on('inbox:open', (e) => seen.push(e));
    const setView = vi.spyOn(useUI.getState(), 'setView');
    openInboxItem('d-card');
    expect(setView).toHaveBeenCalledWith(INBOX_VIEW);
    expect(seen).toEqual([{ type: 'inbox:open', id: 'd-card' }]);
    off();
  });
});
