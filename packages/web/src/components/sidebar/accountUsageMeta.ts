// The short usage text of one account in the Account menu of the New Thread window
// (spec 2026-12-08, section 5.5): "5h 41% · wk 59%", "wk 3%", "83,273 credits", "sign in".
// Percent used, as the Usage sheet says it. The web makes the text; the daemon sends figures only.
import type { UsageSummary } from '../../api/types';
import { liveValue, peakWindow, ringTypes, creditBalanceLabel } from '../layout/usageGauge';
import { TYPE_LABEL } from '../inspector/usageLimits';

export interface AccountUsageMeta { text: string; tone: 'normal' | 'warn' | 'danger' }
/** A figure older than this ends with its age. */
export const META_STALE_MS = 15 * 60_000;
/** At or above this percent the text is red. */
export const META_DANGER_PERCENT = 95;

/** '16 min ago' below 60 minutes, '2 h ago' below 48 hours, then '3 d ago'. Rounded. */
export function ageLabel(ms: number): string {
  const min = Math.max(0, Math.round(ms / 60_000));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(ms / 3_600_000);
  if (ms < 48 * 3_600_000) return `${h} h ago`;
  return `${Math.round(ms / 86_400_000)} d ago`;
}

const BASE_TYPES = new Set(['five_hour', 'seven_day', 'credits']);

export function accountUsageMeta(i: {
  summary: UsageSummary | null;
  /** The terminal type: 'claude-code' | 'codex' | 'grok' | 'antigravity'. */
  type: string;
  accountId: string;
  signedOut: boolean;
  /** The model picked in the window, or null for Default. */
  model: string | null;
  now: number;
}): AccountUsageMeta | null {
  if (i.signedOut) return { text: 'sign in', tone: 'normal' };
  const entry = i.summary?.providers.find((p) => p.provider === i.type && (p.accountId ?? 'cli') === i.accountId);
  if (!i.summary || !entry) return null;
  const { now } = i;
  const parts: string[] = [];
  const five = liveValue(entry.windows.five_hour, now);
  const week = liveValue(entry.windows.seven_day, now);
  if (five !== null) parts.push(`5h ${five}%`);
  if (week !== null) parts.push(`wk ${week}%`);
  if (parts.length === 0) {
    const balance = creditBalanceLabel(entry.creditBalance);
    const credits = liveValue(entry.windows.credits, now);
    if (balance) parts.push(balance);
    else if (credits !== null) parts.push(`credits ${credits}%`);
  }
  if (parts.length === 0) return null;
  const peak = peakWindow(entry, now, ringTypes(i.model)) ?? peakWindow(entry, now, ['credits']);
  const tone: AccountUsageMeta['tone'] = !peak ? 'normal'
    : peak.value >= META_DANGER_PERCENT ? 'danger'
    : peak.value >= i.summary.warnPercent ? 'warn' : 'normal';
  if (peak && tone !== 'normal' && !BASE_TYPES.has(peak.type)) parts.push(`${TYPE_LABEL[peak.type] ?? peak.type} ${peak.value}%`);
  // A browser clock behind the daemon's gives a negative age: no suffix then.
  if (now - entry.asOf > META_STALE_MS) parts.push(ageLabel(now - entry.asOf));
  return { text: parts.join(' · '), tone };
}
