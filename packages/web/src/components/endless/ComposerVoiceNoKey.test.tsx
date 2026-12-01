import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor, cleanup } from '@testing-library/react';
import { Composer } from './EndlessColumn';
import { useEndless } from '../../stores/endless';
import { useUI } from '../../stores/ui';
import { loadVoice, resetVoiceForTest } from '../voice/store';
import { voiceEngine } from '../voice/useVoiceSession';

// Talk with no usable voice key, with the real session hook (ComposerVoice.test.tsx uses a stand-in):
// the tap opens the voice modal, asks for no microphone, and the composer, dictation and Chat stay as they are.

type Call = { url: string; method: string };
let calls: Call[];
let keyState: string;
let getUserMedia: ReturnType<typeof vi.fn>;
let peers: number;
let saved: ReturnType<typeof useEndless.getState>;

beforeEach(() => {
  localStorage.clear();
  saved = useEndless.getState();
  useEndless.setState({ filter: null, projects: [], turn: { status: 'idle', error: null } });
  calls = [];
  keyState = 'none';
  peers = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method });
    const a = url === '/api/voice/status' ? { status: 200, body: { keyState, keySet: keyState === 'ok', idleEndSeconds: 180 } }
      : url === '/api/voice/session' ? { status: 409, body: { error: 'Pick a voice key in Settings.', code: 'no_key' } }
      : { status: 404, body: { error: 'not found' } };
    return { ok: a.status < 300, status: a.status, redirected: false, headers: { get: () => 'application/json' }, json: async () => a.body } as unknown as Response;
  }));
  vi.stubGlobal('RTCPeerConnection', class extends EventTarget { constructor() { super(); peers += 1; } });
  getUserMedia = vi.fn().mockRejectedValue(new Error('the test asked for the microphone'));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  // jsdom's audio element cannot play.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  voiceEngine.resetForTest();
  resetVoiceForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  act(() => { useEndless.setState(saved, true); });
});

/** Let the open requests be answered. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
/** Chat opens: the voice chunk loads when the browser is idle (store.ts, prefetchVoice), and reads the status. */
const opened = () => act(async () => { await loadVoice(); await new Promise((r) => setTimeout(r, 0)); });
const statusReads = () => calls.filter((c) => c.url === '/api/voice/status').length;

for (const state of ['none', 'missing']) {
  describe(`Chat composer: Talk with key state "${state}"`, () => {
    it('opens the voice modal and asks for no microphone', async () => {
      keyState = state;
      render(<Composer />);
      await opened();
      expect(statusReads()).toBe(1);
      expect(screen.queryByRole('dialog')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Talk' }));
      // At once: before the daemon answers anything new.
      expect(screen.getByRole('dialog')).toHaveTextContent('Settings > Voice');
      await settle();
      expect(screen.getByRole('dialog', { name: state === 'none' ? 'Voice needs an OpenAI key' : 'The voice key is empty' })).toBeInTheDocument();
      expect(screen.queryByRole('note')).toBeNull();
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(peers).toBe(0);
      expect(calls.filter((c) => c.url === '/api/voice/session')).toHaveLength(0);
      expect(screen.queryByTestId('voice-bar')).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('leaves the composer, dictation and Talk usable', async () => {
      keyState = state;
      render(<Composer />);
      await opened();
      fireEvent.click(screen.getByRole('button', { name: 'Talk' }));
      await settle();
      const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement;
      expect(box).not.toBeDisabled();
      fireEvent.change(box, { target: { value: 'a typed message' } });
      expect(box.value).toBe('a typed message');
      expect(screen.getByRole('button', { name: 'Dictate' })).not.toBeDisabled();
      expect(screen.getByRole('button', { name: 'Talk' })).not.toBeDisabled();
      // Close removes the modal and keeps the typed text.
      fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!);
      expect(screen.queryByRole('dialog')).toBeNull();
      expect((screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement).value).toBe('a typed message');
    });

    it('the modal opens Settings > Voice', async () => {
      keyState = state;
      const requestSettings = vi.spyOn(useUI.getState(), 'requestSettings').mockImplementation(() => {});
      render(<Composer />);
      await opened();
      fireEvent.click(screen.getByRole('button', { name: 'Talk' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
      expect(requestSettings).toHaveBeenCalledWith('voice');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(getUserMedia).not.toHaveBeenCalled();
    });
  });
}
