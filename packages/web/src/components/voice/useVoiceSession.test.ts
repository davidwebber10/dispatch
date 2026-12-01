import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { useVoiceSession, voiceEngine, voiceEndedLine, VOICE_PING_MS, VOICE_INTERRUPT_MUTE_MS, VOICE_LOST_MS } from './useVoiceSession';
import { useVoice, resetVoiceForTest, loadVoice, talk, useVoiceTarget } from './store';
import { dispatchServerEvent } from '../../plugins/sdk';
import { useUI } from '../../stores/ui';
import type { VoiceTargetRef } from '../../api/voice';

// The browser parts that jsdom does not have: a peer connection, a microphone, an audio context.
class FakePeer extends EventTarget {
  static made: FakePeer[] = [];
  iceGatheringState = 'complete';
  connectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  calls: string[] = [];
  tracks: unknown[] = [];
  closed = false;
  constructor() { super(); FakePeer.made.push(this); }
  addTrack(track: unknown) { this.calls.push('addTrack'); this.tracks.push(track); }
  createDataChannel(label: string) { this.calls.push(`channel:${label}`); return {}; }
  async createOffer() { this.calls.push('createOffer'); return { type: 'offer', sdp: 'v=0\r\no=offer' }; }
  async setLocalDescription(d: { type: string; sdp: string }) { this.calls.push('setLocal'); this.localDescription = d; }
  async setRemoteDescription(d: { type: string; sdp: string }) { this.calls.push('setRemote'); this.remoteDescription = d; }
  close() { this.closed = true; this.connectionState = 'closed'; }
  /** The connection changes, as the browser reports it. */
  connection(state: string) { this.connectionState = state; this.dispatchEvent(new Event('connectionstatechange')); }
}

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
/** What the daemon answers, by path. A test changes an entry to fail a route. */
let answers: Record<string, () => { status: number; body: unknown }>;
let micTrack: { kind: string; enabled: boolean; stop: ReturnType<typeof vi.fn> };
let getUserMedia: ReturnType<typeof vi.fn>;
let beacon: ReturnType<typeof vi.fn>;
let wakeRelease: ReturnType<typeof vi.fn>;
let wakeRequest: ReturnType<typeof vi.fn>;
/** Oscillators made by the audio context: the tick. */
let oscillators: number;

const json = (status: number, body: unknown) => ({ status, body });
const CHAT: VoiceTargetRef = { kind: 'chat', project: null };
const CHAT_INFO = { kind: 'chat', id: 'chat', label: 'Chat' };
const T1: VoiceTargetRef = { kind: 'thread', id: 't1' };
const T1_INFO = { kind: 'thread', id: 't1', label: 'Release 4.18' };
const callsTo = (path: string, method = 'POST') => calls.filter((c) => c.url === path && c.method === method);

beforeEach(() => {
  FakePeer.made = [];
  calls = [];
  answers = {
    'GET /api/voice/status': () => json(200, { idleEndSeconds: 240 }),
    'POST /api/voice/session': () => json(201, { id: 'v1', sdp: 'v=0\r\no=answer', provider: 'realtime', model: 'gpt-realtime-2.1', target: CHAT_INFO }),
    'POST /api/voice/session/v1/target': () => json(200, { ok: true, target: T1_INFO }),
    'POST /api/voice/session/v1/ping': () => json(200, { ok: true }),
    'POST /api/voice/session/v1/interrupt': () => json(200, { ok: true }),
    'POST /api/voice/session/v1/end': () => json(200, { ok: true }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const a = (answers[`${method} ${url}`] ?? (() => json(404, { error: 'not found' })))();
    return { ok: a.status >= 200 && a.status < 300, status: a.status, redirected: false, headers: { get: () => 'application/json' }, json: async () => a.body } as unknown as Response;
  }));
  vi.stubGlobal('RTCPeerConnection', FakePeer);
  vi.stubGlobal('MediaStream', class { constructor(public tracks: unknown[] = []) {} });
  oscillators = 0;
  vi.stubGlobal('AudioContext', class {
    close = vi.fn();
    currentTime = 0;
    destination = {};
    createMediaStreamSource() { return { connect() {} }; }
    createAnalyser() { return { fftSize: 0, frequencyBinCount: 32, getByteFrequencyData() {} }; }
    createOscillator() { oscillators += 1; return { type: '', frequency: { value: 0, setValueAtTime() {} }, connect: (n: unknown) => n, start() {}, stop() {} }; }
    createGain() { return { gain: { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (n: unknown) => n }; }
  });
  micTrack = { kind: 'audio', enabled: true, stop: vi.fn() };
  getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  beacon = vi.fn().mockReturnValue(true);
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
  wakeRelease = vi.fn().mockResolvedValue(undefined);
  wakeRequest = vi.fn().mockResolvedValue({ release: wakeRelease });
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: wakeRequest } });
  // jsdom's audio element cannot play.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  // A new page for the next test, while the browser mocks are still in place: the session releases them.
  cleanup();
  voiceEngine.resetForTest();
  resetVoiceForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const state = (id: string, s: string, extra: Record<string, unknown> = {}) => act(() => { dispatchServerEvent({ type: 'voice:state', id, state: s, ...extra }); });

async function started(target: VoiceTargetRef = CHAT) {
  const hook = renderHook(() => useVoiceSession());
  await act(async () => { await hook.result.current.start(target); });
  return hook;
}

describe('useVoiceSession: start', () => {
  it('asks for the microphone with echo cancellation, noise suppression and gain control', async () => {
    await started();
    expect(getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  });

  it('posts the offer SDP to the daemon and applies the answer', async () => {
    const { result } = await started({ kind: 'chat', project: 'p1' });
    const pc = FakePeer.made[0];
    expect(callsTo('/api/voice/session')).toEqual([{ url: '/api/voice/session', method: 'POST', body: { sdp: 'v=0\r\no=offer', target: { kind: 'chat', project: 'p1' } } }]);
    expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'v=0\r\no=answer' });
    expect(pc.tracks).toEqual([micTrack]);
    expect(result.current.live).toBe(true);
    expect(result.current.state).toBe('connecting');
  });

  it('makes the oai-events data channel before the offer', async () => {
    await started();
    const order = FakePeer.made[0].calls;
    expect(order.indexOf('channel:oai-events')).toBeGreaterThan(-1);
    expect(order.indexOf('channel:oai-events')).toBeLessThan(order.indexOf('createOffer'));
    expect(order.indexOf('setLocal')).toBeLessThan(order.indexOf('setRemote'));
  });

  it('sends every request to the daemon: none goes to the provider', async () => {
    const { result } = await started();
    act(() => { result.current.interrupt(); });
    act(() => { result.current.end(); });
    await waitFor(() => expect(callsTo('/api/voice/session/v1/end')).toHaveLength(1));
    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) {
      expect(c.url.startsWith('/api/voice/')).toBe(true);
      expect(c.url).not.toMatch(/openai\.com/i);
    }
  });

  it('waits for the ICE candidates, but for 2 seconds at most', async () => {
    vi.useFakeTimers();
    const Slow = class extends FakePeer { iceGatheringState = 'gathering'; };
    vi.stubGlobal('RTCPeerConnection', Slow);
    const { result } = renderHook(() => useVoiceSession());
    let done = false;
    act(() => { void result.current.start(CHAT).then(() => { done = true; }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1900); });
    expect(callsTo('/api/voice/session')).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(done).toBe(true);
  });

  it('409: the state is no_key, and the microphone is released', async () => {
    answers['POST /api/voice/session'] = () => json(409, { error: 'Pick a voice key in Settings.', code: 'no_key' });
    const { result } = await started();
    expect(result.current.state).toBe('no_key');
    expect(result.current.live).toBe(false);
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toMatchObject({ kind: 'no_key', settings: true });
    expect(micTrack.stop).toHaveBeenCalled();
    expect(FakePeer.made[0].closed).toBe(true);
    act(() => { result.current.dismiss(); });
    expect(result.current.state).toBe('idle');
    expect(result.current.problem).toBeNull();
  });

  it('502: the state is error, and the problem has the reason of the daemon', async () => {
    answers['POST /api/voice/session'] = () => json(502, { error: 'The voice provider could not be reached.', code: 'provider' });
    const { result } = await started();
    expect(result.current.state).toBe('error');
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toMatchObject({ kind: 'start_failed', title: 'Voice did not start', settings: false });
    expect(result.current.problem?.text).toContain('The voice provider could not be reached.');
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('a key that the provider refused: a key problem that opens Settings', async () => {
    answers['POST /api/voice/session'] = () => json(502, { error: 'The voice key was refused by the provider.', code: 'key_refused' });
    const { result } = await started();
    expect(result.current.state).toBe('no_key');
    expect(result.current.problem).toMatchObject({ kind: 'key_refused', settings: true });
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('503: voice is not available', async () => {
    answers['POST /api/voice/session'] = () => json(503, { error: 'Chat is unavailable.', code: 'no_chat' });
    const { result } = await started();
    expect(result.current.state).toBe('error');
    expect(result.current.problem).toMatchObject({ kind: 'unavailable', title: 'Voice is not available', settings: false });
    expect(result.current.problem?.text).toContain('Chat is unavailable.');
  });

  it('no RTCPeerConnection: the browser cannot run voice', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined);
    const { result } = await started();
    expect(result.current.problem).toMatchObject({ kind: 'no_webrtc', settings: false });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('no microphone on the device: its own problem', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('none'), { name: 'NotFoundError' }));
    const { result } = await started();
    expect(result.current.problem).toMatchObject({ kind: 'no_mic', title: 'No microphone found' });
  });

  it('no secure context (plain http on a LAN): a clear message, and no request', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    const { result } = await started();
    expect(result.current.state).toBe('error');
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toMatchObject({ kind: 'insecure', title: 'Voice needs HTTPS', settings: false });
    expect(callsTo('/api/voice/session')).toHaveLength(0);
    expect(FakePeer.made).toHaveLength(0);
  });

  it('a refused microphone: a clear message, and no session', async () => {
    getUserMedia.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    const { result } = await started();
    expect(result.current.state).toBe('error');
    expect(result.current.problem).toMatchObject({ kind: 'mic_blocked', title: 'Microphone access is blocked', settings: false });
    expect(callsTo('/api/voice/session')).toHaveLength(0);
  });

  it('End during the start: the session the daemon made is ended, and the microphone is released', async () => {
    let answer!: (v: unknown) => void;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/voice/session') {
        calls.push({ url, method: 'POST', body: JSON.parse(String(init?.body)) });
        await new Promise((r) => { answer = r; });
        return { ok: true, status: 201, redirected: false, headers: { get: () => 'application/json' }, json: async () => ({ id: 'v1', sdp: 'v=0' }) } as unknown as Response;
      }
      return real(url, init);
    });
    const { result } = renderHook(() => useVoiceSession());
    let run!: Promise<void>;
    act(() => { run = result.current.start(CHAT); });
    await waitFor(() => expect(callsTo('/api/voice/session')).toHaveLength(1));
    act(() => { result.current.end(); });
    expect(result.current.state).toBe('idle');
    expect(micTrack.stop).toHaveBeenCalled();
    await act(async () => { answer(undefined); await run; });
    await waitFor(() => expect(callsTo('/api/voice/session/v1/end')).toHaveLength(1));
    expect(result.current.state).toBe('idle');
  });
});

describe('useVoiceSession: the voice key', () => {
  const status = (keyState: string) => () => json(200, { idleEndSeconds: 240, keyState, keySet: keyState === 'ok', settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: keyState === 'none' ? '' : 'OPENAI_VOICE' } });
  /** The voice chunk loads (the idle prefetch when a view opens): it reads the status. */
  async function mounted() {
    const hook = renderHook(() => useVoiceSession());
    await act(async () => { await loadVoice(); await new Promise((r) => setTimeout(r, 0)); });
    expect(callsTo('/api/voice/status', 'GET')).toHaveLength(1);
    return hook;
  }

  it('reads the status when the voice chunk loads, before any tap', async () => {
    await mounted();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(FakePeer.made).toHaveLength(0);
  });

  for (const keyState of ['none', 'missing']) {
    it(`key state "${keyState}": Talk shows the problem, asks for no microphone and starts nothing`, async () => {
      answers['GET /api/voice/status'] = status(keyState);
      const { result } = await mounted();
      await act(async () => { await result.current.start({ kind: 'chat', project: 'p1' }); });
      expect(result.current.state).toBe('no_key');
      expect(result.current.live).toBe(false);
      expect(result.current.message).toBeNull();
      expect(result.current.problem).toMatchObject({ kind: keyState === 'none' ? 'no_key' : 'missing_key', settings: true });
      // The NAME of the picked secret may show. A value never comes to the browser.
      if (keyState === 'missing') expect(result.current.problem?.text).toContain('OPENAI_VOICE');
      expect(getUserMedia).not.toHaveBeenCalled();
      expect(FakePeer.made).toHaveLength(0);
      expect(callsTo('/api/voice/session')).toHaveLength(0);
      expect(wakeRequest).not.toHaveBeenCalled();
      // The notice goes away, and the next tap is still held.
      act(() => { result.current.dismiss(); });
      expect(result.current.state).toBe('idle');
      await act(async () => { await result.current.start({ kind: 'chat', project: 'p1' }); });
      expect(result.current.state).toBe('no_key');
      expect(getUserMedia).not.toHaveBeenCalled();
    });
  }

  it('the problem shows at once: before the daemon answers the new status request', async () => {
    answers['GET /api/voice/status'] = status('none');
    const { result } = await mounted();
    let run!: Promise<void>;
    act(() => { run = result.current.start(CHAT); });
    expect(result.current.state).toBe('no_key');
    expect(result.current.problem?.kind).toBe('no_key');
    await act(async () => { await run; });
    expect(result.current.state).toBe('no_key');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('key state "ok": Talk asks for the microphone and starts the session', async () => {
    answers['GET /api/voice/status'] = status('ok');
    const { result } = await mounted();
    await act(async () => { await result.current.start({ kind: 'chat', project: 'p1' }); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(result.current.live).toBe(true);
  });

  it('a key that the owner picked after the last status: the next tap starts voice', async () => {
    answers['GET /api/voice/status'] = status('none');
    const { result } = await mounted();
    await act(async () => { await result.current.start(CHAT); });
    expect(result.current.state).toBe('no_key');
    // The owner picks a secret in Settings > Voice. This hook is still mounted and knows nothing of it.
    answers['GET /api/voice/status'] = status('ok');
    await act(async () => { await result.current.start(CHAT); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(result.current.state).toBe('connecting');
    expect(result.current.problem).toBeNull();
    expect(result.current.live).toBe(true);
    expect(wakeRequest).toHaveBeenCalledWith('screen');
  });

  it('a status of "ok" that is no longer true: the 409 shows the notice, and the next tap asks for no microphone', async () => {
    answers['GET /api/voice/status'] = status('ok');
    answers['POST /api/voice/session'] = () => json(409, { error: 'Pick a voice key in Settings.', code: 'no_key' });
    const { result } = await mounted();
    await act(async () => { await result.current.start(CHAT); });
    expect(result.current.state).toBe('no_key');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(micTrack.stop).toHaveBeenCalled();
    answers['GET /api/voice/status'] = status('missing');
    await act(async () => { await result.current.start(CHAT); });
    expect(result.current.state).toBe('no_key');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(callsTo('/api/voice/session')).toHaveLength(1);
  });

  it('Dismiss while the key is checked stops that start', async () => {
    answers['GET /api/voice/status'] = status('none');
    const { result } = await mounted();
    answers['GET /api/voice/status'] = status('ok');
    let run!: Promise<void>;
    act(() => { run = result.current.start(CHAT); });
    expect(result.current.state).toBe('no_key');
    act(() => { result.current.dismiss(); });
    await act(async () => { await run; });
    expect(result.current.state).toBe('idle');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(callsTo('/api/voice/session')).toHaveLength(0);
  });

  it('a daemon that gives no key state: Talk goes on as before', async () => {
    answers['GET /api/voice/status'] = () => { throw new TypeError('Failed to fetch'); };
    const { result } = await mounted();
    await act(async () => { await result.current.start(CHAT); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(result.current.live).toBe(true);
  });

  it('no usable key breaks nothing else: no audio plays, no call is open, and the page keeps no microphone', async () => {
    answers['GET /api/voice/status'] = status('none');
    const { result, unmount } = await mounted();
    await act(async () => { await result.current.start(CHAT); });
    expect(micTrack.stop).not.toHaveBeenCalled(); // there was no track to stop
    expect(result.current.muted).toBe(false);
    unmount();
    expect(callsTo('/api/voice/session/v1/end')).toHaveLength(0);
    for (const c of calls) expect(c.url).toBe('/api/voice/status');
  });
});

describe('useVoiceSession: the state', () => {
  it('follows the voice:state events of its own session only', async () => {
    const { result } = await started();
    state('v1', 'listening');
    expect(result.current.state).toBe('listening');
    state('other', 'speaking');
    expect(result.current.state).toBe('listening');
    for (const s of ['hearing', 'thinking', 'speaking', 'confirming'] as const) {
      state('v1', s);
      expect(result.current.state).toBe(s);
    }
  });

  it('an event that arrives before the POST answers is not lost', async () => {
    let answer!: (v: unknown) => void;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/voice/session') {
        calls.push({ url, method: 'POST', body: undefined });
        await new Promise((r) => { answer = r; });
        return { ok: true, status: 201, redirected: false, headers: { get: () => 'application/json' }, json: async () => ({ id: 'v1', sdp: 'v=0' }) } as unknown as Response;
      }
      return real(url, init);
    });
    const { result } = renderHook(() => useVoiceSession());
    let run!: Promise<void>;
    act(() => { run = result.current.start(CHAT); });
    await waitFor(() => expect(callsTo('/api/voice/session')).toHaveLength(1));
    state('v1', 'listening');
    expect(result.current.state).toBe('connecting');
    await act(async () => { answer(undefined); await run; });
    expect(result.current.state).toBe('listening');
  });

  it('ended for silence: a line with the minutes from the daemon, and everything is released', async () => {
    const { result } = await started();
    state('v1', 'listening');
    state('v1', 'ended', { reason: 'idle' });
    expect(result.current.state).toBe('idle');
    expect(result.current.live).toBe(false);
    expect(result.current.message).toBe('Voice ended after 4 minutes of silence.');
    expect(micTrack.stop).toHaveBeenCalled();
    expect(FakePeer.made[0].closed).toBe(true);
    expect(wakeRelease).toHaveBeenCalled();
    act(() => { result.current.dismiss(); });
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toBeNull();
  });

  it('ended by an error in the middle of the session: a problem with the daemon reason, not a line', async () => {
    const { result } = await started();
    state('v1', 'listening');
    state('v1', 'ended', { reason: 'error', error: 'The provider closed the call.' });
    expect(result.current.live).toBe(false);
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toMatchObject({ kind: 'session_error', title: 'Voice stopped because of an error' });
    expect(result.current.problem?.text).toContain('The provider closed the call.');
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('ended as lost by the daemon: the lost problem', async () => {
    const { result } = await started();
    state('v1', 'ended', { reason: 'lost' });
    expect(result.current.problem?.kind).toBe('lost');
  });

  it('the lines for the other ends', () => {
    expect(voiceEndedLine('idle', undefined, 180)).toBe('Voice ended after 3 minutes of silence.');
    expect(voiceEndedLine('idle', undefined, 60)).toBe('Voice ended after 1 minute of silence.');
    expect(voiceEndedLine('lost', undefined, 180)).toBe('Voice ended. The connection was lost.');
    expect(voiceEndedLine('max', undefined, 180)).toBe('Voice ended. The session reached its time limit.');
    expect(voiceEndedLine('error', 'The provider closed the call.', 180)).toBe('Voice ended. The provider closed the call.');
    expect(voiceEndedLine('error', undefined, 180)).toBe('Voice ended because of an error.');
    expect(voiceEndedLine('user', undefined, 180)).toBeNull();
  });

  it('a connection that stays down for some seconds ends the session as lost', async () => {
    const { result } = await started();
    vi.useFakeTimers();
    const pc = FakePeer.made[0];
    act(() => { pc.connection('disconnected'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_LOST_MS - 100); });
    expect(result.current.live).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(result.current.state).toBe('idle');
    expect(result.current.message).toBeNull();
    expect(result.current.problem).toMatchObject({ kind: 'lost', title: 'Voice connection lost' });
    expect(callsTo('/api/voice/session/v1/end')).toHaveLength(1);
  });

  it('a short drop that comes back does not end the session', async () => {
    const { result } = await started();
    vi.useFakeTimers();
    const pc = FakePeer.made[0];
    act(() => { pc.connection('disconnected'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    act(() => { pc.connection('connected'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_LOST_MS * 2); });
    expect(result.current.live).toBe(true);
  });
});

describe('useVoiceSession: the controls', () => {
  it('sends a heartbeat every 15 seconds while the session lives, and none after the end', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceSession());
    await act(async () => { await result.current.start(CHAT); });
    expect(VOICE_PING_MS).toBe(15_000);
    expect(callsTo('/api/voice/session/v1/ping')).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS); });
    expect(callsTo('/api/voice/session/v1/ping')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS * 2); });
    expect(callsTo('/api/voice/session/v1/ping')).toHaveLength(3);
    act(() => { result.current.end(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS * 2); });
    expect(callsTo('/api/voice/session/v1/ping')).toHaveLength(3);
  });

  it('a heartbeat the daemon does not know (404) ends the session as lost', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceSession());
    await act(async () => { await result.current.start(CHAT); });
    answers['POST /api/voice/session/v1/ping'] = () => json(404, { error: 'That voice session is not open.' });
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS); });
    expect(result.current.state).toBe('idle');
    expect(result.current.problem?.kind).toBe('lost');
  });

  it('a daemon that does not answer three heartbeats in a row ends the session in the browser, so the call cannot stay open', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceSession());
    await act(async () => { await result.current.start(CHAT); });
    answers['POST /api/voice/session/v1/ping'] = () => { throw new TypeError('Failed to fetch'); };
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS * 2); });
    expect(result.current.live).toBe(true); // two misses: a short network drop is not the end
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS); });
    expect(result.current.state).toBe('idle');
    expect(result.current.problem?.kind).toBe('lost');
    expect(FakePeer.made[0].closed).toBe(true);
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('a heartbeat that answers again clears the misses', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceSession());
    await act(async () => { await result.current.start(CHAT); });
    const ok = answers['POST /api/voice/session/v1/ping'];
    answers['POST /api/voice/session/v1/ping'] = () => { throw new TypeError('Failed to fetch'); };
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS * 2); });
    answers['POST /api/voice/session/v1/ping'] = ok;
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS); });
    answers['POST /api/voice/session/v1/ping'] = () => { throw new TypeError('Failed to fetch'); };
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS * 2); });
    expect(result.current.live).toBe(true);
  });

  it('end stops the tracks, closes the connection, releases the wake lock and posts end', async () => {
    const { result } = await started();
    expect(wakeRequest).toHaveBeenCalledWith('screen');
    act(() => { result.current.end(); });
    expect(result.current.state).toBe('idle');
    expect(result.current.message).toBeNull();
    expect(micTrack.stop).toHaveBeenCalled();
    expect(FakePeer.made[0].closed).toBe(true);
    expect(wakeRelease).toHaveBeenCalled();
    await waitFor(() => expect(callsTo('/api/voice/session/v1/end')).toHaveLength(1));
  });

  it('mute turns the microphone track off, unmute turns it on', async () => {
    const { result } = await started();
    act(() => { result.current.setMuted(true); });
    expect(micTrack.enabled).toBe(false);
    expect(result.current.muted).toBe(true);
    act(() => { result.current.setMuted(false); });
    expect(micTrack.enabled).toBe(true);
    expect(result.current.muted).toBe(false);
  });

  it('interrupt posts interrupt for the session', async () => {
    const { result } = await started();
    act(() => { result.current.interrupt(); });
    await waitFor(() => expect(callsTo('/api/voice/session/v1/interrupt')).toHaveLength(1));
  });

  it('interrupt silences the voice at once, and lets it play again after a moment', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useVoiceSession());
    await act(async () => { await result.current.start(CHAT); });
    const el = document.querySelector('audio') as HTMLAudioElement;
    expect(el.muted).toBe(false);
    act(() => { result.current.interrupt(); });
    expect(el.muted).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_INTERRUPT_MUTE_MS); });
    expect(el.muted).toBe(false);
  });

  it('unmount keeps the session: it lives above the views (4.18)', async () => {
    const { unmount } = await started();
    unmount();
    expect(micTrack.stop).not.toHaveBeenCalled();
    expect(FakePeer.made[0].closed).toBe(false);
    expect(callsTo('/api/voice/session/v1/end')).toHaveLength(0);
    expect(useVoice.getState().live).toBe(true);
  });

  it('pagehide sends the end as a beacon', async () => {
    const { result } = await started();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(beacon).toHaveBeenCalledWith('/api/voice/session/v1/end');
    expect(result.current.state).toBe('idle');
    expect(micTrack.stop).toHaveBeenCalled();
  });

  it('takes the wake lock again when the page is back on screen', async () => {
    await started();
    expect(wakeRequest).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(wakeRequest).toHaveBeenCalledTimes(2);
  });

  it('gives an analyser for the microphone, and one for the voice once its track arrives', async () => {
    const { result } = await started();
    expect(result.current.getAnalyser('mic')).not.toBeNull();
    expect(result.current.getAnalyser('voice')).toBeNull();
    const ev = Object.assign(new Event('track'), { streams: [{ id: 'remote' }], track: { kind: 'audio' } });
    act(() => { FakePeer.made[0].dispatchEvent(ev); });
    expect(result.current.getAnalyser('voice')).not.toBeNull();
    const audio = document.querySelector('audio') as HTMLAudioElement;
    expect(audio.autoplay).toBe(true);
    expect(audio.hasAttribute('playsinline')).toBe(true);
  });
});

describe('voice session: the target (4.18)', () => {
  const target = (id: string, t: Record<string, unknown>) => act(() => { dispatchServerEvent({ type: 'voice:target', id, target: t } as never); });

  it('a thread start posts the thread as the target, and the store has the target of the answer', async () => {
    answers['POST /api/voice/session'] = () => json(201, { id: 'v1', sdp: 'v=0', target: T1_INFO });
    await started(T1);
    expect(callsTo('/api/voice/session')[0].body).toEqual({ sdp: 'v=0\r\no=offer', target: T1 });
    expect(useVoice.getState().target).toEqual(T1_INFO);
    expect(useVoice.getState().owner).toBe('t1');
  });

  it('follows the voice:target events of its own session only', async () => {
    await started();
    target('v1', T1_INFO);
    expect(useVoice.getState().target).toEqual(T1_INFO);
    target('other', CHAT_INFO);
    expect(useVoice.getState().target).toEqual(T1_INFO);
  });

  it('retarget moves the session with no new call: POST /target, and the bar moves at once', async () => {
    await started();
    let run!: Promise<void>;
    act(() => { run = voiceEngine.retarget(T1); });
    expect(useVoice.getState().owner).toBe('t1');
    await act(async () => { await run; });
    expect(callsTo('/api/voice/session/v1/target')).toEqual([{ url: '/api/voice/session/v1/target', method: 'POST', body: { target: T1 } }]);
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(FakePeer.made).toHaveLength(1);
    expect(useVoice.getState().target).toEqual(T1_INFO);
  });

  it('a retarget during the start goes to the daemon after the answer', async () => {
    let answer!: (v: unknown) => void;
    const fetchMock = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/voice/session') {
        calls.push({ url, method: 'POST', body: JSON.parse(String(init?.body)) });
        await new Promise((r) => { answer = r; });
        return { ok: true, status: 201, redirected: false, headers: { get: () => 'application/json' }, json: async () => ({ id: 'v1', sdp: 'v=0', target: CHAT_INFO }) } as unknown as Response;
      }
      return real(url, init);
    });
    const { result } = renderHook(() => useVoiceSession());
    let run!: Promise<void>;
    act(() => { run = result.current.start(CHAT); });
    await waitFor(() => expect(callsTo('/api/voice/session')).toHaveLength(1));
    await act(async () => { await voiceEngine.retarget(T1); });
    expect(callsTo('/api/voice/session/v1/target')).toHaveLength(0);
    await act(async () => { answer(undefined); await run; });
    await waitFor(() => expect(callsTo('/api/voice/session/v1/target')).toHaveLength(1));
    expect(callsTo('/api/voice/session/v1/target')[0].body).toEqual({ target: T1 });
    await waitFor(() => expect(useVoice.getState().target).toEqual(T1_INFO));
  });

  it('a target that the daemon refuses: the bar goes back to the target it has', async () => {
    answers['POST /api/voice/session/v1/target'] = () => json(400, { error: 'That thread cannot take voice.', code: 'bad_target' });
    await started();
    await act(async () => { await voiceEngine.retarget(T1); });
    expect(useVoice.getState().owner).toBe('chat');
    expect(useVoice.getState().target).toEqual(CHAT_INFO);
    expect(useVoice.getState().live).toBe(true);
  });

  it('a switch that the voice made ("switch to the release thread") moves the bar and opens the thread', async () => {
    const open = vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    await started();
    target('v1', { kind: 'thread', id: 't9', label: 'Release' });
    expect(useVoice.getState().owner).toBe('t9');
    expect(open).toHaveBeenCalledWith('t9');
  });

  it('the echo of a switch that this browser asked for opens nothing', async () => {
    const open = vi.spyOn(useUI.getState(), 'requestOpenTab').mockImplementation(() => {});
    await started();
    await act(async () => { await voiceEngine.retarget(T1); });
    await act(async () => { await voiceEngine.retarget(CHAT); });
    // A late event for the first switch.
    target('v1', T1_INFO);
    expect(useVoice.getState().owner).toBe('chat');
    expect(open).not.toHaveBeenCalled();
  });
});

describe('voice session: the Talk tap (store.talk)', () => {
  it('before the chunk is loaded: the microphone request and the audio context start in the tap, and the session takes them over', async () => {
    let made = 0;
    const Base = globalThis.AudioContext as unknown as new () => object;
    vi.stubGlobal('AudioContext', class extends Base { constructor() { super(); made += 1; } });
    act(() => { talk(T1); });
    // In the tap itself, before any await.
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(made).toBe(1);
    expect(document.querySelector('audio')).not.toBeNull();
    await waitFor(() => expect(callsTo('/api/voice/session')).toHaveLength(1));
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(made).toBe(1);
    expect(FakePeer.made[0].tracks).toEqual([micTrack]);
    expect(useVoice.getState().owner).toBe('t1');
  });

  it('a tap on Talk in another view while live moves the session there (no second call)', async () => {
    await act(async () => { await loadVoice(); });
    await act(async () => { talk(CHAT); await new Promise((r) => setTimeout(r, 0)); });
    await waitFor(() => expect(useVoice.getState().live).toBe(true));
    await waitFor(() => expect(FakePeer.made[0]?.remoteDescription).not.toBeNull());
    await act(async () => { talk(T1); await new Promise((r) => setTimeout(r, 0)); });
    await waitFor(() => expect(callsTo('/api/voice/session/v1/target')).toHaveLength(1));
    expect(callsTo('/api/voice/session')).toHaveLength(1);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});

describe('voice session: the screen moves, the session follows (DV-8)', () => {
  it('a thread that becomes the view on screen takes a live session', async () => {
    await started();
    renderHook(() => useVoiceTarget(T1, true));
    await waitFor(() => expect(callsTo('/api/voice/session/v1/target')).toHaveLength(1));
    expect(useVoice.getState().owner).toBe('t1');
  });

  it('a thread that is not on screen, or no live session: nothing moves', async () => {
    renderHook(() => useVoiceTarget(T1, true));
    expect(useVoice.getState().owner).toBeNull();
    await started();
    renderHook(() => useVoiceTarget({ kind: 'thread', id: 't2' }, false));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(callsTo('/api/voice/session/v1/target')).toHaveLength(0);
    expect(useVoice.getState().owner).toBe('chat');
  });
});

describe('voice session: the tick', () => {
  it('plays one soft local tick when the state goes from hearing to thinking, and no other time', async () => {
    await started();
    state('v1', 'listening');
    state('v1', 'thinking');
    expect(oscillators).toBe(0);
    state('v1', 'hearing');
    state('v1', 'thinking');
    expect(oscillators).toBe(1);
    state('v1', 'speaking');
    state('v1', 'listening');
    expect(oscillators).toBe(1);
  });
});
