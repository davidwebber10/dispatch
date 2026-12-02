// Mask the secrets this daemon knows in every frame that leaves for the relay (security review
// 2026-12-01, item 8). A value of 8 characters or more becomes ••••. PTY bytes are masked as text
// before they are base64 again. A secret split across two PTY batches is not caught: the owner
// still sees their own screen, and a viewer should be told never to print secrets in a shared thread.
import type { HostFrame } from './protocol.js';
import { redactKeys } from '../auth/redact-keys.js';
import { scrubText, type ScrubContext } from './viewer-scrub.js';

export const MASK = '••••';

/**
 * The text with every known secret masked and, with `scrub`, this computer's paths and the daemon's URL replaced
 * (viewer-scrub.ts: always, whatever Hide secrets says).
 */
export function maskText(text: string, secrets: readonly string[], scrub?: ScrubContext): string {
  // Every per-thread key by its shape (security review 2, M9): the daemon keeps only their hashes.
  let out = redactKeys(text);
  for (const s of secrets) if (s && out.includes(s)) out = out.split(s).join(MASK);
  return scrub ? scrubText(out, scrub) : out;
}

function walk(v: unknown, secrets: readonly string[], scrub?: ScrubContext): unknown {
  if (typeof v === 'string') return maskText(v, secrets, scrub);
  if (Array.isArray(v)) return v.map((x) => walk(x, secrets, scrub));
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // An image's base64 bytes are pixels, not text (Fable review, Low): never masked or scrubbed, never altered.
    const image = o.type === 'base64' && typeof o.data === 'string';
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) out[k] = image && k === 'data' ? x : walk(x, secrets, scrub);
    return out;
  }
  return v;
}

const b64 = (data: string, secrets: readonly string[], scrub?: ScrubContext): string => {
  const text = Buffer.from(data, 'base64').toString('utf8');
  const masked = maskText(text, secrets, scrub);
  return masked === text ? data : Buffer.from(masked, 'utf8').toString('base64');
};

/**
 * The fields a frame echoes back to the guest who sent them (Fable review L1): a Files answer's request id and
 * path, an older page's request id, and the room's own viewer id. Masking them would tell the guest whether a string is a known secret (or
 * the home path): the answer would come back changed. They are the guest's own words, so they go as they are.
 */
const ECHOED: Record<string, readonly string[]> = { 'files-res': ['rid', 'path', 'vid'], 'older-res': ['rid', 'vid'] };

/** The frame with every known secret masked (and scrubbed, with `scrub`). Returns the same frame when there is nothing to mask. */
export function maskFrame(frame: HostFrame, secrets: readonly string[], scrub?: ScrubContext): HostFrame {
  const f = frame as unknown as Record<string, unknown>;
  const echoed = typeof f.t === 'string' ? ECHOED[f.t] : undefined;
  if (echoed) {
    const out = walk(frame, secrets, scrub) as Record<string, unknown>;
    for (const k of echoed) if (k in f) out[k] = f[k];
    return out as unknown as HostFrame;
  }
  if ((f.t === 'pty' || (f.t === 'snapshot' && f.kind === 'cli')) && typeof f.data === 'string') {
    const { data, ...rest } = f;
    return { ...(walk(rest, secrets, scrub) as Record<string, unknown>), data: b64(data as string, secrets, scrub) } as unknown as HostFrame;
  }
  return walk(frame, secrets, scrub) as HostFrame;
}
