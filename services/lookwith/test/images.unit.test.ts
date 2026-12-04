// Viewer images (spec 2026-12-01-share-viewer-images-design.md, Fable review H1-H4, M1-M5): the shared helpers.
import { describe, expect, it } from 'vitest';
import { IMAGE_LIMITS, fitImage, isImageId, promptImageId, sniffImageType } from '../src/protocol';

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const bytes = (...xs: number[]) => new Uint8Array(xs);

describe('sniffImageType', () => {
  it('knows png and jpeg by their magic bytes', () => {
    expect(sniffImageType(bytes(...PNG_MAGIC, 0, 0, 0, 13))).toBe('image/png');
    expect(sniffImageType(bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0))).toBe('image/jpeg');
  });
  it('refuses anything else: text with a png name, gif, webp, svg, too short', () => {
    expect(sniffImageType(new TextEncoder().encode('hello, this is not a picture'))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode('GIF89a......'))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode('RIFF....WEBPVP8 '))).toBeNull();
    expect(sniffImageType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(sniffImageType(bytes(0x89, 0x50))).toBeNull();
  });
});

describe('isImageId', () => {
  it('is 128 bits as 32 lower-case hex characters', () => {
    expect(isImageId('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(isImageId('0123456789ABCDEF0123456789ABCDEF')).toBe(false);
    expect(isImageId('abc')).toBe(false);
    expect(isImageId(42)).toBe(false);
  });
});

describe('promptImageId', () => {
  it('reads the optional imageId of a prompt frame', () => {
    const id = 'a'.repeat(32);
    expect(promptImageId(JSON.stringify({ t: 'prompt', text: 'hi', imageId: id }))).toBe(id);
    expect(promptImageId(JSON.stringify({ t: 'prompt', text: 'hi' }))).toBeUndefined();
  });
  it('is null for a malformed id (the room drops the frame) and undefined for other frames', () => {
    expect(promptImageId(JSON.stringify({ t: 'prompt', text: 'hi', imageId: '../x' }))).toBeNull();
    expect(promptImageId(JSON.stringify({ t: 'prompt', text: 'hi', imageId: 7 }))).toBeNull();
    expect(promptImageId(JSON.stringify({ t: 'draft', text: 'hi', imageId: 'a'.repeat(32) }))).toBeUndefined();
    expect(promptImageId('not json')).toBeUndefined();
  });
});

describe('fitImage', () => {
  it('keeps a small image as it is', () => expect(fitImage(800, 600)).toEqual({ width: 800, height: 600 }));
  it('fits the long side and the pixel count the model takes without scaling', () => {
    for (const [w, h] of [[4032, 3024], [3024, 4032], [1600, 100], [5000, 5000], [1568, 1568]]) {
      const f = fitImage(w, h);
      expect(Math.max(f.width, f.height)).toBeLessThanOrEqual(IMAGE_LIMITS.maxSide);
      expect(f.width * f.height).toBeLessThanOrEqual(IMAGE_LIMITS.maxPixels);
      expect(f.width).toBeGreaterThan(0);
      expect(Math.abs(f.width / f.height - w / h)).toBeLessThan(0.05 * (w / h));
    }
  });
});
