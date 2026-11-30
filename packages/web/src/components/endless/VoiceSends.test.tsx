import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { VoiceSendTray, VoiceSendStack, VoiceSendToast, VoiceSendCard, httpUrl, siteOf, type VoiceSendItem } from './VoiceSends';

const NOW = 1_800_000_000_000;
const items: VoiceSendItem[] = [
  { id: 'a', kind: 'url', title: 'Ticket PW-1', url: 'https://jira.example.com/browse/PW-1', at: NOW - 60_000 },
  { id: 'b', kind: 'card', title: 'Freight email', body: 'Up 6%', fields: [{ label: 'From', value: 'Jeff' }], at: NOW - 10_000 },
  { id: 'c', kind: 'image', title: 'PDP shot', url: 'https://img.example.com/p.png', at: NOW - 30_000 },
];
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('voice sends', () => {
  it('opens only an http(s) address', () => {
    expect(httpUrl('javascript:alert(1)')).toBeNull();
    expect(httpUrl('https://a.example.com/x')?.hostname).toBe('a.example.com');
    expect(siteOf('https://www.example.com/a/b')).toBe('example.com');
  });

  it('a card has the voice mark; a tap opens its link in a new tab, never the address as text', () => {
    const open = vi.fn();
    vi.stubGlobal('open', open);
    render(<VoiceSendCard item={items[0]} now={NOW} />);
    const card = screen.getByTestId('voice-send');
    expect(within(card).getByTestId('voice-mark')).toHaveTextContent('From voice');
    expect(card).toHaveTextContent('jira.example.com');
    expect(card).not.toHaveTextContent('/browse/PW-1');
    fireEvent.click(card);
    expect(open).toHaveBeenCalledWith('https://jira.example.com/browse/PW-1', '_blank', 'noopener,noreferrer');
  });

  it('an image opens the image viewer when one is given', () => {
    const onImage = vi.fn();
    render(<VoiceSendCard item={items[2]} onImage={onImage} now={NOW} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open: PDP shot' }));
    expect(onImage).toHaveBeenCalledWith(items[2]);
  });

  it('A: the tray lists the newest first and closes on X', () => {
    const onClose = vi.fn();
    render(<VoiceSendTray items={items} onClose={onClose} now={NOW} />);
    const titles = screen.getAllByTestId('voice-send').map((el) => el.dataset.kind);
    expect(titles).toEqual(['card', 'image', 'url']);
    fireEvent.click(screen.getByRole('button', { name: 'Close the tray' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('B: the stack shows the newest card, and opens to all', () => {
    render(<VoiceSendStack items={items} now={NOW} />);
    expect(screen.getAllByTestId('voice-send')).toHaveLength(1);
    expect(screen.getByTestId('voice-send').dataset.kind).toBe('card');
    fireEvent.click(screen.getByRole('button', { name: /3 sent/ }));
    expect(screen.getAllByTestId('voice-send')).toHaveLength(3);
  });

  it('C: the toast names the item and offers Open', () => {
    render(<VoiceSendToast item={items[0]} holdMs={0} onOpenInbox={() => {}} />);
    expect(screen.getByTestId('voice-toast')).toHaveTextContent('Voice sent to your Inbox');
    expect(screen.getByRole('button', { name: 'Open' })).toBeInTheDocument();
  });
});
