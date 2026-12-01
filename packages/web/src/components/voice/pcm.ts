/**
 * The PCM parts of a pipeline voice session (4.18 voice providers): the microphone goes to the daemon
 * as PCM16 little-endian mono 24 kHz in 40 ms frames, and the voice comes back in the same format.
 * In the "voice" chunk (vite.config.ts, voiceChunkName).
 */

export const PCM_RATE = 24_000;
/** 40 ms at 24 kHz. */
export const FRAME_SAMPLES = 960;
/** The first chunk after a silence starts this late, so a short network delay makes no gap. */
const LEAD_S = 0.06;

const toInt16 = (s: number) => (s >= 1 ? 0x7fff : s <= -1 ? -0x8000 : Math.round(s < 0 ? s * 0x8000 : s * 0x7fff));

/**
 * Microphone audio at the context's rate in, frames of PCM16LE at `PCM_RATE` out. It resamples by
 * linear interpolation and keeps the position across chunks, so a stream of chunks of any size
 * gives the right number of samples.
 */
export class MicEncoder {
  private readonly step: number;
  /** The position of the next output sample in the input, relative to the start of the next chunk. -1..0: between the last sample of the previous chunk and the first of the next. */
  private pos = 0;
  private prev = 0;
  private frame = new Int16Array(FRAME_SAMPLES);
  private fill = 0;

  constructor(fromRate: number, toRate = PCM_RATE) { this.step = fromRate / toRate; }

  /** Samples in the frame that is not full yet. */
  get pending(): number { return this.fill; }

  push(input: Float32Array): ArrayBuffer[] {
    const out: ArrayBuffer[] = [];
    const n = input.length;
    if (n === 0) return out;
    let pos = this.pos;
    while (pos <= n - 1) {
      const i = Math.floor(pos);
      const f = pos - i;
      const a = i < 0 ? this.prev : input[i];
      // At the last sample of the chunk `f` is 0: no next sample is needed.
      const b = i + 1 < n ? input[i + 1] : a;
      this.frame[this.fill++] = toInt16(a + (b - a) * f);
      if (this.fill === FRAME_SAMPLES) {
        out.push(littleEndian(this.frame));
        this.frame = new Int16Array(FRAME_SAMPLES);
        this.fill = 0;
      }
      pos += this.step;
    }
    this.pos = pos - n;
    this.prev = input[n - 1];
    return out;
  }

  /** Drop the frame that is filling (mute): no old sound goes out after an unmute. */
  reset(): void { this.fill = 0; this.pos = 0; this.prev = 0; }
}

/** The bytes of PCM16 samples in little-endian order, also on a big-endian machine. */
function littleEndian(samples: Int16Array): ArrayBuffer {
  const buf = new ArrayBuffer(samples.length * 2);
  const v = new DataView(buf);
  for (let i = 0; i < samples.length; i++) v.setInt16(i * 2, samples[i], true);
  return buf;
}

/** PCM16LE bytes to floats from -1 to 1. */
export function pcm16ToFloat(buf: ArrayBuffer): Float32Array {
  const v = new DataView(buf);
  const out = new Float32Array(buf.byteLength >> 1);
  for (let i = 0; i < out.length; i++) out[i] = v.getInt16(i * 2, true) / 0x8000;
  return out;
}

/**
 * The voice from the daemon: each chunk of PCM16LE is scheduled right after the one before, so the
 * speech has no gap. `onDrained` runs each time the last scheduled chunk ends (the daemon takes it as
 * the end of the voice's speech). `clear` stops all of it at once (barge-in, interrupt).
 */
export class PcmPlayer {
  private readonly playing = new Set<AudioBufferSourceNode>();
  private nextAt = 0;
  /** A byte of a sample that the next chunk completes. */
  private odd: number | null = null;

  constructor(private readonly ctx: AudioContext, private readonly out: AudioNode, private readonly rate: number, private readonly onDrained: () => void) {}

  get busy(): boolean { return this.playing.size > 0; }

  play(chunk: ArrayBuffer): void {
    let bytes = new Uint8Array(chunk);
    if (this.odd !== null) {
      const joined = new Uint8Array(bytes.length + 1);
      joined[0] = this.odd; joined.set(bytes, 1);
      bytes = joined; this.odd = null;
    }
    if (bytes.length % 2 === 1) { this.odd = bytes[bytes.length - 1]; bytes = bytes.subarray(0, bytes.length - 1); }
    if (bytes.length === 0) return;
    const data = pcm16ToFloat(bytes.slice().buffer);
    const buffer = this.ctx.createBuffer(1, data.length, this.rate);
    buffer.getChannelData(0).set(data);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(this.out);
    const now = this.ctx.currentTime;
    const at = this.playing.size > 0 && this.nextAt > now ? this.nextAt : now + LEAD_S;
    this.nextAt = at + buffer.duration;
    this.playing.add(src);
    src.onended = () => {
      // A source that clear() stopped is gone from the set already: its end is not a drain.
      if (!this.playing.delete(src)) return;
      if (this.playing.size === 0) this.onDrained();
    };
    src.start(at);
  }

  clear(): void {
    const all = [...this.playing];
    this.playing.clear();
    this.odd = null;
    this.nextAt = 0;
    for (const s of all) { try { s.stop(); } catch { /* not started or ended */ } }
  }
}
