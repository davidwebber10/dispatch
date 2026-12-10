// 4.18: Talk on every Pretty thread. The same Talk key as Chat's, beside the mic; while the session
// talks to this thread the voice bar takes the composer's place and names the thread.
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Composer } from './Composer';
import { useTabs } from '../../../stores/tabs';
import { useViewing } from '../../../stores/viewing';
import { useVoice, loadVoice, resetVoiceForTest } from '../../voice/store';
import { voiceEngine } from '../../voice/useVoiceSession';
import type { Terminal } from '../../../api/types';

const tab: Terminal = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Release 4.18', pid: 1, externalId: 'e', workingDir: '/w', status: 'waiting', createdAt: '', config: { transport: 'structured' }, archivedAt: null, sortOrder: 0 };
const spy = (k: 'start' | 'retarget' | 'end') => voiceEngine[k] as unknown as ReturnType<typeof vi.fn>;

function composer(busy = false) {
  return render(<Composer terminalId="t1" sessionId="s1" tab={tab} busy={busy} turnRuns={busy} onSend={() => {}} />);
}

beforeEach(async () => {
  localStorage.clear();
  useTabs.setState({ byProject: { s1: [tab] } } as never);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.spyOn(voiceEngine, 'readStatus').mockResolvedValue(null);
  for (const k of ['start', 'retarget', 'end'] as const) vi.spyOn(voiceEngine, k).mockImplementation((() => Promise.resolve()) as never);
  await act(async () => { await loadVoice(); });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetVoiceForTest();
  act(() => { useViewing.getState().set(null); });
});

describe('Pretty thread composer: Talk', () => {
  it('has the Talk key just before the mic, and a tap starts voice for this thread', () => {
    composer();
    const talk = screen.getByRole('button', { name: 'Talk' });
    expect(talk.nextElementSibling).toBe(screen.getByRole('button', { name: 'Dictate' }));
    expect(talk.style.padding).toBe('0px');
    fireEvent.click(talk);
    expect(spy('start')).toHaveBeenCalledWith({ kind: 'thread', id: 't1' });
  });

  it('a session that talks to this thread: the bar in place of the composer, with the thread name and no Stop', () => {
    act(() => { useVoice.setState({ owner: 't1', state: 'listening', live: true, target: { kind: 'thread', id: 't1', label: 'Release 4.18' } }); });
    composer(true);
    expect(screen.getByTestId('voice-bar')).toBeInTheDocument();
    expect(screen.getByTestId('voice-target')).toHaveTextContent('Talking to: Release 4.18');
    expect(screen.queryByPlaceholderText('Message…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'End voice' }));
    expect(spy('end')).toHaveBeenCalled();
  });

  it('before the daemon names the target, the bar uses the thread name it has', () => {
    act(() => { useVoice.setState({ owner: 't1', state: 'connecting', live: true, target: null }); });
    composer();
    expect(screen.getByTestId('voice-target')).toHaveTextContent('Talking to: Release 4.18');
  });

  it('a session that talks to another view leaves this composer as it is', () => {
    act(() => { useVoice.setState({ owner: 'chat', state: 'listening', live: true }); });
    composer();
    expect(screen.queryByTestId('voice-bar')).toBeNull();
    expect(screen.getByPlaceholderText('Message…')).toBeInTheDocument();
  });

  it('opening this thread while a session is live elsewhere moves the session here (DV-8)', async () => {
    act(() => { useVoice.setState({ owner: 'chat', state: 'listening', live: true }); });
    composer();
    expect(spy('retarget')).not.toHaveBeenCalled();
    act(() => { useViewing.getState().set('t1'); });
    await waitFor(() => expect(spy('retarget')).toHaveBeenCalledWith({ kind: 'thread', id: 't1' }));
  });
});
