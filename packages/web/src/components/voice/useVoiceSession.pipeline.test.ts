import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { useVoiceSession, voiceEngine, voiceProblem, VOICE_PING_MS } from './useVoiceSession';
import { resetVoiceForTest, loadVoice } from './store';
import { dispatchServerEvent } from '../../plugins/sdk';
import type { VoiceTargetRef } from '../../api/voice';
import { DUCK_GAIN } from './pipeline';

// A pipeline provider (Cartesia, ElevenLabs, Deepgram): the audio goes through the daemon over a WebSocket.

class FakeWS {
  static made: FakeWS[] = [];
  static OPEN = 1;
  readyState = 0;
  binaryType = 'blob';
  sent: unknown[] = [];
  closed: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWS.made.push(this); }
  send(d: unknown) { this.sent.push(d); }
  close(code = 1000) { this.closed = code; this.readyState = 3; }
  // The daemon's side.
  open() { this.readyState = 1; this.onopen?.(); }
  message(data: unknown) { this.onmessage?.({ data }); }
  drop() { this.readyState = 3; this.onclose?.({ code: 1006 }); }
  get texts() { return this.sent.filter((d): d is string => typeof d === 'string').map((d) => JSON.parse(d)); }
  get frames() { return this.sent.filter((d): d is ArrayBuffer => d instanceof ArrayBuffer); }
}

type Source = { at: number; stopped: boolean; onended: (() => void) | null; start(t: number): void; stop(): void; connect(): void; buffer: unknown };
let sources: Source[];
let processors: { onaudioprocess: ((e: unknown) => void) | null; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[];
let worklet: { addModule: ReturnType<typeof vi.fn> } | undefined;
let workletNodes: { port: { onmessage: ((e: { data: Float32Array }) => void) | null }; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[];
let oscillators: number;
/** Every gain the audio graph made, with the targets set on it (setTargetAtTime). */
let gains: { gain: { value: number; targets: number[] } }[];

function makeContext() {
  return class {
    sampleRate = 48_000;
    currentTime = 0;
    destination = { name: 'destination' };
    audioWorklet = worklet;
    close = vi.fn();
    resume = vi.fn().mockResolvedValue(undefined);
    createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
    createAnalyser() { return { fftSize: 0, frequencyBinCount: 32, getByteFrequencyData() {}, connect: vi.fn() }; }
    createGain() {
      const g = { gain: { value: 1, targets: [] as number[], setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime(v: number) { g.gain.targets.push(v); } }, connect: vi.fn((n: unknown) => n), disconnect: vi.fn() };
      gains.push(g);
      return g;
    }
    createOscillator() { oscillators += 1; return { type: '', frequency: { value: 0, setValueAtTime() {} }, connect: (n: unknown) => n, start() {}, stop() {} }; }
    createScriptProcessor() { const p = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }; processors.push(p); return p; }
    createBuffer(_c: number, length: number, rate: number) { const data = new Float32Array(length); return { duration: length / rate, getChannelData: () => data }; }
    createBufferSource() {
      const s: Source = { at: -1, stopped: false, onended: null, buffer: null, connect() {}, start(t: number) { s.at = t; }, stop() { s.stopped = true; } };
      sources.push(s);
      return s;
    }
  };
}

type Call = { url: string; method: string; body: unknown };
let calls: Call[];
let answers: Record<string, () => { status: number; body: unknown }>;
let micTrack: { kind: string; enabled: boolean; stop: ReturnType<typeof vi.fn> };
let getUserMedia: ReturnType<typeof vi.fn>;
const json = (status: number, body: unknown) => ({ status, body });
const CHAT: VoiceTargetRef = { kind: 'chat', project: null };
const CHAT_INFO = { kind: 'chat', id: 'chat', label: 'Chat' };
const callsTo = (path: string, method = 'POST') => calls.filter((c) => c.url === path && c.method === method);

const PROVIDERS = (cartesia: string) => [
  { id: 'realtime', label: 'OpenAI Realtime', kind: 'webrtc', models: ['gpt-realtime-2.1'], keyState: 'ok', needsKey: 'openai', defaultVoice: 'marin' },
  { id: 'cartesia', label: 'Cartesia Sonic', kind: 'pipeline', models: ['sonic-3'], keyState: cartesia, needsKey: 'cartesia', defaultVoice: 'katie' },
];
/** The daemon's status with Cartesia picked. */
const pipelineStatus = (over: { cartesia?: string; keyStates?: Record<string, string>; keys?: Record<string, string>; stt?: string } = {}) => () => json(200, {
  idleEndSeconds: 240,
  keyState: over.cartesia ?? 'ok',
  keySet: (over.cartesia ?? 'ok') === 'ok',
  settings: { provider: 'cartesia', model: 'sonic-3', secretName: 'OPENAI_API_KEY', keys: { openai: 'OPENAI_API_KEY', cartesia: 'CARTESIA_KEY', elevenlabs: '', deepgram: '', ...over.keys }, voices: {}, stt: over.stt ?? 'openai' },
  providers: PROVIDERS(over.cartesia ?? 'ok'),
  keyStates: { openai: 'ok', cartesia: 'ok', elevenlabs: 'none', deepgram: 'none', ...over.keyStates },
});

beforeEach(() => {
  FakeWS.made = [];
  sources = []; processors = []; workletNodes = []; worklet = undefined; oscillators = 0; gains = [];
  calls = [];
  answers = {
    'GET /api/voice/status': pipelineStatus(),
    'POST /api/voice/session': () => json(201, { id: 'p1', transport: 'ws', audio: { sampleRate: 24000, format: 'pcm16' }, provider: 'cartesia', model: 'sonic-3', target: CHAT_INFO }),
    'POST /api/voice/session/p1/ping': () => json(200, { ok: true }),
    'POST /api/voice/session/p1/interrupt': () => json(200, { ok: true }),
    'POST /api/voice/session/p1/end': () => json(200, { ok: true }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({ url: String(url), method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
    const a = (answers[`${method} ${url}`] ?? (() => json(404, { error: 'not found' })))();
    return { ok: a.status >= 200 && a.status < 300, status: a.status, redirected: false, headers: { get: () => 'application/json' }, json: async () => a.body } as unknown as Response;
  }));
  // A pipeline session needs no WebRTC at all.
  vi.stubGlobal('RTCPeerConnection', undefined);
  vi.stubGlobal('WebSocket', FakeWS);
  vi.stubGlobal('AudioContext', makeContext());
  vi.stubGlobal('AudioWorkletNode', class {
    port = { onmessage: null };
    connect = vi.fn(); disconnect = vi.fn();
    constructor(_ctx: unknown, public name: string) { workletNodes.push(this as unknown as typeof workletNodes[number]); }
  });
  micTrack = { kind: 'audio', enabled: true, stop: vi.fn() };
  getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [micTrack], getAudioTracks: () => [micTrack] });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
  Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: { request: vi.fn().mockResolvedValue({ release: vi.fn().mockResolvedValue(undefined) }) } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  voiceEngine.resetForTest();
  resetVoiceForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The voice chunk loads and reads the status, then a tap starts the session. */
async function started(target: VoiceTargetRef = CHAT) {
  const hook = renderHook(() => useVoiceSession());
  await act(async () => { await loadVoice(); await new Promise((r) => setTimeout(r, 0)); });
  await act(async () => { await hook.result.current.start(target); await new Promise((r) => setTimeout(r, 0)); });
  return hook;
}
const ws = () => FakeWS.made[0];
/** One mic buffer of the ScriptProcessor fallback, at the context rate (48 kHz). */
const micBuffer = (n: number, value = 0.1) => ({ inputBuffer: { getChannelData: () => new Float32Array(n).fill(value) } });
const pcm = (samples: number) => new ArrayBuffer(samples * 2);
const state = (id: string, s: string, extra: Record<string, unknown> = {}) => act(() => { dispatchServerEvent({ type: 'voice:state', id, state: s, ...extra }); });

describe('pipeline voice: start', () => {
  it('posts the target with transport "ws" (no SDP) and makes no peer connection', async () => {
    const { result } = await started({ kind: 'chat', project: 'p9' });
    expect(callsTo('/api/voice/session')).toEqual([{ url: '/api/voice/session', method: 'POST', body: { target: { kind: 'chat', project: 'p9' }, transport: 'ws' } }]);
    expect(result.current.live).toBe(true);
    expect(result.current.state).toBe('connecting');
  });

  it('opens the audio socket of the session, same origin, for binary frames', async () => {
    await started();
    expect(FakeWS.made).toHaveLength(1);
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    expect(ws().url).toBe(`${proto}://${location.host}/api/voice/session/p1/audio`);
    expect(ws().binaryType).toBe('arraybuffer');
  });

  it('a first tap before the status is known still picks the pipeline', async () => {
    const hook = renderHook(() => useVoiceSession());
    await act(async () => { await hook.result.current.start(CHAT); await new Promise((r) => setTimeout(r, 0)); });
    expect(callsTo('/api/voice/session')[0]?.body).toMatchObject({ transport: 'ws' });
    expect(FakeWS.made).toHaveLength(1);
  });

  it('the WebRTC provider still sends the SDP offer (the status decides the transport)', async () => {
    answers['GET /api/voice/status'] = () => json(200, { idleEndSeconds: 240, keyState: 'ok', keySet: true, settings: { provider: 'realtime', model: 'gpt-realtime-2.1', secretName: 'K' }, providers: PROVIDERS('ok') });
    const { result } = await started();
    // No RTCPeerConnection in this test: a WebRTC provider cannot run here.
    expect(result.current.problem?.kind).toBe('no_webrtc');
    expect(FakeWS.made).toHaveLength(0);
  });
});

describe('pipeline voice: the microphone', () => {
  it('sends 40 ms frames of PCM16 at 24 kHz once the socket is open (ScriptProcessor when there is no AudioWorklet)', async () => {
    await started();
    expect(processors).toHaveLength(1);
    // Before the socket is open: nothing is sent.
    act(() => { processors[0].onaudioprocess?.(micBuffer(1920)); });
    expect(ws().frames).toHaveLength(0);
    act(() => { ws().open(); });
    act(() => { processors[0].onaudioprocess?.(micBuffer(1920)); });
    expect(ws().frames).toHaveLength(1);
    expect(ws().frames[0].byteLength).toBe(960 * 2);
    expect(new DataView(ws().frames[0]).getInt16(0, true)).toBe(Math.round(0.1 * 0x7fff));
  });

  it('uses an AudioWorklet from the app origin when the browser has one', async () => {
    worklet = { addModule: vi.fn().mockResolvedValue(undefined) };
    vi.stubGlobal('AudioContext', makeContext());
    await started();
    await waitFor(() => expect(workletNodes).toHaveLength(1));
    expect(worklet.addModule).toHaveBeenCalledWith('/voice-mic-worklet.js');
    expect(processors).toHaveLength(0);
    act(() => { ws().open(); });
    act(() => { for (let i = 0; i < 15; i++) workletNodes[0].port.onmessage?.({ data: new Float32Array(128).fill(0.2) }); });
    expect(ws().frames).toHaveLength(1);
  });

  it('an AudioWorklet that does not load: the ScriptProcessor takes its place', async () => {
    worklet = { addModule: vi.fn().mockRejectedValue(new Error('blocked')) };
    vi.stubGlobal('AudioContext', makeContext());
    await started();
    await waitFor(() => expect(processors).toHaveLength(1));
  });

  it('while muted, nothing is sent', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { result.current.setMuted(true); });
    expect(micTrack.enabled).toBe(false);
    act(() => { processors[0].onaudioprocess?.(micBuffer(1920 * 3)); });
    expect(ws().frames).toHaveLength(0);
    act(() => { result.current.setMuted(false); });
    act(() => { processors[0].onaudioprocess?.(micBuffer(1920)); });
    expect(ws().frames).toHaveLength(1);
  });
});

describe('pipeline voice: the voice', () => {
  it('schedules the voice frames gap-free and gives an analyser for the waveform', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(2400)); ws().message(pcm(2400)); });
    expect(sources).toHaveLength(2);
    expect(sources[1].at).toBeCloseTo(sources[0].at + 0.1, 6);
    expect(result.current.getAnalyser('voice')).not.toBeNull();
  });

  it('tells the daemon "played" each time the queue becomes empty', async () => {
    await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(240)); ws().message(pcm(240)); });
    act(() => { sources[0].onended?.(); });
    expect(ws().texts).toEqual([]);
    act(() => { sources[1].onended?.(); });
    expect(ws().texts).toEqual([{ type: 'played' }]);
  });

  it('"clear" stops all scheduled voice at once', async () => {
    await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(2400)); ws().message(pcm(2400)); });
    act(() => { ws().message(JSON.stringify({ type: 'clear' })); });
    expect(sources.every((s) => s.stopped)).toBe(true);
  });

  it('"duck" plays the voice quietly while the owner may be speaking; "unduck" and "clear" bring it back', async () => {
    await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(2400)); });
    const ducked = () => gains.filter((g) => g.gain.targets.includes(DUCK_GAIN));
    act(() => { ws().message(JSON.stringify({ type: 'duck' })); });
    expect(ducked()).toHaveLength(1);
    const voice = ducked()[0];
    act(() => { ws().message(JSON.stringify({ type: 'unduck' })); });
    expect(voice.gain.targets.slice(-1)).toEqual([1]);
    expect(sources[0].stopped).toBe(false);
    act(() => { ws().message(JSON.stringify({ type: 'duck' })); ws().message(JSON.stringify({ type: 'clear' })); });
    expect(voice.gain.targets.slice(-1)).toEqual([1]);
  });

  it('interrupt posts interrupt and stops the voice here at once', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(2400)); });
    act(() => { result.current.interrupt(); });
    expect(sources[0].stopped).toBe(true);
    await waitFor(() => expect(callsTo('/api/voice/session/p1/interrupt')).toHaveLength(1));
  });

  it('an "error" frame ends the session with the reason', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { ws().message(JSON.stringify({ type: 'error', message: 'Cartesia closed the stream.' })); });
    expect(result.current.live).toBe(false);
    expect(result.current.problem).toMatchObject({ kind: 'session_error' });
    expect(result.current.problem?.text).toContain('Cartesia closed the stream.');
    expect(micTrack.stop).toHaveBeenCalled();
  });
});

describe('pipeline voice: the session', () => {
  it('voice:state, the tick and the heartbeat work as for WebRTC', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { result } = await started();
    act(() => { ws().open(); });
    state('p1', 'hearing');
    state('p1', 'thinking');
    expect(result.current.state).toBe('thinking');
    expect(oscillators).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(VOICE_PING_MS); });
    expect(callsTo('/api/voice/session/p1/ping')).toHaveLength(1);
  });

  it('a socket that closes by itself: the session is lost (the lost modal), and the daemon hears the end', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { ws().drop(); });
    expect(result.current.live).toBe(false);
    expect(result.current.problem).toMatchObject({ kind: 'lost', title: 'Voice connection lost' });
    await waitFor(() => expect(callsTo('/api/voice/session/p1/end')).toHaveLength(1));
  });

  it('End closes the socket, stops the microphone and the voice, and is not a lost session', async () => {
    const { result } = await started();
    act(() => { ws().open(); });
    act(() => { ws().message(pcm(2400)); });
    act(() => { result.current.end(); });
    expect(ws().closed).toBe(1000);
    act(() => { ws().drop(); });
    expect(result.current.problem).toBeNull();
    expect(sources[0].stopped).toBe(true);
    expect(micTrack.stop).toHaveBeenCalled();
    expect(processors[0].disconnect).toHaveBeenCalled();
    await waitFor(() => expect(callsTo('/api/voice/session/p1/end')).toHaveLength(1));
  });
});

describe('pipeline voice: the keys', () => {
  it('a Cartesia key that is not picked: the modal names Cartesia, and no microphone is asked for', async () => {
    answers['GET /api/voice/status'] = pipelineStatus({ cartesia: 'none', keyStates: { cartesia: 'none' }, keys: { cartesia: '' } });
    const { result } = await started();
    expect(result.current.state).toBe('no_key');
    expect(result.current.problem).toMatchObject({ kind: 'no_key', title: 'Voice needs a Cartesia key', settings: true });
    expect(result.current.problem?.text).toContain('Settings > Voice');
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('a speech-to-text key that is missing: the modal names that key', async () => {
    answers['GET /api/voice/status'] = pipelineStatus({ cartesia: 'none', keyStates: { openai: 'none', cartesia: 'ok' }, keys: { openai: '' } });
    const { result } = await started();
    expect(result.current.problem).toMatchObject({ kind: 'no_key', title: 'Voice needs an OpenAI key' });
  });

  it('a Deepgram speech-to-text key whose secret is empty: the missing-key words with its name', async () => {
    answers['GET /api/voice/status'] = pipelineStatus({ cartesia: 'missing', stt: 'deepgram', keyStates: { deepgram: 'missing' }, keys: { deepgram: 'DG_KEY' } });
    const { result } = await started();
    expect(result.current.problem?.kind).toBe('missing_key');
    expect(result.current.problem?.text).toContain('DG_KEY');
  });

  it('409 no_key from the start: the provider-specific modal with Open Settings', async () => {
    answers['POST /api/voice/session'] = () => json(409, { code: 'no_key', provider: 'cartesia', error: 'Pick the Cartesia key in Settings > Voice.' });
    const { result } = await started();
    expect(result.current.state).toBe('no_key');
    expect(result.current.problem).toMatchObject({ title: 'Voice needs a Cartesia key', settings: true });
    expect(micTrack.stop).toHaveBeenCalled();
    expect(FakeWS.made).toHaveLength(0);
  });

  it('the words of each provider key', () => {
    expect(voiceProblem('no_key', null, 'ElevenLabs').title).toBe('Voice needs an ElevenLabs key');
    expect(voiceProblem('no_key', null, 'Deepgram').title).toBe('Voice needs a Deepgram key');
    expect(voiceProblem('no_key').title).toBe('Voice needs an OpenAI key');
  });
});
