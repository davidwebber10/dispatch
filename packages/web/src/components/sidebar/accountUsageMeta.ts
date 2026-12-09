// The short usage text of one account in the Account menu of the New Thread window
// (spec 2026-12-08, section 5.5): "5h 41% · wk 59%", "wk 3%", "83,273 credits", "sign in".
// Percent used, as the Usage sheet says it. The web makes the text; the daemon sends figures only.
import type { UsageSummary } from '../../api/types';
import { liveValue, peakWindow, ringTypes, creditBalanceLabel, ringTone, type RingTone } from '../layout/usageGauge';
import { TYPE_LABEL } from '../inspector/usageLimits';

export interface AccountUsageMeta { text: string; tone: 'normal' | 'warn' | 'danger' }
/** A figure older than this ends with its age. */
export const META_STALE_MS = 15 * 60_000;
/**
 * The tone of a percent used: the Usage card's rule (ringTone), so the same account at the same
 * moment has the same colour in both places (final review W2, 4.22.0): yellow from 30 points under
 * the warning level, red from the warning level.
 */
const TONE_OF_RING: Record<RingTone, AccountUsageMeta['tone']> = { green: 'normal', yellow: 'warn', red: 'danger' };
export const usageTone = (used: number, warnPercent: number): AccountUsageMeta['tone'] => TONE_OF_RING[ringTone(used, warnPercent)];

/** '16 min ago' below 60 minutes, '2 h ago' below 48 hours, then '3 d ago'. Rounded. */
export function ageLabel(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(ms / 3_600_000);
  if (ms < 48 * 3_600_000) return `${h} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

const BASE_TYPES = new Set(['five_hour', 'seven_day', 'credits']);
const WINDOW_SHORT: Record<string, string> = { five_hour: '5h', seven_day: 'wk' };

export interface AccountUsageInput {
  summary: UsageSummary | null;
  /** The terminal type: 'claude-code' | 'codex' | 'grok' | 'antigravity'. */
  type: string;
  accountId: string;
  signedOut: boolean;
  /** The model picked in the window, or null for Default. */
  model: string | null;
  now: number;
}

/** The figures of one account: each part of the text, and the window that decides the tone. */
function usageParts(i: AccountUsageInput): { parts: string[]; credit: string | null; peak: { type: string; value: number } | null; tone: AccountUsageMeta['tone']; stale: string | null } | null {
  const entry = i.summary?.providers.find((p) => p.provider === i.type && (p.accountId ?? 'cli') === i.accountId);
  if (!i.summary || !entry) return null;
  const { now } = i;
  const parts: string[] = [];
  const five = liveValue(entry.windows.five_hour, now);
  const week = liveValue(entry.windows.seven_day, now);
  if (five !== null) parts.push(`${WINDOW_SHORT.five_hour} ${five}%`);
  if (week !== null) parts.push(`${WINDOW_SHORT.seven_day} ${week}%`);
  // The closed control's form of a balance drops the word: "83,273 cr", "Unlimited" (W1 follow-up).
  let credit: string | null = null;
  if (parts.length === 0) {
    const balance = creditBalanceLabel(entry.creditBalance);
    const cb = entry.creditBalance;
    if (balance && cb) credit = cb.unlimited ? 'Unlimited' : balance.replace(/ credits$/, ' cr');
    const credits = liveValue(entry.windows.credits, now);
    if (balance) parts.push(balance);
    else if (credits !== null) parts.push(`credits ${credits}%`);
  }
  if (parts.length === 0) return null;
  const peak = peakWindow(entry, now, ringTypes(i.model)) ?? peakWindow(entry, now, ['credits']);
  const tone = peak ? usageTone(peak.value, i.summary.warnPercent) : 'normal';
  // The window that decides the tone is always in the text (final review W1: the closed control shows it alone).
  if (peak && !BASE_TYPES.has(peak.type)) parts.push(`${TYPE_LABEL[peak.type] ?? peak.type} ${peak.value}%`);
  // A browser clock behind the daemon's gives a negative age: no suffix then.
  const stale = now - entry.asOf > META_STALE_MS ? ageLabel(now - entry.asOf) : null;
  return { parts, credit, peak, tone, stale };
}

export function accountUsageMeta(i: AccountUsageInput): AccountUsageMeta | null {
  if (i.signedOut) return { text: 'sign in', tone: 'normal' };
  const u = usageParts(i);
  if (!u) return null;
  return { text: [...u.parts, ...(u.stale ? [u.stale] : [])].join(' · '), tone: u.tone };
}

/**
 * The short form for the closed Account control (final review W1, 4.22.0): only the window that
 * decides the tone ("wk 59%", "5h 96%", "Fable 96%"), or the credits text when there is no window
 * ("83,273 cr", "Unlimited", "credits 12%").
 * The same tone as the full text; no age. The full text is the control's tooltip.
 */
export function accountUsageShort(i: AccountUsageInput): AccountUsageMeta | null {
  if (i.signedOut) return { text: 'sign in', tone: 'normal' };
  const u = usageParts(i);
  if (!u) return null;
  // A 5h or weekly window is the peak whenever there is one; with neither, the one part is the credits text.
  const text = u.peak && u.peak.type !== 'credits' ? `${WINDOW_SHORT[u.peak.type] ?? TYPE_LABEL[u.peak.type] ?? u.peak.type} ${u.peak.value}%` : u.credit ?? u.parts[0];
  return { text, tone: u.tone };
}
