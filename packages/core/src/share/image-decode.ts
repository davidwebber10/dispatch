// A viewer's image, made safe (spec 2026-12-01-share-viewer-images-design.md, Fable review H3 and H4).
//
//  1. Before any decode, in this process: the size of the upload, the magic bytes, and the size the header
//     claims (png IHDR, jpeg SOF). Too large is refused, never resized here (the viewer page shrinks the image
//     first: protocol.ts fitImage). An animated png (acTL, fcTL, fdAT) is refused.
//  2. The decode runs in a forked child (image-worker.js): an empty env, a heap limit, killed after 5 s, one
//     job at a time. It uses pngjs and jpeg-js (never sharp), flattens alpha on white, and re-encodes: every
//     metadata segment (EXIF, XMP, text chunks, ICC) is gone.
//  3. The child's answer is checked again here: the type, the magic bytes, the size, the byte cap.
//
// The result is the ONE canonical copy (H3): the owner's card shows these bytes and the thread gets them.
import { fork, type ForkOptions } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { IMAGE_LIMITS, sniffImageType, type ImageType } from './protocol.js';
import { IMAGE_INLINE_MAX_BYTES } from './content.js';

export interface CanonicalImage { mediaType: ImageType; data: Buffer; width: number; height: number }
export interface ImageHeader { type: ImageType; width: number; height: number }

/** An image this daemon will not take. The message is short and safe to show the viewer. */
export class ImageRefused extends Error {
  constructor(message: string) { super(message); this.name = 'ImageRefused'; }
}

export const DECODE_TIMEOUT_MS = 5000;
export const DECODE_HEAP_MB = 96;
/** The canonical copy fits inline in a share frame (content.ts), so every viewer sees the image the owner approved. */
export const IMAGE_OUTPUT_MAX_BYTES = IMAGE_INLINE_MAX_BYTES;

const ANIMATED_PNG = new Set(['acTL', 'fcTL', 'fdAT']);

function checkSize(type: ImageType, width: number, height: number): ImageHeader {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new ImageRefused('The image has no size.');
  if (Math.max(width, height) > IMAGE_LIMITS.maxSide || width * height > IMAGE_LIMITS.maxPixels) throw new ImageRefused('The image is too large.');
  return { type, width, height };
}

function pngHeader(b: Buffer): ImageHeader {
  if (b.length < 33 || b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') throw new ImageRefused('The image is not a valid png.');
  const header = checkSize('image/png', b.readUInt32BE(16), b.readUInt32BE(20));
  // Walk every chunk: an animated png has its frames in chunks a still decoder skips.
  let at = 8;
  let sawData = false;
  while (at + 8 <= b.length) {
    const len = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    if (ANIMATED_PNG.has(type)) throw new ImageRefused('An animated image is not allowed.');
    if (type === 'IDAT') sawData = true;
    if (type === 'IEND') break;
    at += 12 + len;
  }
  if (!sawData) throw new ImageRefused('The image is not a valid png.');
  return header;
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegHeader(b: Buffer): ImageHeader {
  let at = 2;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) throw new ImageRefused('The image is not a valid jpeg.');
    const marker = b[at + 1];
    if (marker === 0xff) { at += 1; continue; } // fill byte
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) break; // the end, or the scan before any frame header
    const len = b.readUInt16BE(at + 2);
    if (len < 2) break;
    if (SOF.has(marker)) {
      if (at + 9 > b.length) break;
      return checkSize('image/jpeg', b.readUInt16BE(at + 7), b.readUInt16BE(at + 5));
    }
    at += 2 + len;
  }
  throw new ImageRefused('The image is not a valid jpeg.');
}

/** The type and the size an image claims, checked against the limits before any decode. Throws ImageRefused. */
export function readImageHeader(bytes: Buffer): ImageHeader {
  const type = sniffImageType(bytes);
  if (type === 'image/png') return pngHeader(bytes);
  if (type === 'image/jpeg') return jpegHeader(bytes);
  throw new ImageRefused('Only png and jpeg images are allowed.');
}

/** How the child is forked: an empty env (no secret of the daemon), a heap limit, the IPC channel only. */
export function decoderForkOptions(heapMb = DECODE_HEAP_MB): ForkOptions {
  return { env: {}, execArgv: [`--max-old-space-size=${heapMb}`], serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc'] };
}

export interface ImageDecoderOptions {
  /** The child's script (test seam). Default: image-worker.js next to this file. */
  workerPath?: string;
  timeoutMs?: number;
  heapMb?: number;
  /** Test seams: a child started / ended. */
  onFork?: () => void;
  onExit?: () => void;
}

interface WorkerAnswer { ok?: unknown; error?: unknown; mediaType?: unknown; data?: unknown; width?: unknown; height?: unknown }

export class ImageDecoder {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly o: ImageDecoderOptions = {}) {}

  /** The canonical copy of a viewer's upload. One job at a time; ImageRefused for anything it will not take. */
  decode(bytes: Buffer): Promise<CanonicalImage> {
    const job = this.chain.then(() => this.run(bytes));
    this.chain = job.catch(() => undefined);
    return job;
  }

  private async run(bytes: Buffer): Promise<CanonicalImage> {
    if (bytes.length > IMAGE_LIMITS.uploadMaxBytes) throw new ImageRefused('The image is too large.');
    const header = readImageHeader(bytes);
    const answer = await this.inChild(bytes, header);
    if (answer.ok !== true) throw new ImageRefused(typeof answer.error === 'string' && answer.error.length < 120 ? answer.error : 'The image could not be read.');
    const data = answer.data instanceof Uint8Array ? Buffer.from(answer.data.buffer, answer.data.byteOffset, answer.data.byteLength) : null;
    const mediaType = answer.mediaType;
    if (!data || (mediaType !== 'image/png' && mediaType !== 'image/jpeg') || sniffImageType(data) !== mediaType
      || data.length > IMAGE_OUTPUT_MAX_BYTES || answer.width !== header.width || answer.height !== header.height) {
      throw new ImageRefused('The image could not be read.');
    }
    return { mediaType, data: Buffer.from(data), width: header.width, height: header.height };
  }

  private inChild(bytes: Buffer, header: ImageHeader): Promise<WorkerAnswer> {
    const script = this.o.workerPath ?? fileURLToPath(new URL('./image-worker.js', import.meta.url));
    return new Promise((resolve, reject) => {
      // The job ends when the child is gone (so the next job never runs beside it), with the first outcome.
      let outcome: (() => void) | null = null;
      let exited = false;
      const child = fork(script, [], decoderForkOptions(this.o.heapMb));
      this.o.onFork?.();
      const settle = (f: () => void) => {
        if (outcome) return;
        outcome = f;
        clearTimeout(timer);
        if (exited) f();
        else { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      };
      const timer = setTimeout(() => settle(() => reject(new ImageRefused('The image took too long to read.'))), this.o.timeoutMs ?? DECODE_TIMEOUT_MS);
      child.on('message', (m) => settle(() => resolve((m && typeof m === 'object' ? m : {}) as WorkerAnswer)));
      child.on('error', () => settle(() => reject(new ImageRefused('The image could not be read.'))));
      child.on('exit', () => {
        exited = true;
        this.o.onExit?.();
        if (!outcome) settle(() => reject(new ImageRefused('The image could not be read.')));
        else outcome();
      });
      try {
        child.send({ bytes: new Uint8Array(bytes), type: header.type, width: header.width, height: header.height, outMax: IMAGE_OUTPUT_MAX_BYTES });
      } catch { settle(() => reject(new ImageRefused('The image could not be read.'))); }
    });
  }
}
