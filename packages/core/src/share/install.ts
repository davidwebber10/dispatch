// The free hosted relay (lookwith.me for everybody, docs/superpowers/specs/2026-12-01-hosted-relay-design.md):
// this install registers once, on its first share, and keeps the token like the owner secret (config.ts). The
// relay's refusals that no retry can fix come back to the owner as plain words that name the way out.
import { createHash } from 'node:crypto';

const OWN = 'Use your own: Settings → Sharing → Use my own server.';

/** The relay's final refusals (and the room end reasons of the hosted relay) as the owner reads them. */
export const RELAY_WORDS: Record<string, string> = {
  relay_budget: `The free relay is full today. ${OWN}`,
  budget: `The free relay is full today. ${OWN}`,
  install_quota: `This Mac has used its part of the free relay for today. ${OWN}`,
  banned: `The free relay stopped taking shares from this Mac. ${OWN}`,
  relay_closed: `The free relay is not open yet. ${OWN}`,
  e2e_upgrade: 'This link ended when Dispatch updated: links are now end-to-end encrypted. Make a new link.',
  relay_outdated: 'The share server runs an older version that cannot carry encrypted links. Update it, then share again.',
  relay_signup_full: `The free relay takes no new installs today. Try again tomorrow, or use your own: Settings → Sharing → Use my own server.`,
};

/** The registration proof of work's default: leading zero bits of SHA-256 (the relay says when it wants more). */
export const DEFAULT_POW_BITS = 20;
/** The most work this daemon does for a registration. */
export const MAX_POW_BITS = 28;

export class InstallError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = 'InstallError'; }
}

function zeroBits(b: Buffer): number {
  let z = 0;
  for (const x of b) {
    if (x === 0) { z += 8; continue; }
    return z + Math.clz32(x) - 24;
  }
  return z;
}

/**
 * Find a nonce: SHA-256(`lookwith-install:<ts>:<nonce>`) with `bits` leading zero bits. About a second of one core
 * at 20 bits. It yields to the event loop every 20,000 tries, so the daemon keeps answering while it works.
 */
export async function solvePow(bits: number, ts = Date.now()): Promise<{ ts: number; nonce: string }> {
  for (let n = 0; ; n++) {
    if (n % 20_000 === 19_999) await new Promise((r) => setImmediate(r));
    if (zeroBits(createHash('sha256').update(`lookwith-install:${ts}:${n}`).digest()) >= bits) return { ts, nonce: String(n) };
  }
}

async function errorCode(res: Response): Promise<{ error?: string; bits?: number }> {
  const header = res.headers.get('x-lw-error');
  const body = (await res.json().catch(() => null)) as { error?: unknown; bits?: unknown } | null;
  return {
    error: typeof body?.error === 'string' ? body.error : header ?? undefined,
    bits: typeof body?.bits === 'number' ? body.bits : undefined,
  };
}

/** POST /api/installs with a proof of work. Returns the token; throws InstallError with plain words. */
export async function registerInstall(url: string, fetchImpl: typeof fetch = fetch, bits = DEFAULT_POW_BITS): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(`${url}/api/installs`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await solvePow(bits)),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new InstallError(502, 'share_server_unreachable', `Cannot reach the share server: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (res.status === 201) {
      const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
      if (typeof body?.token === 'string' && body.token) return body.token;
      throw new InstallError(502, 'share_server_error', 'The free relay did not send a token.');
    }
    const { error, bits: want } = await errorCode(res);
    // The relay asks for more work (its bits rise with the day's registrations, Fable M3): try again with its
    // number, up to 28 bits (about 4 minutes of one core). Each try asks for more, so the loop ends.
    if (res.status === 400 && error === 'bad_pow' && attempt < 8 && typeof want === 'number' && want > bits && want <= MAX_POW_BITS) { bits = want; continue; }
    if (res.status === 404) throw new InstallError(503, 'relay_closed', RELAY_WORDS.relay_closed);
    if (res.status === 429 && error === 'registration_full') throw new InstallError(429, 'relay_signup_full', RELAY_WORDS.relay_signup_full);
    if (res.status === 429) throw new InstallError(429, 'share_server_busy', 'The share server is rate limiting. Try again in a minute.');
    throw new InstallError(502, 'share_server_error', `The free relay answered ${res.status} to the registration.`);
  }
}

/** DELETE /api/installs/me: the token makes no more shares ("Use my own server"). */
export async function revokeInstall(url: string, token: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  await fetchImpl(`${url}/api/installs/me`, {
    method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
}
