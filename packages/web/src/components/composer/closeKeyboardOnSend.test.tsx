import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { PillComposer } from './PillComposer';
import { useSettings } from '../../stores/settings';

// Owner, 2026-12-04: on a phone a send that succeeds closes the keyboard (the text box loses the
// focus). A setting, on by default; off keeps the focus. A failed send keeps it. A desktop keeps it.
const dictation = { state: 'idle', error: null, progress: {}, recordingId: null, start: vi.fn(), retry: vi.fn(), insert: vi.fn(), stop: vi.fn(), cancel: vi.fn(), reset: vi.fn(), getAnalyser: () => null } as never;

function setup(onSend: () => unknown, { mobile = true }: { mobile?: boolean } = {}) {
  render(<PillComposer value="hello" onChange={vi.fn()} onSend={onSend as () => void} canSend placeholder="Message…" onAddFile={vi.fn()} sttConfigured dictation={dictation} mobile={mobile} />);
  const box = screen.getByPlaceholderText('Message…') as HTMLTextAreaElement;
  act(() => { box.focus(); });
  expect(document.activeElement).toBe(box);
  return box;
}
const tapSend = () => act(() => { fireEvent.click(screen.getByRole('button', { name: 'Send' })); });

describe('close the keyboard after a send (2026-12-04)', () => {
  afterEach(() => { cleanup(); useSettings.setState({ closeKeyboardOnSend: true }); });

  it('is on by default', () => {
    expect(useSettings.getState().closeKeyboardOnSend).toBe(true);
  });

  it('on: a send that succeeds closes the keyboard, by the ↑ and by Return', () => {
    let box = setup(() => true);
    tapSend();
    expect(document.activeElement).not.toBe(box);
    cleanup();
    box = setup(() => undefined); // a host that returns nothing counts as sent
    act(() => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(document.activeElement).not.toBe(box);
  });

  it('on: an async send closes the keyboard only once it went out', async () => {
    let resolve!: (v: boolean) => void;
    const box = setup(() => new Promise<boolean>((r) => { resolve = r; }));
    tapSend();
    expect(document.activeElement).toBe(box); // still sending
    await act(async () => { resolve(true); });
    expect(document.activeElement).not.toBe(box);
  });

  it('on: a failed send keeps the keyboard open for a retry', async () => {
    let box = setup(() => false);
    tapSend();
    expect(document.activeElement).toBe(box);
    cleanup();
    box = setup(() => Promise.resolve(false));
    await act(async () => { tapSend(); });
    expect(document.activeElement).toBe(box);
    cleanup();
    box = setup(() => Promise.reject(new Error('offline')));
    await act(async () => { tapSend(); });
    expect(document.activeElement).toBe(box);
  });

  it('off: the focus stays in the composer, as before', () => {
    act(() => { useSettings.getState().setCloseKeyboardOnSend(false); });
    expect(localStorage.getItem('dispatch:closeKeyboardOnSend')).toBe('false'); // remembered on this device
    const box = setup(() => true);
    tapSend();
    expect(document.activeElement).toBe(box);
  });

  it('a desktop keeps the focus, whatever the setting', () => {
    const box = setup(() => true, { mobile: false });
    tapSend();
    expect(document.activeElement).toBe(box);
  });
});
