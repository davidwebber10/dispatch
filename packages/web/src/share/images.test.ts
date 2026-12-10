import { createHash } from 'node:crypto';
// The viewer's image attach (spec 2026-12-01-share-viewer-images-design.md): the page always re-encodes the image
// on a canvas (no metadata leaves the browser), within fitImage, and uploads it with the viewer cookie.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IMAGE_LIMITS } from './protocol';
import { prepareImage, uploadImage, type ImageCodec } from './images';

function fakeCodec(width: number, height: number, sizes: Record<string, number> = {}): ImageCodec & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    decode: async () => ({ width, height, source: {} as CanvasImageSource, close: () => {} }),
    encode: async (_src, w, h, type, quality) => {
      calls.push([w, h, type, quality]);
      const n = sizes[`${type}@${quality ?? ''}`] ?? 1000;
      return new Blob([new Uint8Array(n)], { type });
    },
  };
}
const file = (type: string, n = 10) => new File([new Uint8Array(n)], 'x', { type });

describe('prepareImage', () => {
  it('a png stays a png at its own size when it fits', async () => {
    const c = fakeCodec(800, 600);
    const out = await prepareImage(file('image/png'), c);
    expect(out).toMatchObject({ width: 800, height: 600, type: 'image/png' });
    expect(c.calls).toEqual([[800, 600, 'image/png', undefined]]);
  });

  it('shrinks a large image to the model size (long side and pixel count)', async () => {
    const c = fakeCodec(4000, 3000);
    const out = await prepareImage(file('image/jpeg'), c);
    expect(Math.max(out.width, out.height)).toBeLessThanOrEqual(IMAGE_LIMITS.maxSide);
    expect(out.width * out.height).toBeLessThanOrEqual(IMAGE_LIMITS.maxPixels);
    expect(out.type).toBe('image/jpeg');
  });

  it('a png too big as a png becomes a jpeg; a jpeg steps its quality down until it fits', async () => {
    const big = IMAGE_LIMITS.uploadMaxBytes + 1;
    const c = fakeCodec(1000, 1000, { 'image/png@': big, 'image/jpeg@0.85': big, 'image/jpeg@0.72': 5000 });
    const out = await prepareImage(file('image/png'), c);
    expect(out.type).toBe('image/jpeg');
    expect(c.calls.map((x) => `${x[2]}@${x[3] ?? ''}`)).toEqual(['image/png@', 'image/jpeg@0.85', 'image/jpeg@0.72']);
  });

  it('refuses a file that is not a png or a jpeg, before any decode', async () => {
    const c = fakeCodec(10, 10);
    const decode = vi.spyOn(c, 'decode');
    await expect(prepareImage(file('image/gif'), c)).rejects.toThrow('Attach a png or jpeg image.');
    await expect(prepareImage(file('text/plain'), c)).rejects.toThrow('Attach a png or jpeg image.');
    expect(decode).not.toHaveBeenCalled();
  });

  it('refuses a huge file before any decode, and an image no quality fits', async () => {
    const c = fakeCodec(10, 10);
    await expect(prepareImage(file('image/png', 40 * 1024 * 1024 + 1), c)).rejects.toThrow(/too large/);
    const big = IMAGE_LIMITS.uploadMaxBytes + 1;
    const all = fakeCodec(1000, 1000, Object.fromEntries(['image/png@', ...[0.85, 0.72, 0.6, 0.48].map((q) => `image/jpeg@${q}`)].map((k) => [k, big])));
    await expect(prepareImage(file('image/png'), all)).rejects.toThrow(/too large/);
  });

  it('an image the browser cannot read is refused in plain words', async () => {
    const c: ImageCodec = { decode: async () => { throw new Error('bad'); }, encode: async () => null };
    await expect(prepareImage(file('image/png'), c)).rejects.toThrow('The image could not be read.');
  });
});

describe('uploadImage', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs the SEALED bytes to the share with the cookie (protocol 2: octet-stream); answers the image id', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ ok: true, imageId: 'a'.repeat(32) }) }));
    vi.stubGlobal('fetch', fetchMock);
    const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5])], { type: 'image/png' });
    const seal = { sealImage: vi.fn(async (b: Uint8Array) => new Uint8Array([9, ...b])) };
    // The image's SHA-256 goes with the id: the sealed prompt names it (Fable L6).
    const hash = createHash('sha256').update(Buffer.from([1, 2, 3, 4, 5])).digest('hex');
    expect(await uploadImage('abcdefghjkmn', blob, seal)).toEqual({ ok: true, imageId: 'a'.repeat(32), imageHash: hash });
    expect([...seal.sealImage.mock.calls[0][0]]).toEqual([1, 2, 3, 4, 5]);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/shares/abcdefghjkmn/images');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect([...(init.body as Uint8Array)]).toEqual([9, 1, 2, 3, 4, 5]);
    expect((init.headers as Record<string, string>)['content-type']).toBe('application/octet-stream');
  });

  const SEAL = { sealImage: async (b: Uint8Array) => b };
  it('each refusal in plain words; a bad id from the room is refused too', async () => {
    const answer = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => ({ ok: status < 300, status, json: async () => body })));
    const blob = new Blob([new Uint8Array(5)], { type: 'image/png' });
    answer(403, { error: 'images_off' });
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'Images are off for this link.' });
    answer(429, { error: 'rate_limited' });
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'Too many images. Wait a few minutes.' });
    answer(429, { error: 'too_many_waiting' });
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'Too many images wait for the owner. Wait until they answer.' });
    answer(413, { error: 'too_large' });
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'The image is too large.' });
    answer(201, { ok: true, imageId: '../x' });
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'The image could not be sent. Try again.' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    expect(await uploadImage('abcdefghjkmn', blob, SEAL)).toEqual({ ok: false, error: 'Not connected. Try again.' });
  });
});
