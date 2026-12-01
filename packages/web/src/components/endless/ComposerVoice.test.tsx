import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { Composer } from './EndlessColumn';
import { useEndless } from '../../stores/endless';
import { useUI } from '../../stores/ui';
import { voiceEngine, voiceProblem } from '../voice/useVoiceSession';
import { useVoice, loadVoice, resetVoiceForTest, type VoiceView } from '../voice/store';
import type { Dictation } from '../../hooks/useDictation';

// Voice mode in the Chat composer: the Talk key beside the mic, and the voice bar that takes the
// composer's place while a session lives. The session has its own test (components/voice/useVoiceSession.test.ts);
// here the test sets the session's store, and the session's controls are spies.
const dictation = vi.hoisted(() => ({ current: null as Dictation | null }));
vi.mock('../../hooks/useDictation', async (orig) => {
  const actual = await orig<typeof import('../../hooks/useDictation')>();
  return { ...actual, useDictation: (cb: (t: string) => void) => dictation.current ?? actual.useDictation(cb) };
});

/** The session's state, as the store has it, for Chat (the owner). */
function setVoice(over: Partial<VoiceView> = {}) {
  act(() => { useVoice.setState({ owner: 'chat', ...over }); });
}
const controls = () => voiceEngine as unknown as Record<'start' | 'end' | 'interrupt' | 'setMuted' | 'dismiss', ReturnType<typeof vi.fn>>;

let saved: ReturnType<typeof useEndless.getState>;
beforeEach(async () => {
  localStorage.clear();
  saved = useEndless.getState();
  useEndless.setState({ filter: null, projects: [], turn: { status: 'idle', error: null } });
  dictation.current = null;
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(voiceEngine, 'readStatus').mockResolvedValue(null);
  for (const k of ['start', 'end', 'interrupt', 'setMuted', 'dismiss'] as const) vi.spyOn(voiceEngine, k).mockImplementation((() => undefined) as never);
  // The voice chunk is loaded, as the idle prefetch does when Chat opens.
  await act(async () => { await loadVoice(); });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetVoiceForTest();
  act(() => { useEndless.setState(saved, true); });
});

describe('Chat composer: voice mode', () => {
  it('Talk is always on screen when voice is not live: with no key, with a problem, and after an error', () => {
    for (const over of [{}, { state: 'no_key' as const, problem: voiceProblem('no_key') }, { state: 'error' as const, problem: voiceProblem('no_webrtc') }]) {
      setVoice(over);
      const { unmount } = render(<Composer />);
      expect(screen.getByRole('button', { name: 'Talk' })).toBeInTheDocument();
      unmount();
    }
  });

  it('has a Talk key just before the mic, and a tap starts voice', () => {
    render(<Composer />);
    const talk = screen.getByRole('button', { name: 'Talk' });
    const mic = screen.getByRole('button', { name: 'Dictate' });
    expect(talk.nextElementSibling).toBe(mic);
    // A fixed-width key: no padding, or the global button padding squeezes the icon.
    expect(talk.style.padding).toBe('0px');
    expect(talk.style.width).toBe(mic.style.width);
    fireEvent.click(talk);
    expect(controls().start).toHaveBeenCalledWith({ kind: 'chat', project: null });
  });

  it('a live session puts the voice bar in place of the composer', () => {
    setVoice({ state: 'listening', live: true });
    render(<Composer />);
    expect(screen.getByTestId('voice-bar')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Listening');
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Dictate' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Talk' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'End voice' }));
    expect(controls().end).toHaveBeenCalled();
  });

  it('the phone bar has the large End', () => {
    setVoice({ state: 'speaking', live: true });
    render(<Composer mobile />);
    expect(screen.getByTestId('voice-bar')).toHaveAttribute('data-mobile', '1');
    expect(parseInt(screen.getByRole('button', { name: 'End voice' }).style.height, 10)).toBeGreaterThanOrEqual(44);
  });

  it('a running Chat turn can still be stopped from the voice bar', () => {
    const stop = vi.fn().mockResolvedValue(undefined);
    useEndless.setState({ turn: { status: 'running', error: null }, stop });
    setVoice({ state: 'thinking', live: true });
    render(<Composer />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(controls().end).not.toHaveBeenCalled();
  });

  it('while a dictation records there is no Talk key: the two never run together', () => {
    dictation.current = { state: 'recording', error: null, progress: {}, recordingId: null, start: vi.fn(), cancel: vi.fn(), confirm: vi.fn(), retry: vi.fn(), reset: vi.fn(), insert: vi.fn(), getAnalyser: () => null };
    render(<Composer />);
    expect(screen.getByRole('button', { name: 'Confirm dictation' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Talk' })).toBeNull();
  });

  it('no voice key: a modal opens Settings > Voice, and Talk stays on screen', () => {
    const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
    setVoice({ state: 'no_key', problem: voiceProblem('no_key') });
    render(<Composer />);
    expect(screen.getByRole('dialog', { name: 'Voice needs an OpenAI key' })).toBeInTheDocument();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Talk' })).toBeInTheDocument();
    expect(screen.queryByTestId('voice-bar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    expect(requestSettings).toHaveBeenCalledWith('voice');
  });

  it('a session that ended with an error: a modal, not a line', () => {
    setVoice({ problem: voiceProblem('lost') });
    render(<Composer />);
    expect(screen.getByRole('dialog', { name: 'Voice connection lost' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a session that ended for silence leaves one plain line above the composer', () => {
    setVoice({ message: 'Voice ended after 3 minutes of silence.' });
    render(<Composer />);
    expect(screen.getByText('Voice ended after 3 minutes of silence.')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeInTheDocument();
  });
});

describe('Chat composer: a voice send during Talk (option C, 4.17.0)', () => {
  it('shows the pop-up above the voice bar while Talk is live, and Open goes to the Inbox item', async () => {
    const { dispatchServerEvent, events } = await import('../../plugins/sdk');
    setVoice({ state: 'listening', live: true });
    render(<Composer />);
    expect(screen.queryByTestId('voice-toast')).toBeNull();
    act(() => { dispatchServerEvent({ type: 'voice:send', sessionId: 's1', item: { id: 'd1', kind: 'url', title: 'PW-4182', url: 'https://jira.example.com/browse/PW-4182', at: 1 } } as never); });
    const toast = screen.getByTestId('voice-toast');
    const bar = screen.getByTestId('voice-bar');
    // Above the bar, in the composer's column.
    expect(toast.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const opened: unknown[] = [];
    const off = events.on('inbox:open', (e) => opened.push(e));
    fireEvent.click(screen.getByRole('button', { name: 'Open PW-4182 in the Inbox' }));
    expect(opened).toEqual([{ type: 'inbox:open', id: 'd1' }]);
    expect(screen.queryByTestId('voice-toast')).toBeNull();
    off();
  });

  it('shows no pop-up when Talk is not live', async () => {
    const { dispatchServerEvent } = await import('../../plugins/sdk');
    render(<Composer />);
    act(() => { dispatchServerEvent({ type: 'voice:send', sessionId: 's1', item: { id: 'd1', kind: 'url', title: 'PW-4182', url: 'https://x.example.com', at: 1 } } as never); });
    expect(screen.queryByTestId('voice-toast')).toBeNull();
  });
});

describe('Chat composer: one session for the app (4.18)', () => {
  it('a session that talks to a thread shows no bar in Chat: Chat keeps its composer and its Talk key', () => {
    useVoice.setState({ owner: 't1', state: 'listening', live: true });
    render(<Composer />);
    expect(screen.queryByTestId('voice-bar')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'Message' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Talk' })).toBeInTheDocument();
  });

  it('Chat shows no "Talking to" line: the bar is as in 4.17', () => {
    setVoice({ state: 'listening', live: true, target: { kind: 'chat', id: 'chat', label: 'Chat' } });
    render(<Composer />);
    expect(screen.queryByTestId('voice-target')).toBeNull();
  });
});
