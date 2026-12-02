import { SHARE_ID_RE } from './protocol';

// The relay's viewer endpoints (services/lookwith/src/room.ts). The viewer page talks to nothing else.

/** The share id from the page path (`/<id>`), or null. */
export function shareIdFromPath(pathname: string): string | null {
  const first = pathname.split('/').filter(Boolean)[0] ?? '';
  return SHARE_ID_RE.test(first) ? first : null;
}

const base = (id: string) => `/api/shares/${id}`;

export interface ShareInfo { exists: boolean; title?: string; locked?: boolean }

export async function getInfo(id: string): Promise<ShareInfo> {
  const r = await fetch(`${base(id)}/info`, { credentials: 'same-origin' });
  if (!r.ok) return { exists: false };
  return (await r.json()) as ShareInfo;
}

/** Does this browser hold a viewer cookie for the share? */
export async function getMe(id: string): Promise<{ ok: boolean; name?: string }> {
  const r = await fetch(`${base(id)}/me`, { credentials: 'same-origin' });
  if (r.status === 404) return { ok: false };
  return (await r.json().catch(() => ({ ok: false }))) as { ok: boolean; name?: string };
}

export type JoinResult =
  | { ok: true; name: string }
  | { ok: false; error: 'wrong-pin' }
  | { ok: false; error: 'bad-pin-format' }
  | { ok: false; error: 'bad-name' }
  | { ok: false; error: 'name-taken' }
  | { ok: false; error: 'locked'; minutes: number }
  | { ok: false; error: 'rate-limited' }
  | { ok: false; error: 'full' }
  | { ok: false; error: 'ended' }
  | { ok: false; error: 'bad-request' }
  | { ok: false; error: 'network' };

export async function join(id: string, pin: string, name: string): Promise<JoinResult> {
  let r: Response;
  try {
    r = await fetch(`${base(id)}/join`, {
      method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pin, name }),
    });
  } catch { return { ok: false, error: 'network' }; }
  const body = (await r.json().catch(() => ({}))) as { name?: string; error?: string; retryAfterMs?: number };
  if (r.ok) return { ok: true, name: body.name ?? name };
  if (r.status === 401) return { ok: false, error: 'wrong-pin' };
  if (r.status === 400) return { ok: false, error: body.error === 'bad_name' ? 'bad-name' : body.error === 'bad_pin_format' ? 'bad-pin-format' : 'bad-request' };
  if (r.status === 429) {
    if (body.error === 'full') return { ok: false, error: 'full' };
    if (body.error === 'rate_limited') return { ok: false, error: 'rate-limited' };
    return { ok: false, error: 'locked', minutes: Math.max(1, Math.ceil((body.retryAfterMs ?? 600_000) / 60_000)) };
  }
  if (r.status === 409 && body.error === 'name_taken') return { ok: false, error: 'name-taken' };
  if (r.status === 410 || r.status === 404) return { ok: false, error: 'ended' };
  return { ok: false, error: 'bad-request' };
}

export function socketUrl(id: string, loc: Pick<Location, 'protocol' | 'host'> = location): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${base(id)}/ws`;
}
