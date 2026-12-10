import { apiPath } from '../../lib/basePath';
import { MicEncoder, PcmPlayer, PCM_RATE } from './pcm';

/**
 * The audio of a pipeline voice session (4.18 voice providers: Cartesia, ElevenLabs, Deepgram). The
 * provider is behind the daemon: the browser sends the microphone as binary PCM16 frames over the
 * session's audio socket, and plays the voice that comes back on the same socket.
 *
 *   browser -> daemon  binary: PCM16LE mono 24 kHz, 40 ms frames. Nothing while muted.
 *                      text:   { type: 'played' } each time the voice queue becomes empty.
 *   daemon -> browser  binary: PCM16LE mono 24 kHz, the voice.
 *                      text:   { type: 'clear' } stop the voice now; { type: 'error', message };
 *                              { type: 'duck' } the owner may be speaking over the voice: play it quietly
 *                              until the words decide; { type: 'unduck' } it was an echo or a filler.
 *
 * The AudioContext comes from the tap (the iOS rule). In the "voice" chunk.
 */

export interface Pipeline {
  /** The voice, for the waveform. */
  analyser: AnalyserNode | null;
  /** Stop the voice here at once, and drop what comes in for `ms` (the daemon's own stop takes a moment). */
  silence(ms: number): void;
  /** Close the socket and the audio nodes. No `onLost` after this. */
  close(): void;
}

export interface PipelineOptions {
  url: string;
  ctx: AudioContext;
  stream: MediaStream;
  /** The voice's sample rate (the start answer's `audio.sampleRate`). */
  rate?: number;
  muted(): boolean;
  /** The socket closed, and not by `close()`. */
  onLost(): void;
  onError(message: string | null): void;
}

const WORKLET = 'dispatch-voice-mic';
/** The voice's volume while the owner may be speaking over it (a duck), against 1 for full. */
export const DUCK_GAIN = 0.2;

export function openPipeline(o: PipelineOptions): Pipeline {
  const { ctx } = o;
  let closed = false;
  let quietUntil = 0;
  const ws = new WebSocket(o.url);
  ws.binaryType = 'arraybuffer';
  const sendText = (msg: object) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };

  // The voice: chunk after chunk into a gain, with an analyser beside it for the waveform.
  let analyser: AnalyserNode | null = null;
  let player: PcmPlayer | null = null;
  let gain: GainNode | null = null;
  // A short ramp, so the change of volume does not click.
  const volume = (v: number) => {
    if (!gain) return;
    try { gain.gain.cancelScheduledValues(ctx.currentTime); gain.gain.setTargetAtTime(v, ctx.currentTime, 0.02); } catch { gain.gain.value = v; }
  };
  try {
    gain = ctx.createGain();
    gain.connect(ctx.destination);
    try { analyser = ctx.createAnalyser(); analyser.fftSize = 1024; gain.connect(analyser); } catch { analyser = null; }
    player = new PcmPlayer(ctx, gain, o.rate ?? PCM_RATE, () => { if (!closed) sendText({ type: 'played' }); });
  } catch { player = null; }

  ws.onmessage = (e: MessageEvent) => {
    if (closed) return;
    const d: unknown = e.data;
    if (d instanceof ArrayBuffer) {
      if (Date.now() >= quietUntil) player?.play(d);
      return;
    }
    if (typeof d !== 'string') return;
    let msg: { type?: unknown; message?: unknown };
    try { msg = JSON.parse(d); } catch { return; }
    if (msg?.type === 'clear') { player?.clear(); volume(1); }
    else if (msg?.type === 'duck') volume(DUCK_GAIN);
    else if (msg?.type === 'unduck') volume(1);
    else if (msg?.type === 'error') o.onError(typeof msg.message === 'string' ? msg.message : null);
  };
  ws.onclose = () => { if (!closed) { closed = true; teardownAudio(); o.onLost(); } };

  // The microphone: an AudioWorklet where the browser has one, else a ScriptProcessor.
  const encoder = new MicEncoder(ctx.sampleRate || 48_000);
  let wasMuted = false;
  const onMic = (samples: Float32Array) => {
    if (closed) return;
    if (o.muted()) { wasMuted = true; return; }
    if (wasMuted) { wasMuted = false; encoder.reset(); }
    const frames = encoder.push(samples);
    if (ws.readyState !== 1) return;
    for (const f of frames) ws.send(f);
  };
  const nodes: AudioNode[] = [];
  let source: MediaStreamAudioSourceNode | null = null;
  const attach = (node: AudioNode) => {
    if (closed) return;
    nodes.push(node);
    source ??= ctx.createMediaStreamSource(o.stream);
    source.connect(node);
    // A node that goes nowhere is not run by every browser: it goes to the speakers through a silent gain.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    node.connect(mute);
    mute.connect(ctx.destination);
    nodes.push(mute);
  };
  const scriptProcessor = () => {
    try {
      const p = ctx.createScriptProcessor(2048, 1, 1);
      p.onaudioprocess = (e: AudioProcessingEvent) => onMic(e.inputBuffer.getChannelData(0).slice());
      attach(p);
    } catch { /* no capture: the voice still talks */ }
  };
  const Worklet = (globalThis as unknown as { AudioWorkletNode?: typeof AudioWorkletNode }).AudioWorkletNode;
  if (ctx.audioWorklet && Worklet) {
    ctx.audioWorklet.addModule(apiPath('/voice-mic-worklet.js')).then(() => {
      if (closed) return;
      const node = new Worklet(ctx, WORKLET, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      node.port.onmessage = (e: MessageEvent) => onMic(e.data as Float32Array);
      attach(node);
    }).catch(() => { if (!closed) scriptProcessor(); });
  } else {
    scriptProcessor();
  }

  function teardownAudio() {
    player?.clear();
    for (const n of nodes) { try { n.disconnect(); } catch { /* not connected */ } }
    try { source?.disconnect(); } catch { /* not connected */ }
  }

  return {
    analyser,
    silence(ms) { quietUntil = Date.now() + ms; player?.clear(); volume(1); },
    close() {
      if (closed) return;
      closed = true;
      teardownAudio();
      try { ws.close(1000); } catch { /* closed */ }
    },
  };
}
