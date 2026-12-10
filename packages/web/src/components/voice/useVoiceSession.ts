import { ApiError, apiRequest } from '../../api/client';
import { apiPath, wsUrl } from '../../lib/basePath';
import { events } from '../../plugins/sdk';
import { useUI } from '../../stores/ui';
import { useNavigation } from '../../stores/navigation';
import type { VoiceKeyId, VoiceKeyState, VoicePipelineAnswer, VoiceProviderInfo, VoiceRetargetAnswer, VoiceSessionAnswer, VoiceState, VoiceStatus, VoiceStt, VoiceTargetInfo, VoiceTargetRef } from '../../api/voice';
import { useVoice, voiceAudio, voiceContext, voiceKey, VOICE_MIC, type VoiceHandoff, type VoiceView } from './store';
import { playTick } from './tick';
import { openPipeline, type Pipeline } from './pipeline';

/**
 * Voice: the one live voice session of this page (4.17 Chat Talk, 4.18 every thread).
 *
 * Two transports (4.18 voice providers). WebRTC (OpenAI Realtime, GPT-Live): the browser talks to
 * the provider, and the daemon does the SDP exchange (POST /api/voice/session). Pipeline (Cartesia,
 * ElevenLabs, Deepgram): the audio goes through the daemon over the session's audio socket
 * (pipeline.ts). Either way the browser never holds an API key or a token, and it sends no HTTP
 * request to the provider: every request here goes to the daemon. The daemon's status says which
 * provider is picked and its kind. The session's state comes
 * from the daemon's `voice:state` events, its target from `voice:target`.
 *
 * The session lives above the views: it is a module, and its state is the store in store.ts. A view
 * that leaves the screen does not end it. This module is in the "voice" chunk (voiceChunk.ts).
 */

/** `idle`: no session. `no_key`: no usable voice key (no secret is picked, or the picked secret has no value). `error`: voice did not start. The rest: a live session. */
export type VoicePhase = 'idle' | Exclude<VoiceState, 'ended'> | 'no_key' | 'error';

/**
 * Why voice cannot work, for the voice modal (components/voice/VoiceBar.tsx, VoiceProblemModal).
 * The key kinds come from the daemon's status: the browser gets the NAME of the picked secret and a
 * state word, never the key.
 */
export const VOICE_PROBLEM_KINDS = [
  'no_key', 'missing_key', 'key_refused',
  'insecure', 'no_webrtc', 'no_audio', 'mic_blocked', 'no_mic', 'mic_busy', 'mic_failed',
  'unavailable', 'start_failed', 'lost', 'session_error',
] as const;
export type VoiceProblemKind = typeof VOICE_PROBLEM_KINDS[number];

export interface VoiceProblem {
  kind: VoiceProblemKind;
  /** The modal's title: what is wrong. */
  title: string;
  /** What to do about it. */
  text: string;
  /** True: Settings > Voice can fix it, so the modal has an Open Settings button. */
  settings: boolean;
}

const KEY_KINDS: ReadonlySet<VoiceProblemKind> = new Set(['no_key', 'missing_key', 'key_refused']);

/** The name of each key, for the words of a key problem. */
export const VOICE_KEY_LABELS: Record<VoiceKeyId, string> = { openai: 'OpenAI', cartesia: 'Cartesia', elevenlabs: 'ElevenLabs', deepgram: 'Deepgram' };
const article = (word: string) => (/^[AEIOU]/i.test(word) ? 'an' : 'a');

/**
 * The words of one problem. `detail`: the picked secret's name (missing_key), or the daemon's reason.
 * `key`: the name of the key that is missing (no_key); OpenAI when none is given.
 */
export function voiceProblem(kind: VoiceProblemKind, detail?: string | null, key = 'OpenAI'): VoiceProblem {
  const d = typeof detail === 'string' ? detail.trim() : '';
  const settings = KEY_KINDS.has(kind);
  switch (kind) {
    case 'no_key': return { kind, settings, title: `Voice needs ${article(key)} ${key} key`, text: `No secret is picked for the ${key} key. Open Settings > Voice and pick the secret that holds your ${key} API key. Then tap Talk again.` };
    case 'missing_key': return { kind, settings, title: 'The voice key is empty', text: `${d ? `The secret "${d}"` : 'The secret'} that Settings > Voice uses has no value, or Doppler is not connected. Give the secret a value in Settings > Secrets, or pick another secret in Settings > Voice.` };
    case 'key_refused': return { kind, settings, title: 'OpenAI refused the voice key', text: 'The provider did not accept the key in the picked secret. Put a valid OpenAI API key in the secret, or pick another secret in Settings > Voice.' };
    case 'insecure': return { kind, settings, title: 'Voice needs HTTPS', text: 'The browser allows the microphone only on a secure address. Open Dispatch at its HTTPS address, then tap Talk again.' };
    case 'no_webrtc': return { kind, settings, title: 'This browser cannot run voice', text: 'Voice needs WebRTC, and this browser does not have it. Use a current version of Safari, Chrome or Firefox.' };
    case 'no_audio': return { kind, settings, title: 'This browser cannot run voice', text: 'This voice provider needs Web Audio and WebSocket, and this browser does not have them. Use a current version of Safari, Chrome or Firefox.' };
    case 'mic_blocked': return { kind, settings, title: 'Microphone access is blocked', text: 'Allow the microphone for Dispatch in the browser settings, then tap Talk again.' };
    case 'no_mic': return { kind, settings, title: 'No microphone found', text: 'This device has no microphone that the browser can use. Connect a microphone, then tap Talk again.' };
    case 'mic_busy': return { kind, settings, title: 'The microphone is in use', text: 'Another app uses the microphone. Close that app, then tap Talk again.' };
    case 'mic_failed': return { kind, settings, title: 'Could not start the microphone', text: 'Tap Talk again. If it fails again, reload the page.' };
    case 'unavailable': return { kind, settings, title: 'Voice is not available', text: `${d ? `${d} ` : ''}Try again in a moment.` };
    case 'start_failed': return { kind, settings, title: 'Voice did not start', text: d ? `${d} Tap Talk to try again.` : 'Dispatch did not answer. Tap Talk to try again.' };
    case 'lost': return { kind, settings, title: 'Voice connection lost', text: 'The connection to the voice service dropped, so the session ended. Tap Talk to start again.' };
    case 'session_error': return { kind, settings, title: 'Voice stopped because of an error', text: `${d ? `${d} ` : ''}Tap Talk to start again.` };
  }
}

export interface VoiceSession {
  state: VoicePhase;
  /** True from the tap until the session ends: the voice bar takes the composer's place. */
  live: boolean;
  /** One line to show: why the session ended by itself (state `idle`: silence, the time limit, a newer session). */
  message: string | null;
  /** Why voice cannot work, or why it stopped with an error: the voice modal shows it. Null: nothing is wrong. */
  problem: VoiceProblem | null;
  muted: boolean;
  /** Call it in the user's tap: the microphone request and the audio need the tap (store.ts `talk` does that). */
  start(target: VoiceTargetRef, handoff?: VoiceHandoff): Promise<void>;
  end(): void;
  /** Stop the voice in the middle of a sentence. */
  interrupt(): void;
  setMuted(muted: boolean): void;
  /** Clear the message and the problem, and leave the `no_key` and `error` states. It also stops a start that still checks the key. */
  dismiss(): void;
  /** For the waveform: the user's microphone, or the voice that answers. Null when there is none. */
  getAnalyser(source: 'mic' | 'voice'): AnalyserNode | null;
}

const LIVE: ReadonlySet<string> = new Set(['connecting', 'listening', 'hearing', 'thinking', 'speaking', 'confirming']);
export const isVoiceLive = (state: VoicePhase): boolean => LIVE.has(state);

/** The daemon ends a session that sends no ping for 90 seconds. */
export const VOICE_PING_MS = 15_000;
/** The offer waits this long for the ICE candidates, then goes with what it has. */
const ICE_WAIT_MS = 2_000;
/** This many pings in a row with no answer of the daemon end the session in the browser. */
export const VOICE_PING_MISSES = 3;
/** After a tap, the voice is not played for this long. */
export const VOICE_INTERRUPT_MUTE_MS = 1500;
/** A connection that stays down this long is lost. */
export const VOICE_LOST_MS = 5_000;
/** Used for the line of a silent session until the daemon's status says the real limit. */
const DEFAULT_IDLE_SECONDS = 180;
/** A `voice:target` for a target that this browser asked for this recently is the echo of that ask, not a switch by voice. */
const ECHO_MS = 5_000;

const sessionPath = (id: string, action: 'ping' | 'interrupt' | 'end' | 'target') => `/api/voice/session/${encodeURIComponent(id)}/${action}`;

/** The line for a session that ended. Null: the user ended it, so there is nothing to say. */
export function voiceEndedLine(reason: unknown, error: unknown, idleSeconds: number): string | null {
  if (reason === 'idle') {
    const minutes = Math.max(1, Math.round(idleSeconds / 60));
    return `Voice ended after ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} of silence.`;
  }
  if (reason === 'lost') return 'Voice ended. The connection was lost.';
  if (reason === 'max') return 'Voice ended. The session reached its time limit.';
  if (reason === 'replaced') return 'Voice ended. A newer voice session took its place.';
  if (reason === 'error') return typeof error === 'string' && error.trim() ? `Voice ended. ${error.trim()}` : 'Voice ended because of an error.';
  return null;
}

function micProblem(err: unknown): VoiceProblem {
  const name = (err as { name?: unknown } | null)?.name;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return voiceProblem('mic_blocked');
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return voiceProblem('no_mic');
  if (name === 'NotReadableError') return voiceProblem('mic_busy');
  return voiceProblem('mic_failed');
}

/** The daemon's reason, when the API client carried one (`... failed: 502 <dash> <reason>`, api/client.ts). */
function startProblem(err: unknown): VoiceProblem {
  if (err instanceof ApiError) {
    const reason = / failed: \d+ \S+ ([\s\S]+)$/.exec(err.message)?.[1]?.trim() ?? null;
    if (err.code === 'key_refused') return voiceProblem('key_refused');
    if (err.status === 503) return voiceProblem('unavailable', reason);
    return voiceProblem('start_failed', reason ?? 'Something went wrong.');
  }
  return voiceProblem('start_failed');
}

/** Resolves when the ICE candidates are gathered, or after `maxMs`. */
function iceGathered(pc: RTCPeerConnection, maxMs: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); resolve(); };
    const check = () => { if (pc.iceGatheringState === 'complete') done(); };
    const timer = setTimeout(done, maxMs);
    pc.addEventListener('icegatheringstatechange', check);
  });
}

const stopTracks = (s: MediaStream) => { try { s.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ } };
const isTargetInfo = (t: unknown): t is VoiceTargetInfo => {
  const v = t as Partial<VoiceTargetInfo> | null;
  return !!v && (v.kind === 'chat' || v.kind === 'thread') && typeof v.id === 'string' && typeof v.label === 'string';
};

type WakeLock = { release(): Promise<void> };
type EarlyEvent = { id: string; state: string; reason?: unknown; error?: unknown };

// ---- The session: one per page. -------------------------------------------------------------

/** Goes up at each start and each teardown: an awaited step of an older start sees that it is stale. */
let run = 0;
let live = false;
let sessionId: string | null = null;
/** Events that arrive before the POST answers with the session id. */
let early: EarlyEvent[] = [];
let idleSeconds = DEFAULT_IDLE_SECONDS;
/** The state of the voice key in the daemon's last status answer. Null: not known (no answer yet, or an answer with no key state). */
let keyState: string | null = null;
/** The NAME of the picked secret in the last status (never its value), for the words of an empty key. */
let secretName = '';
/** The picked provider and what the daemon says of the providers and the keys (4.18). Empty: an older daemon, or no answer yet. */
let providerId = '';
let providers: VoiceProviderInfo[] = [];
let keyStates: Partial<Record<VoiceKeyId, VoiceKeyState>> = {};
let keyNames: Partial<Record<VoiceKeyId, string>> = {};
let stt: VoiceStt = 'openai';
/** The last status request: a start waits for it to know the transport. */
let statusRead: Promise<string | null> | null = null;
/** The audio of a pipeline session. */
let pipe: Pipeline | null = null;
let muted = false;
let stream: MediaStream | null = null;
let pc: RTCPeerConnection | null = null;
let audioCtx: AudioContext | null = null;
let micAnalyser: AnalyserNode | null = null;
let voiceAnalyser: AnalyserNode | null = null;
let pingTimer: ReturnType<typeof setInterval> | null = null;
let lostTimer: ReturnType<typeof setTimeout> | null = null;
let wake: WakeLock | null = null;
/** The target this browser asked for last. */
let want: VoiceTargetRef | null = null;
/** The targets this browser asked for, and when: their `voice:target` is an echo. */
let asked: { key: string; at: number }[] = [];

const set = (p: Partial<VoiceView>) => useVoice.setState(p);
const setPhase = (state: VoicePhase) => set({ state, live: LIVE.has(state) });

// Keep the screen on while the session lives, as dictation does (hooks/useDictation.ts): a locked
// phone stops the microphone. The browser drops the lock when the page hides.
async function lockScreen() {
  try {
    const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<WakeLock> } }).wakeLock;
    if (wl && !wake) wake = await wl.request('screen');
    // The session ended while the request was open.
    if (!live) { const w = wake; wake = null; void w?.release().catch(() => { /* already released */ }); }
  } catch { /* not supported, or refused (low power mode): voice still works */ }
}
function unlockScreen() {
  const w = wake;
  wake = null;
  void w?.release().catch(() => { /* already released */ });
}

/** A POST with no answer to wait for. A failure is not shown: the daemon's own timers end the session. */
function post(id: string, action: 'interrupt' | 'end') {
  void (async () => { try { await apiRequest<unknown>(sessionPath(id, action), { method: 'POST' }); } catch { /* see above */ } })();
}

/** The picked provider, as the last status named it. Undefined: not known. */
const picked = (): VoiceProviderInfo | undefined => providers.find((p) => p.id === providerId);
/** True: the picked provider's audio goes through the daemon (a WebSocket), not WebRTC. */
const isPipeline = () => picked()?.kind === 'pipeline';

/**
 * Read the daemon's status: the idle limit, the picked provider, and the state of its key. Null: no
 * answer, or an answer with no key state. The state is the picked provider's (4.18); an older daemon
 * gives the one key state of OpenAI.
 */
function readStatus(): Promise<string | null> {
  const read = (async () => {
    try {
      const s = await apiRequest<VoiceStatus>('/api/voice/status');
      if (typeof s?.idleEndSeconds === 'number') idleSeconds = s.idleEndSeconds;
      const st = s?.settings;
      if (typeof st?.secretName === 'string') secretName = st.secretName;
      if (typeof st?.provider === 'string') providerId = st.provider;
      if (Array.isArray(s?.providers)) providers = s.providers;
      if (s?.keyStates && typeof s.keyStates === 'object') keyStates = s.keyStates;
      if (st?.keys && typeof st.keys === 'object') keyNames = st.keys;
      if (st?.stt === 'openai' || st?.stt === 'deepgram') stt = st.stt;
      const k = picked()?.keyState ?? s?.keyState;
      if (typeof k === 'string') { keyState = k; return k; }
    } catch { /* what was known stays */ }
    return null;
  })();
  statusRead = read;
  return read;
}

/** Close everything this browser holds for the session. It sends nothing to the daemon. */
function teardown() {
  run += 1;
  live = false;
  sessionId = null;
  early = [];
  want = null;
  asked = [];
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
  if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
  unlockScreen();
  const pl = pipe; pipe = null;
  pl?.close();
  const p = pc; pc = null;
  try { p?.close(); } catch { /* already closed */ }
  if (stream) stopTracks(stream);
  stream = null;
  const el = document.querySelector<HTMLAudioElement>('audio[data-voice]') ?? null;
  if (el) { try { el.pause(); } catch { /* not playing */ } el.srcObject = null; }
  try { void audioCtx?.close(); } catch { /* already closed */ }
  audioCtx = null; micAnalyser = null; voiceAnalyser = null;
}

/** The session is over: close it here and say why. A lost connection or an error opens the modal; a normal end is one line. */
function finish(reason: unknown, error?: unknown) {
  teardown();
  setPhase('idle');
  set({ target: null });
  if (reason === 'lost') { set({ message: null, problem: voiceProblem('lost') }); return; }
  if (reason === 'error') { set({ message: null, problem: voiceProblem('session_error', typeof error === 'string' ? error : null) }); return; }
  set({ message: voiceEndedLine(reason, error, idleSeconds) });
}

/**
 * The key that stops the picked provider: its own key, or for a pipeline provider whose own key
 * resolves, the speech-to-text key. OpenAI for an older daemon.
 */
function blockingKey(): VoiceKeyId {
  const p = picked();
  const own = p?.needsKey ?? 'openai';
  return p?.kind === 'pipeline' && keyStates[own] === 'ok' ? stt : own;
}
const keyName = (k: VoiceKeyId) => (k === 'openai' ? keyNames.openai ?? secretName : keyNames[k] ?? '');

/** The words for a key state that is not `ok`. */
function keyProblem(k: string | null): VoiceProblem {
  const key = blockingKey();
  const name = keyName(key);
  return k === 'missing' || (k !== 'none' && name) ? voiceProblem('missing_key', name) : voiceProblem('no_key', null, VOICE_KEY_LABELS[key]);
}

function applyState(next: string, reason?: unknown, error?: unknown) {
  if (next === 'ended') { finish(reason, error); return; }
  if (!LIVE.has(next)) return;
  // The owner was heard: a soft local tick at once, before the voice answers.
  if (next === 'thinking' && useVoice.getState().state === 'hearing') playTick(audioCtx);
  setPhase(next as VoicePhase);
}

/** The daemon's target. A change that this browser did not ask for is a switch by voice: the bar and the screen follow it. */
function confirmTarget(t: VoiceTargetInfo, byEvent: boolean) {
  set({ target: t });
  if (!byEvent) return;
  const key = voiceKey(t);
  const now = Date.now();
  asked = asked.filter((a) => now - a.at < ECHO_MS);
  if (key === useVoice.getState().owner || asked.some((a) => a.key === key)) return;
  want = t.kind === 'thread' ? { kind: 'thread', id: t.id } : { kind: 'chat', project: null };
  set({ owner: key });
  if (t.kind === 'thread') useUI.getState().requestOpenTab(t.id);
  else useNavigation.getState().navigate({ view: 'chat' });
}

let listening = false;
/** The page-wide listeners, once: the daemon's events, the page going away, the page coming back. */
function listen() {
  if (listening) return;
  listening = true;
  // The daemon's `voice:state` events, for this session only. The app feeds every server event to this bus.
  events.on('voice:state', (e) => {
    const v = e as unknown as { id?: unknown; state?: unknown; reason?: unknown; error?: unknown };
    if (!live || typeof v.id !== 'string' || typeof v.state !== 'string') return;
    if (!sessionId) { early.push({ id: v.id, state: v.state, reason: v.reason, error: v.error }); return; }
    if (v.id === sessionId) applyState(v.state, v.reason, v.error);
  });
  events.on('voice:target', (e) => {
    const v = e as unknown as { id?: unknown; target?: unknown };
    if (live && sessionId && v.id === sessionId && isTargetInfo(v.target)) confirmTarget(v.target, true);
  });
  // The page goes away (a reload, a closed tab): a beacon still reaches the daemon then.
  window.addEventListener('pagehide', () => {
    if (!live) return;
    const id = sessionId;
    teardown();
    setPhase('idle');
    if (!id) return;
    try { if (navigator.sendBeacon?.(apiPath(sessionPath(id, 'end')))) return; } catch { /* fall through */ }
    post(id, 'end');
  });
  // Back on screen: the browser dropped the wake lock when the page hid, so take it again.
  document.addEventListener('visibilitychange', () => {
    if (!live || document.hidden) return;
    wake = null;
    void lockScreen();
  });
}

/** A tap for the waveform. It never stops the session: voice works with no AudioContext. */
function analyse(s: MediaStream): AnalyserNode | null {
  try {
    const ctx = audioCtx;
    if (!ctx) return null;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    ctx.createMediaStreamSource(s).connect(analyser);
    return analyser;
  } catch { return null; }
}

/** Ask the daemon to move the session to `target`. */
async function postTarget(id: string, target: VoiceTargetRef): Promise<void> {
  const key = voiceKey(target);
  asked.push({ key, at: Date.now() });
  try {
    const r = await apiRequest<VoiceRetargetAnswer>(sessionPath(id, 'target'), { method: 'POST', body: JSON.stringify({ target }) });
    if (sessionId === id && isTargetInfo(r?.target)) confirmTarget(r.target, false);
  } catch {
    // 404: the session is gone; its end comes by the state event or the ping. 400: the daemon does
    // not take this target. The bar goes back to the target that the session has.
    if (sessionId !== id || !want || voiceKey(want) !== key) return;
    const cur = useVoice.getState().target;
    if (cur) { want = null; set({ owner: voiceKey(cur) }); }
  }
}

async function start(target: VoiceTargetRef, handoff?: VoiceHandoff): Promise<void> {
  /** What the tap made before this module was loaded, given back when the start stops. */
  const giveBack = () => {
    try { void handoff?.ctx?.close(); } catch { /* closed */ }
    void handoff?.mic?.then(stopTracks, () => {});
  };
  if (live) { giveBack(); return; }
  listen();
  want = target;
  asked = [{ key: voiceKey(target), at: Date.now() }];
  set({ owner: voiceKey(target), target: null, message: null, problem: null });
  // The microphone needs a secure context. On a plain http address of the LAN there is no
  // mediaDevices at all, so no retry can ever ask for the microphone.
  if (window.isSecureContext === false || !navigator.mediaDevices?.getUserMedia) {
    giveBack();
    setPhase('error'); set({ problem: voiceProblem('insecure') });
    return;
  }
  // The status names the transport. A WebRTC provider in a browser with no WebRTC cannot start.
  if (typeof RTCPeerConnection === 'undefined' && !isPipeline()) {
    if (!providers.length) await readStatus();
    if (!isPipeline()) {
      giveBack();
      setPhase('error'); set({ problem: voiceProblem('no_webrtc') });
      return;
    }
  }
  const myRun = ++run;
  const stale = () => run !== myRun;
  const begin = (readAgain: boolean) => {
    live = true;
    muted = false; set({ muted: false });
    setPhase('connecting');
    void lockScreen();
    // The idle limit, for the line of a silent session. Not awaited: the microphone request stays in the tap.
    if (readAgain) void readStatus();
  };
  // The last status said that there is no usable key: open the modal at once and do not ask for the
  // microphone. The status is read again first, because the owner can have picked a key since then.
  // When a key is there now, the start goes on. A last status of "ok" that is no longer true is the 409 below.
  const known = keyState;
  const checkKey = known !== null && known !== 'ok';
  if (checkKey) { setPhase('no_key'); set({ problem: keyProblem(known) }); }
  else begin(true);
  // The element and the audio context are made in the tap, so iOS lets them play later.
  const audio = voiceAudio();
  // A start that still checks the key can have made a context: this tap takes its place.
  try { void audioCtx?.close(); } catch { /* already closed */ }
  audioCtx = handoff ? handoff.ctx : voiceContext();
  const micAsked = handoff?.mic ?? null;

  if (checkKey) {
    const now = await readStatus();
    // Dismissed, or a newer tap took over: that one owns the audio context now.
    if (stale()) { void micAsked?.then(stopTracks, () => {}); return; }
    // Still no usable key: the modal stays, with the words of the state now. No answer at all: go on, and the session request says what is wrong.
    if (now !== null && now !== 'ok') { teardown(); void micAsked?.then(stopTracks, () => {}); set({ problem: keyProblem(now) }); return; }
    set({ problem: null });
    begin(false);
  }

  let s: MediaStream;
  try {
    s = await (micAsked ?? navigator.mediaDevices.getUserMedia(VOICE_MIC));
  } catch (err) {
    if (stale()) return;
    teardown();
    setPhase('error'); set({ problem: micProblem(err) });
    return;
  }
  // Ended while the browser asked for the microphone: teardown ran before this stream existed.
  if (stale()) { stopTracks(s); return; }
  stream = s;
  s.getAudioTracks().forEach((t) => { t.enabled = !muted; });
  micAnalyser = analyse(s);
  // A first tap before any status: the status that the tap asked for names the transport.
  if (!providers.length && statusRead) { await statusRead; if (stale()) return; }
  const viaDaemon = isPipeline();
  if (viaDaemon ? !audioCtx || typeof WebSocket === 'undefined' : typeof RTCPeerConnection === 'undefined') {
    teardown();
    setPhase('error'); set({ problem: voiceProblem(viaDaemon ? 'no_audio' : 'no_webrtc') });
    return;
  }

  try {
    const answer = viaDaemon ? await connectPipeline(s, target, stale) : await connectWebrtc(s, audio, target, stale);
    if (!answer) return;
    keepAlive(answer.id);
    const mine = early.filter((e) => e.id === answer.id);
    early = [];
    for (const e of mine) { if (sessionId !== answer.id) break; applyState(e.state, e.reason, e.error); }
    // The owner moved to another view while the session started: the daemon hears of it now.
    if (sessionId === answer.id && want && voiceKey(want) !== voiceKey(answer.target ?? target)) void postTarget(answer.id, want);
  } catch (err) {
    if (stale()) return;
    const id = sessionId;
    teardown();
    if (id) post(id, 'end');
    // 409: no usable key for the picked provider. The next tap reads the status before it asks for the microphone.
    if (err instanceof ApiError && err.status === 409) {
      const own = picked()?.needsKey ?? 'openai';
      keyState = keyName(own) ? 'missing' : 'none';
      setPhase('no_key'); set({ problem: voiceProblem('no_key', null, VOICE_KEY_LABELS[own]) });
      return;
    }
    const p = startProblem(err);
    setPhase(p.settings ? 'no_key' : 'error'); set({ problem: p });
  }
}

type Started = { id: string; target?: VoiceTargetInfo } | null;

/** WebRTC (OpenAI Realtime, GPT-Live): the offer goes to the daemon, which gets the provider's answer. Null: the start went stale. */
async function connectWebrtc(s: MediaStream, audio: HTMLAudioElement, target: VoiceTargetRef, stale: () => boolean): Promise<Started> {
  const peer = new RTCPeerConnection();
  pc = peer;
  peer.addEventListener('track', (e) => {
    const remote = e.streams[0] ?? new MediaStream([e.track]);
    audio.srcObject = remote;
    void audio.play()?.catch(() => { /* autoplay starts it */ });
    voiceAnalyser = analyse(remote);
  });
  // Failed, closed or disconnected for a few seconds: the session is lost. A short drop that comes back is not.
  peer.addEventListener('connectionstatechange', () => {
    if (pc !== peer) return;
    const c = peer.connectionState;
    if (c !== 'failed' && c !== 'closed' && c !== 'disconnected') {
      if (lostTimer) { clearTimeout(lostTimer); lostTimer = null; }
      return;
    }
    if (lostTimer) return;
    lostTimer = setTimeout(() => {
      lostTimer = null;
      if (pc !== peer) return;
      const id = sessionId;
      finish('lost');
      if (id) post(id, 'end');
    }, VOICE_LOST_MS);
  });
  for (const track of s.getAudioTracks()) peer.addTrack(track, s);
  // The provider expects this channel in the offer. Nothing is sent on it from here.
  peer.createDataChannel('oai-events');
  const offer = await peer.createOffer();
  await peer.setLocalDescription(offer);
  await iceGathered(peer, ICE_WAIT_MS);
  if (stale()) return null;
  const answer = await apiRequest<VoiceSessionAnswer>('/api/voice/session', {
    method: 'POST', body: JSON.stringify({ sdp: peer.localDescription?.sdp ?? offer.sdp ?? '', target }),
  });
  // Ended while the daemon worked: the session it made has no browser now.
  if (stale()) { post(answer.id, 'end'); return null; }
  sessionId = answer.id;
  if (isTargetInfo(answer.target)) confirmTarget(answer.target, false);
  await peer.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
  return stale() ? null : answer;
}

/** Pipeline (Cartesia, ElevenLabs, Deepgram): the daemon makes the session, then the audio goes over its socket. Null: the start went stale. */
async function connectPipeline(s: MediaStream, target: VoiceTargetRef, stale: () => boolean): Promise<Started> {
  const answer = await apiRequest<VoicePipelineAnswer>('/api/voice/session', { method: 'POST', body: JSON.stringify({ target, transport: 'ws' }) });
  if (stale() || !audioCtx) { post(answer.id, 'end'); return null; }
  const id = answer.id;
  sessionId = id;
  if (isTargetInfo(answer.target)) confirmTarget(answer.target, false);
  // The socket closed by itself, or the daemon sent an error: the session is over.
  const over = (reason: 'lost' | 'error', error?: string | null) => { if (sessionId !== id) return; finish(reason, error); post(id, 'end'); };
  pipe = openPipeline({
    url: wsUrl(`/api/voice/session/${encodeURIComponent(id)}/audio`),
    ctx: audioCtx, stream: s, rate: answer.audio?.sampleRate, muted: () => muted,
    onLost: () => over('lost'), onError: (m) => over('error', m),
  });
  voiceAnalyser = pipe.analyser;
  return answer;
}

/** The heartbeat of a live session, for both transports. */
function keepAlive(sessionFor: string) {
  let missed = 0;
  pingTimer = setInterval(() => {
    const id = sessionId;
    if (!id || id !== sessionFor) return;
    void (async () => {
      try {
        // The answer names the state: a `voice:state` event that was missed (the events socket was down) is made up here.
        const r = await apiRequest<{ state?: unknown } | undefined>(sessionPath(id, 'ping'), { method: 'POST' });
        if (sessionId === id && typeof r?.state === 'string') applyState(r.state);
      }
      // The daemon does not know the session (it restarted, or it ended the session and the event was missed).
      // A daemon that does not answer at all can no longer end the call: after three missed pings the browser ends it.
      catch (err) {
        if (sessionId !== id) return;
        if (err instanceof ApiError && err.status === 404) { finish('lost'); return; }
        missed += 1;
        if (missed >= VOICE_PING_MISSES) finish('lost');
        return;
      }
      missed = 0;
    })();
  }, VOICE_PING_MS);
}

/** Move the live session to `target`: the bar moves at once, the daemon is told (no new call). */
async function retarget(target: VoiceTargetRef): Promise<void> {
  want = target;
  set({ owner: voiceKey(target) });
  const id = sessionId;
  // Still starting: the start sends it after the daemon's answer.
  if (!id || !live) return;
  await postTarget(id, target);
}

function end() {
  const id = sessionId;
  teardown();
  if (id) post(id, 'end');
  setPhase('idle'); set({ message: null, problem: null, target: null });
}

function interrupt() {
  const id = sessionId;
  if (!id) return;
  post(id, 'interrupt');
  // A pipeline session: its voice is scheduled here, so it stops here at once.
  if (pipe) { pipe.silence(VOICE_INTERRUPT_MUTE_MS); return; }
  // Silence at once. One voice API stops the speech by a command, the other only by an instruction that
  // takes a moment: the sound that still comes in that moment is not played.
  const el = voiceAudio();
  el.muted = true;
  setTimeout(() => { el.muted = false; }, VOICE_INTERRUPT_MUTE_MS);
}

function setMuted(next: boolean) {
  muted = next;
  stream?.getAudioTracks().forEach((t) => { t.enabled = !next; });
  set({ muted: next });
}

function dismiss() {
  // A start that still checks the key holds no session: it stops here and closes its audio context.
  if (!live) teardown();
  const s = useVoice.getState().state;
  set({ message: null, problem: null });
  if (s === 'no_key' || s === 'error') setPhase('idle');
}

const getAnalyser = (source: 'mic' | 'voice') => (source === 'mic' ? micAnalyser : voiceAnalyser);

/** Test hook: a new page. */
function resetForTest() {
  teardown();
  keyState = null; secretName = ''; idleSeconds = DEFAULT_IDLE_SECONDS; muted = false;
  providerId = ''; providers = []; keyStates = {}; keyNames = {}; stt = 'openai'; statusRead = null;
}

/** The session's controls. Call them through this object (tests spy on it). */
export const voiceEngine = { start, retarget, end, interrupt, setMuted, dismiss, getAnalyser, readStatus, resetForTest };

/** The session for a view: the store's state and the controls. */
export function useVoiceSession(): VoiceSession {
  const v = useVoice();
  return {
    ...v,
    start: (t, h) => voiceEngine.start(t, h),
    end: () => voiceEngine.end(),
    interrupt: () => voiceEngine.interrupt(),
    setMuted: (m) => voiceEngine.setMuted(m),
    dismiss: () => voiceEngine.dismiss(),
    getAnalyser: (s) => voiceEngine.getAnalyser(s),
  };
}
