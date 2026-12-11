/**
 * One notification, as each sender builds it (design 6.1 and 6.2), and the two payloads made from it: the
 * Web Push JSON that the service worker reads, and the APNs JSON that the iPhone app reads.
 *
 * The Web Push payload of each sender that existed before 4.22.0 does not change. The APNs payload is in the
 * Contract of the 4.22.0 plan.
 */
import crypto from 'node:crypto';
import { deviceCookieValue } from '../auth/access-token.js';

export type PushKind = 'chat' | 'notify' | 'thread' | 'inbox' | 'account' | 'plugin' | 'share' | 'role';

export interface PushNote {
  kind: PushKind;
  title: string;
  body: string;
  /** The APNs `thread-id`: `chat`, `thread:<terminalId>`, `inbox`, `account`, `plugin:<id>`. */
  group: string;
  /** Coalesces repeats: the Web Push `tag` and the APNs `apns-collapse-id`. */
  tag?: string;
  /** Web Push, with a `tag`: the alert that replaces another one rings again (a browser is silent without it). */
  renotify?: boolean;
  /** The Chat row of a reply or a notice. */
  i?: number;
  terminalId?: string;
  sessionId?: string;
  dropId?: string;
  /** An app path that a tap opens. */
  url?: string;
}

/** The kinds that are about one thread: the web page opens that thread on a tap. */
const THREAD_KINDS: ReadonlySet<PushKind> = new Set(['thread', 'role', 'share', 'notify']);

export function webPayload(n: PushNote): string {
  if (THREAD_KINDS.has(n.kind)) {
    return JSON.stringify({ title: n.title, body: n.body, terminalId: n.terminalId ?? '', sessionId: n.sessionId ?? '' });
  }
  // `renotify`: this alert replaces the one with its tag and still rings (sw.js); its tag counts once in the icon badge.
  return JSON.stringify({ title: n.title, body: n.body, ...(n.tag ? { tag: n.tag } : {}), ...(n.tag && n.renotify ? { renotify: true } : {}), ...(n.url ? { url: n.url } : {}) });
}

/** Apple refuses an alert payload over 4096 bytes. */
export const APNS_PAYLOAD_MAX_BYTES = 4096;
const TITLE_MAX = 200;
const BODY_MAX = 1000;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** The first `max` code points, never half of a surrogate pair; a lone surrogate in the input becomes U+FFFD. */
function clip(text: string, max: number): string {
  const cps = Array.from(text.replace(LONE_SURROGATE, '�'));
  return cps.length <= max ? cps.join('') : cps.slice(0, max).join('');
}

/** The first 8 characters of a pairing's tag: the start of its `thread-id` and its collapse id (apns-from-v1). */
export function pushTagPrefix(from: string): string {
  return from.slice(0, 8);
}

/**
 * The tag of one device's pairing in its APNs payload (apns-from-v1): the first 16 bytes, in lower-case hex, of
 * HMAC-SHA256(SHA-256(the device's cookie value), "dispatch-push-v1|<deviceId>"). The key is the prove route's key
 * (auth/access-gate.ts), with another prefix: the prove route signs what anyone sends, so it must never sign this.
 * Only a holder of that pairing's cookie can make it, so another daemon cannot pass as this one.
 */
export function pushFromTag(token: string, deviceId: string): string {
  const key = crypto.createHash('sha256').update(deviceCookieValue(token, deviceId), 'utf8').digest();
  return crypto.createHmac('sha256', key).update(`dispatch-push-v1|${deviceId}`, 'utf8').digest().subarray(0, 16).toString('hex');
}

/**
 * The APNs JSON for one device. `from` (apns-from-v1): the tag of that device's pairing (`pushFromTag`), written as
 * `dispatch.from`, so an app paired with several daemons knows which one sent it. Its first 8 characters also start
 * the `thread-id`, so the notifications of two daemons never group together.
 */
export function apnsPayload(n: PushNote, badge: number, from?: string): string {
  const dispatch: Record<string, string | number> = { kind: n.kind };
  if (typeof n.i === 'number' && Number.isFinite(n.i)) dispatch.i = n.i;
  // `dispatch` never holds an empty string.
  for (const k of ['terminalId', 'sessionId', 'dropId', 'url'] as const) {
    const v = n[k];
    if (typeof v === 'string' && v !== '') dispatch[k] = v;
  }
  const tagged = typeof from === 'string' && /^[0-9a-f]{32}$/.test(from);
  if (tagged) dispatch.from = from;
  const title = clip(n.title, TITLE_MAX);
  let body = Array.from(clip(n.body, BODY_MAX));
  const make = () => JSON.stringify({
    aps: {
      alert: { title, body: body.join('') },
      sound: 'default',
      'thread-id': tagged ? `${pushTagPrefix(from)}:${n.group}` : n.group,
      badge: Number.isFinite(badge) && badge >= 0 ? Math.floor(badge) : 0,
      ...(n.kind === 'chat' ? { category: 'CHAT_REPLY' } : {}),
    },
    dispatch,
  });
  let out = make();
  // A body that grows when JSON escapes it (quote marks, control characters, emoji): cut a quarter at a time.
  while (Buffer.byteLength(out, 'utf8') > APNS_PAYLOAD_MAX_BYTES && body.length > 1) {
    body = body.slice(0, body.length - Math.max(1, Math.floor(body.length / 4)));
    out = make();
  }
  return out;
}
