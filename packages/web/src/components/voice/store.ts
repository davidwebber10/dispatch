import { useEffect } from 'react';
import { create } from 'zustand';
import type { VoiceTargetInfo, VoiceTargetRef } from '../../api/voice';
import type { VoicePhase, VoiceProblem } from './useVoiceSession';

/**
 * Voice (4.18): the one session of this page, above the views.
 *
 * This module is in the first paint, so it stays small: the state that the views read, the Talk tap
 * and the loader. Everything else (WebRTC, the bar, the sends, the modal) is in the "voice" chunk
 * (voiceChunk.ts), which loads on demand. The views prefetch it when the browser is idle.
 *
 * The iOS rule: the microphone request, the <audio> element and the AudioContext must start in the
 * tap. When the chunk is not loaded yet, `talk` makes them in the tap, then loads the chunk and hands
 * them over.
 */

export interface VoiceView {
  state: VoicePhase;
  /** True from the tap until the session ends: the voice bar takes the composer's place. */
  live: boolean;
  message: string | null;
  problem: VoiceProblem | null;
  muted: boolean;
  /** The target that the daemon confirmed (the start answer, `voice:target`). Null: none yet. */
  target: VoiceTargetInfo | null;
  /** The view that shows the session (its bar, notice and modal): 'chat', or a thread id. */
  owner: string | null;
  /** The voice chunk is loaded. */
  ready: boolean;
}

const INITIAL: VoiceView = { state: 'idle', live: false, message: null, problem: null, muted: false, target: null, owner: null, ready: false };
export const useVoice = create<VoiceView>(() => ({ ...INITIAL }));

/** The key of a target: 'chat', or the thread's id. */
export const voiceKey = (t: VoiceTargetRef | VoiceTargetInfo): string => (t.kind === 'thread' ? t.id : 'chat');

/** The microphone request of a voice session. */
export const VOICE_MIC: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };

/** What the tap made before the chunk was there. The session takes them over. */
export interface VoiceHandoff { ctx: AudioContext | null; mic: Promise<MediaStream> | null }

let audioEl: HTMLAudioElement | null = null;
/** The one <audio> element of the page. A tap makes it, so iOS lets it play later. */
export function voiceAudio(): HTMLAudioElement {
  if (!audioEl || !audioEl.isConnected) {
    audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.setAttribute('playsinline', '');
    audioEl.style.display = 'none';
    audioEl.dataset.voice = '1';
    document.body.appendChild(audioEl);
  }
  return audioEl;
}

/** A new AudioContext, resumed (Safari can make it suspended: the tap lets it run). Null when the browser has none. */
export function voiceContext(): AudioContext | null {
  try {
    const g = globalThis as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext };
    const Ctx = g.AudioContext ?? g.webkitAudioContext;
    const ctx = Ctx ? new Ctx() : null;
    void ctx?.resume?.()?.catch(() => { /* the waveform stays flat */ });
    return ctx;
  } catch { return null; }
}

type Chunk = typeof import('./voiceChunk');
let chunk: Chunk | null = null;
let loading: Promise<Chunk> | null = null;

/** The voice chunk. The first load reads the daemon's voice status, so the first tap knows if a key is there. */
export function loadVoice(): Promise<Chunk> {
  loading ??= import('./voiceChunk').then((m) => {
    chunk = m;
    useVoice.setState({ ready: true });
    void m.voiceEngine.readStatus();
    return m;
  }, (err) => { loading = null; throw err; });
  return loading;
}

/** The loaded chunk, or null. */
export const voiceChunk = (): Chunk | null => chunk;

/**
 * The Talk tap. Not live: start a session for `target`. Live: move the session to `target` (no new call).
 * Call it in the tap itself.
 */
export function talk(target: VoiceTargetRef): void {
  const s = useVoice.getState();
  if (s.live) {
    if (s.owner !== voiceKey(target)) void loadVoice().then((m) => m.voiceEngine.retarget(target));
    return;
  }
  useVoice.setState({ owner: voiceKey(target) });
  if (chunk) { void chunk.voiceEngine.start(target); return; }
  // The chunk is not here yet: make the audio parts and ask for the microphone now, in the tap.
  // Both transports need the microphone (WebRTC, and the pipeline's WebSocket).
  voiceAudio();
  const md = navigator.mediaDevices;
  const mic = window.isSecureContext === false || !md?.getUserMedia ? null : md.getUserMedia(VOICE_MIC);
  mic?.catch(() => { /* the session reads the error */ });
  const handoff: VoiceHandoff = { ctx: voiceContext(), mic };
  loadVoice().then((m) => m.voiceEngine.start(target, handoff), () => {
    // The chunk did not load (offline): give back what the tap took.
    try { void handoff.ctx?.close(); } catch { /* closed */ }
    void mic?.then((st) => st.getTracks().forEach((t) => t.stop()), () => {});
  });
}

let prefetched = false;
/** Load the chunk when the browser is idle, once per page. A thread or Chat calls it when it opens. */
export function prefetchVoice(): void {
  if (prefetched || import.meta.env.MODE === 'test') return;
  prefetched = true;
  const go = () => { void loadVoice().catch(() => { prefetched = false; }); };
  const idle = (window as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
  if (idle) idle(go, { timeout: 5000 }); else setTimeout(go, 1500);
}

/**
 * A view that can be a target: Chat, a Pretty thread, a CLI thread. It prefetches the chunk, and when
 * it becomes the view on screen (`active`) while a session is live elsewhere, the session follows it
 * (owner decision DV-8).
 */
export function useVoiceTarget(target: VoiceTargetRef | null, active: boolean): void {
  const key = target ? voiceKey(target) : null;
  useEffect(() => { if (key) prefetchVoice(); }, [key]);
  useEffect(() => {
    if (!target || !active) return;
    const s = useVoice.getState();
    if (s.live && s.owner !== key) talk(target);
    // The target is the key: a new object with the same key is the same target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active]);
}

/** Test hook: a new page. */
export function resetVoiceForTest(): void {
  chunk?.voiceEngine.resetForTest();
  chunk = null; loading = null; prefetched = false;
  audioEl?.remove(); audioEl = null;
  useVoice.setState({ ...INITIAL }, true);
}
