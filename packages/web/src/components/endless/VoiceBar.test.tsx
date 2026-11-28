import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { VoiceBar, VoiceNotice } from './VoiceBar';
import { useUI } from '../../stores/ui';
import type { VoiceSession } from '../../hooks/useVoiceSession';

function mk(over: Partial<VoiceSession> = {}): VoiceSession {
  return {
    state: 'listening', live: true, message: null, muted: false,
    start: vi.fn(), end: vi.fn(), interrupt: vi.fn(), setMuted: vi.fn(), dismiss: vi.fn(), getAnalyser: () => null,
    ...over,
  };
}

// jsdom has no canvas: the waveform then draws nothing, and the bar still works.
beforeEach(() => { vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null); });

describe('VoiceBar', () => {
  it('says the state in plain words', () => {
    const labels: [VoiceSession['state'], string][] = [
      ['connecting', 'Connecting'], ['listening', 'Listening'], ['hearing', 'Hearing you'],
      ['thinking', 'Thinking'], ['speaking', 'Speaking'], ['confirming', 'Say yes to send'],
    ];
    const { rerender } = render(<VoiceBar voice={mk()} />);
    for (const [state, label] of labels) {
      rerender(<VoiceBar voice={mk({ state })} />);
      expect(screen.getByRole('status')).toHaveTextContent(label);
      expect(screen.getByTestId('voice-bar')).toHaveAttribute('data-state', state);
    }
  });

  it('Mute turns the microphone off and does not interrupt the voice', () => {
    const v = mk();
    render(<VoiceBar voice={v} />);
    const mute = screen.getByRole('button', { name: 'Mute' });
    expect(mute).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('voice-muted-slash')).toBeNull();
    fireEvent.click(mute);
    expect(v.setMuted).toHaveBeenCalledWith(true);
    expect(v.interrupt).not.toHaveBeenCalled();
  });

  it('a muted bar says Muted and offers Unmute', () => {
    const v = mk({ muted: true });
    render(<VoiceBar voice={v} />);
    expect(screen.getByRole('status')).toHaveTextContent('Muted');
    const unmute = screen.getByRole('button', { name: 'Unmute' });
    expect(unmute).toHaveAttribute('aria-pressed', 'true');
    // The microphone is drawn with a slash over it.
    expect(unmute).toContainElement(screen.getByTestId('voice-muted-slash'));
    fireEvent.click(unmute);
    expect(v.setMuted).toHaveBeenCalledWith(false);
  });

  it('End ends the session and does not interrupt the voice', () => {
    const v = mk({ state: 'speaking' });
    render(<VoiceBar voice={v} />);
    fireEvent.click(screen.getByRole('button', { name: 'End voice' }));
    expect(v.end).toHaveBeenCalledTimes(1);
    expect(v.interrupt).not.toHaveBeenCalled();
  });

  it('a tap on the body of the bar interrupts the voice, once', () => {
    const v = mk({ state: 'speaking' });
    render(<VoiceBar voice={v} />);
    expect(screen.getByText('Tap to interrupt')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('voice-bar'));
    expect(v.interrupt).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('status'));
    expect(v.interrupt).toHaveBeenCalledTimes(2);
    // The keyboard reaches the same action through a real button.
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt the voice' }));
    expect(v.interrupt).toHaveBeenCalledTimes(3);
    expect(v.end).not.toHaveBeenCalled();
  });

  it('on a phone End is large: at least 44px tall and wide', () => {
    render(<VoiceBar voice={mk()} mobile />);
    const end = screen.getByRole('button', { name: 'End voice' });
    expect(parseInt(end.style.height, 10)).toBeGreaterThanOrEqual(44);
    expect(parseInt(end.style.minWidth, 10)).toBeGreaterThanOrEqual(88);
    expect(end).toHaveTextContent('End');
    // The other keys are thumb sized too, and no key lets the global button padding squeeze its icon.
    const mute = screen.getByRole('button', { name: 'Mute' });
    expect(parseInt(mute.style.height, 10)).toBeGreaterThanOrEqual(44);
    expect(mute.style.padding).toBe('0px');
    expect(screen.getByTestId('voice-bar')).toHaveAttribute('data-mobile', '1');
  });

  it('on a desktop the keys are the composer size', () => {
    render(<VoiceBar voice={mk()} />);
    expect(screen.getByRole('button', { name: 'End voice' }).style.height).toBe('32px');
    expect(screen.getByRole('button', { name: 'Mute' }).style.width).toBe('32px');
  });

  it('keeps a Stop for a running Chat turn, and none when Chat is idle', () => {
    const v = mk();
    const onStopTurn = vi.fn();
    const { rerender } = render(<VoiceBar voice={v} onStopTurn={onStopTurn} />);
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    rerender(<VoiceBar voice={v} turnBusy onStopTurn={onStopTurn} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(onStopTurn).toHaveBeenCalledTimes(1);
    expect(v.interrupt).not.toHaveBeenCalled();
    expect(v.end).not.toHaveBeenCalled();
  });
});

describe('VoiceNotice', () => {
  it('draws nothing when there is nothing to say', () => {
    const { container } = render(<VoiceNotice voice={mk({ state: 'idle', live: false })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('no key: says so and opens Settings > Voice', () => {
    const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
    const v = mk({ state: 'no_key', live: false });
    render(<VoiceNotice voice={v} />);
    expect(screen.getByRole('note')).toHaveTextContent('Pick a voice key in Settings.');
    expect(screen.getByRole('note')).not.toHaveTextContent(/not set/);
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(requestSettings).toHaveBeenCalledWith('voice');
    expect(v.dismiss).toHaveBeenCalled();
  });

  it('a session that ended by itself: one plain line, with Dismiss', () => {
    const v = mk({ state: 'idle', live: false, message: 'Voice ended after 3 minutes of silence.' });
    render(<VoiceNotice voice={v} />);
    expect(screen.getByRole('status')).toHaveTextContent('Voice ended after 3 minutes of silence.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(v.dismiss).toHaveBeenCalled();
  });

  it('voice did not start: the reason is an alert', () => {
    render(<VoiceNotice voice={mk({ state: 'error', live: false, message: 'Voice needs the HTTPS address of Dispatch.' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Voice needs the HTTPS address of Dispatch.');
  });
});
