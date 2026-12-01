import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, apiRequest } from '../../api/client';
import { apiPath } from '../../lib/basePath';
import { events } from '../../plugins/sdk';
import type { VoiceSessionAnswer, VoiceState, VoiceStatus } from '../../api/voice';

/**
 * Chat voice mode: one live voice session of this browser.
 *
 * The browser talks to the voice provider by WebRTC. The daemon does the SDP exchange
 * (POST /api/voice/session), so the browser never holds an API key or a token, and it sends no
 * HTTP request to the provider: every request here goes to the daemon. The session's state comes
 * from the daemon's `voice:state` events.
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
  'insecure', 'no_webrtc', 'mic_blocked', 'no_mic', 'mic_busy', 'mic_failed',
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

/** The words of one problem. `detail`: the picked secret's name (missing_key), or the daemon's reason. */
export function voiceProblem(kind: VoiceProblemKind, detail?: string | null): VoiceProblem {
  const d = typeof detail === 'string' ? detail.trim() : '';
  const settings = KEY_KINDS.has(kind);
  switch (kind) {
    case 'no_key': return { kind, settings, title: 'Voice needs an OpenAI key', text: 'No secret is picked for voice. Open Settings > Voice and pick the secret that holds your OpenAI API key. Then tap Talk again.' };
    case 'missing_key': return { kind, settings, title: 'The voice key is empty', text: `${d ? `The secret "${d}"` : 'The secret'} that Settings > Voice uses has no value, or Doppler is not connected. Give the secret a value in Settings > Secrets, or pick another secret in Settings > Voice.` };
    case 'key_refused': return { kind, settings, title: 'OpenAI refused the voice key', text: 'The provider did not accept the key in the picked secret. Put a valid OpenAI API key in the secret, or pick another secret in Settings > Voice.' };
    case 'insecure': return { kind, settings, title: 'Voice needs HTTPS', text: 'The browser allows the microphone only on a secure address. Open Dispatch at its HTTPS address, then tap Talk again.' };
    case 'no_webrtc': return { kind, settings, title: 'This browser cannot run voice', text: 'Voice needs WebRTC, and this browser does not have it. Use a current version of Safari, Chrome or Firefox.' };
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
  /** Call it in the user's tap: the microphone request and the audio need the tap. */
  start(project: string | null): Promise<void>;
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

const sessionPath = (id: string, action: 'ping' | 'interrupt' | 'end') => `/api/voice/session/${encodeURIComponent(id)}/${action}`;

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

type WakeLock = { release(): Promise<void> };
type EarlyEvent = { id: string; state: string; reason?: unknown; error?: unknown };

export function useVoiceSession(): VoiceSession {
  const [state, setState] = useState<VoicePhase>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [problem, setProblem] = useState<VoiceProblem | null>(null);
  const [muted, setMutedState] = useState(false);

  /** Goes up at each start and each teardown: an awaited step of an older start sees that it is stale. */
  const runRef = useRef(0);
  const liveRef = useRef(false);
  const idRef = useRef<string | null>(null);
  /** Events that arrive before the POST answers with the session id. */
  const earlyRef = useRef<EarlyEvent[]>([]);
  const idleSecondsRef = useRef(DEFAULT_IDLE_SECONDS);
  /** The state of the voice key in the daemon's last status answer. Null: not known (no answer yet, or an answer with no key state). */
  const keyStateRef = useRef<string | null>(null);
  /** The NAME of the picked secret in the last status (never its value), for the words of an empty key. */
  const secretNameRef = useRef('');
  const mutedRef = useRef(false);
  const streamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  /** One element for the hook's life: iOS lets an element play that a tap started. */
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const micAnalyserRef = useRef<AnalyserNode | null>(null);
  const voiceAnalyserRef = useRef<AnalyserNode | null>(null);
  const pingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lostRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Keep the screen on while the session lives, as dictation does (hooks/useDictation.ts): a locked
  // phone stops the microphone. The browser drops the lock when the page hides.
  const wakeRef = useRef<WakeLock | null>(null);
  const lockScreen = useCallback(async () => {
    try {
      const wl = (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<WakeLock> } }).wakeLock;
      if (wl && !wakeRef.current) wakeRef.current = await wl.request('screen');
      // The session ended while the request was open.
      if (!liveRef.current) { const w = wakeRef.current; wakeRef.current = null; void w?.release().catch(() => { /* already released */ }); }
    } catch { /* not supported, or refused (low power mode): voice still works */ }
  }, []);
  const unlockScreen = useCallback(() => {
    const w = wakeRef.current;
    wakeRef.current = null;
    void w?.release().catch(() => { /* already released */ });
  }, []);

  /** A POST with no answer to wait for. A failure is not shown: the daemon's own timers end the session. */
  const post = useCallback((id: string, action: 'interrupt' | 'end') => {
    void (async () => { try { await apiRequest<unknown>(sessionPath(id, action), { method: 'POST' }); } catch { /* see above */ } })();
  }, []);

  /** Read the daemon's status: the idle limit, and the state of the voice key. Null: no answer, or an answer with no key state. */
  const readStatus = useCallback(async (): Promise<string | null> => {
    try {
      const s = await apiRequest<VoiceStatus>('/api/voice/status');
      if (typeof s?.idleEndSeconds === 'number') idleSecondsRef.current = s.idleEndSeconds;
      if (typeof s?.settings?.secretName === 'string') secretNameRef.current = s.settings.secretName;
      if (typeof s?.keyState === 'string') { keyStateRef.current = s.keyState; return s.keyState; }
    } catch { /* what was known stays */ }
    return null;
  }, []);
  // Read it when Chat opens, so the first tap on Talk already knows if a key is there.
  useEffect(() => { void readStatus(); }, [readStatus]);

  /** Close everything this browser holds for the session. It sends nothing to the daemon. */
  const teardown = useCallback(() => {
    runRef.current += 1;
    liveRef.current = false;
    idRef.current = null;
    earlyRef.current = [];
    if (pingRef.current) { clearInterval(pingRef.current); pingRef.current = null; }
    if (lostRef.current) { clearTimeout(lostRef.current); lostRef.current = null; }
    unlockScreen();
    const pc = pcRef.current; pcRef.current = null;
    try { pc?.close(); } catch { /* already closed */ }
    try { streamRef.current?.getTracks().forEach((t) => t.stop()); } catch { /* already stopped */ }
    streamRef.current = null;
    if (audioRef.current) { try { audioRef.current.pause(); } catch { /* not playing */ } audioRef.current.srcObject = null; }
    try { void audioCtxRef.current?.close(); } catch { /* already closed */ }
    audioCtxRef.current = null; micAnalyserRef.current = null; voiceAnalyserRef.current = null;
  }, [unlockScreen]);

  /** The session is over: close it here and say why. A lost connection or an error opens the modal; a normal end is one line. */
  const finish = useCallback((reason: unknown, error?: unknown) => {
    teardown();
    setState('idle');
    if (reason === 'lost') { setMessage(null); setProblem(voiceProblem('lost')); return; }
    if (reason === 'error') { setMessage(null); setProblem(voiceProblem('session_error', typeof error === 'string' ? error : null)); return; }
    setMessage(voiceEndedLine(reason, error, idleSecondsRef.current));
  }, [teardown]);

  /** The words for a key state that is not `ok`. */
  const keyProblem = useCallback((keyState: string | null) => (
    keyState === 'missing' || (keyState !== 'none' && secretNameRef.current)
      ? voiceProblem('missing_key', secretNameRef.current) : voiceProblem('no_key')
  ), []);

  const applyState = useCallback((next: string, reason?: unknown, error?: unknown) => {
    if (next === 'ended') finish(reason, error);
    else if (LIVE.has(next)) setState(next as VoicePhase);
  }, [finish]);

  // The daemon's `voice:state` events, for this session only. The app feeds every server event to this bus.
  useEffect(() => events.on('voice:state', (e) => {
    const v = e as unknown as { id?: unknown; state?: unknown; reason?: unknown; error?: unknown };
    if (!liveRef.current || typeof v.id !== 'string' || typeof v.state !== 'string') return;
    if (!idRef.current) { earlyRef.current.push({ id: v.id, state: v.state, reason: v.reason, error: v.error }); return; }
    if (v.id === idRef.current) applyState(v.state, v.reason, v.error);
  }), [applyState]);

  /** A tap for the waveform. It never stops the session: voice works with no AudioContext. */
  const tap = useCallback((stream: MediaStream): AnalyserNode | null => {
    try {
      const ctx = audioCtxRef.current;
      if (!ctx) return null;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      return analyser;
    } catch { return null; }
  }, []);

  const start = useCallback(async (project: string | null) => {
    if (liveRef.current) return;
    setMessage(null); setProblem(null);
    // The microphone needs a secure context. On a plain http address of the LAN there is no
    // mediaDevices at all, so no retry can ever ask for the microphone.
    if (window.isSecureContext === false || !navigator.mediaDevices?.getUserMedia) {
      setState('error'); setProblem(voiceProblem('insecure'));
      return;
    }
    if (typeof RTCPeerConnection === 'undefined') {
      setState('error'); setProblem(voiceProblem('no_webrtc'));
      return;
    }
    const run = ++runRef.current;
    const stale = () => runRef.current !== run;
    // The last status said that there is no usable key: open the modal at once and do not ask for the
    // microphone. The status is read again first, because the owner can have picked a key since then.
    // When a key is there now, the start goes on. A last status of "ok" that is no longer true is the 409 below.
    const known = keyStateRef.current;
    const checkKey = known !== null && known !== 'ok';
    if (checkKey) { setState('no_key'); setProblem(keyProblem(known)); }
    else {
      liveRef.current = true;
      mutedRef.current = false; setMutedState(false);
      setState('connecting');
      void lockScreen();
      // The idle limit, for the line of a silent session. Not awaited: the microphone request stays in the tap.
      void readStatus();
    }
    // The element and the audio context are made in the tap, so iOS lets them play later.
    if (!audioRef.current) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.setAttribute('playsinline', '');
      el.style.display = 'none';
      document.body.appendChild(el);
      audioRef.current = el;
    }
    // A start that still checks the key can have made a context: this tap takes its place.
    try { void audioCtxRef.current?.close(); } catch { /* already closed */ }
    try {
      const Ctx = (globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
        ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      audioCtxRef.current = Ctx ? new Ctx() : null;
      // Safari can make it suspended: the tap lets it run.
      void audioCtxRef.current?.resume?.()?.catch(() => { /* the waveform stays flat */ });
    } catch { audioCtxRef.current = null; }

    if (checkKey) {
      const now = await readStatus();
      // Dismissed, or a newer tap took over: that one owns the audio context now.
      if (stale()) return;
      // Still no usable key: the modal stays, with the words of the state now. No answer at all: go on, and the session request says what is wrong.
      if (now !== null && now !== 'ok') { teardown(); setProblem(keyProblem(now)); return; }
      setProblem(null);
      liveRef.current = true;
      mutedRef.current = false; setMutedState(false);
      setState('connecting');
      void lockScreen();
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (err) {
      if (stale()) return;
      teardown();
      setState('error'); setProblem(micProblem(err));
      return;
    }
    // Ended while the browser asked for the microphone: teardown ran before this stream existed.
    if (stale()) { stream.getTracks().forEach((t) => t.stop()); return; }
    streamRef.current = stream;
    stream.getAudioTracks().forEach((t) => { t.enabled = !mutedRef.current; });
    micAnalyserRef.current = tap(stream);

    try {
      const pc = new RTCPeerConnection();
      pcRef.current = pc;
      pc.addEventListener('track', (e) => {
        const remote = e.streams[0] ?? new MediaStream([e.track]);
        const el = audioRef.current;
        if (el) { el.srcObject = remote; void el.play()?.catch(() => { /* autoplay starts it */ }); }
        voiceAnalyserRef.current = tap(remote);
      });
      // Failed, closed or disconnected for a few seconds: the session is lost. A short drop that comes back is not.
      pc.addEventListener('connectionstatechange', () => {
        if (pcRef.current !== pc) return;
        const s = pc.connectionState;
        if (s !== 'failed' && s !== 'closed' && s !== 'disconnected') {
          if (lostRef.current) { clearTimeout(lostRef.current); lostRef.current = null; }
          return;
        }
        if (lostRef.current) return;
        lostRef.current = setTimeout(() => {
          lostRef.current = null;
          if (pcRef.current !== pc) return;
          const id = idRef.current;
          finish('lost');
          if (id) post(id, 'end');
        }, VOICE_LOST_MS);
      });
      for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
      // The provider expects this channel in the offer. Nothing is sent on it from here.
      pc.createDataChannel('oai-events');
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await iceGathered(pc, ICE_WAIT_MS);
      if (stale()) return;
      const answer = await apiRequest<VoiceSessionAnswer>('/api/voice/session', {
        method: 'POST', body: JSON.stringify({ sdp: pc.localDescription?.sdp ?? offer.sdp ?? '', project }),
      });
      // Ended while the daemon worked: the session it made has no browser now.
      if (stale()) { post(answer.id, 'end'); return; }
      idRef.current = answer.id;
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
      if (stale()) return;
      let missed = 0;
      pingRef.current = setInterval(() => {
        const id = idRef.current;
        if (!id) return;
        void (async () => {
          try {
            // The answer names the state: a `voice:state` event that was missed (the events socket was down) is made up here.
            const r = await apiRequest<{ state?: unknown } | undefined>(sessionPath(id, 'ping'), { method: 'POST' });
            if (idRef.current === id && typeof r?.state === 'string') applyState(r.state);
          }
          // The daemon does not know the session (it restarted, or it ended the session and the event was missed).
          // A daemon that does not answer at all can no longer end the call: after three missed pings the browser ends it.
          catch (err) {
            if (idRef.current !== id) return;
            if (err instanceof ApiError && err.status === 404) { finish('lost'); return; }
            missed += 1;
            if (missed >= VOICE_PING_MISSES) finish('lost');
            return;
          }
          missed = 0;
        })();
      }, VOICE_PING_MS);
      const early = earlyRef.current.filter((e) => e.id === answer.id);
      earlyRef.current = [];
      for (const e of early) { if (idRef.current !== answer.id) break; applyState(e.state, e.reason, e.error); }
    } catch (err) {
      if (stale()) return;
      const id = idRef.current;
      teardown();
      if (id) post(id, 'end');
      // 409: no usable voice key. The next tap reads the status before it asks for the microphone.
      if (err instanceof ApiError && err.status === 409) {
        keyStateRef.current = secretNameRef.current ? 'missing' : 'none';
        setState('no_key'); setProblem(keyProblem(keyStateRef.current));
        return;
      }
      const p = startProblem(err);
      setState(p.settings ? 'no_key' : 'error'); setProblem(p);
    }
  }, [applyState, finish, keyProblem, lockScreen, post, readStatus, tap, teardown]);

  const end = useCallback(() => {
    const id = idRef.current;
    teardown();
    if (id) post(id, 'end');
    setState('idle'); setMessage(null); setProblem(null);
  }, [post, teardown]);

  const interrupt = useCallback(() => {
    const id = idRef.current;
    if (!id) return;
    post(id, 'interrupt');
    // Silence at once. One voice API stops the speech by a command, the other only by an instruction that
    // takes a moment: the sound that still comes in that moment is not played.
    const el = audioRef.current;
    if (el) {
      el.muted = true;
      setTimeout(() => { if (audioRef.current === el) el.muted = false; }, VOICE_INTERRUPT_MUTE_MS);
    }
  }, [post]);

  const setMuted = useCallback((next: boolean) => {
    mutedRef.current = next;
    streamRef.current?.getAudioTracks().forEach((t) => { t.enabled = !next; });
    setMutedState(next);
  }, []);

  const dismiss = useCallback(() => {
    // A start that still checks the key holds no session: it stops here and closes its audio context.
    if (!liveRef.current) teardown();
    setMessage(null); setProblem(null);
    setState((s) => (s === 'no_key' || s === 'error' ? 'idle' : s));
  }, [teardown]);

  const getAnalyser = useCallback((source: 'mic' | 'voice') => (source === 'mic' ? micAnalyserRef.current : voiceAnalyserRef.current), []);

  // Unmount (the user left Chat): end the session and remove the audio element.
  useEffect(() => () => {
    const id = idRef.current;
    teardown();
    if (id) post(id, 'end');
    audioRef.current?.remove();
    audioRef.current = null;
  }, [post, teardown]);

  // The page goes away (a reload, a closed tab): a beacon still reaches the daemon then.
  useEffect(() => {
    const onPageHide = () => {
      if (!liveRef.current) return;
      const id = idRef.current;
      teardown();
      setState('idle');
      if (!id) return;
      try { if (navigator.sendBeacon?.(apiPath(sessionPath(id, 'end')))) return; } catch { /* fall through */ }
      post(id, 'end');
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [post, teardown]);

  // Back on screen: the browser dropped the wake lock when the page hid, so take it again.
  const live = LIVE.has(state);
  useEffect(() => {
    if (!live) return;
    const onVisibility = () => {
      if (document.hidden) return;
      wakeRef.current = null;
      void lockScreen();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [live, lockScreen]);

  return { state, live, message, problem, muted, start, end, interrupt, setMuted, dismiss, getAnalyser };
}
