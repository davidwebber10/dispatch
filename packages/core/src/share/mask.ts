// Mask the secrets this daemon knows in every frame that leaves for the relay (security review
// 2026-12-01, item 8). A value of 8 characters or more becomes ••••. PTY bytes are masked as text
// before they are base64 again. A secret split across two PTY batches is not caught: the owner
// still sees their own screen, and a viewer should be told never to print secrets in a shared thread.
import type { HostFrame } from './protocol.js';
import { redactKeys } from '../auth/redact-keys.js';

export const MASK = '••••';

export function maskText(text: string, secrets: readonly string[]): string {
  // Every per-thread key by its shape (security review 2, M9): the daemon keeps only their hashes.
  let out = redactKeys(text);
  for (const s of secrets) if (s && out.includes(s)) out = out.split(s).join(MASK);
  return out;
}

function walk(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === 'string') return maskText(v, secrets);
  if (Array.isArray(v)) return v.map((x) => walk(x, secrets));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = walk(x, secrets);
    return out;
  }
  return v;
}

const b64 = (data: string, secrets: readonly string[]): string => {
  const text = Buffer.from(data, 'base64').toString('utf8');
  const masked = maskText(text, secrets);
  return masked === text ? data : Buffer.from(masked, 'utf8').toString('base64');
};

/** The frame with every known secret masked. Returns the same frame when there is nothing to mask. */
export function maskFrame(frame: HostFrame, secrets: readonly string[]): HostFrame {
  const f = frame as unknown as Record<string, unknown>;
  if ((f.t === 'pty' || (f.t === 'snapshot' && f.kind === 'cli')) && typeof f.data === 'string') {
    const { data, ...rest } = f;
    return { ...(walk(rest, secrets) as Record<string, unknown>), data: b64(data as string, secrets) } as unknown as HostFrame;
  }
  return walk(frame, secrets) as HostFrame;
}
