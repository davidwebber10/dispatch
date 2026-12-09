/**
 * The rules of the `notify` thread tool (design 6.2 rule 3, plan 4.22.0 task 8): a thread tells the owner one
 * short thing. The text is cleaned to one line, the daemon sets the title (`<project> <middle dot> <thread label>`, see `threadPushTitle`), one
 * `work` row goes to Chat's log (it starts no turn), and one notification goes to every device that does not
 * view the thread. A thread may send 6 notices in a rolling hour, its Inbox notifications included (one budget).
 */
import type Database from 'better-sqlite3';
import type { PushService } from './service.js';
import { threadPushTitle } from './notify.js';
import { createNoticeLimits, DAEMON_NOTICE_LIMIT, NOTICE_WINDOW_MS, THREAD_NOTICE_LIMIT, type NoticeLimits } from './notice-limits.js';

/** A thread's notices and Inbox notifications together, in a rolling hour (one counter, `NoticeLimits.allowThread`). */
export const NOTIFY_LIMIT = THREAD_NOTICE_LIMIT;
export const NOTIFY_WINDOW_MS = NOTICE_WINDOW_MS;
export const NOTIFY_TEXT_MAX = 500;

/**
 * Line breaks (CR, LF, U+2028, U+2029), C0 and C1 control characters, DEL, the soft hyphen U+00AD, the Arabic
 * letter mark U+061C, the zero-width and direction marks U+200B to U+200F, the direction embeddings and
 * overrides U+202A to U+202E, the word joiner and invisible operators U+2060 to U+2064, the isolates U+2066 to
 * U+2069, the deprecated format characters U+206A to U+206F, U+FEFF, and the tag characters U+E0000 to U+E007F.
 * Each run becomes one space: a notice is one clean line that cannot reorder or hide the text around it.
 * Keep this source ASCII: write each character as a `\u` escape (the `u` flag reads the tag characters as one
 * code point each, not as surrogate halves).
 */
const UNSAFE_RUN = /[\u{0000}-\u{001F}\u{007F}-\u{009F}\u{00AD}\u{061C}\u{200B}-\u{200F}\u{2028}\u{2029}\u{202A}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{206F}\u{FEFF}\u{E0000}-\u{E007F}]+/gu;

/** The notice as one clean line, or null: not a string, empty after the clean-up, or over 500 code points. */
export function cleanNoticeText(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(UNSAFE_RUN, ' ').trim();
  if (!text) return null;
  if (Array.from(text).length > NOTIFY_TEXT_MAX) return null;
  return text;
}

/**
 * One clean line for a notification part: the same unsafe characters as `cleanNoticeText`, each run of white
 * space as one space, clipped to `max` code points. Empty when nothing usable is left. A notification title
 * (project name, thread label) and an Inbox body use it.
 */
export function cleanNoticeLine(raw: unknown, max: number): string {
  if (typeof raw !== 'string') return '';
  const line = raw.replace(UNSAFE_RUN, ' ').replace(/\s+/g, ' ').trim();
  const points = Array.from(line);
  return points.length <= max ? line : points.slice(0, max).join('').trim();
}

export type NotifyOutcome =
  /** `noDevice`: no APNs device and no Web Push subscription was stored when the notice was sent (final review D2). */
  | { ok: true; noDevice?: true }
  | { ok: false; status: 400 | 404 | 429; error: 'bad_text' | 'not_found' | 'rate_limited'; message: string };

export interface ThreadNotifier { notify(terminalId: string, text: unknown): NotifyOutcome }

const BAD_TEXT = `text must be 1 to ${NOTIFY_TEXT_MAX} characters.`;
const RATE_LIMITED = `This thread sent ${NOTIFY_LIMIT} notices in the last hour. That is the limit. Try again later.`;
const DAEMON_LIMITED = `Dispatch sent ${DAEMON_NOTICE_LIMIT} notifications in the last hour. That is the limit. Try again later.`;

export function createThreadNotifier(deps: {
  db: Database.Database;
  /** `hasNotificationDevice` absent: the notifier takes it that a device exists. */
  push: Pick<PushService, 'notifyNotice'> & Partial<Pick<PushService, 'hasNotificationDevice'>>;
  /** Logs the Chat row: its `i`, or null when Chat is not ready (the notice is still sent). */
  logNotice: (terminalId: string, text: string) => number | null;
  now?: () => number;
  /**
   * The limits (review B2, security review S3): the thread's one budget for its notices and its Inbox
   * notifications, and the daemon-wide limit. The daemon passes the push service's, so an Inbox notification
   * of the thread uses the same counter. Absent: limits of this notifier alone.
   */
  limits?: Pick<NoticeLimits, 'allowThread'>;
}): ThreadNotifier {
  const limits = deps.limits ?? createNoticeLimits({ now: deps.now ?? (() => Date.now()) });

  return {
    notify(terminalId, raw) {
      const t = threadPushTitle(deps.db, terminalId);
      if (!t) return { ok: false, status: 404, error: 'not_found', message: 'thread not found' };
      const text = cleanNoticeText(raw);
      if (text === null) return { ok: false, status: 400, error: 'bad_text', message: BAD_TEXT };
      const verdict = limits.allowThread(terminalId);
      if (verdict === 'thread') return { ok: false, status: 429, error: 'rate_limited', message: RATE_LIMITED };
      if (verdict === 'daemon') return { ok: false, status: 429, error: 'rate_limited', message: DAEMON_LIMITED };
      let i: number | null = null;
      try { i = deps.logNotice(terminalId, text); } catch (err) {
        console.warn('[notify] the Chat row of a notice failed:', err instanceof Error ? err.message : String(err));
      }
      let device = true;
      try { device = deps.push.hasNotificationDevice?.() !== false; } catch { device = true; }
      deps.push.notifyNotice({ terminalId, sessionId: t.sessionId, title: t.title, text, ...(i === null ? {} : { i }) })
        .catch((err) => console.warn('[notify] the notice push failed:', err instanceof Error ? err.message : String(err)));
      return device ? { ok: true } : { ok: true, noDevice: true };
    },
  };
}
