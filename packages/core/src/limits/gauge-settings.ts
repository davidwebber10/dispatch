// packages/core/src/limits/gauge-settings.ts
// The usage gauge's daemon-wide settings: the warning threshold and the push switch (#127), and since 4.22.0
// the text switch of the notifications (D7 of the 4.22.0 plan: the only daemon-wide notification settings live here).
// Daemon-wide because the daemon sends the push, and the amber chip must agree with it.
import type Database from 'better-sqlite3';
import * as appState from '../db/app-state.js';

export interface UsageLimitSettings {
  /** Percent at which a counted window turns the chip amber and sends one push. Integer 50 to 99. */
  warnPercent: number;
  /** Send one web push when a window crosses `warnPercent`. */
  pushOnWarn: boolean;
  /** Show the text of a Chat reply and of a thread's notice in a notification. Off: "Chat replied", "Sent you a notice". */
  notificationText: boolean;
  /** Web Push (browsers, the installed web app) gets "Chat replied". APNs devices are not affected (final review D1). */
  browserChatReplies: boolean;
  /** Web Push gets a new Inbox item. APNs devices are not affected (final review D1). */
  browserInboxItems: boolean;
  /**
   * Every device (Web Push and APNs) gets an alert when Chat replies to a thread report (design 6.2 rule 1). Off: such
   * a reply alerts only when Chat needs the owner; a failed turn and a reply to the owner's own message always alert.
   */
  chatReportAlerts: boolean;
}

export const KEY = 'usage_limit_settings';
export const WARN_MIN = 50;
export const WARN_MAX = 99;
export const DEFAULTS: UsageLimitSettings = { warnPercent: 80, pushOnWarn: true, notificationText: true, browserChatReplies: true, browserInboxItems: true, chatReportAlerts: true };

/** A finite number, rounded then clamped to 50..99. Anything else is null (the route answers 400). */
export function sanitizeWarn(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.min(WARN_MAX, Math.max(WARN_MIN, Math.round(v)));
}

/** A stored blob read back: each field falls back to its default when missing or invalid. */
export function sanitize(raw: unknown): UsageLimitSettings {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    warnPercent: sanitizeWarn(o.warnPercent) ?? DEFAULTS.warnPercent,
    pushOnWarn: typeof o.pushOnWarn === 'boolean' ? o.pushOnWarn : DEFAULTS.pushOnWarn,
    // Only an explicit false turns the text off; a blob from before 4.22.0 keeps it on.
    notificationText: o.notificationText !== false,
    // The same: only an explicit false turns a browser kind off (design 6.2: browsers get both).
    browserChatReplies: o.browserChatReplies !== false,
    browserInboxItems: o.browserInboxItems !== false,
    chatReportAlerts: o.chatReportAlerts !== false,
  };
}

export function get(db: Database.Database): UsageLimitSettings {
  try { return sanitize(JSON.parse(appState.get(db, KEY) ?? '{}')); } catch { return { ...DEFAULTS }; }
}

/** A patch the route has already validated. Returns the stored result. */
export function set(db: Database.Database, patch: Partial<UsageLimitSettings>): UsageLimitSettings {
  const next = sanitize({ ...get(db), ...patch });
  appState.set(db, KEY, JSON.stringify(next));
  return next;
}
