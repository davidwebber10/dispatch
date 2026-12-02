import { IMAGE_PLAIN_MAX_BYTES, fitImage, isImageId, type ImageType } from './protocol';
import type { PageSeal } from './e2e';

// A viewer's image (spec docs/superpowers/specs/2026-12-01-share-viewer-images-design.md). The page ALWAYS draws
// the image on a canvas and encodes it again (Fable review, Low): no EXIF, no GPS position, no colour profile
// leaves the browser, and the size is the one the thread's model takes (fitImage). Alpha goes on white, as the
// daemon does too. The daemon checks and re-encodes the bytes again; this step is for the viewer, not for safety.

/** The largest file the page tries to read at all (a phone photo is far below this). */
const READ_MAX_BYTES = 40 * 1024 * 1024;
const JPEG_QUALITIES = [0.85, 0.72, 0.6, 0.48];
const ACCEPT: readonly string[] = ['image/png', 'image/jpeg'];
/** The `accept` of the file input. */
export const IMAGE_ACCEPT = ACCEPT.join(',');

export interface PreparedImage { blob: Blob; type: ImageType; width: number; height: number }

/** The browser's decode and encode (a test passes a fake: jsdom has no canvas). */
export interface ImageCodec {
  decode(file: Blob): Promise<{ width: number; height: number; source: CanvasImageSource; close?: () => void }>;
  encode(source: CanvasImageSource, width: number, height: number, type: ImageType, quality?: number): Promise<Blob | null>;
}

export const browserCodec: ImageCodec = {
  async decode(file) {
    // The photo's EXIF orientation is applied, then the pixels are all that is kept.
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    return { width: bmp.width, height: bmp.height, source: bmp, close: () => bmp.close() };
  },
  encode(source, width, height, type, quality) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return Promise.resolve(null);
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, width, height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, width, height);
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
  },
};

/** Shrink and re-encode a picked or pasted image: a png stays a png when it fits, else a jpeg steps down in quality. */
export async function prepareImage(file: Blob, codec: ImageCodec = browserCodec): Promise<PreparedImage> {
  if (!ACCEPT.includes(file.type)) throw new Error('Attach a png or jpeg image.');
  if (file.size > READ_MAX_BYTES) throw new Error('The image is too large.');
  let img: Awaited<ReturnType<ImageCodec['decode']>>;
  try { img = await codec.decode(file); } catch { throw new Error('The image could not be read.'); }
  try {
    if (!(img.width > 0 && img.height > 0)) throw new Error('The image could not be read.');
    const { width, height } = fitImage(img.width, img.height);
    // Sealed, it grows by its envelope (counter, IV, tag): it must still fit the relay's upload cap.
    const fits = (b: Blob | null): b is Blob => !!b && b.size > 0 && b.size <= IMAGE_PLAIN_MAX_BYTES;
    if (file.type === 'image/png') {
      const png = await codec.encode(img.source, width, height, 'image/png');
      if (fits(png)) return { blob: png, type: 'image/png', width, height };
    }
    for (const q of JPEG_QUALITIES) {
      const jpg = await codec.encode(img.source, width, height, 'image/jpeg', q);
      if (fits(jpg)) return { blob: jpg, type: 'image/jpeg', width, height };
    }
    throw new Error('The image is too large.');
  } finally {
    img.close?.();
  }
}

const UPLOAD_ERRORS: Record<string, string> = {
  images_off: 'Images are off for this link.',
  view_only: 'This link is view only.',
  host_offline: 'The owner is offline. Try again later.',
  too_many_waiting: 'Too many images wait for the owner. Wait until they answer.',
  rate_limited: 'Too many images. Wait a few minutes.',
  too_large: 'The image is too large.',
  bad_type: 'Attach a png or jpeg image.',
  unauthorized: 'You are signed out. Open the link again.',
};

/** A blob's bytes (FileReader where a Blob has no arrayBuffer, as in older WebViews). */
function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer().then((b) => new Uint8Array(b));
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(new Uint8Array(r.result as ArrayBuffer));
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(blob);
  });
}

/** `imageHash`: the SHA-256 (hex) of the image; the sealed prompt names it, so only this image goes with it (Fable L6). */
export type UploadResult = { ok: true; imageId: string; imageHash: string } | { ok: false; error: string };

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource));
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}

/**
 * POST the prepared bytes to the room (the viewer cookie, the share's own origin), sealed (protocol 2: the relay
 * never sees the image; the owner's computer opens and checks it). Answers a one-use image id.
 */
export async function uploadImage(shareId: string, blob: Blob, seal: Pick<PageSeal, 'sealImage'>): Promise<UploadResult> {
  let r: Response;
  let imageHash: string;
  try {
    const bytes = await blobBytes(blob);
    imageHash = await sha256Hex(bytes);
    const body = await seal.sealImage(bytes);
    r = await fetch(`/api/shares/${shareId}/images`, {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/octet-stream' }, body: body as BodyInit,
    });
  } catch { return { ok: false, error: 'Not connected. Try again.' }; }
  const body = (await r.json().catch(() => ({}))) as { imageId?: unknown; error?: unknown };
  if (r.ok && isImageId(body.imageId)) return { ok: true, imageId: body.imageId, imageHash };
  const code = typeof body.error === 'string' ? body.error : '';
  return { ok: false, error: UPLOAD_ERRORS[code] ?? 'The image could not be sent. Try again.' };
}
