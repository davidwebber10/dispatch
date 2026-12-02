// The viewer image decoder (spec 2026-12-01-share-viewer-images-design.md, Fable review H3 and H4): hostile input
// is refused before any decode, and the decode runs in a forked child with an empty env, a heap limit and a kill.
import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { IMAGE_LIMITS } from './protocol.js';
import { ImageDecoder, ImageRefused, decoderForkOptions, readImageHeader } from './image-decode.js';

// ── fixtures ─────────────────────────────────────────────────────────────────

function pngOf(w: number, h: number, pixel: (x: number, y: number) => [number, number, number, number]): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [r, g, b, a] = pixel(x, y);
    const i = (y * w + x) * 4;
    png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = a;
  }
  return PNG.sync.write(png);
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
  return Buffer.concat([len, td, crc]);
}

/** A png whose header claims w×h, with a tiny IDAT: a decompression bomb by its header. */
function pngHeaderOnly(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc(64))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A real png with an acTL chunk after IHDR: an animated png. */
function apng(): Buffer {
  const still = pngOf(4, 4, () => [10, 20, 30, 255]);
  const ihdrEnd = 8 + 25;
  const actl = Buffer.alloc(8); actl.writeUInt32BE(2, 0); actl.writeUInt32BE(0, 4);
  return Buffer.concat([still.subarray(0, ihdrEnd), chunk('acTL', actl), still.subarray(ihdrEnd)]);
}

function jpegOf(w: number, h: number): Buffer {
  const data = Buffer.alloc(w * h * 4);
  for (let i = 0; i < data.length; i += 4) { data[i] = 200; data[i + 1] = 100; data[i + 2] = 50; data[i + 3] = 255; }
  return jpeg.encode({ width: w, height: h, data }, 90).data;
}

/** A jpeg with an EXIF segment (a GPS position, say) right after SOI. */
function jpegWithExif(): Buffer {
  const j = jpegOf(16, 16);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), Buffer.from('GPS 51.5N 0.12W secret-location')]);
  const app1 = Buffer.alloc(4); app1[0] = 0xff; app1[1] = 0xe1; app1.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([j.subarray(0, 2), app1, payload, j.subarray(2)]);
}

/** A jpeg whose SOF claims a size larger than the limit. */
function jpegClaiming(w: number, h: number): Buffer {
  const j = Buffer.from(jpegOf(8, 8));
  for (let i = 2; i < j.length - 9; i++) {
    if (j[i] === 0xff && j[i + 1] === 0xc0) { j.writeUInt16BE(h, i + 5); j.writeUInt16BE(w, i + 7); return j; }
  }
  throw new Error('no SOF0');
}

function tmpWorker(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'img-worker-'));
  const f = path.join(dir, 'worker.mjs');
  fs.writeFileSync(f, src);
  return f;
}

// ── the header check (before any decode) ─────────────────────────────────────

describe('readImageHeader', () => {
  test('reads a png and a jpeg size from IHDR and SOF', () => {
    expect(readImageHeader(pngOf(30, 20, () => [0, 0, 0, 255]))).toEqual({ type: 'image/png', width: 30, height: 20 });
    expect(readImageHeader(jpegOf(40, 10))).toEqual({ type: 'image/jpeg', width: 40, height: 10 });
  });
  test('refuses a decompression bomb by its header (no decode)', () => {
    expect(() => readImageHeader(pngHeaderOnly(50_000, 50_000))).toThrow(ImageRefused);
  });
  test('refuses an animated png (acTL)', () => {
    expect(() => readImageHeader(apng())).toThrow(/animated/i);
  });
  test('refuses a file that is not an image, whatever its name says', () => {
    expect(() => readImageHeader(Buffer.from('this is a text file saved as photo.png'))).toThrow(ImageRefused);
    expect(() => readImageHeader(Buffer.from('GIF89a\x01\x00\x01\x00'))).toThrow(ImageRefused);
    expect(() => readImageHeader(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toThrow(ImageRefused);
  });
  test('refuses an oversized dimension (no resize here): the long side, and the pixel count', () => {
    expect(() => readImageHeader(pngHeaderOnly(IMAGE_LIMITS.maxSide + 1, 10))).toThrow(/too large/i);
    expect(() => readImageHeader(pngHeaderOnly(1200, 1200))).toThrow(/too large/i); // 1.44 MP > the pixel limit
    expect(() => readImageHeader(jpegClaiming(4000, 3000))).toThrow(/too large/i);
    expect(() => readImageHeader(pngHeaderOnly(0, 10))).toThrow(ImageRefused);
  });
});

// ── the forked decoder ───────────────────────────────────────────────────────

describe('ImageDecoder', () => {
  test('forks the child with an empty env and a heap limit', () => {
    const o = decoderForkOptions(64);
    expect(o.env).toEqual({});
    expect(o.execArgv).toEqual(['--max-old-space-size=64']);
    expect(o.serialization).toBe('advanced');
  });

  test('flattens alpha on white and re-encodes a png', async () => {
    const d = new ImageDecoder();
    const out = await d.decode(pngOf(20, 10, (x) => (x < 10 ? [255, 0, 0, 0] : [0, 0, 255, 255])));
    expect(out).toMatchObject({ width: 20, height: 10 });
    expect(['image/png', 'image/jpeg']).toContain(out.mediaType);
    const back = out.mediaType === 'image/png' ? PNG.sync.read(out.data) : jpeg.decode(out.data, { useTArray: true, formatAsRGBA: true });
    // A fully transparent red pixel is white now; the opaque blue one stays blue.
    expect(Array.from(back.data.subarray(0, 4)).map((v) => Math.round(v / 10))).toEqual([26, 26, 26, 26]);
    const i = (5 * 20 + 15) * 4;
    expect(back.data[i + 2]).toBeGreaterThan(200);
    expect(back.data[i]).toBeLessThan(40);
  });

  test('strips the metadata of a jpeg (EXIF never reaches the owner or the thread)', async () => {
    const out = await new ImageDecoder().decode(jpegWithExif());
    expect(out.data.includes(Buffer.from('Exif'))).toBe(false);
    expect(out.data.includes(Buffer.from('secret-location'))).toBe(false);
    expect(out).toMatchObject({ width: 16, height: 16 });
  });

  test('keeps the output within the inline limit', async () => {
    // A photo-like png (a gradient with grain) is too big as a png, so the jpeg path must fit it.
    let seed = 7;
    const grain = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 10);
    const big = pngOf(900, 900, (x, y) => [(x / 4 + grain()) & 255, (y / 4 + grain()) & 255, ((x + y) / 8 + grain()) & 255, 255]);
    expect(big.length).toBeGreaterThan(300 * 1024);
    expect(big.length).toBeLessThan(IMAGE_LIMITS.uploadMaxBytes);
    const out = await new ImageDecoder().decode(big);
    expect(out.mediaType).toBe('image/jpeg');
    expect(out.data.length).toBeLessThanOrEqual(300 * 1024);
  }, 20_000);

  test('pure noise that no encoding fits is refused, not passed on too big', async () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 256);
    await expect(new ImageDecoder().decode(pngOf(1000, 1000, () => [rnd(), rnd(), rnd(), 255]))).rejects.toThrow(/too large/i);
  }, 20_000);

  test('refuses hostile input before the child runs', async () => {
    let forks = 0;
    const d = new ImageDecoder({ onFork: () => { forks++; } });
    await expect(d.decode(pngHeaderOnly(50_000, 50_000))).rejects.toThrow(ImageRefused);
    await expect(d.decode(apng())).rejects.toThrow(ImageRefused);
    await expect(d.decode(Buffer.from('not an image, named .png'))).rejects.toThrow(ImageRefused);
    await expect(d.decode(pngHeaderOnly(3000, 20))).rejects.toThrow(ImageRefused);
    await expect(d.decode(Buffer.alloc(IMAGE_LIMITS.uploadMaxBytes + 1))).rejects.toThrow(ImageRefused);
    expect(forks).toBe(0);
  });

  test('a png whose data does not decode is refused (the child says so)', async () => {
    const bad = Buffer.from(pngOf(8, 8, () => [1, 2, 3, 255]));
    const idat = bad.indexOf(Buffer.from('IDAT'));
    for (let i = idat + 4; i < idat + 12; i++) bad[i] ^= 0xff;
    await expect(new ImageDecoder().decode(bad)).rejects.toThrow(ImageRefused);
  });

  test('kills a child that runs past the time limit', async () => {
    const hang = tmpWorker("process.on('message', () => { setInterval(() => {}, 1000); });\n");
    const d = new ImageDecoder({ workerPath: hang, timeoutMs: 300 });
    const t0 = Date.now();
    await expect(d.decode(pngOf(4, 4, () => [0, 0, 0, 255]))).rejects.toThrow(/too long/i);
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  test('a child that answers nonsense is refused', async () => {
    const liar = tmpWorker("process.on('message', () => process.send({ ok: true, mediaType: 'text/html', data: Buffer.from('<script>'), width: 4, height: 4 }));\n");
    await expect(new ImageDecoder({ workerPath: liar }).decode(pngOf(4, 4, () => [0, 0, 0, 255]))).rejects.toThrow(ImageRefused);
  });

  test('runs one job at a time', async () => {
    let active = 0; let most = 0;
    const slow = tmpWorker([
      "import { setTimeout as wait } from 'node:timers/promises';",
      "process.on('message', async (m) => { await wait(150); process.send({ ok: true, mediaType: 'image/png', data: m.bytes, width: 4, height: 4 }); });",
    ].join('\n'));
    const d = new ImageDecoder({ workerPath: slow, onFork: () => { active++; most = Math.max(most, active); }, onExit: () => { active--; } });
    const img = pngOf(4, 4, () => [0, 0, 0, 255]);
    await Promise.all([d.decode(img), d.decode(img), d.decode(img)]);
    expect(most).toBe(1);
  });
});
