// The child that decodes ONE viewer image (share/image-decode.ts forks it: an empty env, a heap limit, a kill
// after 5 s). Plain JavaScript on purpose: the build copies it as it is, and no daemon module is loaded here.
//
// In:  { bytes: Uint8Array, type: 'image/png' | 'image/jpeg', width, height, outMax }
// Out: { ok: true, mediaType, data: Uint8Array, width, height } | { ok: false, error }
//
// pngjs and jpeg-js only (never sharp: Fable review H4). The parent checked the magic bytes and the size the
// header claims; the libraries' own limits are set again here. Alpha is flattened on white, and the image is
// encoded again from its pixels, so no metadata (EXIF, XMP, text chunks, ICC) survives.
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';

const JPEG_QUALITIES = [85, 75, 62, 50, 40];

function decode(m) {
  const buf = Buffer.from(m.bytes.buffer, m.bytes.byteOffset, m.bytes.byteLength);
  if (m.type === 'image/png') {
    const png = PNG.sync.read(buf, { checkCRC: true });
    return { width: png.width, height: png.height, data: png.data };
  }
  const j = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, tolerantDecoding: false, maxResolutionInMP: 2, maxMemoryUsageInMB: 64 });
  return { width: j.width, height: j.height, data: j.data };
}

/** Every pixel on a white background: the image as the owner sees it on any theme, and as the model gets it. */
function flatten(data) {
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 255) continue;
    for (let c = 0; c < 3; c++) data[i + c] = Math.round((data[i + c] * a + 255 * (255 - a)) / 255);
    data[i + 3] = 255;
  }
}

function encode(img, sourceType, outMax) {
  if (sourceType === 'image/png') {
    // A screenshot stays a png when it fits: sharp text, no jpeg blur.
    const png = new PNG({ width: img.width, height: img.height });
    png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    const out = PNG.sync.write(png, { colorType: 2, inputColorType: 6, inputHasAlpha: true });
    if (out.length <= outMax) return { mediaType: 'image/png', data: out };
  }
  for (const q of JPEG_QUALITIES) {
    const out = jpeg.encode({ width: img.width, height: img.height, data: img.data }, q).data;
    if (out.length <= outMax) return { mediaType: 'image/jpeg', data: out };
  }
  return null;
}

function work(m) {
  if (!m || !(m.bytes instanceof Uint8Array) || (m.type !== 'image/png' && m.type !== 'image/jpeg')) return { ok: false, error: 'The image could not be read.' };
  let img;
  try { img = decode(m); } catch { return { ok: false, error: 'The image could not be read.' }; }
  if (img.width !== m.width || img.height !== m.height || img.data.length !== img.width * img.height * 4) return { ok: false, error: 'The image could not be read.' };
  flatten(img.data);
  const out = encode(img, m.type, m.outMax);
  if (!out) return { ok: false, error: 'The image is too large after it was made safe.' };
  return { ok: true, mediaType: out.mediaType, data: new Uint8Array(out.data), width: img.width, height: img.height };
}

process.once('message', (m) => {
  const answer = work(m);
  process.send(answer, () => process.exit(0));
});
