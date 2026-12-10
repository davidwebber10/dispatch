import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { PillComposer } from './PillComposer';

// Owner, 2026-12-09: on a phone the CLI composer's "Message or /command" broke to a second line, and the
// one-line box cut it. The placeholder stays on one line: the short one shows when the long one does not fit,
// and the empty box does not wrap.
const dictation = { state: 'idle', error: null, progress: {}, recordingId: null, start: vi.fn(), retry: vi.fn(), insert: vi.fn(), stop: vi.fn(), cancel: vi.fn(), reset: vi.fn(), getAnalyser: () => null } as never;

/** jsdom has no layout: give the text box and the hidden ruler their widths. */
function widths(box: number, ruler: number) {
  const client = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.tagName === 'TEXTAREA' ? box : 0;
  });
  const offset = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.dataset.testid === 'placeholder-ruler' ? ruler : 0;
  });
  return () => { client.mockRestore(); offset.mockRestore(); };
}

const composer = (value = '', short: string | null = 'Message') => (
  <PillComposer value={value} onChange={vi.fn()} onSend={vi.fn()} canSend={!!value} placeholder="Message or /command" placeholderShort={short ?? undefined}
    onAddFile={vi.fn()} sttConfigured dictation={dictation} mobile />
);

describe('the composer placeholder stays on one line (2026-12-09)', () => {
  let restore = () => {};
  afterEach(() => { restore(); cleanup(); });

  it('shows the long placeholder when it fits', () => {
    restore = widths(240, 180);
    render(composer());
    expect(screen.getByPlaceholderText('Message or /command')).toBeTruthy();
  });

  it('shows the short placeholder when the long one is wider than the text box', () => {
    restore = widths(150, 180);
    render(composer());
    expect(screen.getByPlaceholderText('Message')).toBeTruthy();
    expect(screen.queryByPlaceholderText('Message or /command')).toBeNull();
  });

  it('keeps the long placeholder when the host gave no short one', () => {
    restore = widths(150, 180);
    render(composer('', null));
    expect(screen.getByPlaceholderText('Message or /command')).toBeTruthy();
    expect(screen.queryByTestId('placeholder-ruler')).toBeNull();
  });

  it('the empty box does not wrap; a box with text wraps as before', () => {
    restore = widths(150, 180);
    const { rerender } = render(composer());
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    expect(box.style.whiteSpace).toBe('nowrap');
    rerender(composer('some text'));
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).style.whiteSpace).toBe('');
  });

  it('a text box with no layout (a hidden composer) keeps the long placeholder', () => {
    restore = widths(0, 180);
    render(composer());
    expect(screen.getByPlaceholderText('Message or /command')).toBeTruthy();
  });

  it('the ruler holds the long placeholder, hidden from the eye and from a screen reader', () => {
    restore = widths(150, 180);
    render(composer());
    const ruler = screen.getByTestId('placeholder-ruler');
    expect(ruler.textContent).toBe('Message or /command');
    expect(ruler.getAttribute('aria-hidden')).toBe('true');
    expect(ruler.style.visibility).toBe('hidden');
  });
});
