import { describe, it, expect, vi } from 'vitest';
import { MicEncoder, pcm16ToFloat, PcmPlayer, PCM_RATE, FRAME_SAMPLES } from './pcm';

const samples = (buf: ArrayBuffer) => Array.from(new Int16Array(buf));

describe('MicEncoder', () => {
  it('cuts 24 kHz input into 40 ms frames of PCM16 little-endian', () => {
    const enc = new MicEncoder(24_000);
    expect(FRAME_SAMPLES).toBe(960);
    expect(PCM_RATE).toBe(24_000);
    expect(enc.push(new Float32Array(500))).toEqual([]);
    const out = enc.push(new Float32Array(500).fill(0.5));
    expect(out).toHaveLength(1);
    expect(out[0].byteLength).toBe(960 * 2);
    const view = new DataView(out[0]);
    expect(view.getInt16(0, true)).toBe(0);
    expect(view.getInt16(959 * 2, true)).toBe(Math.round(0.5 * 0x7fff));
  });

  it('downsamples 48 kHz to 24 kHz: two input samples give one', () => {
    const enc = new MicEncoder(48_000);
    const input = new Float32Array(1920);
    for (let i = 0; i < input.length; i++) input[i] = i % 2 === 0 ? 0.25 : 0.25;
    const out = enc.push(input);
    // 1920 input samples at 48 kHz = 40 ms: one frame, maybe short of one sample at the chunk edge.
    const total = out.length * 960 + enc.pending;
    expect(total).toBeGreaterThanOrEqual(959);
    expect(total).toBeLessThanOrEqual(960);
    // A second chunk completes it without a gap.
    const more = enc.push(new Float32Array(1920).fill(0.25));
    expect(out.length + more.length).toBe(2);
    expect(samples(more[0]).every((s) => s === Math.round(0.25 * 0x7fff))).toBe(true);
  });

  it('keeps the timing across chunks of any size (44.1 kHz)', () => {
    const enc = new MicEncoder(44_100);
    let frames = 0;
    // One second of input in chunks of 128 samples (the AudioWorklet size).
    for (let i = 0; i < 44_100 / 128; i++) frames += enc.push(new Float32Array(128)).length;
    // One second = 24000 samples = 25 frames (the last can still be filling).
    expect(frames).toBeGreaterThanOrEqual(24);
    expect(frames).toBeLessThanOrEqual(25);
  });

  it('clamps the input to the PCM16 range', () => {
    const enc = new MicEncoder(24_000);
    const out = enc.push(new Float32Array(960).fill(3));
    expect(samples(out[0])[0]).toBe(0x7fff);
    const neg = enc.push(new Float32Array(960).fill(-3));
    expect(samples(neg[0])[0]).toBe(-0x8000);
  });

  it('reset drops the part of a frame that is filled', () => {
    const enc = new MicEncoder(24_000);
    enc.push(new Float32Array(900));
    enc.reset();
    expect(enc.pending).toBe(0);
    expect(enc.push(new Float32Array(100))).toEqual([]);
  });
});

describe('pcm16ToFloat', () => {
  it('reads little-endian PCM16 into floats from -1 to 1', () => {
    const buf = new ArrayBuffer(6);
    const v = new DataView(buf);
    v.setInt16(0, 0x7fff, true); v.setInt16(2, -0x8000, true); v.setInt16(4, 0, true);
    const f = pcm16ToFloat(buf);
    expect(f[0]).toBeCloseTo(1, 3);
    expect(f[1]).toBe(-1);
    expect(f[2]).toBe(0);
  });
});

/** An AudioContext with a clock that the test moves. */
function fakeContext() {
  const sources: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onended: (() => void) | null; buffer: { duration: number; data: Float32Array } | null; at: number }[] = [];
  const ctx = {
    currentTime: 0,
    createBuffer: (_ch: number, length: number, rate: number) => {
      const data = new Float32Array(length);
      return { duration: length / rate, data, getChannelData: () => data, copyToChannel: (src: Float32Array) => data.set(src) };
    },
    createBufferSource: () => {
      const s = { buffer: null, onended: null, at: -1, connect: vi.fn(), start: vi.fn((t: number) => { s.at = t; }), stop: vi.fn() } as unknown as typeof sources[number] & { connect: unknown };
      sources.push(s);
      return s;
    },
  };
  return { ctx: ctx as unknown as AudioContext, sources, end: (i: number) => sources[i].onended?.() };
}

const chunk = (n: number) => new ArrayBuffer(n * 2);

describe('PcmPlayer', () => {
  it('schedules the chunks one after the other, with no gap', () => {
    const { ctx, sources } = fakeContext();
    const player = new PcmPlayer(ctx, {} as AudioNode, 24_000, () => {});
    player.play(chunk(2400)); // 100 ms
    player.play(chunk(2400));
    player.play(chunk(1200));
    expect(sources).toHaveLength(3);
    const lead = sources[0].at;
    expect(lead).toBeGreaterThanOrEqual(0);
    expect(sources[1].at).toBeCloseTo(lead + 0.1, 6);
    expect(sources[2].at).toBeCloseTo(lead + 0.2, 6);
  });

  it('a chunk after the queue ran dry starts at the clock again, not in the past', () => {
    const f = fakeContext();
    const player = new PcmPlayer(f.ctx, {} as AudioNode, 24_000, () => {});
    player.play(chunk(2400));
    f.end(0);
    (f.ctx as unknown as { currentTime: number }).currentTime = 5;
    player.play(chunk(2400));
    expect(f.sources[1].at).toBeGreaterThanOrEqual(5);
  });

  it('calls onDrained once each time the queue becomes empty', () => {
    const f = fakeContext();
    const drained = vi.fn();
    const player = new PcmPlayer(f.ctx, {} as AudioNode, 24_000, drained);
    player.play(chunk(240)); player.play(chunk(240));
    f.end(0);
    expect(drained).not.toHaveBeenCalled();
    f.end(1);
    expect(drained).toHaveBeenCalledTimes(1);
    player.play(chunk(240));
    f.end(2);
    expect(drained).toHaveBeenCalledTimes(2);
  });

  it('clear stops every scheduled chunk at once, and is not a drain', () => {
    const f = fakeContext();
    const drained = vi.fn();
    const player = new PcmPlayer(f.ctx, {} as AudioNode, 24_000, drained);
    player.play(chunk(2400)); player.play(chunk(2400));
    player.clear();
    for (const s of f.sources) expect(s.stop).toHaveBeenCalled();
    // The browser fires ended for a stopped source: that is not the end of the speech.
    f.end(0); f.end(1);
    expect(drained).not.toHaveBeenCalled();
    expect(player.busy).toBe(false);
    // The next chunk starts at the clock again.
    player.play(chunk(240));
    expect(f.sources[2].at).toBeLessThan(0.2);
  });

  it('keeps a byte that is left over for the next chunk', () => {
    const f = fakeContext();
    const player = new PcmPlayer(f.ctx, {} as AudioNode, 24_000, () => {});
    const a = new Uint8Array([0x01, 0x00, 0xff]).buffer; // one sample and half of the next
    const b = new Uint8Array([0x7f]).buffer;
    player.play(a);
    player.play(b);
    const data = f.sources.map((s) => Array.from((s.buffer as unknown as { data: Float32Array }).data));
    expect(data.flat()).toHaveLength(2);
    expect(data.flat()[1]).toBeCloseTo(1, 3);
  });
});
